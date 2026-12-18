// The database is the source of truth. Network retries never touch the capture stream.
import {partBytes} from './part-bytes.js'

const PART_SIZE = 4 * 1024 * 1024
const browserHint = 'Open the link in Safari 18.4 or newer on iPhone, Chrome on Android, or Chrome or Edge on a computer.'
const recordingLock = id => 'gah-record:' + id
const uploadLock = id => 'gah-upload:' + id
const unsavedLock = room => 'gah-unsaved:' + room
const partRange = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])

function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('gah-recordings', 1)
    const timer = setTimeout(() => {
      req.onsuccess = () => req.result.close()
      reject(new Error('Browser storage did not open.'))
    }, 20000)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('tracks', {keyPath: 'id'})
      req.result.createObjectStore('parts')
    }
    req.onerror = () => { clearTimeout(timer); reject(req.error) }
    req.onsuccess = () => { clearTimeout(timer); resolve(req.result) }
  })
}

function read(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store)
    const table = tx.objectStore(store)
    const req = key === undefined ? table.getAll() : table.get(key)
    const timer = setTimeout(() => {
      try { tx.abort() } catch {}
      reject(new Error('Browser storage did not respond.'))
    }, 20000)
    req.onsuccess = () => {
      clearTimeout(timer)
      try { resolve(req.result) } catch (error) { reject(error) }
    }
    tx.onabort = () => { clearTimeout(timer); reject(tx.error || new Error('Browser storage read failed.')) }
  })
}

// Store bytes and update the manifest in one durable transaction. Always read the
// latest row inside the transaction since capture and upload advance independently.
function write(db, id, update) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['tracks', 'parts'], 'readwrite', {durability: 'strict'})
    const tracks = tx.objectStore('tracks')
    const req = tracks.get(id)
    let row
    const timer = setTimeout(() => {
      // Only report a failed write once abort succeeds. A committed part
      // must not also be included in the emergency in-memory suffix.
      try { tx.abort() } catch { return }
      reject(new Error('Browser storage did not respond.'))
    }, 30000)
    tx.oncomplete = () => { clearTimeout(timer); resolve(row) }
    tx.onabort = () => { clearTimeout(timer); reject(tx.error || new Error('Could not write to browser storage.')) }
    req.onsuccess = () => {
      try {
        row = update(req.result, tx.objectStore('parts'))
        if (row) {
          row.version = (row.version || 0) + 1
          tracks.put(row)
        } else tracks.delete(id)
      } catch (error) {
        reject(error)
        tx.abort()
      }
    }
  })
}

export function encodingRates({width=1920,height=1080,frameRate=30}) {
  const videoBitsPerSecond=Math.round(Math.max(3000000,Math.min(80000000,width*height*frameRate*0.18)))
  return {videoBitsPerSecond,audioBitsPerSecond:192000}
}

function createRecorder(stream) {
  if (!window.MediaRecorder) throw new Error('Recording is unavailable in this browser. ' + browserHint)
  if (!stream) throw new Error('Enable your camera and microphone before recording.')
  const [camera] = stream.getVideoTracks()
  const audio = stream.getAudioTracks().length > 0
  if (!audio && !camera) throw new Error('Connect a camera or microphone before recording.')
  if (stream.getTracks().some(track => track.readyState !== 'live')) throw new Error('A device disconnected. Reconnect before recording.')
  const suffix = audio ? ',opus' : ''
  const candidates = camera
    ? ['video/webm;codecs=vp9' + suffix, 'video/webm;codecs=vp8' + suffix, 'video/webm']
    : ['audio/webm;codecs=opus', 'audio/webm']
  // Preserve the negotiated camera dimensions. This is independent of the call bitrate.
  const rates = camera ? encodingRates(camera.getSettings()) : {audioBitsPerSecond: 192000}
  for (const mimeType of candidates) {
    try {
      if (MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mimeType)) continue
      // Some mobile implementations accept the type probe but reject the
      // codec combination for this stream. Try the browser's WebM default last.
      const recorder = new MediaRecorder(stream, {...rates, mimeType})
      return {recorder, mime: recorder.mimeType || mimeType}
    } catch (error) {
      if (error.name === 'SecurityError') throw new Error('Allow camera and microphone access. ' + browserHint)
    }
  }
  throw new Error('This browser could not set up WebM recording. ' + browserHint)
}

// Use the exact same constructor as a real take, without starting an encoder
// or writing media before the guest consents and the host starts a take.
export function checkRecorder(stream) {
  return createRecorder(stream).mime
}

// A suspended browser can leave fetch or response.json pending even after an
// abort. Race the whole operation, never a write to the local part cursor.
async function attempt(job, operation) {
  const controller = new AbortController()
  job.controllers.add(controller)
  const {signal} = controller
  const timer = setTimeout(() => controller.abort(new DOMException('Upload timed out.', 'TimeoutError')), 120000)
  try {
    return await Promise.race([
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true})),
      operation(signal)
    ])
  } finally {
    clearTimeout(timer)
    job.controllers.delete(controller)
  }
}

async function request(row, path, body, headers, direct, signal) {
  const url = '/api/rooms/' + encodeURIComponent(row.room) + '/tracks/' + row.id + path
  // The opt-in Mac test sends originals only to the host via the call.
  // Persist that decision across reloads, even before /api/config is available.
  const response = row.direct ? await direct(row, path, body, headers) : await fetch(url, {
    method: path === '/finish' ? 'POST' : 'PUT',
    body, headers: {...headers, Authorization: 'Bearer ' + row.token},
    signal, priority: row.status === 'recording' ? 'low' : 'auto', redirect: 'error'
  })
  // A tunnel or captive portal can return HTML with a successful HTTP status.
  // Keep the part cursor and credentials until the studio confirms the write.
  const reply = await response.json().catch(() => null)
  if (response.ok && reply?.ok === true) return
  if (response.ok || (typeof reply?.error !== 'string' && !Number.isInteger(reply?.missing))) {
    // Unknown intermediary replies are retryable, even an HTML 403 or 404.
    throw new Error('The studio did not confirm the upload.')
  }
  const error = new Error('Upload returned HTTP ' + response.status + '.')
  error.status = response.status
  error.missing = reply.missing
  throw error
}

async function sendPart(row, index, bytes, direct, signal) {
  // Upload exactly the bytes we hashed. Fetching the IndexedDB Blob itself
  // would make Safari open the backing file a second time.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  signal.throwIfAborted()
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  await request(row, '/parts/' + index, bytes, {
    'Content-Type': 'application/octet-stream', 'X-SHA256': digest, 'X-Take': row.take,
    ...(row.status !== 'recording' && row.bytes > 0 ? {'X-Track-Bytes': String(row.bytes)} : {})
  }, direct, signal)
}

export class Vault {
  constructor(onChange = () => {}) {
    this.onChange = onChange
    this.rows = new Map()
    this.jobs = new Map()
    this.repairs = new Map()
    this.delays = new Map()
    this.tails = new Map()
  }

  async database() {
    if (!this.connection) {
      this.connection = openDatabase().then(db => {
        db.onclose = () => { this.connection = null }
        return db
      }).catch(error => {
        this.connection = null
        throw error
      })
    }
    return this.connection
  }

  async init() {
    if (!window.isSecureContext) throw new Error('Open the secure HTTPS invitation to enable local backups.')
    if (!navigator.locks?.request || !window.indexedDB || !window.BroadcastChannel ||
        !window.crypto?.randomUUID || !window.crypto?.subtle || !window.AbortSignal?.timeout) {
      throw new Error('This browser cannot back up recordings locally. ' + browserHint)
    }
    try {
      await this.database()
      this.channel = new BroadcastChannel('gah-recordings')
    } catch {
      throw new Error('Allow site storage and use a regular browser tab for local backups. ' + browserHint)
    }
    this.channel.onmessage = ({data}) => {
      if (typeof data === 'string') this.refresh(data).catch(console.error)
      else if (data?.retry && this.jobs.has(data.retry)) this.restart(data.retry)
    }
    const wake = () => {
      for (const row of this.rows.values()) {
        if (row.parts && row.status !== 'synced' && !this.delays.get(row.id)?.terminal) {
          this.retry(row.id, false).catch(console.error)
        }
      }
    }
    window.addEventListener('online', wake)
    window.addEventListener('pageshow', event => { if (event.persisted) wake() })
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake() })
    window.addEventListener('pagehide', () => {
      if (this.session) this.end(this.session, 'The recording page closed.')
    })
    for (const row of await read(await this.database(), 'tracks')) {
      this.publish(row)
      await this.recover(row.id)
    }
    return Array.from(this.rows.values())
  }

  publish(row) {
    const {token, sentAhead, ...visible} = row
    if ((this.rows.get(row.id)?.version || 0) > row.version) return
    if (row.status === 'synced') {
      clearTimeout(this.delays.get(row.id)?.timer)
      this.delays.delete(row.id)
      this.repairs.delete(row.id)
    }
    const delay = this.delays.get(row.id)
    // Keep uploaded in IndexedDB as the first unconfirmed index, including
    // for older tabs. Only the UI counts confirmed parts beyond a gap.
    visible.recovered = sentAhead?.filter(index => index > row.uploaded).length || 0
    visible.uploaded += visible.recovered
    const unreadable = this.jobs.get(row.id)?.unreadable || delay?.unreadable
    visible.unreadable = row.status === 'synced' ? 0 : unreadable?.length || 0
    if (visible.unreadable && row.status !== 'synced') {
      visible.error = 'Could not read part ' + (unreadable[0] + 1) + '. Sending the remaining parts.'
    }
    if (delay && visible.status !== 'synced') {
      visible.error = delay.message || visible.error
      if (delay.blocked && visible.status !== 'recording') visible.status = 'error'
    }
    if (this.tails.has(row.id)) {
      visible.unsaved = true
      visible.error = 'Browser storage failed. Download now before closing this tab to save the last seconds.'
    }
    this.rows.set(row.id, visible)
    try { this.onChange({...visible}) } catch (error) { console.error(error) }
  }

  async refresh(id) {
    const row = await read(await this.database(), 'tracks', id)
    if (row) return this.publish(row)
    this.forget(id)
  }

  forget(id) {
    clearTimeout(this.delays.get(id)?.timer)
    this.delays.delete(id)
    this.repairs.delete(id)
    const old = this.rows.get(id)
    if (this.rows.delete(id)) {
      try { this.onChange({...old, deleted: true}) } catch (error) { console.error(error) }
    }
  }

  async change(id, update) {
    const row = await write(await this.database(), id, update)
    if (row) this.publish(row)
    else await this.refresh(id)
    // A notification failure cannot undo a committed IndexedDB write.
    try { this.channel.postMessage(id) } catch {}
    return this.rows.get(id)
  }

  async recover(id) {
    if (this.rows.get(id)?.status === 'recording') {
      // A reload cannot finalize a track still being written in a different tab.
      const ownerGone = await navigator.locks.request(recordingLock(id), {ifAvailable: true}, async lock => {
        if (!lock) return false
        await this.change(id, row => {
          if (row?.status === 'recording') {
            row.status = row.parts ? 'interrupted' : 'error'
            row.interrupted = true
            row.error = row.parts ? 'Recording interrupted. Check the end of the file.' : 'No media reached local storage.'
          }
          return row
        })
        return true
      })
      if (!ownerGone) {
        setTimeout(() => this.recover(id).catch(console.error), 15000)
        return
      }
    }
    this.queue(id)
  }

  async start(stream, {room, role, token, take, name, direct = false, startedAt = Date.now()}) {
    if (this.session) throw new Error('A recording is already in progress.')
    const {recorder, mime} = createRecorder(stream)
    const id = crypto.randomUUID()
    const session = {id, room, recorder, writes: Promise.resolve()}
    this.session = session
    session.done = new Promise(resolve => { session.resolve = resolve })
    // Keep ownership through the final dataavailable event and its database commit.
    const acquired = new Promise((resolve, reject) => {
      navigator.locks.request(recordingLock(id), () => {
        resolve()
        return session.done
      }).catch(reject)
    })
    try {
      await acquired
      navigator.storage?.persist?.().catch(() => {})
      const row = await this.change(id, () => ({
        id, room, role, token, take, name, direct, startedAt, mime,
        bytes: 0, parts: 0, uploaded: 0, uploadedBytes: 0, status: 'recording', interrupted: false
      }))
      recorder.ondataavailable = ({data}) => {
        if (!data.size) return
        session.writes = session.writes.then(() => this.save(session, data))
      }
      recorder.onerror = event => this.end(session, event.error?.message || 'The browser encoder stopped.')
      recorder.onstop = () => this.finish(session)
      recorder.start(1000)
      session.started = true
      session.disconnected = () => this.end(session, 'An input disconnected. Check the end of the file.')
      for (const track of stream.getTracks()) track.addEventListener('ended', session.disconnected)
      if (session.stopping) recorder.stop()
      else if (session.pauseRequested) this.setPaused(true)
      return row
    } catch (error) {
      if (session.started) {
        this.end(session, 'The browser could not pause recording.')
        await session.done
        throw error
      }
      this.session = null
      session.resolve()
      if (this.rows.has(id)) await this.change(id, () => null)
      throw error
    }
  }

  async save(session, data) {
    const {id} = session
    if (this.tails.has(id)) return this.tails.get(id).blobs.push(data)
    let offset = 0
    try {
      // An event after backgrounding can be much larger than one part.
      // Materialize at most 4 MiB at a time and commit it with its manifest.
      while (offset < data.size) {
        const length = Math.min(PART_SIZE, data.size - offset)
        const bytes = await partBytes(data.slice(offset, offset + length))
        if (bytes.byteLength !== length) throw new Error('Incomplete camera data.')
        await this.change(id, (row, parts) => {
          parts.add(bytes, [id, row.parts++])
          row.bytes += length
          return row
        })
        offset += length
        this.queue(id)
      }
    } catch {
      // Do not continue indefinitely in RAM when disk fills up. Keep just the
      // unwritten suffix for an immediate emergency export from this tab.
      // Another tab can see the synced prefix in IndexedDB but cannot see
      // this in-memory suffix. Protect the project until export or tab close.
      const tail = {room: session.room, blobs: [offset ? data.slice(offset) : data]}
      const saved = new Promise(resolve => { tail.release = resolve })
      this.tails.set(id, tail)
      tail.lock = navigator.locks.request(unsavedLock(session.room), {mode:'shared'}, () => saved).catch(console.error)
      session.reason = 'Local storage failed. Only the saved prefix can be uploaded.'
      this.end(session, session.reason)
    }
  }

  setPaused(paused) {
    const session = this.session
    if (!session || session.stopping) throw new Error('No active recording to pause or resume.')
    // start() may still be acquiring the lock and saving the initial row.
    if (!session.started) { session.pauseRequested = paused; return }
    const recorder = session.recorder
    if (recorder.state === 'inactive') throw new Error('The browser recorder stopped.')
    if (recorder.state === (paused ? 'paused' : 'recording')) return
    const action = paused ? 'pause' : 'resume'
    if (typeof recorder[action] !== 'function') throw new Error('This browser cannot ' + action + ' recording.')
    recorder[action]()
  }

  end(session, reason) {
    if (session.stopping) return
    session.stopping = true
    session.reason = reason
    if (session.recorder.state !== 'inactive') session.recorder.stop()
  }

  async stop() {
    const session = this.session
    if (!session) return
    this.end(session)
    return session.done
  }

  async finish(session) {
    const {id, recorder} = session
    for (const track of recorder.stream.getTracks()) track.removeEventListener('ended', session.disconnected)
    await session.writes
    const reason = session.reason || (!session.stopping && 'Recording stopped unexpectedly.')
    try {
      await this.change(id, row => {
        row.interrupted = !!reason || !row.parts
        row.status = !row.parts ? 'error' : reason ? 'interrupted' : 'pending'
        if (row.interrupted) row.error = reason || 'The browser recorded no media.'
        return row
      })
      this.queue(id)
    } catch {
      this.publish({...this.rows.get(id), status: 'error', interrupted: true, error: 'Storage failed. Download your local file before leaving.'})
    } finally {
      this.session = null
      session.resolve(this.rows.get(id))
    }
  }

  queue(id) {
    const row = this.rows.get(id)
    if (!row?.parts || row.status === 'synced' || this.jobs.has(id) || this.delays.get(id)?.waiting) return
    if (row.status === 'recording' && row.uploaded >= row.parts) return
    const job = {direct: row.direct, unreadable: [], controllers: new Set()}
    this.jobs.set(id, job)
    navigator.locks.request(uploadLock(id), {ifAvailable: true}, async lock => {
      if (lock) await this.upload(id, job)
      else await this.refresh(id)
      return !!lock
    }).then(owned => {
      this.jobs.delete(id)
      // A part may have arrived just as the upload worker was exiting.
      if (owned || job.restart) this.queue(id)
      else setTimeout(() => this.queue(id), 2500)
    }).catch(error => {
      this.jobs.delete(id)
      if (job.restart) return this.queue(id)
      const count = (this.delays.get(id)?.attempt || 0) + 1
      const {status} = error
      const terminal = [400, 401, 403, 404, 410, 413, 415, 422].includes(status) ||
        (status === 409 && !error.repair)
      const local = error.local && this.rows.get(id)?.status !== 'recording'
      const blocked = terminal || (local && count >= 2)
      const part = job.index === undefined ? 'Upload' : 'Part ' + (job.index + 1)
      let message
      if (error.local) {
        message = 'Could not read part ' + (job.unreadable[0] + 1) + ' on this device. ' +
          (blocked ? 'Keep the local recording. Reopen this page in the same browser and retry.' : 'Retrying from local storage.')
      } else if (status === 507) {
        message = 'Server storage full. Save a local copy. Upload will retry.'
      } else if (terminal) {
        message = part + ' rejected (HTTP ' + status + '). Save a local copy and contact the host.'
      } else if (job.direct) {
        message = 'Transfer interrupted. Keep both people in the room to retry.'
      } else if (error.name === 'TimeoutError') {
        message = part + ' timed out. Retrying automatically.'
      } else {
        message = part + ' not confirmed' + (status ? ' (HTTP ' + status + ')' : '') + '. Check your connection. Retrying automatically.'
      }
      const delay = {attempt: count, blocked, terminal, message, waiting: true, unreadable: job.unreadable}
      this.delays.set(id, delay)
      this.refresh(id).catch(console.error)
      if (!blocked) delay.timer = setTimeout(() => {
        if (this.delays.get(id) !== delay) return
        delay.waiting = false
        this.queue(id)
      }, Math.min(60000, 1000 * 2 ** (count - 1)))
    })
  }

  async storedBytes(id, index, count, signal) {
    const readAt = async i => read(await this.database(), 'parts', [id, i])
    return partBytes(await readAt(index), signal, {index, count, readAt})
  }

  async uploadPart(row, index, job) {
    const {id} = row
    let bytes
    try {
      bytes = await attempt(job, signal => this.storedBytes(id, index, row.parts, signal))
    } catch {
      if (job.restart) return
      job.unreadable.push(index)
      await this.refresh(id)
      return
    }
    if (job.restart) return
    await attempt(job, signal => sendPart(row, index, bytes, this.directUpload, signal))
    this.delays.delete(id)
    // Concurrent receipts can arrive out of order. Count each one exactly
    // once, but only move the durable cursor past a contiguous prefix.
    await this.change(id, current => {
      if (!current || current.status === 'synced') return current
      const sent = new Set(current.sentAhead)
      if (index < current.uploaded || sent.has(index)) return current
      sent.add(index)
      if (current.uploadedBytes !== undefined) current.uploadedBytes += bytes.byteLength
      while (sent.delete(current.uploaded)) current.uploaded++
      if (sent.size) current.sentAhead = [...sent]
      else delete current.sentAhead
      return current
    })
  }

  async uploadParts(row, index, job) {
    // A previous attempt can leave a long run of acknowledgements behind
    // one unreadable part. Skip the run without rereading the row per index.
    const ahead = new Set(row.sentAhead)
    while (index < row.parts && ahead.has(index)) index++
    // The direct data channel is ordered. Legacy tracks without byte counts
    // may require reading entire WebKit Blob events, so keep those serial too.
    const retry = this.delays.has(row.id)
    const recording = row.status === 'recording'
    const limit = row.direct || row.uploadedBytes === undefined || retry ? 1 : recording ? 2 : 3
    // Recheck the manifest frequently during capture to notice the final
    // size and switch priority. Test a failed part alone before ramping back up.
    const end = recording || retry ? Math.min(row.parts, index + limit) : row.parts
    let failure
    const worker = async () => {
      while (!job.restart && !failure && index < end) {
        const next = index++
        if (ahead.has(next)) continue
        try {
          await this.uploadPart(row, next, job)
        } catch (error) {
          if (!failure) {
            failure = error
            job.index = next
          }
        }
      }
    }
    // Keep the cross-tab lock until all started requests and their durable
    // writes settle, even after the first error or a manual retry.
    await Promise.all(Array.from({length: limit}, worker))
    if (failure) throw failure
    return index
  }

  async upload(id, job) {
    let index = 0
    while (!job.restart) {
      const row = await attempt(job, async () => read(await this.database(), 'tracks', id))
      if (job.restart) return
      if (!row || row.status === 'synced' || !row.parts) {
        await this.refresh(id)
        return
      }
      // A bad legacy Blob must not strand every later, readable part. Keep
      // holes in place and never send a finish until every index is confirmed.
      index = Math.max(index, row.uploaded)
      if (index < row.parts) {
        index = await this.uploadParts(row, index, job)
        continue
      }
      if (row.uploaded < row.parts) throw Object.assign(new Error('Unreadable local parts.'), {local: true})
      if (row.status === 'recording') return this.publish(row)
      job.index = undefined
      const {take, name, startedAt, mime, bytes, parts, interrupted} = row
      try {
        await attempt(job, signal => request(row, '/finish',
          JSON.stringify({take, name, startedAt, mime, bytes, parts, interrupted}),
          {'Content-Type': 'application/json'}, this.directUpload, signal))
      } catch (error) {
        if (error.status === 409 && Number.isInteger(error.missing) && error.missing >= 0 && error.missing < parts) {
          // A repeated rejection of the same repair needs manual intervention.
          const repairs = this.repairs.get(id) || new Set()
          if (!repairs.has(error.missing)) {
            repairs.add(error.missing)
            this.repairs.set(id, repairs)
            // Part sizes vary. Never claim bytes from the invalidated suffix.
            await this.change(id, current => ({
              ...current, uploaded: error.missing, sentAhead: [],
              uploadedBytes: error.missing === 0 ? 0 : undefined
            }))
            error.repair = true
          }
        }
        throw error
      }
      this.repairs.delete(id)
      this.delays.delete(id)
      await this.change(id, current => {
        current.status = 'synced'
        current.uploadedBytes = current.bytes
        delete current.token
        delete current.sentAhead
        return current
      })
      return
    }
  }

  restart(id) {
    const job = this.jobs.get(id)
    if (!job) return
    job.restart = true
    // Do not race an ordered data-channel transfer. Its own deadline and
    // acknowledgement complete before this worker releases the upload lock.
    if (!job.direct) for (const controller of job.controllers) controller.abort()
  }

  async retry(id, manual = true) {
    clearTimeout(this.delays.get(id)?.timer)
    this.delays.delete(id)
    if (manual) {
      this.repairs.delete(id)
      try { this.channel.postMessage({retry: id}) } catch {}
    }
    this.restart(id)
    await this.refresh(id)
    if (this.rows.get(id)?.status === 'recording' && this.session?.id !== id) return this.recover(id)
    this.queue(id)
  }

  async download(id) {
    const row = this.rows.get(id)
    const emergency = this.tails.get(id)
    const tail = emergency?.blobs || []
    if (!row || row.status === 'recording' || (!row.parts && !tail.length)) throw new Error('No finished local recording to save.')
    const filename = (row.name || row.role).replace(/[^\p{L}\p{N} _-]/gu, '_').slice(0, 60) + '-' + id.slice(0, 8) + '.webm'
    // Stream from disk to disk instead of materializing a multi-hour recording in RAM.
    let handle
    if (typeof window.showSaveFilePicker === 'function') {
      try { handle = await window.showSaveFilePicker({suggestedName: filename}) }
      catch (error) {
        // A cancelled picker must never trigger a second, unsolicited download.
        if (error.name !== 'NotSupportedError') throw error
      }
    }
    const output = handle && await handle.createWritable()
    // Rebuild legacy Blobs from validated bytes before combining them. A
    // missing backing file can silently make a Blob made from Blobs shorter.
    const blocks = [], batch = []
    let batchBytes = 0, total = 0
    const expected = row.bytes + tail.reduce((sum, part) => sum + part.size, 0)
    const append = async (part, number) => {
      let bytes
      try {
        bytes = part ? await partBytes(part) : await this.storedBytes(id, number - 1, row.parts)
      }
      catch { throw new Error('Could not read local part ' + number + '. Keep the recording and retry the upload.') }
      total += bytes.byteLength
      if (output) await output.write(bytes)
      else {
        batch.push(bytes)
        batchBytes += bytes.byteLength
        if (batchBytes >= 16 * 1024 * 1024 || batch.length >= 64) {
          blocks.push(new Blob(batch))
          batch.length = batchBytes = 0
        }
      }
    }
    try {
      for (let i = 0; i < row.parts; i++) {
        await append(null, i + 1)
      }
      for (const [i, part] of tail.entries()) {
        for (let offset = 0; offset < part.size; offset += PART_SIZE) {
          await append(part.slice(offset, offset + PART_SIZE), row.parts + i + 1)
        }
      }
      if (total !== expected) throw new Error('The saved size is incomplete. Keep the recording and retry the upload.')
      if (output) {
        await output.close()
        if (emergency) {
          emergency.release()
          await emergency.lock
          this.tails.delete(id)
        }
        await this.refresh(id)
      } else {
        const file = new Blob([...blocks, ...batch], {type: row.mime.split(';')[0]})
        if (file.size !== expected) {
          throw new Error('This browser could not assemble the full file. Keep this tab open and retry the upload.')
        }
        const link = document.createElement('a')
        link.href = URL.createObjectURL(file)
        link.download = filename
        link.hidden = true
        document.body.append(link)
        try { link.click() }
        finally {
          link.remove()
          setTimeout(() => URL.revokeObjectURL(link.href), 60000)
        }
      }
    } catch (error) {
      await output?.abort().catch(() => {})
      throw error
    }
  }

  async remove(id) {
    if (this.tails.has(id)) throw new Error('Save the unsaved audio and video before deleting.')
    await this.change(id, (row, parts) => {
      if (!row || (row.status !== 'synced' && !(row.status === 'error' && !row.parts))) {
        throw new Error('Wait for a complete server copy before deleting the local recording.')
      }
      parts.delete(partRange(id))
      return null
    })
    return true
  }

  canRemoveProject(roomId) {
    return this.projectTransaction(roomId, false)
  }

  // Called only after host confirmation and successful server deletion.
  removeProject(roomId) {
    return this.projectTransaction(roomId, true)
  }

  async projectTransaction(roomId, remove) {
    if (typeof roomId !== 'string' || !roomId.trim()) throw new Error('Choose a project to delete.')
    const db = await this.database()
    return navigator.locks.request(unsavedLock(roomId), {ifAvailable:true}, async lock => {
      if (!lock || [...this.tails.values()].some(tail => tail.room === roomId)) {
        throw new Error('Save the unsaved audio and video in the recording tab before deleting this project.')
      }
      // Never trust the UI snapshot, even after a successful preflight. A
      // recording may have started while waiting for the server response.
      const ids = await new Promise((resolve, reject) => {
        const tx = remove ? db.transaction(['tracks','parts'], 'readwrite', {durability:'strict'}) : db.transaction('tracks')
        const tracks = tx.objectStore('tracks')
        const req = tracks.getAll()
        let selected
        tx.oncomplete = () => resolve(selected)
        tx.onabort = () => reject(new Error('Could not access local project files. Check browser storage and retry.'))
        req.onsuccess = () => {
          try {
            const rows = req.result.filter(row => row.room === roomId)
            if (this.session?.room === roomId || rows.some(row => row.status === 'recording')) {
              throw new Error('Finish recording before deleting this project.')
            }
            if (rows.some(row => this.tails.has(row.id) || row.unsaved ||
                (row.status !== 'synced' && !(row.status === 'error' && !row.parts && !row.bytes)))) {
              throw new Error('Wait for all recordings to finish uploading before deleting this project.')
            }
            selected = rows.map(row => row.id)
            if (remove) {
              const parts = tx.objectStore('parts')
              for (const id of selected) {
                parts.delete(partRange(id))
                tracks.delete(id)
              }
            }
          } catch (error) {
            tx.abort()
            reject(error)
          }
        }
      })
      if (remove) {
        for (const id of ids) {
          this.forget(id)
          try { this.channel.postMessage(id) } catch {}
        }
      }
      return true
    })
  }
}
