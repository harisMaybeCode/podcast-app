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
import {greetings,quips} from '../public/welcome.js'

const dir=await mkdtemp(join(tmpdir(),'gah-welcome-'))
const address='127.0.0.1'
const port=randomInt(42000,51000)
const errors=[]
let proxy,proc,browser

async function checkIntro(page) {
  const command=await page.locator('#buildText').textContent()
  await page.reload()
  await page.waitForSelector('#guestName:visible')
  const frames=await page.evaluate(async greetings=>{
    const text=document.querySelector('#buildText')
    const chart=document.querySelector('#growthChart')
    const line=document.querySelector('#growthLine')
    const greeting=document.querySelector('#greeting')
    const input=document.querySelector('#guestName')
    const samples=[]
    const start=performance.now()
    let erased=false
    while(performance.now()-start<14000) {
      const title=greeting.textContent
      const visible=chart.getBoundingClientRect().width>0
      const progress=!visible?0:parseFloat(line.getAttribute('stroke-dasharray')||line.getTotalLength())/line.getTotalLength()
      if(!title&&samples.at(-1)?.title) erased=true
      samples.push({command:text.textContent,progress,title,top:input.getBoundingClientRect().top,disabled:input.disabled})
      if(erased&&greetings.includes(title)) break
      await new Promise(resolve=>requestAnimationFrame(resolve))
    }
    return samples
  },greetings)
  const first=await page.getAttribute('#greeting','data-first')
  assert(frames.some(f=>f.command.length&&f.command.length<command.length))
  assert(frames.some(f=>f.progress>0&&f.progress<1))
  assert(frames.some(f=>f.title===first))
  assert(frames.every(f=>!f.disabled && Math.abs(f.top-frames[0].top)<1),'The name field shifted or became disabled')
  assert(frames.every(f=>f.progress===0||f.command===command),'The graph started before typing completed')
  assert(frames.every(f=>!f.title||f.progress>=.999),'The greeting started before the graph finished')
  assert(greetings.includes(frames.at(-1).title))
  if(greetings.length>1) assert.notEqual(frames.at(-1).title,first)
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.reload()
  await page.waitForSelector('#guestName:visible')
  assert.equal(await page.textContent('#buildText'),command)
  assert.equal(await page.textContent('#greeting'),await page.getAttribute('#greeting','data-first'))
  assert(await page.isVisible('#growthChart'))
  await page.emulateMedia({reducedMotion:'no-preference'})
  console.log('Command, chart and shuffled greetings played in order. Reduced motion skipped the intro.')
}

async function waitingAnimation(page,reduced) {
  await page.waitForSelector('#waitingLine:visible')
  const {color,accent,underHeading,frames}=await page.evaluate(async ({reduced,quips})=>{
    await document.fonts.ready
    const text=document.querySelector('#waitingQuip')
    const line=document.querySelector('#waitingLine')
    const heading=document.querySelector('#waitPanel h1')
    const cancel=document.querySelector('#cancelWait')
    const swatch=document.createElement('span')
    swatch.hidden=true
    swatch.style.color='var(--accent)'
    line.append(swatch)
    const accent=getComputedStyle(swatch).color
    swatch.remove()
    const frames=[]
    const start=performance.now()
    const limit=reduced?3200:8000+Math.max(...quips.map(q=>q.length))*150
    let erased=false
    // Measure rendered text and layout in Chrome over a real animation cycle.
    // A reduced-motion guest should see one full line even after the usual pause.
    while(true) {
      const elapsed=performance.now()-start
      const value=text.textContent
      if(!value && frames.at(-1)?.value) erased=true
      if(value!==frames.at(-1)?.value) frames.push({
        value,elapsed,height:line.getBoundingClientRect().height,
        top:cancel.getBoundingClientRect().top,overflow:document.documentElement.scrollWidth>innerWidth
      })
      if(elapsed>limit || (!reduced && erased && quips.includes(value) && elapsed-frames.at(-1).elapsed>250)) break
      await new Promise(resolve=>setTimeout(resolve,20))
    }
    return {frames,color:getComputedStyle(text).color,accent,
      underHeading:line.getBoundingClientRect().top>=heading.getBoundingClientRect().bottom}
  },{reduced,quips})
  assert(underHeading)
  assert.equal(color,accent)
  assert(frames.every(f=>!f.overflow && Math.abs(f.top-frames[0].top)<1 && f.height===frames[0].height),
    'Waiting text moved the controls or overflowed the phone screen')
  assert(quips.includes(frames.at(-1).value),'Expected a complete waiting line')
  if(reduced) return assert.equal(frames.length,1,'Reduced motion should show one static quip')
  const pause=frames.findIndex((f,i)=>frames[i+1]?.value.length<f.value.length)
  const erased=frames.findIndex((f,i)=>i>pause && !f.value)
  assert(pause>=1 && erased>pause+1 && erased<frames.length-2,'Missing typing or erasing steps')
  assert(quips.includes(frames[pause].value),'The first line was not fully typed')
  assert(frames[pause+1].elapsed-frames[pause].elapsed>=2000,'The guest could not read the full line')
  for(let i=1;i<frames.length;i++) {
    const a=frames[i-1].value,b=frames[i].value
    assert(i<=pause || i>erased?b.startsWith(a):a.startsWith(b),'Characters did not type or erase in order')
  }
  if(quips.length>1) assert.notEqual(frames.at(-1).value,frames[pause].value,'Two consecutive quips were identical')
}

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
  const joins=new Map(pages.map(page=>[page,[]]))
  const polls=[]
  let logins=0,requests=0,creations=0,guestStorage=0
  async function checkWelcome(page) {
    await page.waitForSelector('#joinGuest:enabled')
    // The visible greeting rotates, but the first choice belongs to this visit.
    const first=await page.locator('#greeting[data-first]').getAttribute('data-first')
    assert(greetings.includes(first),'Unexpected first guest greeting')
    assert(await page.isVisible('#guestName')&&await page.isVisible('#guestConsent'))
    for(const id of ['studio','setup','mode','title','hostName','password','preview','library','hostStorage','room','waitPanel']) {
      assert(await page.isHidden('#'+id),'Unexpected initial control: '+id)
    }
    return first
  }
  async function checkSetup() {
    await host.waitForSelector('#setup:visible')
    await host.waitForSelector('#hostStorage:visible')
    assert.match(await host.innerText('#hostStorage'),/\d+(?:\.\d+)? (?:MB|GB) free of .* on the server\./)
    assert(await host.isHidden('#welcome')&&await host.isHidden('#room')&&await host.isHidden('#name'))
    assert.equal(await host.inputValue('#password'),'')
  }
  async function liveRoom(title) {
    await host.waitForSelector('#record:enabled')
    for(const page of pages) {
      await page.waitForSelector('#room:visible')
      await page.waitForFunction(()=>['preview','remote'].every(id=>{
        const video=document.getElementById(id)
        return video.videoWidth>0 && video.currentTime>0 && !video.paused &&
          ['audio','video'].every(kind=>video.srcObject?.getTracks().some(track=>
            track.kind===kind && track.readyState==='live' && track.enabled && !track.muted))
      }))
      assert.equal(await page.innerText('#them'),page===host?'Test guest':'Test host')
      assert.equal(await page.innerText('#me'),(page===host?'Test host':'Test guest')+' (you)')
      if(title) assert.equal(await page.innerText('#heading'),title)
    }
    for(const id of ['editTitle','record','invite','closeRoom','signOut','setup','hostStorage','capacity']) {
      assert(await guest.isHidden('#'+id),'Unexpected guest control: '+id)
    }
  }
  for(const page of pages) {
    page.setDefaultTimeout(15000)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('request',req=>{
      const path=new URL(req.url()).pathname
      if(page===guest && path==='/api/storage') guestStorage++
      if(req.method()!=='POST') return
      if(path==='/api/login') logins++
      if(path==='/api/lobby/request') requests++
      if(path==='/api/rooms') creations++
      if(path==='/api/lobby/poll') polls.push(createHash('sha256').update(req.postDataJSON().ticket).digest('hex'))
    })
    page.on('websocket',socket=>socket.on('framesent',({payload})=>{
      if(typeof payload!=='string') return
      const frame=JSON.parse(payload)
      if(frame.type==='join') joins.get(page).push(frame.room)
    }))
    await page.addInitScript(()=>{
      window.mediaRequests=0
      const media=navigator.mediaDevices
      const open=media.getUserMedia.bind(media)
      media.getUserMedia=(...args)=>{window.mediaRequests++;return open(...args)}
    })
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin
      ?route.continue():route.abort())
    await page.goto(origin)
    await checkWelcome(page)
  }
  if(await guest.locator('.welcomeArt[data-terminal]').count()) {
    await guest.waitForFunction(()=>document.querySelector('#greeting').textContent.length>0)
    await checkIntro(guest)
  }
  const greeting=await host.getAttribute('#greeting','data-first')
  await host.click('#showHost')
  await host.click('#showGuest')
  assert.equal(await checkWelcome(host),greeting,'Switching roles changed the first greeting')
  await host.reload()
  const nextGreeting=await checkWelcome(host)
  if(greetings.length>1) assert.notEqual(nextGreeting,greeting,'Reload repeated the first greeting')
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
  await checkSetup()
  await host.reload()
  await checkSetup()
  assert.equal(logins,2,'Restoring a signed-in tab should not resubmit a password')
  assert.equal(await host.evaluate(()=>window.mediaRequests),0)
  await host.selectOption('#quality','720')
  console.log('Host sign-in and the storage readout survived refresh without another login.')

  async function request(name) {
    await guest.fill('#guestName',name)
    await guest.tap('#joinGuest')
    await guest.waitForSelector('#waitPanel:visible')
    assert(await guest.isHidden('#studio')&&await guest.isHidden('#hostStorage'))
    assert(await guest.locator('#preview').evaluate(video=>!video.srcObject))
    await host.locator('#requests').getByText(name,{exact:true}).waitFor()
    assert(await host.isVisible('#setup')&&await host.isHidden('#room'))
  }
  await Promise.all([request('Cancelled guest'),waitingAnimation(guest,false)])
  await guest.tap('#cancelWait')
  await checkWelcome(guest)
  await host.waitForSelector('#waitingGuests',{state:'hidden'})
  await guest.emulateMedia({reducedMotion:'reduce'})
  await Promise.all([request('Declined guest'),waitingAnimation(guest,true)])
  await host.getByRole('button',{name:'Decline',exact:true}).click()
  await guest.waitForSelector('#entryError:visible')
  assert.match(await guest.innerText('#entryError'),/declined/i)
  console.log('The first greeting changed on refresh. Quips typed and erased without shifting the layout. Reduced motion stayed static.')

  await request('Test guest')
  const beforeReload=await guest.textContent('#waitingQuip')
  assert(quips.includes(beforeReload))
  const polling=polls.length
  await Promise.all([guest.waitForResponse(r=>r.url()===origin+'/api/lobby/poll' && r.ok()),guest.reload()])
  await guest.waitForSelector('#waitPanel:visible')
  const afterReload=await guest.textContent('#waitingQuip')
  assert(quips.includes(afterReload))
  if(quips.length>1) assert.notEqual(afterReload,beforeReload,'Reload repeated the waiting line')
  await guest.emulateMedia({reducedMotion:'no-preference'})
  assert.equal(await guest.inputValue('#guestName'),'Test guest')
  assert.equal(await guest.evaluate(()=>window.mediaRequests),0)
  assert(polling>0 && polls.length>polling && polls.at(-1)===polls[polling-1])
  assert.equal(requests,3)
  assert.equal(await host.locator('#requests strong').count(),1)
  await host.getByRole('button',{name:'Let in',exact:true}).click()
  await liveRoom()
  const [room]=joins.get(host)
  assert(room)
  await host.click('#editTitle')
  const title='Renamed test session'
  await host.fill('#roomName',title)
  await host.getByRole('button',{name:'Save title'}).click()
  for(const page of pages) await page.waitForFunction(value=>document.querySelector('#heading').textContent===value,title)
  for(const page of [guest,host]) {
    await page.reload()
    await liveRoom(title)
  }
  for(const page of pages) assert.deepEqual(joins.get(page),[room,room])
  assert.deepEqual([requests,creations,logins],[3,1,2])
  console.log('One waiting ticket and one live room survived reloads, with both names, streams and the renamed title.')

  await guest.tap('#leave')
  await checkWelcome(guest)
  await host.click('#leave')
  await checkSetup()
  await Promise.all(pages.map(page=>page.reload()))
  await checkWelcome(guest)
  await checkSetup()
  for(const page of pages) {
    assert.equal(await page.evaluate(()=>window.mediaRequests),0)
    assert.deepEqual(joins.get(page),[room,room])
  }
  // Start another room intentionally so that End is exercised with both
  // participants present, independently of leaving the first room.
  await guest.goto(origin)
  await checkWelcome(guest)
  await request('Test guest')
  await host.getByRole('button',{name:'Let in',exact:true}).click()
  await liveRoom()
  const next=joins.get(host).at(-1)
  assert.notEqual(next,room)
  host.once('dialog',dialog=>dialog.accept())
  await host.click('#closeRoom')
  await checkSetup()
  await checkWelcome(guest)
  await Promise.all(pages.map(page=>page.reload()))
  await checkSetup()
  await checkWelcome(guest)
  await host.click('#signOut')
  await checkWelcome(host)
  assert.equal(await host.inputValue('#title'),'')
  await host.reload()
  await checkWelcome(host)
  for(const page of pages) {
    assert.equal(await page.evaluate(()=>window.mediaRequests),0)
    assert.deepEqual(joins.get(page),[room,room,next])
  }
  assert.deepEqual([requests,creations,logins,guestStorage],[4,2,2,0])
  assert.deepEqual(errors,[])
  console.log('Leave, end and sign-out survived refresh. No duplicate room or guest storage request.')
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
