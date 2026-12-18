// Loopback only. Real app, signaling, IndexedDB, part uploads and storage.
// Predictable recorder events keep the slow guest fixture small and repeatable.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'

const source=fileURLToPath(new URL('../',import.meta.url))
const temp=await mkdtemp(join(tmpdir(),'gah-upload-'))
const cwd=join(temp,'studio'),data=join(temp,'data')
const port=randomInt(49000,52000),origin='http://127.0.0.1:'+port
const sizes=Array.from({length:60},(_,i)=>48000+i*257)
const errors=[]
let proc,browser

async function person(guest) {
  const page=await browser.newPage()
  page.setDefaultTimeout(25000)
  page.on('pageerror',err=>errors.push(err.message))
  await page.addInitScript(({guest,sizes})=>{
    const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia=()=>capture({audio:true,video:{width:320,height:240,frameRate:8}})
    window.MediaRecorder=class {
      constructor(stream,{mimeType}) {this.stream=stream;this.mimeType=mimeType}
      start() {this.state='recording'}
      stop() {
        this.state='inactive'
        // Flush a backlog at stop, like a browser delivering delayed chunks.
        sizes.forEach((size,i)=>this.ondataavailable({data:new Blob([new Uint8Array(size).fill(i)])}))
        this.onstop()
      }
    }
    if(!guest) return
    const send=window.fetch
    const stats=window.stats={active:0,peak:0,attempts:0,confirmed:0,earlyFinish:false}
    const confirmed=new Set()
    window.fetch=async (url,options)=>{
      if(String(url).endsWith('/finish')) {
        stats.earlyFinish ||= confirmed.size!==sizes.length
        // Do not let an optimistic "all bytes sent" status stand in for verification.
        await new Promise(resolve=>{window.allowFinish=resolve})
      }
      const part=String(url).match(/\/parts\/(\d+)$/)
      if(!part) return send(url,options)
      const index=Number(part[1])
      stats.peak=Math.max(stats.peak,++stats.active)
      try {
        await new Promise(resolve=>setTimeout(resolve,index%3===0?600:450))
        const reply=await send(url,options)
        if(reply.ok) {
          // Lose one acknowledgement after durable storage. Retrying this part
          // must neither double-count it nor leave a gap in the assembled file.
          if(index===2 && ++stats.attempts===1) throw new TypeError('Simulated lost part acknowledgement')
          confirmed.add(index)
          stats.confirmed=confirmed.size
        }
        return reply
      } finally {stats.active--}
    }
  },{guest,sizes:guest?sizes:sizes.slice(0,2)})
  return page
}

try {
  for(const name of ['server.js','host-auth.js','lobby.js','native.js','storage.js','exports.js','render.js',
    'package.json','public','node_modules/ws']) {
    await cp(join(source,name),join(cwd,name),{recursive:true})
  }
  proc=spawn(process.execPath,['server.js'],{cwd,stdio:['ignore','pipe','inherit'],
    env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,STUDIO_DATA:data,PORT:String(port),DISABLE_VOCASTER:'1'}})
  let ready=''
  proc.stdout.on('data',chunk=>{ready+=chunk})
  for(let i=0;i<80&&!ready.includes(data)&&proc.exitCode===null;i++) await wait(100)
  assert(ready.includes(origin)&&ready.includes(data),'Temporary studio did not start.')
  browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ]})
  const host=await person(false),guest=await person(true)
  await host.goto(origin)
  await host.waitForSelector('#create:enabled')
  await host.click('#remoteMode')
  const created=host.waitForResponse(r=>r.url()===origin+'/api/rooms'&&r.status()===201)
  await host.click('#create')
  const room=await (await created).json()
  await guest.goto(origin+'/#'+new URLSearchParams({room:room.id,guest:room.guestToken}))
  await guest.fill('#guestName','Slow guest')
  await guest.click('#joinGuest:enabled')
  await host.click('#record:enabled')
  await Promise.all([host,guest].map(page=>page.waitForFunction(()=>document.querySelector('#phase').innerText==='Recording')))
  // Capture status changes rather than assuming a particular polling phase.
  const history=(page,id)=>page.evaluate(id=>{
    const node=document.getElementById(id)
    window.samples=[]
    new MutationObserver(()=>window.samples.push(node.innerText)).observe(node,{childList:true,subtree:true})
  },id)
  await Promise.all([history(guest,'backupInfo'),history(host,'finishDetails')])
  await host.click('#record:enabled')
  await host.locator('#finishDetails .trackProgress').filter({hasText:/Guest.*sec left/}).waitFor()
  if(process.env.GAH_UPLOAD_SHOTS==='1') {
    const shots=await mkdtemp(join(tmpdir(),'gah-upload-shots-'))
    await Promise.all([host,guest].map(page=>page.screenshot({
      path:join(shots,page===guest?'guest.png':'host.png'),fullPage:true
    })))
    console.log('Progress screenshots',shots)
  }
  await host.click('#library')
  const guestFile=host.locator('#sessions .fileInfo').filter({hasText:'Guest video'})
  await guestFile.filter({hasText:/sec left/}).waitFor()
  await guest.waitForFunction(()=>!!window.allowFinish)
  const stats=await guest.evaluate(()=>window.stats)
  assert(stats.peak>=2&&stats.peak<=3,'Expected 2–3 concurrent uploads, observed '+stats.peak)
  assert.equal(stats.attempts,2)
  assert.equal(stats.confirmed,sizes.length)
  assert(!stats.earlyFinish)
  const base=origin+'/api/rooms/'+room.id
  const headers={Authorization:'Bearer '+room.hostToken}
  const tracks=async()=> (await (await host.request.get(base+'/tracks',{headers})).json()).tracks
  await guestFile.filter({hasText:'Verifying upload'}).waitFor()
  await host.click('#dismiss')
  await host.locator('#finishDetails .trackProgress').filter({hasText:/Guest.*Verifying upload/}).waitFor()
  const pending=(await tracks()).find(t=>t.role==='guest')
  assert.equal(pending.expectedBytes,sizes.reduce((a,b)=>a+b,0))
  assert.equal(pending.bytes,pending.expectedBytes)
  assert(!pending.complete)
  assert.doesNotMatch(await host.innerText('#finishStatus'),/Both recordings verified/)
  assert.notEqual(await guest.innerText('#backupTitle'),'Upload complete')
  await guest.evaluate(()=>window.allowFinish())
  await Promise.all([
    guest.locator('#backupTitle').filter({hasText:'Upload complete'}).waitFor(),
    host.locator('#finishStatus').filter({hasText:'Both recordings verified'}).waitFor()
  ])
  const saved=await tracks()
  assert.equal(saved.length,2)
  assert(saved.every(t=>t.complete&&!t.interrupted))
  const track=saved.find(t=>t.role==='guest')
  assert.equal(track.parts,sizes.length)
  assert((await host.request.post(base+'/download',{headers})).ok())
  const response=await host.request.get(base+'/tracks/'+track.id+'/download')
  assert(response.ok())
  const expected=Buffer.concat(sizes.map((size,i)=>Buffer.alloc(size,i)))
  assert((await response.body()).equals(expected),'Guest file changed after retry or reordering.')
  assert.deepEqual(errors,[])
  const eta=/\b[1-9]\d?%.*\d+\s*(?:sec|min|hr|h|s)\w* left/i
  for(const [page,id] of [[host,'finishDetails'],[guest,'backupInfo']]) {
    const samples=await page.evaluate(()=>window.samples)
    const lines=samples.flatMap(s=>s.split('\n')).filter(line=>page===guest||line.startsWith('Guest'))
    const estimate=lines.find(line=>eta.test(line))
    assert(estimate,'Missing upload estimate in '+id+'. Sample states '+JSON.stringify(lines.slice(-8)))
    console.log(id,estimate)
    assert.doesNotMatch(await page.innerText('#'+id),eta)
  }
  console.log('Parallel guest upload, both time estimates and exact file recovery passed.')
} finally {
  await browser?.close()
  if(proc&&proc.exitCode===null&&!proc.signalCode) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  await rm(temp,{recursive:true,force:true})
}
