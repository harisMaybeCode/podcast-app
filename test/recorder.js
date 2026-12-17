// Run via node test/recorder.js. Uses Chrome and FFmpeg. No real devices or external traffic.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {chromium} from 'playwright-core'

const source = await readFile(new URL('../public/recorder.js', import.meta.url))
const parts = new Map(), finished = new Map()
const browserErrors = []
let offline = true, simulateLostPart = true, retryCount = 0, missingAck
const server = createServer(async (req, res) => {
  if (req.url === '/recorder.js') return res.writeHead(200, {'Content-Type': 'text/javascript'}).end(source)
  if (req.url === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end('<title>Test</title>')
  const match = req.url.match(/^\/api\/rooms\/demo\/tracks\/([\w-]+)\/(?:parts\/(\d+)|finish)$/)
  if (!match) return res.writeHead(404).end()
  const [, id, index] = match
  const bufs = []
  for await (const chunk of req) bufs.push(chunk)
  const data = Buffer.concat(bufs)
  assert.equal(req.headers.authorization, 'Bearer test-token')
  if (offline) return res.writeHead(503).end()
  if (!parts.has(id)) parts.set(id, new Map())
  const track = parts.get(id)
  if (index !== undefined) {
    assert.equal(req.method, 'PUT')
    assert(data.length <= 4 * 1024 * 1024)
    assert.equal(req.headers['x-sha256'], createHash('sha256').update(data).digest('hex'))
    assert.match(req.headers['x-take'], /^[\w-]{36}$/)
    if (track.has(+index)) {
      assert.deepEqual(track.get(+index), data)
      retryCount++
    }
    track.set(+index, data)
    if (missingAck === 'part') return res.writeHead(200, {'Content-Type':'text/html'}).end('<title>Sign in</title>')
  } else {
    assert.equal(req.method, 'POST')
    if (simulateLostPart) {
      simulateLostPart = false
      track.delete(0)
      return res.writeHead(409, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Missing part', missing:0}))
    }
    const meta = JSON.parse(data)
    assert.equal(meta.parts, track.size)
    const file = Buffer.concat(Array.from({length: meta.parts}, (_, n) => track.get(n)))
    assert.equal(meta.bytes, file.length)
    finished.set(id, {meta, file})
    if (missingAck === 'finish') return res.writeHead(200, {'Content-Type':'application/json'}).end('{"ok":false}')
  }
  res.writeHead(200, {'Content-Type':'application/json'}).end('{"ok":true}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required']})
const context = await browser.newContext()
async function openVault() {
  const page = await context.newPage()
  page.on('pageerror', error => browserErrors.push(error.message))
  await page.goto(origin)
  await page.evaluate(async () => {
    const {Vault} = await import('/recorder.js')
    window.rows = {}
    window.vault = new Vault(row => {
      if ('token' in row) throw new Error('Credential in UI')
      if (row.deleted) delete window.rows[row.id]
      else window.rows[row.id] = row
    })
    await vault.init()
    window.begin = async (width = 640, height = 360) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      setInterval(() => {
        ctx.fillStyle = 'hsl(' + (Date.now() % 360) + ', 90%, 50%)'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
      }, 50)
      const audio = new AudioContext()
      const osc = audio.createOscillator(), out = audio.createMediaStreamDestination()
      osc.connect(out)
      osc.start()
      const stream = new MediaStream([...canvas.captureStream(20).getTracks(), ...out.stream.getTracks()])
      return (await vault.start(stream, {room: 'demo', role: 'host', take: crypto.randomUUID(), name: 'Test', token: 'test-token'})).id
    }
  })
  return page
}
function probe(file, width = 640, height = 360) {
  // Read through EOF so ffprobe never closes stdin while Node is still writing.
  const result = JSON.parse(execFileSync('ffprobe', ['-v', 'fatal', '-count_packets', '-show_streams', '-of', 'json', '-'], {input: file}))
  assert.deepEqual(result.streams.map(s => s.codec_type).sort(), ['audio', 'video'])
  const video = result.streams.find(s => s.codec_type === 'video')
  assert.equal(video.width, width)
  assert.equal(video.height, height)
  assert.equal(result.streams.find(s => s.codec_type === 'audio').codec_name, 'opus')
  // An abrupt crash can leave a partial cluster at EOF. Require actual decoded
  // packets from both streams, in addition to the container's track headers.
  const hashes = execFileSync('ffmpeg', ['-v', 'fatal', '-i', '-', '-vf', 'scale=16:16', '-f', 'framemd5', '-'], {input: file}).toString()
  assert.match(hashes, /^0,/m)
  assert.match(hashes, /^1,/m)
}

try {
  const a = await openVault()
  const support = await a.evaluate(async () => {
    const {checkRecorder} = await import('/recorder.js')
    const canvas = document.createElement('canvas')
    const stream = canvas.captureStream(20)
    const ctx = new AudioContext()
    stream.addTrack(ctx.createMediaStreamDestination().stream.getAudioTracks()[0])
    const real = window.MediaRecorder
    const actual = checkRecorder(stream)
    const probes = []
    let starts = 0, rejected
    try {
      // Simulate a device that reports codec support but can only construct
      // the browser-default WebM recorder for the selected camera.
      window.MediaRecorder = class {
        static isTypeSupported(type) { return type.startsWith('video/webm') }
        constructor(stream, {mimeType}) {
          probes.push(mimeType)
          if (mimeType !== 'video/webm') throw new DOMException('Codec unavailable', 'NotSupportedError')
        }
        start() { starts++ }
      }
      const bare = checkRecorder(stream)
      window.MediaRecorder.isTypeSupported = () => false
      try { checkRecorder(stream) } catch (error) { rejected = error.message }
      return {actual, probes, starts, bare, rejected}
    } finally {
      window.MediaRecorder = real
      stream.getTracks().forEach(track => track.stop())
      await ctx.close()
    }
  })
  assert.match(support.actual, /^video\/webm/)
  assert.deepEqual(support.probes, ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'])
  assert.equal(support.starts, 0)
  assert.equal(support.bare, 'video/webm')
  assert.match(support.rejected,/Safari.*Android/)
  console.log('Passed constructor-only preflight, bare WebM fallback and unsupported-browser checks.')
  const first = await a.evaluate(() => begin())
  await a.waitForFunction(id => rows[id]?.parts >= 1, first)
  const b = await openVault()
  assert.equal(await b.evaluate(id => rows[id].status, first), 'recording')
  await a.waitForFunction(id => rows[id]?.parts >= 2, first)
  const stopped = await a.evaluate(() => vault.stop())
  assert.equal(stopped.status, 'pending')
  await assert.rejects(a.evaluate(id => vault.remove(id), first), /complete server copy/)
  await a.close()
  await b.close()
  offline = false
  const c = await openVault()
  await c.waitForFunction(id => rows[id]?.status === 'synced', first)
  assert(retryCount > 0)
  assert.equal(finished.get(first).meta.interrupted, false)
  probe(finished.get(first).file)
  const downloaded = await c.evaluate(async id => {
    const chunks = []
    window.showSaveFilePicker = async () => ({
      createWritable: async () => ({write: part => chunks.push(part), close: () => {}})
    })
    await vault.download(id)
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))
  }, first)
  assert.deepEqual(Buffer.from(downloaded), finished.get(first).file)
  await c.evaluate(id => vault.remove(id), first)
  assert.equal(await c.evaluate(id => rows[id], first), undefined)
  console.log('Passed offline capture, cross-tab ownership, retry after reopen, missing-part repair, byte-exact export and gated deletion.')

  offline = true
  const second = await c.evaluate(() => begin())
  await c.waitForFunction(id => rows[id]?.parts >= 2, second)
  const crash = c.waitForEvent('crash')
  const devtools = await context.newCDPSession(c)
  devtools.send('Page.crash').catch(() => {})
  await crash
  await c.close()
  offline = false
  const d = await openVault()
  await d.waitForFunction(id => rows[id]?.status === 'synced', second)
  assert.equal(finished.get(second).meta.interrupted, true)
  probe(finished.get(second).file)
  console.log('Passed renderer crash recovery with decodable video and audio.')

  const third = await d.evaluate(async () => {
    const id = await begin()
    // Simulate an oversized MediaRecorder event as can occur after backgrounding.
    const data = new Blob([new Uint8Array(4 * 1024 * 1024 + 432)])
    vault.session.recorder.dispatchEvent(new BlobEvent('dataavailable', {data}))
    for (let i=0; i<65; i++) {
      vault.session.recorder.dispatchEvent(new BlobEvent('dataavailable', {data:new Blob([String(i)])}))
    }
    await vault.stop()
    return id
  })
  await d.waitForFunction(id => rows[id]?.status === 'synced', third)
  assert.equal(parts.get(third).get(0).length, 4 * 1024 * 1024)
  assert.equal(parts.get(third).get(1).length, 432)
  console.log('Passed oversized event split and hash verification.')
  const [phoneCopy] = await Promise.all([
    d.waitForEvent('download'),
    d.evaluate(async id => {
      window.showSaveFilePicker = undefined
      await vault.download(id)
    }, third)
  ])
  assert.match(phoneCopy.suggestedFilename(),/\.webm$/)
  assert.deepEqual(await readFile(await phoneCopy.path()), finished.get(third).file)
  console.log('Passed byte-exact multi-batch download with the file picker unavailable.')

  const fourth = await d.evaluate(() => begin(3840, 2160))
  await d.waitForFunction(id => rows[id]?.parts >= 2, fourth)
  await d.evaluate(() => vault.stop())
  await d.waitForFunction(id => rows[id]?.status === 'synced', fourth)
  probe(finished.get(fourth).file, 3840, 2160)
  console.log('Passed synthetic 3840 by 2160 capture and decode.')

  const reconnect = await d.evaluate(() => begin())
  await d.waitForFunction(id => rows[id]?.uploaded > 0, reconnect)
  await context.setOffline(true)
  await d.waitForFunction(id => rows[id].parts >= rows[id].uploaded + 2 && rows[id].error, reconnect)
  assert.equal(await d.evaluate(id => rows[id].status, reconnect), 'recording')
  await d.evaluate(() => vault.stop())
  await context.setOffline(false)
  await d.waitForFunction(id => rows[id]?.status === 'synced', reconnect)
  assert.equal(finished.get(reconnect).meta.interrupted, false)
  probe(finished.get(reconnect).file)
  console.log('Passed network loss during recording and automatic resume on reconnection.')

  missingAck = 'part'
  const unconfirmed = await d.evaluate(() => begin())
  await d.waitForFunction(id => rows[id]?.parts && rows[id].error && !rows[id].uploaded, unconfirmed)
  await d.evaluate(() => vault.stop())
  missingAck = 'finish'
  await d.waitForFunction(id => {
    const row = rows[id]
    return row.status === 'pending' && row.uploaded === row.parts && row.error
  }, unconfirmed)
  await assert.rejects(d.evaluate(id => vault.remove(id), unconfirmed), /complete server copy/)
  missingAck = null
  await d.waitForFunction(id => rows[id]?.status === 'synced', unconfirmed)
  probe(finished.get(unconfirmed).file)
  console.log('Passed HTML 200 and negative JSON acknowledgement retries without premature deletion or completion.')

  const fifth = await d.evaluate(() => begin())
  await d.waitForFunction(id => rows[id]?.parts >= 1, fifth)
  await d.evaluate(() => {
    const add = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'parts') throw new DOMException('Synthetic disk failure', 'QuotaExceededError')
      return add.apply(this, args)
    }
  })
  await d.waitForFunction(id => rows[id]?.status === 'synced' && rows[id].unsaved, fifth)
  assert.equal(finished.get(fifth).meta.interrupted, true)
  await assert.rejects(d.evaluate(id => vault.remove(id), fifth), /unsaved/)
  const emergencySize = await d.evaluate(async id => {
    let bytes = 0
    window.showSaveFilePicker = async () => ({
      createWritable: async () => ({write: part => { bytes += part.size }, close: () => {}})
    })
    await vault.download(id)
    return bytes
  }, fifth)
  assert(emergencySize > finished.get(fifth).file.length)
  console.log('Passed disk failure stop and emergency export of the unwritten end.')
  assert.deepEqual(browserErrors, [])
} finally {
  await browser.close()
  server.close()
}
