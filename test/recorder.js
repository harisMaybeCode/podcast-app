// Run via node test/recorder.js. Uses Chrome and FFmpeg. No real devices or external traffic.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {chromium} from 'playwright-core'

const source = await readFile(new URL('../public/recorder.js', import.meta.url))
const reader = await readFile(new URL('../public/part-bytes.js', import.meta.url))
const parts = new Map(), finished = new Map()
const browserErrors = []
let offline = true, simulateLostPart = true, retryCount = 0, missingAck
const server = createServer(async (req, res) => {
  if (req.url === '/recorder.js') return res.writeHead(200, {'Content-Type': 'text/javascript'}).end(source)
  if (req.url === '/part-bytes.js') return res.writeHead(200, {'Content-Type': 'text/javascript'}).end(reader)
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
  await assert.rejects(b.evaluate(() => vault.canRemoveProject('demo')), /Finish recording/)
  await assert.rejects(b.evaluate(() => vault.removeProject('demo')), /Finish recording/)
  await a.waitForFunction(id => rows[id]?.parts >= 2, first)
  const stopped = await a.evaluate(() => vault.stop())
  assert.equal(stopped.status, 'pending')
  await assert.rejects(a.evaluate(id => vault.remove(id), first), /complete server copy/)
  await assert.rejects(a.evaluate(() => vault.canRemoveProject('demo')), /finish uploading/)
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
  assert(await d.evaluate(async id => {
    window.stored = async (store, key) => {
      const req = (await vault.database()).transaction(store).objectStore(store).get(key)
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    }
    return (await stored('parts', [id, 0])) instanceof ArrayBuffer
  }, third))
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

  const paused = await d.evaluate(async () => {
    const pending = begin()
    vault.setPaused(true)
    const id = await pending
    window.originalRecorder = vault.session.recorder
    if (originalRecorder.state !== 'paused') throw Error('Missed a pause issued during startup')
    vault.setPaused(false)
    vault.setPaused(false)
    return id
  })
  await d.waitForFunction(id => rows[id]?.parts >= 1, paused)
  assert.equal(await d.evaluate(() => {
    vault.setPaused(true)
    vault.setPaused(true)
    return originalRecorder.state
  }), 'paused')
  await d.waitForTimeout(300)
  await d.evaluate(() => vault.setPaused(false))
  await d.waitForFunction(id => rows[id]?.parts >= 2, paused)
  assert(await d.evaluate(() => vault.session.recorder === originalRecorder && originalRecorder.state === 'recording'))
  await d.evaluate(() => {vault.setPaused(true); return vault.stop()})
  await d.waitForFunction(id => rows[id]?.status === 'synced', paused)
  await assert.rejects(d.evaluate(() => vault.setPaused(false)), /No active recording/)
  assert.equal(finished.get(paused).meta.interrupted, false)
  probe(finished.get(paused).file)
  console.log('Passed pause during startup, repeated pause/resume and stopping paused with a single decodable file.')

  // Legacy Safari-shaped track: 34 IDB Blobs, with a full 4 MiB slice at
  // index 9. Simulate a stuck request for the next part even after abort.
  await d.bringToFront()
  const stalled = await d.evaluate(async () => {
    window.seedLegacy = async (bad = []) => {
      const id = crypto.randomUUID()
      await vault.change(id, (_, parts) => {
        let bytes = 0
        for (let i=0; i<34; i++) {
          const value = new Uint8Array(i === 9 || i === 10 ? 4194304 : 32).fill(i)
          bytes += value.byteLength
          parts.add(bad.includes(i) ? new Blob() : new Blob([value]), [id, i])
        }
        return {id, room:'demo', role:'guest', take:crypto.randomUUID(), name:'Test',
          token:'test-token', startedAt:Date.now(), mime:'video/webm', bytes,
          parts:34, uploaded:0, status:'pending', interrupted:false}
      })
      return id
    }
    const id = await seedLegacy()
    window.realFetch = window.fetch
    window.signals = []
    window.blobUploads = 0
    window.fetch = (url, opts) => {
      if (opts?.method === 'PUT' && !(opts.body instanceof ArrayBuffer)) blobUploads++
      if (url.endsWith('/' + id + '/parts/10')) {
        signals.push(opts.signal)
        if (signals.length < 4) return new Promise(() => {})
      }
      return realFetch(url, opts)
    }
    await vault.retry(id)
    return id
  })
  await d.waitForFunction(() => signals.length === 1)
  assert.equal(await d.evaluate(id => rows[id].uploaded, stalled), 10)
  assert.equal(parts.get(stalled).get(9).length, 4194304)
  await d.evaluate(id => vault.retry(id), stalled)
  await d.waitForFunction(() => signals.length === 2, null, {timeout: 3000})
  await d.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await d.waitForFunction(() => signals.length === 3, null, {timeout: 3000})
  await d.evaluate(() => window.dispatchEvent(new Event('online')))
  await d.waitForFunction(id => rows[id]?.status === 'synced', stalled)
  assert.deepEqual(await d.evaluate(() => {
    window.fetch = realFetch
    return [blobUploads, signals.map(signal => signal.aborted)]
  }), [0,[true,true,true,false]])
  assert.equal(finished.get(stalled).file.length, 2 * 4194304 + 32 * 32)
  console.log('Passed hosted ArrayBuffer upload from legacy Blobs and immediate manual, foreground and online recovery at 10/34.')

  const sparse = await d.evaluate(async () => {
    const id = await seedLegacy([10,17])
    await vault.retry(id)
    return id
  })
  await d.waitForFunction(id => rows[id]?.status === 'error', sparse)
  const gap = await d.evaluate(async id => {
    const raw = await stored('tracks', id)
    const {uploaded, recovered, unreadable, error} = rows[id]
    return {cursor:raw.uploaded, uploaded, recovered, unreadable, error, stored:(await stored('parts',[id,10])).size}
  }, sparse)
  assert.match(gap.error, /part 11/)
  assert.deepEqual({...gap,error:undefined}, {cursor:10, uploaded:32, recovered:22, unreadable:2, stored:0, error:undefined})
  assert.equal(finished.has(sparse), false)
  assert.equal(parts.get(sparse).size, 32)
  assert.equal(parts.get(sparse).get(33)[0], 33)
  assert.equal(parts.get(sparse).has(10), false)
  await assert.rejects(d.evaluate(id => vault.download(id), sparse), /local part 11/)
  await assert.rejects(d.evaluate(id => vault.remove(id), sparse), /complete server copy/)
  const before = retryCount
  await d.evaluate(async id => {
    // The local files become readable again. Leave the persisted progress intact.
    await vault.change(id, (row, parts) => {
      parts.put(new Blob([new Uint8Array(4194304).fill(10)]), [id,10])
      parts.put(new Blob([new Uint8Array(32).fill(17)]), [id,17])
      return row
    })
    await vault.retry(id)
  }, sparse)
  await d.waitForFunction(id => rows[id]?.status === 'synced', sparse)
  assert.equal(retryCount, before)
  assert.deepEqual(finished.get(sparse).file, finished.get(stalled).file)
  assert.equal(await d.evaluate(id => rows[id].unreadable, sparse), 0)
  console.log('Passed recovery of every later part after two unreadable Blobs, no premature finish, and retry of only the missing indices.')

  const conflict = await d.evaluate(async () => {
    const id = await seedLegacy()
    window.conflicts = 0
    window.fetch = (url, opts) => {
      if (url.endsWith('/' + id + '/parts/0')) {
        conflicts++
        return Promise.resolve(Response.json({error:'Conflict'}, {status:409}))
      }
      return realFetch(url,opts)
    }
    await vault.retry(id)
    return id
  })
  await d.waitForFunction(id => rows[id]?.status === 'error', conflict)
  assert.match(await d.evaluate(id => rows[id].error, conflict), /Part 1.*HTTP 409/)
  await d.evaluate(() => window.dispatchEvent(new Event('online')))
  await d.waitForTimeout(1200)
  assert.equal(await d.evaluate(() => conflicts), 1)
  await d.evaluate(async id => {
    window.fetch = (url, opts) => {
      if (!window.waiting && url.endsWith('/' + id + '/parts/0')) {
        window.waiting = opts.signal
        return new Promise(() => {})
      }
      return realFetch(url,opts)
    }
    await vault.retry(id)
  }, conflict)
  await d.waitForFunction(() => window.waiting !== undefined)
  const other = await openVault()
  await other.evaluate(id => vault.retry(id), conflict)
  await Promise.all([other,d].map(p => p.waitForFunction(id => rows[id]?.status === 'synced', conflict)))
  assert(await d.evaluate(() => {window.fetch = realFetch; return waiting.aborted}))
  assert.equal(retryCount, before)
  assert.deepEqual(finished.get(conflict).file, finished.get(stalled).file)
  console.log('Passed terminal conflict stop and cross-tab retry of a stuck worker without duplicate uploads.')

  const project = await d.evaluate(async () => {
    const room = crypto.randomUUID()
    const ids = []
    for (let i=0; i<4; i++) {
      const id = crypto.randomUUID()
      ids.push(id)
      const n = i === 2 ? 0 : 2
      await vault.change(id, (_, parts) => {
        for (let p=0; p<n; p++) parts.put(new Uint8Array([i,p]).buffer, [id,p])
        return {id, room:i === 3 ? room + '-other' : room, role:i === 1 ? 'guest' : 'host',
          parts:n, uploaded:n, bytes:2*n, status:n ? 'synced' : 'error'}
      })
    }
    return {room, ids}
  })
  await other.waitForFunction(({ids}) => ids.every(id => rows[id]), project)
  assert(await d.evaluate(({room}) => vault.canRemoveProject(room), project))
  // Change the real database without broadcasting, as if a session had
  // changed on another tab while the host was waiting for the server.
  await other.evaluate(async ({room,ids}) => {
    const tx = (await vault.database()).transaction('tracks','readwrite')
    tx.objectStore('tracks').put({id:ids[1], room, parts:2, bytes:4, uploaded:1, status:'pending'})
    await new Promise(resolve => {tx.oncomplete = resolve})
  }, project)
  await assert.rejects(d.evaluate(({room}) => vault.canRemoveProject(room), project), /finish uploading/)
  await assert.rejects(d.evaluate(({room}) => vault.removeProject(room), project), /finish uploading/)
  await d.evaluate(async ({ids}) => {
    await vault.change(ids[1], row => ({...row,status:'synced',uploaded:2}))
  }, project)
  // Abort halfway through a multi-row operation. No notifications or data
  // removal should survive the transaction rollback.
  await assert.rejects(d.evaluate(async ({room}) => {
    const remove = IDBObjectStore.prototype.delete
    let count = 0
    IDBObjectStore.prototype.delete = function (...args) {
      if (this.name === 'tracks' && ++count === 2) throw Error('Synthetic deletion failure')
      return remove.apply(this,args)
    }
    try { await vault.removeProject(room) }
    finally { IDBObjectStore.prototype.delete = remove }
  }, project), /Synthetic deletion failure/)
  assert(await d.evaluate(async ({ids}) => {
    for (const id of ids) {
      if (!rows[id] || !await stored('tracks', id)) return false
      if (id !== ids[2] && !await stored('parts',[id,1])) return false
    }
    return true
  }, project))
  assert(await d.evaluate(({room}) => vault.removeProject(room), project))
  await Promise.all([other,d].map(p => p.waitForFunction(({ids}) =>
    ids.slice(0,3).every(id => !rows[id]) && !!rows[ids[3]], project)))
  assert(await d.evaluate(async ({ids}) => {
    for (const id of ids.slice(0,3)) {
      if (await stored('tracks',id) || await stored('parts',[id,0]) || await stored('parts',[id,1])) return false
    }
    return !!await stored('tracks',ids[3]) && !!await stored('parts',[ids[3],1])
  }, project))
  console.log('Passed manual project deletion with live preflight, atomic rollback, exact room filtering and notification in both tabs.')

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
  await assert.rejects(d.evaluate(() => vault.canRemoveProject('demo')), /unsaved/)
  await assert.rejects(other.evaluate(() => vault.removeProject('demo')), /unsaved/)
  const emergencySize = await d.evaluate(async id => {
    let bytes = 0
    window.showSaveFilePicker = async () => ({
      createWritable: async () => ({write: part => { bytes += part.byteLength }, close: () => {}})
    })
    await vault.download(id)
    return bytes
  }, fifth)
  assert(emergencySize > finished.get(fifth).file.length)
  assert(await other.evaluate(() => vault.canRemoveProject('demo')))
  await other.close()
  console.log('Passed disk failure stop and emergency export of the unwritten end.')
  assert.deepEqual(browserErrors, [])
} finally {
  await browser.close()
  server.close()
}
