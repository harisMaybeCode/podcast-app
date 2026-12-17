// Recover a completed guest take from the original IndexedDB Blob format.
// The temporary server, browser profile and media are synthetic. Optional WebKit
// uses a persistent test profile because private mode can disallow Blob storage.
// STUDIO_TEST_WEBKIT=1 STUDIO_TEST_LARGE=1 npm run test:recover
// Set STUDIO_TEST_FRESH=1 to write the same events through the current Vault.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {createHash, randomInt, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {chromium, webkit, devices} from 'playwright-core'
import WebSocket from 'ws'

const port = String(randomInt(26000, 35000))
const origin = 'http://127.0.0.1:' + port
const data = await mkdtemp(join(tmpdir(), 'gah-recovery-'))
const server = spawn(process.execPath, ['server.js'], {
  cwd:new URL('../', import.meta.url), stdio:['ignore','pipe','inherit'],
  env:{PORT:port, HOME:data, STUDIO_DATA:data, DISABLE_VOCASTER:'1'}
})
const peers = []
let browser
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

async function receive(socket, type, ready = () => true) {
  const signal = AbortSignal.timeout(6000)
  for (;;) {
    const [frame] = await once(socket, 'message', {signal})
    const message = JSON.parse(frame)
    if (message.type === 'error') throw Error(message.message)
    if (message.type === type && ready(message)) return message
  }
}
async function joinRoom(room, role) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/signal', {origin})
  peers.push(socket)
  await once(socket, 'open', {signal:AbortSignal.timeout(5000)})
  socket.send(JSON.stringify({type:'join', room:room.id, token:room[role+'Token'], name:role}))
  await receive(socket, 'welcome')
  socket.send(JSON.stringify({type:'status', ready:true}))
  await receive(socket, 'presence', msg => msg.peers[role].ready)
  return socket
}

async function seed(page, row, bytes, events) {
  // Populate the old database before loading any studio scripts, then close
  // this tab. The only copy left in the browser is in persistent storage.
  page.on('pageerror',err=>console.error('Seed error:',err.message))
  await page.goto(origin + '/api/config')
  await page.evaluate(async ({row, encoded, events, fresh}) => {
    const sample=Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
    const bytes=new Uint8Array(row.bytes)
    for(let i=0;i<row.bytes;i+=sample.length) bytes.set(sample.subarray(0,row.bytes-i),i)

    if (fresh) {
      const {Vault}=await import('/recorder.js')
      const vault=new Vault()
      await vault.init()
      // Persist through the actual capture path, with no network worker.
      vault.queue=()=>{}
      await vault.change(row.id,()=>({...row,bytes:0,parts:0,uploaded:0,status:'recording'}))
      let offset=0
      for(const size of events) {
        await vault.save({id:row.id},new Blob([bytes.subarray(offset,offset+size)],{type:row.mime}))
        offset+=size
      }
      const saved=vault.rows.get(row.id)
      if(saved.parts!==row.parts||saved.bytes!==row.bytes) throw Error('New capture size mismatch.')
      await vault.change(row.id,current=>({...current,uploaded:row.uploaded,status:'pending'}))
      return
    }
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('gah-recordings', 1)
      request.onerror = () => reject(request.error)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('tracks', {keyPath:'id'})
        request.result.createObjectStore('parts')
      }
      request.onsuccess = () => {
        try {
          const db = request.result
          const tx = db.transaction(['tracks','parts'], 'readwrite', {durability:'strict'})
          tx.onabort = () => reject(tx.error)
          tx.oncomplete = () => { db.close(); resolve() }
          tx.objectStore('tracks').add(row)
          let offset=0, index=0
          for(const size of events) {
            const blob=new Blob([bytes.subarray(offset,offset+size)],{type:row.mime})
            for(let pos=0;pos<size;pos+=4194304) {
              tx.objectStore('parts').add(blob.slice(pos,pos+4194304), [row.id,index++])
            }
            offset+=size
          }
        } catch(e) { reject(e) }
      }
    })
  }, {row, encoded:bytes.toString('base64'), events, fresh:process.env.STUDIO_TEST_FRESH==='1'})
  await page.close()
}

async function layout(page) {
  const failed = await page.evaluate(async () => {
    await document.fonts.ready
    const targets = document.querySelectorAll('html,body,#drawer,#localFiles,#localFiles .file,#drawer button')
    return [...targets].filter(el => {
      const box = el.getBoundingClientRect()
      return box.width && (box.left < -1 || box.right > innerWidth+1 || el.scrollWidth > el.clientWidth+1)
    }).map(el => el.id || el.className || el.tagName)
  })
  assert.deepEqual(failed, [], 'Recovery controls overflow the phone viewport')
}

try {
  const [ready] = await once(server.stdout, 'data', {signal:AbortSignal.timeout(6000)})
  assert(String(ready).includes(origin) && String(ready).includes(data))
  const sample = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=15',
    '-f','lavfi','-i','sine=sample_rate=48000:frequency=650','-t','1','-c:v','libvpx',
    '-deadline','realtime','-c:a','libopus','-f','webm','pipe:1'])
  const large=process.env.STUDIO_TEST_LARGE==='1'
  const original=large ? Buffer.alloc(97_000_000, sample) : sample
  const third=Math.floor(original.length/3)
  const events=large ? [2_700_000,...Array(16).fill(5_687_500),3_300_000] : [third,third,original.length-2*third]
  const sizes=events.flatMap(n=>n>4194304?[4194304,n-4194304]:[n])
  assert.equal(sizes.reduce((a,b)=>a+b),original.length)
  const useWebKit=process.env.STUDIO_TEST_WEBKIT==='1'
  const options={...devices[useWebKit?'iPhone 14':'Pixel 7'],viewport:{width:360,height:740},
    isMobile:true, hasTouch:true, acceptDownloads:true}
  browser=useWebKit?await webkit.launchPersistentContext(join(data,'webkit'),options)
    :await chromium.launch({channel:'chrome', headless:true})
  const context=useWebKit?browser:await browser.newContext(options)
  const api = context.request
  const created = await api.post(origin+'/api/rooms', {headers:{'X-Studio':'1'},
    data:{mode:'remote',title:'Recovery test'}})
  assert.equal(created.status(), 201)
  const room = await created.json()
  const base = origin + '/api/rooms/' + room.id
  const headers = {Authorization:'Bearer '+room.hostToken}
  const host = await joinRoom(room, 'host')
  await joinRoom(room, 'guest')
  host.send(JSON.stringify({type:'start'}))
  const {take} = await receive(host, 'start')
  await wait(Math.max(0, take.start - Date.now()))
  for (const socket of peers) socket.send(JSON.stringify({type:'status',ready:true,recording:true}))
  const row = {id:randomUUID(), room:room.id, take:take.id, role:'guest', token:room.guestToken,
    name:'SyntheticGuestWithALongNameForThePhoneLayout', startedAt:take.start,
    mime:'video/webm;codecs=vp8,opus', bytes:original.length, parts:large?34:3, uploaded:large?10:1, version:5,
    status:'pending', interrupted:false}
  let offset=0
  for(let i=0;i<row.uploaded;i++) {
    const bytes=original.subarray(offset,offset+sizes[i])
    const part=await api.put(base+'/tracks/'+row.id+'/parts/'+i, {data:bytes, headers:{
      Authorization:'Bearer '+room.guestToken,'X-SHA256':hash(bytes),'X-Take':take.id}})
    assert.equal(part.status(),200)
    offset+=sizes[i]
  }
  await wait(Math.max(0, take.start + 1000 - Date.now()))
  host.send(JSON.stringify({type:'stop', take:take.id}))
  await receive(host, 'stop')
  await seed(await context.newPage(), row, sample, events)
  assert.equal((await api.post(base+'/close', {headers})).status(), 200)
  assert.equal((await api.get(base, {headers:{Authorization:'Bearer '+room.guestToken}})).status(), 410)

  const page = await context.newPage()
  page.setDefaultTimeout(large?60000:15000)
  const errors = [], sent = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', request => {
    if (request.url().startsWith(origin+'/api/rooms')) sent.push(new URL(request.url()).pathname)
  })
  await page.addInitScript(() => {
    window.mediaRequests = 0
    navigator.mediaDevices.getUserMedia = async () => { window.mediaRequests++; throw Error('Unexpected capture') }
    // Exercise the mobile export path even when Chrome offers a desktop picker.
    window.showSaveFilePicker = undefined
  })
  const response = await page.goto(origin+'/recover')
  assert.equal(response.status(), 200)
  await page.waitForSelector('#drawer[open]:visible')
  assert(await page.isHidden('#serverFiles'))
  await page.waitForFunction(()=>/Saved to host|Reopen this page|rejected/.test(document.querySelector('#localFiles').innerText))
  assert.match(await page.innerText('#localFiles'), /Saved to host/)
  assert.match(await page.innerText('#localFiles'), new RegExp(row.name))
  const dimensions=await page.evaluate(()=>({touch:navigator.maxTouchPoints>0||'ontouchstart' in window,width:innerWidth}))
  assert.deepEqual(dimensions,{touch:true,width:360})
  await layout(page)
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.locator('#localFiles').getByRole('button',{name:'Save copy'}).tap()
  ])
  assert.equal(hash(await readFile(await download.path())), hash(original))
  assert.equal(await page.evaluate(() => window.mediaRequests), 0)
  assert.deepEqual(errors, [])
  const prefix = '/api/rooms/'+room.id+'/tracks/'+row.id
  const remaining=Array.from({length:row.parts-row.uploaded},(_,i)=>prefix+'/parts/'+(i+row.uploaded))
  assert.deepEqual(sent,[...remaining,prefix+'/finish'])
  const {tracks} = await (await api.get(base+'/tracks', {headers})).json()
  assert.equal(tracks.length, 1)
  const [track] = tracks
  assert(track.complete && !track.interrupted && track.role === 'guest' && track.take === take.id)
  assert.equal(track.bytes, original.length)
  assert.equal((await api.post(base+'/download', {headers})).status(), 200)
  const remote = await api.get(origin+prefix+'/download')
  assert.equal(remote.status(), 200)
  assert.equal(hash(await remote.body()), hash(original))
  console.log('Recovered a closed-room upload from part', row.uploaded+1, 'of',row.parts,'without camera or mic access.')
  console.log('Host and local downloads both match the original bytes.')
} finally {
  for (const socket of peers) socket.terminate()
  await browser?.close()
  if (server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit')
    server.kill()
    await closed
  }
  await rm(data, {recursive:true, force:true})
}
