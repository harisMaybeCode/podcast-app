// The database is the source of truth. Network retries never touch the capture stream.
const PART_SIZE = 4 * 1024 * 1024
const browserHint = 'Open the link in Safari 18.4 or newer on iPhone, Chrome on Android, or Chrome or Edge on a computer.'
const recordingLock = id => 'gah-record:' + id
const uploadLock = id => 'gah-upload:' + id
const partRange = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])

function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('gah-recordings', 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('tracks', {keyPath: 'id'})
      req.result.createObjectStore('parts')
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => resolve(req.result)
  })
}

function read(db, store, key) {
  return new Promise((resolve, reject) => {
    const table = db.transaction(store).objectStore(store)
    const req = key === undefined ? table.getAll() : table.get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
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
    tx.oncomplete = () => resolve(row)
    tx.onabort = () => reject(tx.error || new Error('Could not write to browser storage.'))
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

async function request(row, path, body, headers, direct) {
  const url = '/api/rooms/' + encodeURIComponent(row.room) + '/tracks/' + row.id + path
  // The opt-in Mac test sends originals only to the host via the call.
  // Persist that decision across reloads, even before /api/config is available.
  const response = row.direct ? await direct(row, path, body, headers) : await fetch(url, {
    method: path === '/finish' ? 'POST' : 'PUT',
    body, headers: {...headers, Authorization: 'Bearer ' + row.token},
    signal: AbortSignal.timeout(120000), priority: 'low', redirect: 'error'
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

async function sendPart(row, blob, direct) {
  if (!blob) throw new Error('A local part is missing.')
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  await request(row, '/parts/' + row.uploaded, blob, {
    'Content-Type': 'application/octet-stream', 'X-SHA256': digest, 'X-Take': row.take
  }, direct)
}

export class Vault {
  constructor(onChange = () => {}) {
    this.onChange = onChange
    this.rows = new Map()
    this.jobs = new Set()
    this.delays = new Map()
    this.tails = new Map()
  }

  async init() {
    if (!window.isSecureContext) throw new Error('Open the secure HTTPS invitation to enable local backups.')
    if (!navigator.locks?.request || !window.indexedDB || !window.BroadcastChannel ||
        !window.crypto?.randomUUID || !window.crypto?.subtle || !window.AbortSignal?.timeout) {
      throw new Error('This browser cannot back up recordings locally. ' + browserHint)
    }
    try {
      this.db = await openDatabase()
      this.channel = new BroadcastChannel('gah-recordings')
    } catch {
      throw new Error('Allow site storage and use a regular browser tab for local backups. ' + browserHint)
    }
    this.channel.onmessage = ({data: id}) => this.refresh(id).catch(console.error)
    window.addEventListener('online', () => {
      for (const id of this.rows.keys()) this.retry(id).catch(console.error)
    })
    window.addEventListener('pagehide', () => {
      if (this.session) this.end(this.session, 'The recording page closed.')
    })
    for (const row of await read(this.db, 'tracks')) {
      this.publish(row)
      await this.recover(row.id)
    }
    return Array.from(this.rows.values())
  }

  publish(row) {
    const {token, ...visible} = row
    if ((this.rows.get(row.id)?.version || 0) > row.version) return
    const delay = this.delays.get(row.id)
    if (delay && visible.status !== 'synced') {
      visible.error = visible.error || delay.message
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
    const row = await read(this.db, 'tracks', id)
    if (row) return this.publish(row)
    const old = this.rows.get(id)
    if (this.rows.delete(id)) this.onChange({...old, deleted: true})
  }

  async change(id, update) {
    const row = await write(this.db, id, update)
    if (row) this.publish(row)
    else await this.refresh(id)
    this.channel.postMessage(id)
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
    const session = {id, recorder, writes: Promise.resolve()}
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
        bytes: 0, parts: 0, uploaded: 0, status: 'recording', interrupted: false
      }))
      recorder.ondataavailable = ({data}) => {
        if (!data.size) return
        session.writes = session.writes.then(() => this.save(session, data))
      }
      recorder.onerror = event => this.end(session, event.error?.message || 'The browser encoder stopped.')
      recorder.onstop = () => this.finish(session)
      recorder.start(1000)
      session.disconnected = () => this.end(session, 'An input disconnected. Check the end of the file.')
      for (const track of stream.getTracks()) track.addEventListener('ended', session.disconnected)
      if (session.stopping) recorder.stop()
      return row
    } catch (error) {
      this.session = null
      session.resolve()
      if (this.rows.has(id)) await this.change(id, () => null)
      throw error
    }
  }

  async save(session, data) {
    const {id} = session
    if (this.tails.has(id)) return this.tails.get(id).push(data)
    try {
      await this.change(id, (row, parts) => {
        for (let offset = 0; offset < data.size; offset += PART_SIZE) {
          parts.add(data.slice(offset, offset + PART_SIZE), [id, row.parts++])
        }
        row.bytes += data.size
        return row
      })
      this.queue(id)
    } catch {
      // Do not continue indefinitely in RAM when disk fills up. Keep just the
      // unwritten suffix for an immediate emergency export from this tab.
      this.tails.set(id, [data])
      session.reason = 'Local storage failed. Only the saved prefix can be uploaded.'
      this.end(session, session.reason)
    }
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
    if (!row?.parts || row.status === 'synced' || row.status === 'error' || this.jobs.has(id) || this.delays.get(id)?.waiting) return
    if (row.status === 'recording' && row.uploaded >= row.parts) return
    this.jobs.add(id)
    navigator.locks.request(uploadLock(id), {ifAvailable: true}, async lock => {
      if (lock) await this.upload(id)
      else await this.refresh(id)
      return !!lock
    }).then(owned => {
      this.jobs.delete(id)
      // A part may have arrived just as the upload worker was exiting.
      if (owned) this.queue(id)
      else setTimeout(() => this.queue(id), 8000)
    }).catch(error => {
      this.jobs.delete(id)
      const attempt = (this.delays.get(id)?.attempt || 0) + 1
      const blocked = [400, 401, 403, 404, 410, 413, 415, 422].includes(error.status)
      const message = error.status === 507
        ? 'Server storage full. Save a local copy. Upload will retry.'
        : blocked ? error.message + ' Save a local copy.' : 'Upload paused. Retrying automatically.'
      const delay = {attempt, blocked, message, waiting: true}
      this.delays.set(id, delay)
      this.refresh(id).catch(console.error)
      if (!blocked) delay.timer = setTimeout(() => {
        delay.waiting = false
        this.queue(id)
      }, Math.min(60000, 1000 * 2 ** (attempt - 1)))
    })
  }

  async upload(id) {
    while (true) {
      const row = await read(this.db, 'tracks', id)
      if (!row || row.status === 'synced' || !row.parts) {
        await this.refresh(id)
        return
      }
      if (row.uploaded < row.parts) {
        await sendPart(row, await read(this.db, 'parts', [id, row.uploaded]), this.directUpload)
        this.delays.delete(id)
        await this.change(id, current => {
          current.uploaded++
          return current
        })
      } else {
        if (row.status === 'recording') return
        const {take, name, startedAt, mime, bytes, parts, interrupted} = row
        try {
          await request(row, '/finish', JSON.stringify({take, name, startedAt, mime, bytes, parts, interrupted}), {
            'Content-Type': 'application/json'
          }, this.directUpload)
        } catch (error) {
          if (error.status === 409 && Number.isInteger(error.missing) && error.missing >= 0 && error.missing < parts) {
            await this.change(id, current => ({...current, uploaded: error.missing}))
          }
          throw error
        }
        this.delays.delete(id)
        await this.change(id, current => {
          current.status = 'synced'
          delete current.token
          return current
        })
        return
      }
    }
  }

  async retry(id) {
    clearTimeout(this.delays.get(id)?.timer)
    this.delays.delete(id)
    await this.refresh(id)
    if (this.rows.get(id)?.status === 'recording' && this.session?.id !== id) return this.recover(id)
    this.queue(id)
  }

  async download(id) {
    const row = this.rows.get(id)
    const tail = this.tails.get(id) || []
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
    // On phones, compose the IndexedDB Blob references in batches. Never
    // decode the recording into an ArrayBuffer or base64 string in JS memory.
    const blocks = [], batch = []
    let batchBytes = 0
    try {
      for (let i = 0; i < row.parts + tail.length; i++) {
        const part = i < row.parts ? await read(this.db, 'parts', [id, i]) : tail[i - row.parts]
        if (!part) throw new Error('A local part is missing. Check the server copy.')
        if (output) await output.write(part)
        else {
          batch.push(part)
          batchBytes += part.size
          if (batchBytes >= 16 * 1024 * 1024 || batch.length >= 64) {
            blocks.push(new Blob(batch))
            batch.length = batchBytes = 0
          }
        }
      }
      if (output) {
        await output.close()
        this.tails.delete(id)
        await this.refresh(id)
      } else {
        const file = new Blob([...blocks, ...batch], {type: row.mime.split(';')[0]})
        if (file.size !== row.bytes + tail.reduce((sum, part) => sum + part.size, 0)) {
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
}
