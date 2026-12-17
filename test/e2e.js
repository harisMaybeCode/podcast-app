import {chromium,devices} from 'playwright-core'
import {spawn,execFileSync} from 'node:child_process'
import {cp,mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {randomInt} from 'node:crypto'
import {fileURLToPath} from 'node:url'

const port=randomInt(16000,22000)
const origin='http://127.0.0.1:'+port
const dir=await mkdtemp(join(tmpdir(),'gah-e2e-'))
const screenshots=process.env.GAH_E2E_ISOLATED==='1'?dir:'/tmp'
const source=fileURLToPath(new URL('../',import.meta.url))
const studio=join(dir,'studio')
const errors=[]
let proc,browser
async function person(mobile=false) {
  const viewport=mobile?{width:390,height:844}:{width:1440,height:960}
  const phone=mobile?{...devices['Pixel 7'],screen:viewport,deviceScaleFactor:2,isMobile:true,hasTouch:true}:{}
  const page=await browser.newPage({...phone,viewport,acceptDownloads:true})
  await page.addInitScript(()=>{
    // Observe the actual encoder state separately from the visible clock.
    const start=MediaRecorder.prototype.start
    MediaRecorder.prototype.start=function(...args) {
      window.testRecorder=this
      return start.apply(this,args)
    }
  })
  page.setDefaultTimeout(14000)
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  page.on('console',e=>{if(e.type()==='error'&&!/Failed to load resource/.test(e.text()))console.error('Chrome',e.text())})
  return page
}
async function phoneLayout(page,phase) {
  const layout=await page.evaluate(()=>({
    width:innerWidth,height:innerHeight,maxWidth:Math.max(document.documentElement.scrollWidth,document.body.scrollWidth),
    touch:navigator.maxTouchPoints>0,mobile:/Android.*Chrome.*Mobile/.test(navigator.userAgent),
    clipped:['welcome','guestName','guestConsent','joinGuest','preview','remote','room','participants','record','pause','leave'].filter(id=>{
      const {left,right}=document.getElementById(id).getBoundingClientRect()
      return left<-.5||right>innerWidth+.5
    })
  }))
  assert.deepEqual(layout,{width:390,height:844,maxWidth:390,touch:true,mobile:true,clipped:[]},phase)
}
async function guestWelcome(page) {
  await page.waitForSelector('#welcome:visible')
  await page.waitForSelector('#guestName:visible')
  await page.waitForSelector('#guestConsent:visible')
  assert.match(await page.innerText('#guestConsent'),/record/i)
  for(const id of ['setup','mode','title','hostPanel','preview','enable','camera','mic','quality']) {
    assert(await page.isHidden('#'+id),'Unexpected guest welcome control: '+id)
  }
  assert.equal(await page.locator('#welcome input[type=checkbox]:visible').count(),0)
  assert.equal(await page.locator('#preview').evaluate(video=>!!video.srcObject),false)
}
async function liveMedia(page,selector) {
  await page.waitForFunction(id=>{
    const video=document.querySelector(id)
    return video.videoWidth>0 && video.videoHeight>0 && !video.paused && video.currentTime>0 &&
      ['audio','video'].every(kind=>video.srcObject?.getTracks().some(t=>
        t.kind===kind && t.readyState==='live' && !t.muted && t.enabled))
  },selector)
}
async function captureState(page,phase) {
  await page.waitForFunction(expected=>document.querySelector('#phase').innerText===expected &&
    window.testRecorder?.state===expected.toLowerCase(),phase)
}
async function recording(page) {await captureState(page,'Recording')}
async function synced(p) {
  await p.waitForFunction(()=>document.querySelector('#backupTitle').innerText==='Upload complete')
}
async function verified(host) {
  await synced(host)
  await host.waitForFunction(()=>document.querySelector('#finishStatus').innerText.includes('Both recordings verified'))
}
async function assertHostOnlyControls(host,guest,take,paused) {
  // Use the real joined guest socket and the actual live take id. A clock
  // response on this ordered socket confirms the server handled both requests.
  const changes=await guest.evaluate(({take,paused})=>new Promise((resolve,reject)=>{
    const socket=window.testSocket
    const at=Date.now()
    const seen=[]
    const timeout=setTimeout(()=>reject(Error('Missing studio clock response.')),4000)
    function receive(event) {
      const msg=JSON.parse(event.data)
      if(['pause','stop'].includes(msg.type)&&msg.take===take) seen.push(msg.type)
      if(msg.type==='clock'&&msg.at===at) {
        clearTimeout(timeout)
        socket.removeEventListener('message',receive)
        resolve(seen)
      }
    }
    socket.addEventListener('message',receive)
    socket.send(JSON.stringify({type:'pause',take,paused:!paused}))
    socket.send(JSON.stringify({type:'stop',take}))
    socket.send(JSON.stringify({type:'clock',at}))
  }),{take,paused})
  assert.deepEqual(changes,[],'The guest changed the entire take through signaling.')
  for(const page of [host,guest]) await captureState(page,paused?'Paused':'Recording')
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
let host,guest
try {
  // Run a disposable copy with its own data root and no native device executable.
  for(const name of ['server.js','host-auth.js','lobby.js','native.js','storage.js','exports.js','render.js','package.json','public','node_modules/ws']) {
    await cp(join(source,name),join(studio,name),{recursive:true})
  }
  const data=join(dir,'data')
  async function boot() {
    const child=proc=spawn(process.execPath,['server.js'],{cwd:studio,env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,
      DISABLE_VOCASTER:'1',PORT:String(port),STUDIO_DATA:data},stdio:['ignore','pipe','inherit']})
    let ready=''
    child.stdout.on('data',msg=>{ready+=msg})
    const timer=setTimeout(()=>child.kill(),90000)
    timer.unref()
    child.once('exit',()=>clearTimeout(timer))
    for(let i=0;i<60&&!ready.includes(origin)&&child.exitCode===null;i++) await sleep(100)
    assert(ready.includes(origin)&&ready.includes(data),'Temporary studio did not start.')
  }
  async function crash() {
    const exited=once(proc,'exit')
    proc.kill('SIGKILL')
    await exited
    await Promise.all([host,guest].map(p=>p.waitForFunction(()=>
      document.querySelector('#instruction').innerText.includes('Connection lost'))))
  }
  await boot()
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']})
  host=await person()
  await host.goto(origin)
  await host.waitForFunction(()=>!document.querySelector('#create').disabled)
  await host.evaluate(()=>document.fonts.ready)
  await sleep(350)
  await host.screenshot({path:join(screenshots,'gah-lobby.png'),fullPage:true})
  const phone=await person(true)
  await phone.goto(origin)
  await phone.evaluate(()=>document.fonts.ready)
  await sleep(350)
  await phoneLayout(phone,'Mobile lobby')
  await phone.screenshot({path:join(screenshots,'gah-mobile.png'),fullPage:true,scale:'css'})
  await phone.close()
  await host.click('#coverButton')
  assert(await host.locator('#cover img').evaluate(image=>image.naturalWidth===1024))
  await host.click('#hideCover')
  await host.selectOption('#quality','720')
  await host.click('#enable')
  await host.waitForSelector('#preview:visible')
  await host.fill('#title','Two voices')
  await host.click('#create')
  await host.waitForFunction(()=>!document.querySelector('#record').disabled)
  await host.click('#record')
  await recording(host)
  await sleep(3400)
  await host.click('#record')
  await synced(host)
  await host.click('#library')
  await host.waitForSelector('#sessions .file button')
  const download=host.waitForEvent('download')
  await host.locator('#sessions .file button').first().click()
  const file=await download
  assert.equal(await file.failure(),null)
  const info=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height','-of','json',await file.path()]))
  console.log('In-person recording download:',JSON.stringify(info.streams))
  assert.equal(info.streams.length,2)
  await host.click('#dismiss')
  await host.click('#leave')
  await host.click('#remoteMode')
  await host.fill('#title','Remote session')
  let created
  host.on('response',async r=>{if(r.url()===origin+'/api/rooms' && r.status()===201)created=await r.json()})
  await host.click('#create')
  await host.waitForSelector('#invite:visible')
  await host.evaluate(()=>navigator.clipboard.writeText=async link=>window.copied=link)
  await host.click('#invite')
  const url=await host.evaluate(()=>window.copied)
  assert(url.startsWith(origin+'/#room='))
  assert(!url.includes(created.hostToken) && url.includes(created.guestToken))
  guest=await person(true)
  await guest.addInitScript(()=>{
    const Socket=WebSocket
    window.WebSocket=class extends Socket {
      constructor(url) {
        super(url)
        window.testSocket=this
      }
    }
  })
  await guest.goto(url)
  await guestWelcome(guest)
  await guest.fill('#guestName','Guest')
  await guest.waitForSelector('#joinGuest:enabled')
  await phoneLayout(guest,'Mobile guest invitation')
  await guest.tap('#joinGuest')
  await guest.waitForSelector('#room:visible')
  await liveMedia(guest,'#preview')
  assert(await guest.isHidden('#welcome'))
  for(const id of ['setup','mode','title','hostPanel','invite','closeRoom']) assert(await guest.isHidden('#'+id))
  for(const id of ['camera','mic','quality']) await guest.waitForSelector('#'+id+':enabled')
  await phoneLayout(guest,'Mobile camera preview')
  await host.waitForFunction(()=>!document.querySelector('#record').disabled)
  await guest.selectOption('#quality','720')
  await guest.waitForFunction(()=>document.querySelector('#preview').videoHeight===720)
  await host.waitForFunction(()=>!document.querySelector('#record').disabled)
  await Promise.all([host,guest].map(p=>liveMedia(p,'#remote')))
  await phoneLayout(guest,'Mobile guest in room')
  console.log('Desktop host and 390 × 844 touch guest received live WebRTC audio and video.')
  await host.click('#record')
  await Promise.all([host,guest].map(recording))
  await sleep(2400)
  await Promise.all([host,guest].map(p=>liveMedia(p,'#remote')))
  await liveMedia(guest,'#preview')
  await phoneLayout(guest,'Mobile guest recording')
  await guest.screenshot({path:join(screenshots,'gah-guest-phone.png'),fullPage:true,scale:'css'})
  await host.screenshot({path:join(screenshots,'gah-recording.png'),fullPage:true})
  // Crash only the disposable signaling/upload process. The two browsers
  // and the data directory survive, just as on a restarted Linux host.
  for(const page of [host,guest]) await page.evaluate(()=>{
    window.beforeRestart=document.querySelector('#remote').srcObject
  })
  await crash()
  await sleep(3600)
  for(const page of [host,guest]) {
    assert.equal(await page.innerText('#phase'),'Recording')
    await liveMedia(page,'#remote')
  }
  console.log('Both browsers kept recording while the server was down.')
  await boot()
  for(const page of [host,guest]) {
    await page.waitForFunction(()=>!document.querySelector('#instruction').innerText.includes('Connection lost'))
    assert.equal(await page.innerText('#phase'),'Recording','A server restart stopped a live take.')
    await page.waitForFunction(()=>document.querySelector('#themStatus').innerText==='Recording')
    await liveMedia(page,'#remote')
    assert(await page.evaluate(()=>document.querySelector('#remote').srcObject===window.beforeRestart),
      'Signaling recovery replaced a working direct call.')
  }
  console.log('Same take and original direct media streams after a server crash and restart.')
  let offline=true
  await guest.route('**/api/rooms/*/tracks/**',r=>offline?r.abort('internetdisconnected'):r.continue())
  await sleep(3400)
  assert.equal(await guest.innerText('#phase'),'Recording')
  const hostSaved=host.waitForResponse(r=>r.ok()&&r.url().endsWith('/finish'))
  await host.click('#record')
  await hostSaved
  await guest.waitForSelector('#retryUpload:visible')
  assert.doesNotMatch(await host.innerText('#finishStatus'),/Both recordings verified/,'Guest upload is still pending.')
  offline=false
  await guest.evaluate(()=>window.dispatchEvent(new Event('online')))
  await Promise.all([synced(guest),verified(host)])
  console.log('Interrupted upload resumed.')
  const base=origin+'/api/rooms/'+created.id
  const get=(token,path='/tracks')=>fetch(base+path,{headers:{Authorization:'Bearer '+token}})
  const snapshot=async()=>{
    const response=await get(created.hostToken)
    assert(response.ok)
    return response.json()
  }
  assert.equal((await get(created.guestToken)).status,403)
  const {tracks}=await snapshot()
  assert.equal(tracks.length,2)
  assert.deepEqual(tracks.map(track=>track.role).sort(),['guest','host'])
  assert(tracks.every(t=>t.complete&&t.bytes>0&&t.parts>2))
  assert.equal((await get(created.guestToken,'/tracks/'+tracks[0].id+'/download')).status,403)
  assert.equal((await fetch(base+'/tracks')).status,403)
  await host.click('#library')
  const downloads=host.locator('#sessions details[open] .file button')
  await downloads.nth(1).waitFor()
  for(const idx of [0,1]) {
    const event=host.waitForEvent('download')
    await downloads.nth(idx).click()
    const dl=await event
    const saved=await dl.path()
    const result=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,width,height','-of','json',saved]))
    assert.deepEqual(result.streams.map(s=>s.codec_type).sort(),['audio','video'])
    const video=result.streams.find(s=>s.codec_type==='video')
    assert.deepEqual([video.width,video.height],[1280,720],'Original fake camera quality should survive the call.')
    const times=execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','packet=pts_time',
      '-of','csv=p=0',saved],{encoding:'utf8'}).trim().split('\n').map(Number)
    assert(times.at(-1)-times[0]>9,'Video did not span the outage.')
    assert(times.every((t,i)=>!i||t-times[i-1]<1),'Missing video during the outage.')
    execFileSync('ffmpeg',['-v','error','-xerror','-i',saved,'-f','null','-'])
  }
  console.log('Both host downloads decode with audio and video. Guest file access denied.')
  await host.click('#dismiss')
  // The host can stop locally while signaling is unavailable. A stop
  // must still reach a guest who rejoins before or after the host.
  await host.click('#record')
  await Promise.all([host,guest].map(recording))
  await sleep(1600)
  await crash()
  await host.click('#record')
  await host.waitForFunction(()=>document.querySelector('#localRec').hidden)
  assert(await host.isDisabled('#leave'),'Leaving must not cancel an undelivered stop.')
  assert(await host.evaluate(id=>!!localStorage.getItem('gah-stop-'+id),created.id))
  assert.equal(await guest.innerText('#phase'),'Recording')
  await boot()
  await guest.waitForFunction(()=>document.querySelector('#localRec').hidden)
  await Promise.all([verified(host),synced(guest)])
  await host.waitForFunction(()=>!document.querySelector('#record').disabled &&
    document.querySelector('#recordText').innerText==='Start recording')
  const afterStop=await snapshot()
  assert.equal(await host.evaluate(id=>localStorage.getItem('gah-stop-'+id),created.id),null)
  assert.equal(afterStop.takes.length,2)
  const stoppedTracks=afterStop.tracks.filter(t=>t.take===afterStop.takes[1].id)
  assert.equal(stoppedTracks.length,2)
  assert(stoppedTracks.every(t=>t.complete && !t.interrupted))
  console.log('An offline host stop reached the guest after restart and both files synced.')
  await host.click('#record')
  await Promise.all([host,guest].map(recording))
  await sleep(1800)
  await guest.evaluate(()=>window.testSocket.close())
  await host.waitForFunction(()=>document.querySelector('#themStatus').innerText==='Waiting')
  assert.equal(await guest.innerText('#phase'),'Recording')
  await host.waitForFunction(()=>document.querySelector('#remote').videoWidth>0 && document.querySelector('#themStatus').innerText==='Recording')
  await guest.waitForFunction(()=>document.querySelector('#remote').videoWidth>0)
  assert.equal(await guest.innerText('#phase'),'Recording')
  console.log('Reconnected signaling and both live streams during the same take.')
  const {takes}=await snapshot()
  assert.equal(takes.length,3)
  const take=takes[2].id
  assert(await guest.isHidden('#record')&&await guest.isHidden('#pause'))
  assert.equal(await guest.locator('#stopMine').count(),0)
  assert.equal((await host.innerText('#record')).trim(),'Finish recording')
  assert.equal((await host.innerText('#pause')).trim(),'Pause recording')
  await assertHostOnlyControls(host,guest,take,false)
  await host.click('#pause')
  await Promise.all([host,guest].map(page=>captureState(page,'Paused')))
  assert.equal((await host.innerText('#pause')).trim(),'Resume recording')
  await assertHostOnlyControls(host,guest,take,true)
  await Promise.all([host,guest].map(page=>liveMedia(page,'#remote')))
  await phoneLayout(guest,'Mobile guest paused')
  await host.click('#pause')
  await Promise.all([host,guest].map(recording))
  assert.equal((await host.innerText('#pause')).trim(),'Pause recording')
  console.log('Only the host could pause, resume or finish. Both encoders paused while the call stayed live.')

  // Leaving must release the guest's devices and preserve the unfinished
  // upload, without stopping the host's encoder or requiring another click.
  await guest.evaluate(()=>{window.guestInputs=document.getElementById('preview').srcObject.getTracks()})
  offline=true
  await sleep(1400)
  await guest.tap('#leave')
  await guestWelcome(guest)
  await phoneLayout(guest,'Mobile guest after leaving')
  assert(await guest.evaluate(()=>window.guestInputs.length===2&&window.guestInputs.every(t=>t.readyState==='ended')),
    'Guest camera or microphone remained active after leaving.')
  assert.equal(await guest.evaluate(()=>window.testRecorder.state),'inactive')
  await host.waitForFunction(()=>document.querySelector('#themStatus').innerText==='Left')
  await recording(host)
  const guestSaved=guest.waitForResponse(r=>r.ok()&&r.url().endsWith('/finish'))
  offline=false
  await guest.evaluate(()=>window.dispatchEvent(new Event('online')))
  await guestSaved
  const during=(await snapshot()).tracks.filter(t=>t.take===take)
  const guestFile=during.find(t=>t.role==='guest')
  const hostFile=during.find(t=>t.role==='host')
  assert(guestFile?.complete&&guestFile.parts>1&&guestFile.bytes>0,'Leaving lost the guest file.')
  assert(hostFile&&hostFile.parts>0&&!hostFile.complete,'The host should still be recording.')
  const nextPart=base+'/tracks/'+hostFile.id+'/parts/'
  await host.waitForResponse(r=>r.ok()&&r.url().startsWith(nextPart)&&Number(r.url().slice(nextPart.length))>=hostFile.parts)
  assert.equal(await host.innerText('#phase'),'Recording')
  await host.click('#record')
  await verified(host)
  const ended=(await snapshot()).tracks.filter(t=>t.take===take)
  assert.equal(ended.length,2)
  assert(ended.some(t=>t.id===hostFile.id&&t.complete&&t.parts>hostFile.parts),'Missing continued host recording.')
  assert.deepEqual(ended.find(t=>t.id===guestFile.id),guestFile,'Host stop changed the finished guest track.')
  console.log('Guest left and the upload resumed from the welcome screen. The host kept recording.')
  host.once('dialog',d=>d.accept())
  await host.click('#closeRoom')
  await host.waitForSelector('#setup:visible')
  assert.equal((await get(created.guestToken,'')).status,410)
  await host.waitForSelector('#hostStorage:visible')
  assert.match(await host.innerText('#hostStorage'),/free of/)
  await host.click('#library')
  await host.waitForSelector('#libraryCapacity:visible')
  const project=host.locator('#sessions details[data-session="'+created.id+'"]')
  if(!await project.evaluate(el=>el.open)) await project.locator(':scope > summary').click()
  const panel=project.locator('.takeExports[data-take="'+take+'"]')
  await panel.locator('summary').click()
  await panel.locator('[data-kind="mix"][data-status="available"] button').click()
  const mp3=panel.locator('[data-kind="mix"][data-status="ready"]')
  const [mix]=await Promise.all([host.waitForEvent('download'),mp3.getByRole('button',{name:/Download/}).click()])
  assert.match(mix.suggestedFilename(),/\.mp3$/)
  assert.equal(await mix.failure(),null)
  host.once('dialog',d=>d.accept())
  await mp3.locator('.clearExport').click()
  await panel.locator('[data-kind="mix"][data-status="available"]').waitFor()
  const remove=project.locator('.deleteProject')
  host.once('dialog',d=>d.dismiss())
  await Promise.all([host.waitForEvent('dialog'),remove.click()])
  assert.equal((await get(created.hostToken,'')).status,200)
  host.once('dialog',d=>d.accept())
  await remove.click()
  await project.waitFor({state:'detached'})
  assert.equal((await get(created.hostToken,'')).status,404)
  await host.waitForFunction(()=>document.querySelectorAll('#sessions [data-session]').length===1)
  assert.equal(await host.locator('#localFiles .file').count(),1)
  assert.equal(await guest.locator('#recover').isVisible(),true)
  console.log('Host saw storage, downloaded a mixed MP3, cleared it and explicitly removed just the test project.')
  assert.deepEqual(errors,[])
  console.log('Room closed and guest link revoked.')
} catch(e) {
  for(const page of [host,guest]) if(page)console.error(await page.locator('body').innerText())
  throw e
} finally {
  await browser?.close()
  if(proc&&proc.exitCode===null && !proc.signalCode) {proc.kill();await once(proc,'exit')}
  await rm(dir,{recursive:true,force:true})
}
