// End-to-end Mac test. Only a temporary studio copy, the SYNTHETIC Swift
// driver, a fresh Chrome profile and fake media devices participate.
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

assert.equal(process.platform,'darwin','This test requires the Mac Swift toolchain.')
const source=fileURLToPath(new URL('../',import.meta.url))
const temp=await mkdtemp(join(tmpdir(),'gah-synthetic-mutes-'))
const studio=join(temp,'studio')
const originPort=String(randomInt(24000,32000))
const origin='http://127.0.0.1:'+originPort
const errors=[]
let proc,browser,page

async function setup() {
  const swift=['Capture.swift','WAV.swift','Tests/Synthetic.swift','main.swift']
  // Deliberately exclude mac/bin, recordings, credentials and any local state.
  for(const name of ['server.js','host-auth.js','lobby.js','storage.js','exports.js','render.js','native.js','package.json','public','node_modules/ws',
      ...swift.map(f=>'mac/'+f)]) {
    await cp(join(source,name),join(studio,name),{recursive:true})
  }
  const main=await readFile(join(studio,'mac/main.swift'),'utf8')
  assert.match(main,/#if SYNTHETIC\s+let source = Synthetic\(ring\)/,'Missing synthetic capture branch')
  assert.match(main.slice(0,main.indexOf('Vocaster.devices()')),/#if SYNTHETIC/,'Synthetic --list required')
  const bin=join(studio,'mac/bin/vocaster')
  await mkdir(join(studio,'mac/bin'))
  const arch=execFileSync('uname',['-m'],{encoding:'utf8'}).trim()
  execFileSync('xcrun',['swiftc','-O','-target',arch+'-apple-macosx15.0','-D','SYNTHETIC',
    ...swift,'-o',bin],{cwd:join(studio,'mac')})
  const env={PATH:process.env.PATH,HOME:temp,TMPDIR:temp,PORT:originPort,
    STUDIO_DATA:join(temp,'data'),TEST_LAYOUT:'realtime'}
  assert.equal(JSON.parse(execFileSync(bin,['--list'],{env})).available,true)
  const decoy=join(temp,'fake-mic.wav')
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=1300:sample_rate=48000:duration=2',
    '-ac','2','-c:a','pcm_s16le',decoy])
  proc=spawn(process.execPath,['server.js'],{cwd:studio,env,stdio:['ignore','pipe','inherit']})
  let ready=''
  proc.stdout.on('data',data=>{ready+=data})
  for(let i=0;i<100&&!ready.includes(origin)&&proc.exitCode===null;i++) await wait(50)
  assert(ready.includes(origin)&&ready.includes(env.STUDIO_DATA),'Temporary server did not start.')
  browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture='+decoy,'--autoplay-policy=no-user-gesture-required',
  ]})
  page=await browser.newPage({viewport:{width:1440,height:1040}})
  page.setDefaultTimeout(12000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',e=>{if(e.type()==='error')console.error('Chrome:',e.text())})
  await page.goto(origin)
  await page.click('#inpersonMode')
  await page.selectOption('#quality','720')
  await page.fill('#name','Synthetic host')
  await page.fill('#title','Two test signals')
  const [created]=await Promise.all([
    page.waitForResponse(r=>r.url()===origin+'/api/rooms'&&r.status()===201),
    page.click('#create'),
  ])
  const room=await created.json()
  assert.equal(room.mode,'inperson')
  await page.waitForFunction(()=>document.querySelector('#isolated').checked)
  for(const id of ['#muteHost','#muteGuest']) await page.waitForSelector(id+':visible')
  return room
}

async function take() {
  const phases=[]
  let pausedMs=0
  async function segment(host,guest,button) {
    if(button) await page.click('#mute'+button)
    await page.waitForFunction(([h,g])=>['Host','Guest'].every((name,i)=>
      document.getElementById('mute'+name).getAttribute('aria-pressed')===String([h,g][i])),[host,guest])
    const start=Date.now()
    await wait(host&&guest?1600:1250)
    assert.equal(await page.innerText('#phase'),'Recording')
    phases.push({host,guest,center:(start+Date.now())/2-pausedMs})
    if(phases.length===2 && process.env.MUTE_SCREENSHOT) {
      await page.screenshot({path:process.env.MUTE_SCREENSHOT,fullPage:true})
    }
  }
  await page.click('#record')
  await page.waitForFunction(()=>document.querySelector('#phase').innerText==='Recording')
  await segment(false,false)
  await segment(true,false,'Host')
  const pauseStart=Date.now()
  await page.click('#pause')
  await page.waitForFunction(()=>document.querySelector('#phase').innerText==='Paused')
  const frozen=await page.innerText('#elapsed')
  await wait(1650)
  assert.equal(await page.innerText('#elapsed'),frozen)
  await page.click('#pause')
  await page.waitForFunction(()=>document.querySelector('#phase').innerText==='Recording')
  pausedMs=Date.now()-pauseStart
  await segment(false,false,'Host')
  await segment(false,true,'Guest')
  await segment(true,true,'Host')
  await segment(true,false,'Guest')
  await segment(false,false,'Host')
  await page.click('#pause')
  await page.waitForFunction(()=>document.querySelector('#phase').innerText==='Paused')
  await wait(900)
  await page.click('#record')
  await page.waitForFunction(()=>document.querySelector('#finishStatus').innerText==='Recording verified')
  await page.waitForFunction(()=>document.querySelector('#backupTitle').innerText==='Upload complete')
  return phases
}

async function downloads(room) {
  const base=origin+'/api/rooms/'+room.id
  const headers={Authorization:'Bearer '+room.hostToken}
  let info
  for(let i=0;i<100;i++) {
    const res=await page.request.get(base+'/tracks',{headers})
    assert.equal(res.status(),200)
    info=await res.json()
    if(info.wav.length===2&&info.tracks[0]?.complete) break
    await wait(100)
  }
  assert.equal(info.takes.length,1)
  assert.equal(info.wav.length,2)
  assert.equal(info.tracks.length,1)
  const [take]=info.takes,[track]=info.tracks
  assert(take.isolated&&track.complete&&!track.interrupted)
  assert.equal(take.id,track.take)
  assert((await page.request.post(base+'/download',{headers})).ok())
  const files={}
  for(const id of ['host','guest','mix']) {
    const mixed=id==='mix'
    const path=mixed?'/tracks/'+track.id+'/download':'/wav/'+take.id+'/'+id
    const response=await page.request.get(base+path)
    assert.equal(response.status(),200)
    const file=join(temp,id+(mixed?'.webm':'.wav'))
    await writeFile(file,await response.body())
    const {streams}=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries',
      'stream=codec_type,codec_name,bits_per_sample,channels,sample_rate','-of','json',file]))
    if(mixed) {
      assert.deepEqual(streams.map(s=>s.codec_type).sort(),['audio','video'])
      assert.equal(streams.find(s=>s.codec_type==='audio').codec_name,'opus')
    } else {
      const [audio]=streams
      assert.equal(audio.codec_name,'pcm_s24le')
      assert.equal(audio.channels,1)
      assert.equal(Number(audio.sample_rate),48000)
    }
    const decoded=execFileSync('ffmpeg',['-v','error','-xerror','-i',file,'-map','0:a:0',
      '-ac','1','-ar','48000','-f','f32le','pipe:1'],{maxBuffer:32*1024*1024})
    files[id]=new Float32Array(decoded.buffer,decoded.byteOffset,decoded.length/4)
  }
  assert.equal(files.host.length,files.guest.length,'Mute must preserve microphone sync')
  console.log('Both 24-bit WAVs:',files.host.length,'samples each. WebM:',files.mix.length,'decoded samples.')
  return {...files,wavStart:take.wavStart,videoStart:track.startedAt}
}

// Read inside each steady section, leaving time on either side for the
// native callback, worklet buffer and Opus encoder. Measure the 400/800 Hz
// source tones and check that the browser's unrelated 1300 Hz mic never leaks.
function measure(samples,ms) {
  const mid=Math.round(ms*48)
  const n=14400
  assert(mid>=n/2&&mid+n/2<=samples.length,'Audio window outside recording')
  const window=samples.subarray(mid-n/2,mid+n/2)
  const tone=hz=>{
    let x=0,y=0
    for(let i=0;i<n;i++) {
      const angle=2*Math.PI*hz*i/48000
      x+=window[i]*Math.cos(angle)
      y+=window[i]*Math.sin(angle)
    }
    return 2*Math.hypot(x,y)/n
  }
  const rms=Math.sqrt(window.reduce((sum,v)=>sum+v*v,0)/n)
  return {rms,host:tone(400),guest:tone(800),decoy:tone(1300)}
}

function verify(files,phases) {
  for(const p of phases) {
    const h=measure(files.host,p.center-files.wavStart)
    const g=measure(files.guest,p.center-files.wavStart)
    const m=measure(files.mix,p.center-files.videoStart)
    const state=p.host||p.guest?'Muted '+[p.host&&'host',p.guest&&'guest'].filter(Boolean).join('+'):'Both live'
    const values=[h.rms,g.rms,m.rms,m.host,m.guest,m.decoy].map(n=>n.toFixed(5))
    console.log(state,'WAV RMS host/guest, WebM RMS + 400/800/1300 Hz amplitudes:',...values)
    assert(p.host?h.rms===0:h.host>0.4,'Host WAV '+state)
    assert(p.guest?g.rms===0:g.guest>0.2,'Guest WAV '+state)
    assert(h.guest<0.0001&&g.host<0.0001,'Isolated WAV tracks leaked into each other')
    assert(m.decoy<0.003,'Browser mic leaked into isolated mix')
    assert(p.host?m.host<0.006:m.host>0.02,'Host in WebM '+state)
    assert(p.guest?m.guest<0.006:m.guest>0.02,'Guest in WebM '+state)
    if(p.host&&p.guest) assert(m.rms<0.001,'Both muted, WebM should be silent')
  }
}

try {
  const room=await setup()
  const phases=await take()
  verify(await downloads(room),phases)
  assert.deepEqual(errors,[])
  console.log('Independent microphone mutes, both-muted silence and restoration verified.')
} catch(error) {
  if(page) console.error(await page.locator('body').innerText().catch(()=>'Page unavailable.'))
  throw error
} finally {
  await browser?.close()
  if(proc&&proc.exitCode===null&&!proc.signalCode) {
    const closed=once(proc,'exit')
    proc.kill()
    await closed
  }
  await rm(temp,{recursive:true,force:true})
}
