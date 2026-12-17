// Hosted sign-in and admission with two fresh Chrome profiles on loopback.
// Run with node test/welcome.js. Only the disposable TLS key is trusted.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createHash,randomBytes,randomInt,X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {connect} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:tls'
import {chromium,devices} from 'playwright-core'
import {hashHostPassword} from '../host-auth.js'

const dir=await mkdtemp(join(tmpdir(),'gah-welcome-'))
const address='127.0.0.1'
const port=randomInt(42000,51000)
const errors=[]
let proxy,proc,browser

try {
  // Terminate TLS without rewriting Host, Origin or the WebSocket handshake.
  const keyFile=join(dir,'key.pem')
  const cert=execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN='+address,'-keyout',keyFile],{stdio:['ignore','pipe','pipe']})
  const spki=new X509Certificate(cert).publicKey.export({format:'der',type:'spki'})
  const pin=createHash('sha256').update(spki).digest('base64')
  proxy=createServer({key:await readFile(keyFile),cert},client=>{
    const app=connect(port,address)
    for(const [a,b] of [[client,app],[app,client]]) {
      a.on('error',()=>a.destroy())
      a.on('close',()=>b.destroy())
      a.pipe(b)
    }
  })
  proxy.listen(0,address)
  await once(proxy,'listening')
  const origin='https://'+address+':'+proxy.address().port
  const password=randomBytes(24).toString('hex')
  const data=join(dir,'data')
  proc=spawn(process.execPath,['server.js'],{cwd:new URL('../',import.meta.url),stdio:['ignore','pipe','inherit'],
    env:{HOME:dir,TMPDIR:dir,STUDIO_DATA:data,BIND_ADDRESS:address,PORT:String(port),
      DISABLE_VOCASTER:'1',PUBLIC_ORIGIN:origin,STUN_URL:'stun:127.0.0.1:9',
      STUDIO_KEY:randomBytes(32).toString('hex'),STUDIO_PASSWORD_HASH:await hashHostPassword(password)}})
  const [ready]=await once(proc.stdout,'data',{signal:AbortSignal.timeout(10000)})
  assert(ready.toString().includes(origin)&&ready.toString().includes(data))
  browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--ignore-certificate-errors-spki-list='+pin,'--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required'
  ]})
  const host=await browser.newPage()
  const guest=await browser.newPage({...devices['Pixel 7'],viewport:{width:390,height:844}})
  const pages=[host,guest]
  async function checkWelcome(page) {
    await page.waitForSelector('#joinGuest:enabled')
    assert(await page.isVisible('#guestName')&&await page.isVisible('#guestConsent'))
    for(const id of ['studio','setup','mode','title','hostName','password','preview','library']) {
      assert(await page.isHidden('#'+id),'Unexpected initial control: '+id)
    }
  }
  for(const page of pages) {
    page.setDefaultTimeout(15000)
    page.on('pageerror',error=>errors.push(error.message))
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin
      ?route.continue():route.abort())
    await page.goto(origin)
    await checkWelcome(page)
  }
  await host.click('#showHost')
  await host.fill('#hostName','Test host')
  await host.fill('#password','incorrect')
  await host.click('#signIn')
  await host.waitForSelector('#entryError:visible')
  assert.match(await host.innerText('#entryError'),/incorrect/i)
  assert.equal(await host.inputValue('#password'),'')
  assert(await host.isHidden('#studio'))
  await host.fill('#password',password)
  await host.click('#signIn')
  await host.waitForSelector('#setup:visible')
  assert(await host.isHidden('#welcome')&&await host.isHidden('#name'))
  assert.equal(await host.inputValue('#password'),'')
  await host.selectOption('#quality','720')
  console.log('The guest welcome hid host controls. Only the correct password opened setup.')

  async function request(name) {
    await guest.fill('#guestName',name)
    await guest.tap('#joinGuest')
    await guest.waitForSelector('#waitPanel:visible')
    assert(await guest.isHidden('#studio'))
    assert(await guest.locator('#preview').evaluate(video=>!video.srcObject))
    await host.locator('#requests').getByText(name,{exact:true}).waitFor()
    assert(await host.isVisible('#setup')&&await host.isHidden('#room'))
  }
  await request('Cancelled guest')
  await guest.tap('#cancelWait')
  await checkWelcome(guest)
  await host.waitForSelector('#waitingGuests',{state:'hidden'})
  await request('Declined guest')
  await host.getByRole('button',{name:'Decline',exact:true}).click()
  await guest.waitForSelector('#entryError:visible')
  assert.match(await guest.innerText('#entryError'),/declined/i)
  console.log('Cancellation and decline both returned the guest to the welcome screen.')

  await request('Test guest')
  await host.getByRole('button',{name:'Let in',exact:true}).click()
  await host.waitForSelector('#record:enabled')
  for(const page of pages) {
    await page.waitForSelector('#room:visible')
    await page.waitForFunction(()=>document.querySelector('#remote').videoWidth>0)
    assert.equal(await page.innerText('#them'),page===host?'Test guest':'Test host')
    assert.equal(await page.innerText('#me'),(page===host?'Test host':'Test guest')+' (you)')
  }
  for(const id of ['editTitle','record','invite','closeRoom','signOut','setup']) assert(await guest.isHidden('#'+id))
  await host.click('#editTitle')
  const title='Renamed test session'
  await host.fill('#roomName',title)
  await host.getByRole('button',{name:'Save title'}).click()
  for(const page of pages) await page.waitForFunction(value=>document.querySelector('#heading').textContent===value,title)
  console.log('Let in created the room from setup. Both seats saw live video and the renamed title.')

  host.once('dialog',dialog=>dialog.accept())
  await host.click('#closeRoom')
  await host.waitForSelector('#setup:visible')
  await guest.waitForSelector('#welcome:visible')
  await host.click('#signOut')
  await checkWelcome(host)
  assert.equal(await host.inputValue('#title'),'')
  assert.deepEqual(errors,[])
  console.log('Closing the room returned the guest to the welcome screen. The host signed out.')
} finally {
  await browser?.close()
  proxy?.close()
  if(proc&&proc.exitCode===null&&!proc.signalCode) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  await rm(dir,{recursive:true,force:true})
}
