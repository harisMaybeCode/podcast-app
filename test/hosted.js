// Run with STUDIO_ORIGIN=https://… and STUDIO_PASSWORD_FILE or an automation key.
// Creates one closed test room and leaves its two recordings on the server.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

// Playwright debug output can include invitation URLs, form values and headers.
delete process.env.DEBUG
delete process.env.PWDEBUG
let stage='checking STUDIO_ORIGIN and the host key'
const test4K=process.env.STUDIO_TEST_4K==='1'
let fixtures

async function participant(browser,url,name,password,options) {
  const page=await browser.newPage(options)
  page.setDefaultTimeout(30000)
  await page.addInitScript(stallUpload=>{
    // Observe the actual peer connection without modifying its ICE policy.
    window.RTCPeerConnection=class extends RTCPeerConnection {
      constructor(...args) {super(...args); window.testPeer=this}
    }
    if(!stallUpload)return
    // Count actual encoder output, so a slow camera still produces enough
    // data for part 10 before the host ends the take. Keep no media in RAM.
    window.testChunks=0
    const start=MediaRecorder.prototype.start
    MediaRecorder.prototype.start=function(...args) {
      this.addEventListener('dataavailable',event=>{if(event.data.size) window.testChunks++})
      return start.apply(this,args)
    }
    document.addEventListener('click',event=>{
      if(event.target.closest('#retryUpload'))window.testRetryPressed=true
    },true)
  },test4K&&!password)
  const response=await page.goto(url)
  assert(response.ok() && page.url()===url)
  await page.waitForSelector('#joinGuest:enabled')
  assert(await page.isHidden('#title')&&await page.isHidden('#mode')&&await page.isHidden('#password'))
  assert(await page.locator('#welcome input:visible').count()===1)
  if(password) {
    await page.click('#showHost')
    assert(await page.isHidden('#title')&&await page.isHidden('#mode'))
    await page.fill('#hostName',name)
    await page.fill('#password',password)
    await page.click('#signIn')
    await page.waitForSelector('#title:visible')
    assert(await page.inputValue('#password')==='')
    await page.selectOption('#quality',test4K?'2160':'720')
    await page.click('#enable')
  } else {
    await page.fill('#guestName',name)
    await page.click('#joinGuest')
    await page.waitForSelector('#room:visible')
    assert(await page.isHidden('#title')&&await page.isHidden('#record')&&await page.isHidden('#pause'))
  }
  await page.waitForSelector('#preview:visible')
  if(test4K) await page.waitForFunction(()=>{
    const video=document.querySelector('#preview')
    return video.videoWidth===3840 && video.videoHeight===2160
  })
  return page
}

async function checkRelay(page) {
  await page.waitForFunction(()=>{
    const pc=window.testPeer,video=document.querySelector('#remote')
    if(pc?.connectionState!=='connected'||pc.getConfiguration().iceTransportPolicy!=='relay') return false
    if(!video.videoWidth||video.paused||!video.currentTime) return false
    return ['audio','video'].every(kind=>video.srcObject?.getTracks().some(track=>
      track.kind===kind && track.readyState==='live' && track.enabled && !track.muted))
  },null,{polling:250})
  assert(await page.evaluate(async()=>{
    const stats=await window.testPeer.getStats()
    const transport=[...stats.values()].find(s=>s.type==='transport'&&s.selectedCandidatePairId)
    const pair=stats.get(transport?.selectedCandidatePairId)
    return pair?.bytesReceived>0 && pair.bytesSent>0 && stats.get(pair.localCandidateId)?.candidateType==='relay'
  }))
}

function decode(input) {
  // Both streams must actually produce frames. Decode only the WebM on stdin.
  execFileSync('ffmpeg',['-v','error','-xerror','-protocol_whitelist','pipe','-f','matroska',
    '-i','pipe:0','-map','0:v:0','-map','0:a:0','-abort_on','empty_output_stream','-f','null','-'],
  {input,stdio:['pipe','ignore','pipe'],timeout:30000})
  if(test4K) {
    // Count frames so the probe consumes the whole pipe, even for large files.
    const {streams}=JSON.parse(execFileSync('ffprobe',['-v','error','-protocol_whitelist','pipe',
      '-f','matroska','-count_frames','-show_entries','stream=codec_type,width,height,nb_read_frames','-of','json','pipe:0'],
    {input,stdio:['pipe','pipe','pipe'],timeout:30000}))
    const video=streams.find(s=>s.codec_type==='video')
    assert.deepEqual([video.width,video.height],[3840,2160])
    assert(+video.nb_read_frames>1 && +streams.find(s=>s.codec_type==='audio').nb_read_frames>1)
  }
}

async function run() {
  const {STUDIO_ORIGIN:target,STUDIO_KEY,STUDIO_KEY_FILE,STUDIO_PASSWORD_FILE}=process.env
  const {origin,protocol}=new URL(target)
  assert(protocol==='https:' && (target===origin || target===origin+'/'))
  assert([STUDIO_KEY,STUDIO_KEY_FILE,STUDIO_PASSWORD_FILE].filter(Boolean).length===1)
  const key=STUDIO_KEY || (await readFile(STUDIO_PASSWORD_FILE||STUDIO_KEY_FILE,'utf8')).trim()
  assert(key.length>=(STUDIO_PASSWORD_FILE?8:32) && !/\s|^STUDIO_KEY=/.test(key))
  delete process.env.STUDIO_KEY
  delete process.env.STUDIO_KEY_FILE
  delete process.env.STUDIO_PASSWORD_FILE
  stage='checking FFmpeg'
  execFileSync('ffmpeg',['-version'],{stdio:'ignore',timeout:5000})
  const media=[]
  if(test4K) {
    stage='generating 4K camera and microphone fixtures'
    execFileSync('ffprobe',['-version'],{stdio:'ignore',timeout:5000})
    fixtures=await mkdtemp(join(tmpdir(),'gah-hosted-'))
    const camera=join(fixtures,'test.y4m'),mic=join(fixtures,'test.wav')
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=3840x2160:rate=30',
      '-frames:v','9','-pix_fmt','yuv420p','-f','yuv4mpegpipe',camera])
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=997:sample_rate=48000:duration=1',mic])
    media.push('--use-file-for-fake-video-capture='+camera,'--use-file-for-fake-audio-capture='+mic)
  }
  stage='starting headless Chrome'
  const {chromium,devices}=await import('playwright-core')
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required',...media
  ]})
  let host,room
  const request=(path,method='GET',token=room.hostToken)=>host.request.fetch(origin+'/api/rooms/'+room.id+path,{
    method,maxRedirects:0,headers:{'X-Studio':'1',...(token?{Authorization:'Bearer '+token}:{})}
  })
  try {
    stage='opening the hosted studio and checking relay configuration'
    host=await participant(browser,origin+'/?relay','Test host',key)
    const config=await (await host.request.get(origin+'/api/config',{maxRedirects:0})).json()
    assert(config.local===false && config.relay===true && !config.guestOnly && config.studio==='GAH')
    stage='authenticating the host and creating a remote room'
    await host.click('#remoteMode')
    await host.fill('#title','Studio check '+(test4K?'4K ':'')+new Date().toISOString())
    const [created]=await Promise.all([
      host.waitForResponse(r=>r.url()===origin+'/api/rooms' && r.request().method()==='POST'),
      host.click('#create')
    ])
    assert(created.status()===201)
    room=await created.json()
    assert(room.mode==='remote' && room.hostToken && room.guestToken)
    stage='checking server capacity is visible only to the host'
    await host.waitForFunction(()=>document.querySelector('#capacity').innerText.includes('available on server'))
    assert((await request('/capacity','GET',room.guestToken)).status()===403)
    stage='joining a guest in a separate browser profile'
    await host.evaluate(()=>{navigator.clipboard.writeText=async link=>{window.testInvite=link}})
    await host.click('#invite')
    const invite=await host.evaluate(()=>window.testInvite)
    assert(invite===origin+'/#'+new URLSearchParams({room:room.id,guest:room.guestToken}))
    const mobile=test4K?{...devices['Pixel 7'],viewport:{width:390,height:844}}:undefined
    const guest=await participant(browser,invite.replace('/#','/?relay#'),'Test guest',undefined,mobile)
    assert(await guest.locator('#capacity').isHidden())
    const both=[host,guest]
    stage='verifying live audio and video over TURN in both directions'
    await Promise.all(both.map(checkRelay))
    // Drop the first guest media request. Completion requires an automatic retry.
    let failedPart,retried=false,blockedHash,retryHash,routeFailed=false
    async function simulateInterruption(route) {
      const path=new URL(route.request().url()).pathname
      if(!failedPart) {
        failedPart=path
        return route.abort('internetdisconnected')
      }
      if(path===failedPart) retried=true
      // Simulate ten confirmed parts followed by a persistent retryable
      // failure on the phone. Only a tap on the real retry button clears it.
      if(test4K&&path.endsWith('/parts/10')) {
        const hash=route.request().headers()['x-sha256']
        if(!await guest.evaluate(()=>!!window.testRetryPressed)) {
          blockedHash??=hash
          return route.fulfill({status:503,json:{error:'Temporary upload interruption.'}})
        }
        retryHash=hash
      }
      return route.continue()
    }
    // Playwright dispatches route callbacks outside run()'s catch. Do not let
    // a page closing mid-request print a raw browser or request error.
    await guest.route('**/api/rooms/*/tracks/*/parts/*',async route=>{
      try { await simulateInterruption(route) }
      catch {
        routeFailed=true
        await route.abort().catch(()=>{})
      }
    })
    stage='recording both participants'
    await host.click('#record')
    await Promise.all(both.map(p=>p.waitForFunction(()=>document.querySelector('#phase').innerText==='Recording')))
    assert.equal((await host.innerText('#record')).trim(),'Finish recording')
    if(test4K) {
      stage='capturing at least eleven guest media chunks'
      await guest.waitForFunction(()=>window.testChunks>=11)
    } else await wait(3500)
    const timeout=test4K?120000:30000
    stage='finishing the recording'
    if(test4K) {
      await Promise.all([
        host.waitForResponse(r=>r.ok()&&r.url().endsWith('/finish'),{timeout}),
        host.click('#record')
      ])
      stage='checking the interrupted phone upload after ten parts'
      if(!blockedHash)await guest.waitForResponse(r=>r.status()===503&&r.url().endsWith('/parts/10'),{timeout})
      await guest.waitForSelector('#retryUpload:visible',{timeout})
      const {tracks}=await (await request('/tracks')).json()
      const partial=tracks.find(t=>t.role==='guest')
      assert(partial&&!partial.complete&&partial.parts===10&&blockedHash)
      assert(tracks.some(t=>t.role==='host'&&t.complete))
      assert.doesNotMatch(await host.innerText('#finishStatus'),/Both recordings verified/)
      stage='retrying the same guest part on the phone'
      await guest.tap('#retryUpload')
    } else await host.click('#record')
    stage='waiting for both uploads'
    await Promise.all(both.map(p=>p.waitForFunction(()=>document.querySelector('#backupTitle').innerText==='Upload complete',
      null,{timeout})))
    await host.waitForFunction(()=>document.querySelector('#finishStatus').innerText.includes('Both recordings verified'))
    assert(!routeFailed&&retried)
    console.log('Guest retried the interrupted upload automatically.')
    if(test4K) {
      assert.equal(retryHash,blockedHash)
      console.log('Mobile guest recovered after ten confirmed parts. The same bytes were retried.')
    }
    stage='checking uploaded tracks'
    const {takes,tracks}=await (await request('/tracks')).json()
    assert(takes.length===1 && tracks.length===2)
    assert.deepEqual(tracks.map(t=>t.role).sort(),['guest','host'])
    assert(tracks.every(t=>t.take===takes[0].id && t.complete && !t.interrupted && t.bytes>0 && t.parts>1))
    assert((await request('/download','POST')).ok())
    for(const track of tracks) {
      stage='downloading the '+track.role+' recording'
      const file=await request('/tracks/'+track.id+'/download','GET','')
      assert(file.ok())
      const bytes=await file.body()
      assert(bytes.length===track.bytes)
      stage='decoding '+track.role+' video and audio'
      decode(bytes)
      if(test4K) console.log(track.role,'3840 × 2160 with audio,',track.bytes,'bytes')
    }
  } finally {
    if(room) {
      try {
        // A failure during recording may leave the take active. Stop only our room.
        if(await host.locator('#record.stop:enabled').count()) await host.click('#record')
        let closed=await request('/close','POST')
        if(closed.status()===409) {await wait(1000);closed=await request('/close','POST')}
        assert(closed.ok() && (await request('','GET',room.guestToken)).status()===410)
      } catch {
        console.error('Could not confirm room closure. Check the latest Studio check session.')
        process.exitCode=1
      }
    }
    await browser.close()
  }
}

// Never print raw errors, responses, browser logs or screenshots containing secrets.
try {
  await run()
  if(!process.exitCode) console.log('TURN verified on both peers. Both recordings uploaded and decoded. Room closed and recordings retained.')
} catch {
  console.error('Hosted studio check failed while '+stage+'.')
  process.exitCode=1
} finally {
  if(fixtures) await rm(fixtures,{recursive:true,force:true})
}
