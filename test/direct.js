// Local-only WebRTC transfer. Two isolated Chrome contexts, fake media, and a
// disposable copy without the native helper or tunnel launcher. No external URL.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createHash,randomInt} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {chromium,devices} from 'playwright-core'

const port=randomInt(42000,46000)
const origin='http://127.0.0.1:'+port
const source=fileURLToPath(new URL('../',import.meta.url))
const temp=await mkdtemp(join(tmpdir(),'gah-direct-'))
const studio=join(temp,'studio')
const errors=[],guestWrites=[],relayed=[]
let proc,browser

try {
  for(const name of ['server.js','host-auth.js','lobby.js','native.js','storage.js','exports.js','render.js','package.json','public','node_modules/ws']) {
    await cp(join(source,name),join(studio,name),{recursive:true})
  }
  const data=join(temp,'data')
  proc=spawn(process.execPath,['server.js'],{cwd:studio,stdio:['ignore','pipe','inherit'],
    env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,PORT:String(port),STUDIO_DATA:data,DISABLE_VOCASTER:'1'}})
  let started=''
  proc.stdout.on('data',msg=>{started+=msg})
  for(let n=0;n<80&&!started.includes(origin)&&proc.exitCode===null;n++) await wait(100)
  assert(started.includes(origin)&&started.includes(data),'The temporary studio did not start.')
  browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required'
  ]})
  const host=await browser.newPage({viewport:{width:1440,height:960}})
  const guest=await browser.newPage({...devices['Pixel 7'],viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  for(const page of [host,guest]) {
    page.setDefaultTimeout(25000)
    page.on('pageerror',error=>errors.push(error.message))
  }
  const both=fn=>Promise.all([host,guest].map(page=>page.waitForFunction(fn)))

  await host.goto(origin)
  await host.waitForFunction(()=>!document.querySelector('#create').disabled)
  await host.click('#remoteMode')
  await host.selectOption('#quality','720')
  await host.fill('#title','Disposable direct transfer')
  const created=host.waitForResponse(r=>r.url()===origin+'/api/rooms'&&r.status()===201)
  await host.click('#create')
  const room=await (await created).json()
  const base=origin+'/api/rooms/'+room.id
  await host.evaluate(()=>{navigator.clipboard.writeText=async link=>{window.copied=link}})
  await host.locator('#invite').evaluate(button=>{
    const details=button.closest('details')
    if(details) details.open=true
  })
  await host.click('#invite')
  const invitation=await host.evaluate(()=>window.copied)
  assert(invitation===origin+'/#'+new URLSearchParams({room:room.id,guest:room.guestToken}),'Expected a Mac-only guest link.')

  // Drop only the first guest part on the host's local HTTP hop. The guest
  // must wait for durable confirmation and retry that exact part over WebRTC.
  await host.route(base+'/tracks/*/parts/*',async route=>{
    const req=route.request()
    if(req.method()==='PUT'&&await req.headerValue('authorization')==='Bearer '+room.guestToken) {
      relayed.push({url:req.url(),hash:req.headers()['x-sha256']})
      if(relayed.length===1) return route.fulfill({status:503,json:{error:'Synthetic temporary write failure'}})
    }
    await route.continue()
  })
  // Only config is mocked on the guest. Observe actual requests rather than
  // blocking direct HTTP uploads, so even an attempted fallback fails the test.
  await guest.route(origin+'/api/config',route=>route.request().method()==='GET'
    ? route.fulfill({json:{guestOnly:true,local:false,relay:false,studio:'GAH'}}) : route.continue())
  guest.on('request',req=>{
    if(['PUT','POST','PATCH'].includes(req.method())) guestWrites.push([req.method(),new URL(req.url()).pathname])
  })
  await guest.addInitScript(()=>{
    window.sentBytes=0
    const send=RTCDataChannel.prototype.send
    RTCDataChannel.prototype.send=function(data) {
      const result=send.call(this,data)
      window.sentBytes+=typeof data==='string'?new TextEncoder().encode(data).length:data.byteLength??data.size
      return result
    }
    // Hash the original encoder output independently of storage and transport.
    window.original=[]
    const start=MediaRecorder.prototype.start
    MediaRecorder.prototype.start=function(...args) {
      this.addEventListener('dataavailable',event=>window.original.push(event.data))
      return start.apply(this,args)
    }
  })
  await guest.goto(invitation)
  await guest.waitForSelector('#welcome:visible')
  await guest.waitForSelector('#guestConsent:visible')
  assert(await guest.isHidden('#setup')&&await guest.isHidden('#preview'))
  await guest.fill('#guestName','Test phone')
  await guest.tap('#joinGuest:enabled')
  await guest.waitForSelector('#preview:visible')
  await host.waitForFunction(()=>!document.querySelector('#record').disabled)
  await guest.selectOption('#quality','720')
  await guest.waitForFunction(()=>document.querySelector('#preview').videoHeight===720)
  await host.waitForFunction(()=>!document.querySelector('#record').disabled)
  await both(()=>document.querySelector('#remote').videoWidth>0)
  await host.click('#record')
  await both(()=>document.querySelector('#phase').innerText==='Recording')
  assert(await guest.isHidden('#record')&&await guest.isHidden('#pause'))
  assert.equal((await host.innerText('#record')).trim(),'Finish recording')
  await wait(3900)
  await host.click('#record')
  await both(()=>document.querySelector('#backupTitle').innerText==='Upload complete')
  await host.waitForFunction(()=>document.querySelector('#finishStatus').innerText.includes('Both recordings verified'))
  assert.deepEqual(guestWrites,[],'The guest attempted an HTTP upload.')
  assert(relayed.length>1&&relayed[0].hash,'No relayed guest PUT observed.')
  assert.deepEqual(relayed[1],relayed[0],'The failed guest part was skipped or changed.')
  const original=await guest.evaluate(async()=>{
    const file=new Blob(window.original)
    const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
    return {bytes:file.size,hash:[...new Uint8Array(hash)],sent:window.sentBytes}
  })
  assert(original.bytes>0&&original.sent>=original.bytes,'Expected the guest recording on the data channel.')
  console.log('Guest sent the recording over WebRTC without HTTP writes. Host retried the same failed part.')

  const headers={Authorization:'Bearer '+room.hostToken}
  const response=await host.request.get(base+'/tracks',{headers})
  assert(response.ok())
  const {tracks}=await response.json()
  assert.deepEqual(tracks.map(track=>track.role).sort(),['guest','host'])
  assert((await host.request.post(base+'/download',{headers})).ok())
  for(const track of tracks) {
    assert(track.complete&&!track.interrupted&&track.parts>=2&&track.bytes>0)
    const download=await host.request.get(base+'/tracks/'+track.id+'/download')
    assert(download.ok())
    assert.equal(download.headers()['content-type'],'video/webm')
    const body=await download.body()
    assert.equal(body.length,track.bytes)
    if(track.role==='guest') {
      assert.equal(body.length,original.bytes)
      assert.deepEqual([...createHash('sha256').update(body).digest()],original.hash,'Guest WebM changed in transit.')
    }
    const filename=join(temp,track.role+'.webm')
    await writeFile(filename,body)
    const {streams}=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',filename]))
    assert.deepEqual(streams.map(s=>s.codec_type).sort(),['audio','video'])
    const video=streams.find(s=>s.codec_type==='video')
    assert.deepEqual([video.width,video.height],[1280,720])
    execFileSync('ffmpeg',['-v','error','-xerror','-i',filename,'-f','null','-'])
  }
  assert.deepEqual(guestWrites,[])
  assert.deepEqual(errors,[])
  console.log('Both WebM downloads decode at 720p with audio. Guest SHA-256 matches the original MediaRecorder bytes.')
} finally {
  await browser?.close()
  if(proc&&proc.exitCode===null&&!proc.signalCode) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  await rm(temp,{recursive:true,force:true})
}
