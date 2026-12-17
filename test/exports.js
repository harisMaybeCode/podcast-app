// node test/exports.js. Requires FFmpeg with VP9, Opus, H.264 and MP3, plus ffprobe.
// Only generated media, real loopback requests and a disposable data root are used.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {createHash, randomInt, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp, readdir, rm, stat, utimes, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import WebSocket from 'ws'

const port = String(randomInt(26000,35000))
const origin = 'http://127.0.0.1:' + port
const data = await mkdtemp(join(tmpdir(), 'gah-exports-'))
const peers = []
const server = spawn(process.execPath, ['server.js'], {
  cwd:new URL('../', import.meta.url), stdio:['ignore','pipe','inherit'],
  env:{PATH:process.env.PATH, PORT:port, HOME:data, TMPDIR:data, STUDIO_DATA:data, DISABLE_VOCASTER:'1'}
})

async function request(path, {token, method='GET', headers={}, body, allowed=[200]}={}) {
  if (token) headers.Authorization = 'Bearer ' + token
  const response = await fetch(origin+path, {method, headers, body, redirect:'error', signal:AbortSignal.timeout(10000)})
  assert(allowed.includes(response.status), method+' '+path+' returned HTTP '+response.status)
  return response
}

async function receive(socket, type, accept = () => true) {
  const signal = AbortSignal.timeout(5000)
  for (;;) {
    const [frame] = await once(socket,'message',{signal})
    const message = JSON.parse(frame)
    if (message.type === 'error') throw Error(message.message)
    if (message.type === type && accept(message)) return message
  }
}
async function joinRoom(room, role) {
  const socket = new WebSocket('ws://127.0.0.1:'+port+'/signal',{origin})
  peers.push(socket)
  await once(socket,'open',{signal:AbortSignal.timeout(5000)})
  socket.send(JSON.stringify({type:'join',room:room.id,token:room[role+'Token'],name:role}))
  await receive(socket,'welcome')
  socket.send(JSON.stringify({type:'status',ready:true}))
  await receive(socket,'presence',msg=>msg.peers[role].ready)
  return socket
}
async function record(mode) {
  const created = await request('/api/rooms', {method:'POST', headers:{'X-Studio':'1'},
    body:JSON.stringify({mode,title:'Synthetic export'}), allowed:[201]})
  const room = await created.json()
  const host = await joinRoom(room,'host')
  const guest = mode==='remote' && await joinRoom(room,'guest')
  host.send(JSON.stringify({type:'start'}))
  const {take} = await receive(host,'start')
  const until = ms=>wait(Math.max(0, take.start+ms-Date.now()))
  await until(0)
  host.send(JSON.stringify({type:'status',ready:true,recording:true}))
  if (guest) {
    await until(600)
    guest.send(JSON.stringify({type:'status',ready:true,recording:true}))
    await until(1800)
    guest.send(JSON.stringify({type:'stopGuest',take:take.id}))
    await receive(host,'presence',msg=>msg.peers.guest.stopped)
  }
  await until(2400)
  host.send(JSON.stringify({type:'stop',take:take.id}))
  await receive(host,'stop')
  const base = '/api/rooms/'+room.id
  return {...room, host, take, base, path:base+'/exports/'+take.id}
}

const ffmpeg = args=>execFileSync('ffmpeg',['-v','error','-xerror',...args],{timeout:30000,maxBuffer:8*1024**2})
function source(color, size, hz, duration) {
  // Live WebM has no reliable duration header, as with browser MediaRecorder.
  return ffmpeg(['-f','lavfi','-i','color=c='+color+':s='+size+':r=15:d='+duration,
    '-f','lavfi','-i','sine=sample_rate=48000:frequency='+hz+':duration='+duration,
    '-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','8','-c:a','libopus','-live','1','-f','webm','pipe:1'])
}
async function upload(room, role, bytes) {
  const token = room[role+'Token']
  const path = room.base+'/tracks/'+randomUUID()
  const take = room.take.id
  const mid = Math.floor(bytes.length/2)
  const parts = [bytes.subarray(0,mid),bytes.subarray(mid)]
  for (const [i,body] of parts.entries()) {
    const digest = createHash('sha256').update(body).digest('hex')
    await request(path+'/parts/'+i, {method:'PUT',token,body,headers:{'X-Take':take,'X-SHA256':digest}})
  }
  return () => request(path+'/finish', {token,method:'POST',body:JSON.stringify({
    take, name:role, startedAt:room.take.start+(role==='guest'?600:0), mime:'video/webm;codecs=vp9,opus',
    bytes:bytes.length, parts:parts.length, interrupted:false
  })})
}
async function items(room) {
  const {items} = await (await request(room.path,{token:room.hostToken})).json()
  assert(Array.isArray(items))
  return Object.fromEntries(items.map(item=>[item.kind,item]))
}
async function cookie(room) {
  const response = await request(room.base+'/download',{method:'POST',token:room.hostToken})
  const value = response.headers.get('set-cookie')
  assert(value?.startsWith('download=') && value.includes('HttpOnly'))
  return value.split(';')[0]
}
async function project(room) {
  return (await request(room.base+'/project',{token:room.hostToken})).json()
}
async function removeProject(room, revision, token, allowed=[200]) {
  return request(room.base+'/project/delete',{method:'POST',token,allowed,
    headers:{'Content-Type':'application/json'},body:JSON.stringify({revision})})
}
async function blocked(room, reason) {
  const info = await project(room)
  assert.equal(info.canDelete,false,'Deletion permitted during '+reason)
  await removeProject(room,info.revision,room.hostToken,[409])
}
async function prepare(room, kind) {
  const path = room.path+'/'+kind
  await request(path,{method:'POST',token:room.hostToken,allowed:[200,201,202]})
  if (kind==='video4k') await blocked(room,'4K encoding')
  const limit = Date.now()+90000
  while (Date.now()<limit) {
    const item = (await items(room))[kind]
    if (item?.status==='ready') return item
    assert(['queued','processing'].includes(item?.status),kind+': '+item?.status+' '+(item?.message||''))
    await wait(120)
  }
  throw Error('Timed out waiting for '+kind)
}

// Measure only the two source frequencies in a 200 ms window. A silent
// track, the wrong voice, early guest audio or a cut-off host all fail.
function tones(pcm, center, host, guest) {
  const start = Math.round((center-0.1)*8000)
  assert(pcm.length >= start+1600,'Missing audio at '+center)
  for (const [hz,expected] of [[400,host],[800,guest]]) {
    let x=0,y=0
    for (let i=0;i<1600;i++) {
      const angle = 2*Math.PI*hz*i/8000
      x += pcm[start+i]*Math.cos(angle)
      y += pcm[start+i]*Math.sin(angle)
    }
    const amplitude = Math.hypot(x,y)/800
    assert(expected ? amplitude>0.008 : amplitude<0.003,
      hz+' Hz at '+center+' s measured '+amplitude+' (expected '+(expected?'audible':'absent')+')')
  }
}
function checkMedia(file, mode, kind) {
  const {streams,format} = JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',file]))
  const audio = streams.find(s=>s.codec_type==='audio')
  const video = streams.find(s=>s.codec_type==='video')
  const raw = ffmpeg(['-i',file,'-map','0:a:0','-ar','8000','-ac','1','-f','f32le','pipe:1'])
  const pcm = new Float32Array(raw.buffer,raw.byteOffset,raw.byteLength/4)
  if (kind==='guest'||kind==='host') {
    assert.equal(format.format_name,'wav')
    assert.match(audio.codec_name,/^pcm_/)
    assert(!video)
    tones(pcm,0.9,kind==='host',kind==='guest')
    return
  }
  assert(Math.abs(pcm.length/8000-2.4)<0.15,'Export lost the end of the host track')
  tones(pcm,0.3,true,false)
  tones(pcm,1.2,true,mode==='remote')
  tones(pcm,2.1,true,false)
  if (kind==='mix') {
    assert.equal(audio.codec_name,'mp3')
    assert(!video)
    return
  }
  assert(format.format_name.split(',').includes('mp4'))
  assert.equal(audio.codec_name,'aac')
  assert.equal(video.codec_name,'h264')
  assert.deepEqual([video.width,video.height],kind==='video4k'?[3840,2160]:[1920,1080])
  const rgb = ffmpeg(['-i',file,'-map','0:v:0','-vf','fps=5,scale=160:90','-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
  const count = rgb.length/(160*90*3)
  assert(Math.abs(count-12)<=1,'Video did not preserve the full host duration')
  function color(frame,x,channel) {
    const pos = ((frame*90+45)*160+x)*3
    assert(rgb[pos+channel]>180 && rgb[pos+2-channel]<60,'Unexpected camera at x='+x+' frame='+frame)
  }
  color(5,40,0) // Red host on the left.
  color(5,120,mode==='remote'?2:0) // Blue guest on the right, or full-frame host.
  for (const frame of [1,10]) {
    color(frame,40,0)
    if (mode==='remote') {
      const start = ((frame*90+45)*160+120)*3
      assert(rgb.subarray(start,start+3).every(n=>n<50),'Guest panel should be blank outside their recording')
    }
  }
}

async function verify(room, kinds) {
  await blocked(room,'connected participants')
  if (room.mode==='remote') await request(room.base+'/close',{method:'POST',token:room.hostToken})
  else {
    // Leave this project idle without closing it.
    const closed = once(room.host,'close',{signal:AbortSignal.timeout(5000)})
    room.host.close(1000,'leave')
    await closed
  }
  const list = await items(room)
  const auth = await cookie(room)
  for (const kind of kinds) {
    assert.equal(list[kind]?.status,'available',kind+' should be available')
    const item = await prepare(room,kind)
    const path = room.path+'/'+kind
    await request(path,{allowed:[401,403]})
    const response = await request(path,{headers:{Cookie:auth}})
    const bytes = Buffer.from(await response.arrayBuffer())
    assert(bytes.length>0)
    if (item.bytes!==undefined) assert.equal(item.bytes,bytes.length)
    const ext = kind.startsWith('video')?'mp4':kind==='mix'?'mp3':'wav'
    assert(response.headers.get('content-disposition')?.includes('.'+ext))
    if (kind==='video') {
      const head = await request(path,{method:'HEAD',headers:{Cookie:auth}})
      assert.equal(Number(head.headers.get('content-length')),bytes.length)
      const piece = await request(path,{headers:{Cookie:auth,Range:'bytes=99-198'},allowed:[206]})
      assert.equal(piece.headers.get('content-range'),'bytes 99-198/'+bytes.length)
      assert.deepEqual(Buffer.from(await piece.arrayBuffer()),bytes.subarray(99,199))
      if (room.guestToken) await request(path,{token:room.guestToken,headers:{Cookie:auth},allowed:[403]})
    }
    const file = join(data,room.mode+'-'+kind+'.'+ext)
    await writeFile(file,bytes,{flag:'wx'})
    checkMedia(file,room.mode,kind)
    console.log('Verified',room.mode,kind,bytes.length,'bytes')
  }
}

// Backdate only this test's server-generated files. Reading the list must
// not silently remove an older export, even beyond the former 24 h cutoff.
async function removeVideo(room, originals) {
  const dir = join(data,'exports',room.id)
  const files = await readdir(dir)
  assert.equal(files.length,5)
  const past = new Date(Date.now()-48*3600*1000)
  for (const file of files) await utimes(join(dir,file),past,past)
  const list = await items(room)
  assert(Object.values(list).every(item=>item.status==='ready'),'Older exports must stay available')
  const before = await project(room)
  assert(before.canDelete && before.revision)
  assert.equal(before.exports,5)
  const path = room.path+'/video/remove'
  await request(path,{method:'POST',token:room.guestToken,allowed:[401,403]})
  assert.equal((await items(room)).video.status,'ready')
  await request(path,{method:'POST',token:room.hostToken,allowed:[200,204]})
  const updated = await items(room)
  assert.equal(updated.video.status,'available')
  assert.equal(updated.mix.status,'ready','Removing one cached file affected another')
  const after = await project(room)
  assert.equal(after.exports,4)
  assert(before.bytes>after.bytes && before.revision!==after.revision)
  await removeProject(room,before.revision,room.hostToken,[409])
  const auth = await cookie(room)
  await request(room.path+'/video',{headers:{Cookie:auth},allowed:[404,409,410]})
  const {tracks} = await (await request(room.base+'/tracks',{token:room.hostToken})).json()
  assert.equal(tracks.length,2)
  const hash = data=>createHash('sha256').update(data).digest('hex')
  for (const role of ['host','guest']) {
    const track = tracks.find(t=>t.role===role && t.take===room.take.id)
    assert(track?.complete && !track.archived)
    const source = await request(room.base+'/tracks/'+track.id+'/download',{headers:{Cookie:auth}})
    assert.equal(hash(Buffer.from(await source.arrayBuffer())),hash(originals[role]))
  }
  console.log('Older exports stayed available. Only the host could remove the MP4. Both originals remained byte-identical.')
}

async function deleteFixtures(remote, solo, host, guest) {
  const before = await project(remote)
  const untouched = await project(solo)
  assert(before.canDelete && before.revision)
  assert.deepEqual([before.takes,before.tracks,before.wav,before.exports],[1,2,0,4])
  assert(before.bytes>host.length+guest.length)
  for (const token of [undefined,remote.guestToken,solo.hostToken]) {
    await request(remote.base+'/project',{token,allowed:[401,403]})
    await removeProject(remote,before.revision,token,[401,403])
  }
  const token = remote.hostToken
  const oldCookie = await cookie(remote)
  const {tracks} = await (await request(remote.base+'/tracks',{token})).json()
  const track = remote.base+'/tracks/'+tracks.find(t=>t.role==='guest').id
  const result = await removeProject(remote,before.revision,token)
  assert.equal((await result.json()).ok,true)
  for (const path of [remote.base,remote.base+'/tracks',remote.base+'/project',remote.path]) {
    await request(path,{token,allowed:[404]})
  }
  for (const path of [track+'/download',remote.path+'/video4k']) {
    await request(path,{headers:{Cookie:oldCookie},allowed:[404]})
  }
  // Replay the original first guest part. A retry from an offline browser
  // must not recreate a removed project or its files.
  const body = guest.subarray(0,Math.floor(guest.length/2))
  const digest = createHash('sha256').update(body).digest('hex')
  await request(track+'/parts/0',{method:'PUT',token:remote.guestToken,body,allowed:[404],
    headers:{'X-Take':remote.take.id,'X-SHA256':digest}})
  await assert.rejects(stat(join(data,'rooms',remote.id+'.json')),{code:'ENOENT'})
  await assert.rejects(stat(join(data,'media',remote.id)),{code:'ENOENT'})
  await assert.rejects(stat(join(data,'exports',remote.id)),{code:'ENOENT'})
  assert.equal((await readdir(join(data,'exports',solo.id))).length,untouched.exports)
  const rooms = await (await request('/api/rooms',{headers:{'X-Studio':'1'}})).json()
  assert.deepEqual(rooms.map(r=>r.id),[solo.id])
  assert(!rooms[0].closed)
  assert.deepEqual(await project(solo),untouched)
  const {tracks:[other]} = await (await request(solo.base+'/tracks',{token:solo.hostToken})).json()
  const headers = {Cookie:await cookie(solo)}
  const source = await request(solo.base+'/tracks/'+other.id+'/download',{headers})
  assert(Buffer.from(await source.arrayBuffer()).equals(host))
  assert((await (await request(solo.path+'/mix',{headers})).arrayBuffer()).byteLength>0)
  assert(untouched.canDelete)
  assert.equal((await (await removeProject(solo,untouched.revision,solo.hostToken)).json()).ok,true)
  await assert.rejects(stat(join(data,'exports',solo.id)),{code:'ENOENT'})
  await request(solo.base,{token:solo.hostToken,allowed:[404]})
  console.log('Checked stale and busy safeguards, explicit project deletion, late uploads and room isolation.')
}

try {
  const [ready] = await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)})
  assert(String(ready).includes(origin) && String(ready).includes(data))
  const capacity = await request('/api/storage',{headers:{'X-Studio':'1'}})
  const {freeBytes,totalBytes,serverBytes} = await capacity.json()
  assert([freeBytes,totalBytes,serverBytes].every(Number.isSafeInteger))
  assert(serverBytes>=0 && serverBytes<freeBytes && freeBytes<=totalBytes)
  const host = source('red','320x180',400,2.4)
  const guest = source('blue','180x320',800,1.2)
  const [remote,solo] = await Promise.all([record('remote'),record('inperson')])
  for (const token of [undefined,remote.guestToken,solo.hostToken]) {
    await request(remote.path,{token,allowed:[401,403]})
    await request(remote.path+'/video',{method:'POST',token,allowed:[401,403]})
  }
  const finishHost = await upload(remote,'host',host)
  const finishGuest = await upload(remote,'guest',guest)
  await finishHost()
  const incomplete = await items(remote)
  assert.equal(incomplete.host?.status,'available')
  for (const kind of ['guest','mix','video','video4k']) assert.equal(incomplete[kind]?.status,'waiting',kind)
  await request(remote.path+'/video',{method:'POST',token:remote.hostToken,allowed:[409]})
  await finishGuest()
  await verify(remote,['host','guest','mix','video','video4k'])
  await request(remote.path+'/video',{token:remote.guestToken,allowed:[401,403]})
  await request(remote.path+'/video',{headers:{Cookie:await cookie(solo)},allowed:[401,403]})
  await removeVideo(remote,{host,guest})
  const finishSolo = await upload(solo,'host',host)
  await finishSolo()
  await verify(solo,['mix','video'])
  console.log('Guest and cross-room access denied. Incomplete inputs stayed pending.')
  await deleteFixtures(remote,solo,host,guest)
} finally {
  for (const socket of peers) socket.terminate()
  if (server.exitCode===null && server.signalCode===null) {
    const closed = once(server,'exit')
    server.kill()
    await closed
  }
  await rm(data,{recursive:true,force:true})
}
