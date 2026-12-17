// Explicit integration test: opens one temporary HTTPS guest link for a disposable room.
// No native devices, persistent library, user profiles or real media are used.
import {chromium,devices} from 'playwright-core'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {randomInt} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'

const port=randomInt(31000,41000)
const origin='http://127.0.0.1:'+port
const dir=await mkdtemp(join(tmpdir(),'gah-phone-link-'))
const proc=spawn(process.execPath,['server.js'],{cwd:new URL('../',import.meta.url),
  env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,DISABLE_VOCASTER:'1',PORT:String(port),STUDIO_DATA:join(dir,'data')},
  stdio:['ignore','pipe','inherit']})
let browser,started='',phase='launch'
proc.stdout.on('data',msg=>{started+=msg})
try {
  for(let i=0;i<60&&!started.includes(origin)&&proc.exitCode===null;i++) await wait(100)
  assert(started.includes(origin)&&started.includes(dir))
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']})
  const host=await browser.newPage({viewport:{width:1440,height:960}})
  await host.goto(origin)
  await host.click('#remoteMode')
  await host.selectOption('#quality','720')
  await host.click('#enable')
  await host.fill('#title','Disposable phone check')
  const creating=host.waitForResponse(r=>r.url()===origin+'/api/rooms'&&r.status()===201)
  await host.click('#create')
  const room=await (await creating).json()
  const path='/api/rooms/'+room.id
  const get=(url,key)=>fetch(url,{headers:{'X-Studio':'1',Authorization:'Bearer '+key},signal:AbortSignal.timeout(16000)})
  assert.equal((await (await get(origin+path+'/phone',room.hostToken)).json()).origin,null)
  phase='starting temporary guest link'
  const starting=host.waitForResponse(r=>r.url()===origin+path+'/phone'&&r.request().method()==='POST',{timeout:45000})
  await host.click('#phoneStart')
  const response=await starting
  assert(response.ok(),'Phone link returned HTTP '+response.status())
  const {origin:pub,qr}=await response.json()
  assert(qr.startsWith('data:image/png;base64,'))
  await host.waitForFunction(()=>document.querySelector('#phoneQR').naturalWidth>0)
  await host.evaluate(()=>navigator.clipboard.writeText=async link=>window.copied=link)
  await host.click('#phoneCopy')
  const url=await host.evaluate(()=>window.copied)
  assert(url===pub+'/#room='+room.id+'&guest='+room.guestToken)
  phase='guest routing'
  const config=await (await fetch(pub+'/api/config',{signal:AbortSignal.timeout(10000)})).json()
  assert.equal(config.guestOnly,true)
  assert.equal((await get(pub+'/api/rooms',room.hostToken)).status,403)
  assert.equal((await get(pub+path,room.hostToken)).status,403)
  assert.equal((await get(pub+path+'/tracks',room.guestToken)).status,403)
  assert.equal((await get(pub+path+'/phone',room.guestToken)).status,403)
  assert.equal((await get(pub+path,room.guestToken)).status,200)
  console.log('Guest link live, host API and library blocked.')
  phase='guest join'
  const guest=await browser.newPage({...devices['Pixel 7'],viewport:{width:390,height:844}})
  guest.setDefaultTimeout(75000)
  const start=Date.now()
  if(process.env.DEBUG_PHONE) {
    const report=(r,msg)=>console.log(Math.round((Date.now()-start)/100)/10,r.request ? r.request().resourceType():r.resourceType(),msg)
    guest.on('requestfailed',r=>report(r,r.failure()?.errorText))
    guest.on('response',r=>report(r,r.status()))
    guest.on('pageerror',e=>console.log(e.name))
  }
  await guest.goto(url,{waitUntil:'commit'})
  await guest.waitForSelector('#welcome:visible')
  await guest.waitForSelector('#guestConsent:visible')
  assert(await guest.isHidden('#setup')&&await guest.isHidden('#preview'))
  await guest.fill('#guestName','Test phone')
  await guest.waitForSelector('#joinGuest:enabled')
  console.log('Guest ready after',Math.round((Date.now()-start)/100)/10,'seconds.')
  await guest.tap('#joinGuest')
  await guest.waitForSelector('#preview:visible')
  phase='live connection'
  const both=fn=>Promise.all([host,guest].map(page=>page.waitForFunction(fn)))
  await both(()=>document.getElementById('remote').videoWidth>0)
  console.log('Two-way guest audio/video call established with simulated devices.')
  phase='recording'
  await host.click('#record')
  await both(()=>document.getElementById('phase').innerText==='Recording')
  await wait(2800)
  await host.click('#record')
  phase='upload'
  await both(()=>document.getElementById('backupTitle').innerText==='Upload complete')
  const {tracks}=await (await get(origin+path+'/tracks',room.hostToken)).json()
  assert.deepEqual(tracks.map(track=>track.role).sort(),['guest','host'])
  assert(tracks.every(track=>track.complete&&track.bytes>0&&track.parts>1))
  phase='stopping'
  host.once('dialog',dialog=>dialog.accept())
  await host.click('#phoneStop')
  await host.waitForSelector('#phoneStart:visible')
  assert.equal((await (await get(origin+path+'/phone',room.hostToken)).json()).origin,null)
  console.log('Both synthetic tracks uploaded. Temporary link stopped.')
} catch(error) {
  console.error('Phone link check failed at '+phase+': '+error.name+' '+error.message.split('\n')[0]
    .replace(/https:\/\/[^\s]+/g,'[private guest URL]'))
  process.exitCode=1
} finally {
  await browser?.close()
  if(proc.exitCode===null && !proc.signalCode) {
    const ended=once(proc,'exit')
    proc.kill()
    await ended
  }
  await rm(dir,{recursive:true,force:true})
}
