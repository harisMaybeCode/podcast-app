// node test/mix.js uses only synthetic PCM and a generated video track.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {chromium} from 'playwright-core'
import {WebSocketServer} from 'ws'

// Exercise the actual processor for virtual minutes without waiting in real time.
let Processor
globalThis.sampleRate = 48000
globalThis.AudioWorkletProcessor = class { port = {} }
globalThis.registerProcessor = (_, proc) => { Processor = proc }
await import('../public/mix-worklet.js')
const bytes = new Uint8Array([0x00,0x80,0xff,0xff,0x00,0x00,0xff,0x7f])
const decoder = new Processor()
for (const b of bytes) decoder.accept(new Uint8Array([b]).buffer)
assert.deepEqual([...decoder.ring.slice(0,4)],[-1,-1/32768,0,32767/32768])
const pcm = new Int16Array(480).fill(16384).buffer
for (const drift of [-0.0003,0.0003]) {
  const proc = new Processor()
  const output = new Float32Array(128)
  const outputs = [[output]]
  let min = Infinity, max = 0, written = 0
  for (let frame = 0; frame < 5*60*48000; frame += output.length) {
    // Defer 20 ms of packets approximately once a second.
    if (frame % 48000 >= 960) {
      while (written + 480 <= frame*(1+drift)) {
        proc.accept(pcm)
        written += 480
      }
    }
    output.fill(0)
    proc.process([],outputs)
    if (frame >= 48000) {
      assert.equal(output[0],0.5)
      const latency = (proc.written - proc.read)/48
      min = Math.min(min,latency)
      max = Math.max(max,latency)
    }
  }
  assert(min > 35 && max < 110, 'unbounded jitter or drift')
  console.log('Clock drift',Math.round(drift*1e6),'ppm over 5 min, buffer',Math.round(min),'to',Math.round(max),'ms')
}

const server = createServer(async (req,res) => {
  if (req.url === '/') return res.writeHead(200,{'Content-Type':'text/html'}).end('<title>Mix test</title>')
  if (!['/mix.js','/mix-worklet.js'].includes(req.url)) return res.writeHead(404).end()
  const source = await readFile(new URL('../public'+req.url,import.meta.url))
  res.writeHead(200,{'Content-Type':'text/javascript'}).end(source)
})
const sockets = new WebSocketServer({server})
sockets.on('connection', socket => {
  const tone = Buffer.alloc(960), silence = Buffer.alloc(960)
  for (let i=0;i<480;i++) tone.writeInt16LE(Math.round(13107*Math.sin(Math.PI*2*i/120)),2*i)
  let mode = 'tone', tick = performance.now(), split = 1
  socket.on('message', data => {mode = String(data)})
  const interval = setInterval(() => {
    while (performance.now() - tick >= 10) {
      tick += 10
      if (mode === 'off' || socket.readyState !== 1) continue
      const packet = mode === 'tone' ? tone : silence
      socket.send(packet.subarray(0, split))
      socket.send(packet.subarray(split))
      split = (split+43)%959+1
    }
  },5)
  socket.on('close',()=>clearInterval(interval))
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const browser = await chromium.launch({channel:'chrome', args:['--autoplay-policy=no-user-gesture-required']})
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  await page.goto('http://127.0.0.1:'+server.address().port)
  const data = await page.evaluate(async () => {
    const {NativeMix} = await import('/mix.js')
    const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
    const issues = []
    let speakers = 0
    const connect = AudioNode.prototype.connect
    AudioNode.prototype.connect = function (target,...args) {
      if (target instanceof AudioDestinationNode) speakers++
      return connect.call(this,target,...args)
    }
    navigator.mediaDevices.getUserMedia = () => { throw new Error('Unexpected access to a real device') }
    const canvas = document.createElement('canvas')
    canvas.width = 160
    canvas.height = 90
    const paint = canvas.getContext('2d')
    const timer = setInterval(()=>paint.fillRect(0,0,1,1),50)
    const [video] = canvas.captureStream(20).getVideoTracks()
    const mix = new NativeMix(message=>issues.push(message))
    if (!await mix.prepare()) throw new Error(issues[0])
    let refused = false
    try { mix.stream(video) } catch { refused = true }
    const socket = new WebSocket('ws://'+location.host)
    socket.binaryType = 'arraybuffer'
    socket.onmessage = event => mix.push(event.data)
    await wait(2000)
    const stream = mix.stream(video)
    const [audio] = stream.getAudioTracks()
    const rec = new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus'})
    const chunks = []
    rec.ondataavailable = event=>chunks.push(event.data)
    const stopped = new Promise(resolve=>{rec.onstop=resolve})
    rec.start(500)
    await wait(1500)
    socket.send('mute')
    await wait(1000)
    if (issues.length) throw new Error('Mute or silence reported as a dropout')
    socket.send('off')
    await wait(1000)
    socket.send('tone')
    await wait(1200)
    rec.stop()
    await stopped
    mix.close()
    mix.close()
    socket.close()
    clearInterval(timer)
    const state = {audio:audio.readyState, video:video.readyState}
    video.stop()
    return {refused,issues,speakers,state,bytes:[...new Uint8Array(await new Blob(chunks).arrayBuffer())]}
  })
  assert(data.refused)
  assert.equal(data.speakers,0)
  assert.equal(data.issues.length,1)
  assert.match(data.issues[0],/stopped reaching/)
  assert.deepEqual(data.state,{audio:'ended',video:'live'})
  assert.deepEqual(errors,[])
  const wav = execFileSync('ffmpeg',['-v','error','-i','-','-vn','-ac','1','-ar','48000','-f','f32le','-'],
    {input:Buffer.from(data.bytes),maxBuffer:2e6})
  const samples = new Float32Array(wav.buffer,wav.byteOffset,wav.byteLength/4)
  const rms = (start,end) => {
    const clip = samples.slice(start*48000,end*48000)
    return Math.sqrt(clip.reduce((total,x)=>total+x*x,0)/clip.length)
  }
  assert(rms(.2,1.2)>.1,'missing native tone')
  assert(rms(1.9,2.4)<.001,'mute leaked')
  assert(rms(3.9,4.4)>.1,'mix did not recover')
  console.log('Passed Chrome loopback WebSocket, odd byte boundaries, muted audio, watchdog, recovery, no speaker output, video preservation.')
} finally {
  await browser.close()
  sockets.close()
  server.close()
  server.closeAllConnections()
}
