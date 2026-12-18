import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, stat, statfs, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const CHUNK = /^(\d+)\.(\d+)\.([a-f0-9]{64})\.part$/
const MIME = /^(?:audio|video)\/(?:webm|mp4)(?: *; *codecs *= *(?:"[a-z0-9.,_ -]+"|[a-z0-9.,_ -]+))?$/i
const MAX_PARTS = 120000
const MAX_PART_BYTES = 4 * 1024 ** 2

const error = (status, message, extra) => Object.assign(new Error(message), { status }, extra)
const missing = index => error(409, 'Recording is missing a part.', { missing: index })
const digest = buffer => createHash('sha256').update(buffer).digest('hex')

function uuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw error(400, 'Invalid identifier.')
  return value
}

function limit(key, fallback) {
  const value = Number(process.env[key] ?? fallback)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${key}`)
  return value
}

function checkOwner({ room, id, role, take }, track) {
  uuid(room)
  uuid(id)
  uuid(take)
  if (!['host', 'guest'].includes(role)) throw error(400, 'Invalid role.')
  if (track && (role !== track.owner.role || take !== track.owner.take)) {
    throw error(403, 'This track belongs to another participant or take.')
  }
}

async function syncDir(dir) {
  const handle = await open(dir, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

// A success response always follows the durable rename. A crash can leave a
// temporary file, but never a visible partial chunk or incomplete metadata.
async function writeAtomic(dir, name, data) {
  const tmp = join(dir, `.${randomUUID()}.tmp`)
  const file = await open(tmp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(data)
      await file.sync()
    } finally { await file.close() }
    await rename(tmp, join(dir, name))
    await syncDir(dir)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

function summary(track) {
  const { owner, done, bytes, parts } = track
  if (track.archived) return { ...owner, ...done.meta, archived: true, complete: false }
  return {
    ...owner, ...done?.meta, bytes, parts: parts.size,
    complete: !!done && done.meta.bytes === bytes && done.meta.parts === parts.size,
  }
}

// A restored volume may contain a missing or truncated part. Keep its known
// digest so a retry can repair exactly those bytes without changing a take.
async function checkFiles(track, state) {
  async function check(index, part) {
    const info = await stat(join(track.dir, part.name)).catch(e => {
      if (e.code !== 'ENOENT') throw e
    })
    if (info?.size === part.size && info.isFile()) return
    track.damaged.set(index, part.hash)
    track.parts.delete(index)
    track.bytes -= part.size
    if (state) {
      state.bytes -= part.size
      state.count--
    }
  }
  let pending = []
  for (const [index, part] of track.parts) {
    pending.push(check(index, part))
    if (pending.length === 64) {
      await Promise.all(pending)
      pending = []
    }
  }
  await Promise.all(pending)
}

async function loadTrack(dir, room, id) {
  const names = await readdir(dir)
  for (const name of names) {
    if (name.startsWith('.') && name.endsWith('.tmp')) await unlink(join(dir, name))
  }
  if (!names.includes('owner.json')) {
    if (names.some(name => CHUNK.test(name))) throw new Error('Missing track ownership record.')
    return // crash during the very first write
  }
  const owner = JSON.parse(await readFile(join(dir, 'owner.json'), 'utf8'))
  checkOwner(owner)
  if (room !== owner.room || id !== owner.id) throw new Error('Invalid track ownership record.')
  const done = names.includes('complete.json')
    ? JSON.parse(await readFile(join(dir, 'complete.json'), 'utf8')) : null
  const archived = names.includes('archived.json')
  if (archived && !done) throw new Error('Missing archived recording metadata.')
  const parts = new Map()
  let bytes = 0
  for (const name of names) {
    const m = name.match(CHUNK)
    if (!m) continue
    const index = Number(m[1]), size = Number(m[2]), hash = m[3]
    if (index >= MAX_PARTS || size < 1 || size > MAX_PART_BYTES || parts.has(index)
      || (done && done.hashes[index] !== hash)) throw new Error('Invalid recording part on disk.')
    parts.set(index, { name, size, hash })
    bytes += size
  }
  const track = { dir, owner, done, archived, parts, bytes, damaged: new Map() }
  await checkFiles(track)
  return track
}

export function byteRange(header, size) {
  if (!header) return [0, size - 1]
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start <= end ? [start, end] : null
}

// One Node process owns the volume. Serialize mutations and snapshots so
// simultaneous retries cannot bypass quotas or compete for a new track ID.
// Downloads stream immutable parts outside the queue, without a second copy.
export class Storage {
  #tail = Promise.resolve()
  #rooms = new Map()
  #maxBytes = limit('MAX_ROOM_BYTES', 80 * 1024 ** 3)
  #reserve = limit('MIN_FREE_BYTES', 1024 ** 3)

  constructor(rootDir) {
    this.root = resolve(rootDir, 'media')
  }

  async #loadRoom(room) {
    const state = { tracks: new Map(), bytes: 0, count: 0 }
    const dir = join(this.root, room)
    const entries = await readdir(dir, { withFileTypes: true }).catch(e => {
      if (e.code === 'ENOENT') return []
      throw e
    })
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue
      const track = await loadTrack(join(dir, entry.name), room, entry.name)
      if (!track) continue
      state.tracks.set(entry.name, track)
      state.bytes += track.bytes
      state.count += track.parts.size
    }
    return state
  }

  #withRoom(room, fn) {
    uuid(room)
    const run = this.#tail.then(async () => {
      try {
        const state = this.#rooms.get(room) ?? await this.#loadRoom(room)
        this.#rooms.delete(room)
        this.#rooms.set(room, state)
        if (this.#rooms.size > 8) this.#rooms.delete(this.#rooms.keys().next().value)
        return await fn(state)
      } catch (e) {
        if (!e.status) this.#rooms.delete(room) // rebuild after an uncertain I/O result
        if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw error(507, 'Server storage full.')
        throw e
      }
    })
    this.#tail = run.then(() => {}, () => {})
    return run
  }

  async capacity(room) {
    return this.#withRoom(room, async state => {
      // The media subdirectory is created lazily on the first upload.
      const disk = await statfs(dirname(this.root))
      const serverBytes = Math.max(0, disk.bavail * disk.bsize - this.#reserve)
      const remaining = state.count >= 200000 || state.tracks.size >= 256
        ? 0 : Math.max(0, this.#maxBytes - state.bytes)
      return {serverBytes, roomBytes: Math.min(remaining, serverBytes)}
    })
  }

  async space() {
    const disk = await statfs(dirname(this.root))
    const freeBytes = disk.bavail * disk.bsize
    return {freeBytes, totalBytes:disk.blocks * disk.bsize, serverBytes:Math.max(0, freeBytes - this.#reserve)}
  }

  forget(room) {
    this.#rooms.delete(uuid(room))
  }

  async put({ room, id, role, take, index, hash, body, expectedBytes }) {
    const owner = { room, id, role, take }
    checkOwner(owner)
    if (typeof index === 'string' && /^(0|[1-9]\d*)$/.test(index)) index = Number(index)
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTS) throw error(400, 'Invalid part index.')
    if (!Buffer.isBuffer(body) || !body.length) throw error(400, 'Empty recording part.')
    if (body.length > MAX_PART_BYTES) throw error(413, 'Recording part exceeds 4 MiB.')
    if (hash !== digest(body)) throw error(422, 'Recording checksum mismatch.')

    return this.#withRoom(room, async state => {
      let track = state.tracks.get(id)
      checkOwner(owner, track)
      // The final size is available once capture stops. This optional, in-memory
      // hint is only for progress displays. Never use it to finalize a file.
      const progress = () => {
        if (!track.done && Number.isSafeInteger(expectedBytes) &&
            expectedBytes >= track.bytes && expectedBytes <= MAX_PARTS * MAX_PART_BYTES) {
          track.expectedBytes = expectedBytes
        }
        return summary(track)
      }
      const prev = track?.parts.get(index)
      if (prev) {
        if (prev.hash !== hash) throw error(409, 'Cannot overwrite a recording part.')
        return progress()
      }
      if (track?.done && track.done.hashes[index] !== hash) throw error(409, 'Track already finalized.')
      if (track?.archived) return summary(track)
      if (track?.damaged.has(index) && track.damaged.get(index) !== hash) {
        throw error(409, 'Repair requires the original recording part.')
      }
      if (state.bytes + body.length > this.#maxBytes || state.count >= 200000
          || (!track && state.tracks.size >= 256)) throw error(507, 'Room storage limit reached.')

      if (!track) {
        const dir = join(this.root, room, id)
        const first = await mkdir(dir, { recursive: true, mode: 0o700 })
        if (first) {
          for (let d = dir; d !== dirname(first); d = dirname(d)) await syncDir(dirname(d))
        }
        await writeAtomic(dir, 'owner.json', JSON.stringify(owner))
        track = { dir, owner, done: null, parts: new Map(), damaged: new Map(), bytes: 0 }
        state.tracks.set(id, track)
      }
      const fs = await statfs(track.dir)
      if (fs.bavail * fs.bsize < this.#reserve + body.length) throw error(507, 'Low server disk space.')
      const name = `${index}.${body.length}.${hash}.part`
      await writeAtomic(track.dir, name, body)
      track.damaged.delete(index)
      track.parts.set(index, { name, size: body.length, hash })
      track.bytes += body.length
      state.bytes += body.length
      state.count++
      return progress()
    })
  }

  async finish({ room, id, role, take, name, startedAt, mime, bytes, parts, interrupted = false }) {
    const owner = { room, id, role, take }
    checkOwner(owner)
    if (typeof name !== 'string' || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)
        || !Number.isSafeInteger(startedAt) || startedAt <= 0
        || typeof mime !== 'string' || mime.length > 192 || !MIME.test(mime)
        || !Number.isSafeInteger(bytes) || bytes < 1 || !Number.isInteger(parts)
        || parts < 1 || parts > MAX_PARTS || typeof interrupted !== 'boolean') {
      throw error(400, 'Invalid recording metadata.')
    }
    const meta = { name, startedAt, mime, bytes, parts, interrupted }
    return this.#withRoom(room, async state => {
      const track = state.tracks.get(id)
      if (!track) throw missing(0)
      checkOwner(owner, track)
      if (track.done && Object.keys(meta).some(k => track.done.meta[k] !== meta[k])) {
        throw error(409, 'Cannot change a finalized recording.')
      }
      if (track.archived) return summary(track)
      await checkFiles(track, state)
      const hashes = []
      for (let i = 0; i < parts; i++) {
        const part = track.parts.get(i)
        if (!part) throw missing(i)
        hashes.push(part.hash)
      }
      if (parts !== track.parts.size || bytes !== track.bytes) throw error(409, 'Recording size mismatch.')
      if (!track.done) {
        const done = { meta, hashes }
        await writeAtomic(track.dir, 'complete.json', JSON.stringify(done))
        track.done = done
      }
      return summary(track)
    })
  }

  async list(room, {progress = false} = {}) {
    return this.#withRoom(room, state => Array.from(state.tracks.values(), track => {
      const result = summary(track)
      if (progress && !track.done && track.expectedBytes >= track.bytes) {
        result.expectedBytes = track.expectedBytes
      }
      return result
    }))
  }

  async #completeTrack(room, id) {
    uuid(id)
    return this.#withRoom(room, state => {
      const t = state.tracks.get(id)
      if (!t) throw error(404, 'Unknown recording.')
      if (t.archived) throw error(410, 'The host has archived this recording.')
      if (!summary(t).complete) throw error(409, 'Recording is still uploading.')
      return t
    })
  }

  // Exports and original downloads both check every part as it is read.
  // Stream to the encoder without joining a second copy of the input on disk.
  async *#chunks(track, start, end) {
    let offset = 0
    for (let i = 0; offset <= end; i++) {
      const part = track.parts.get(i)
      if (offset + part.size > start) {
        const buf = await readFile(join(track.dir, part.name))
        if (buf.length !== part.size || digest(buf) !== part.hash) throw new Error('Corrupt recording part.')
        yield buf.subarray(Math.max(start - offset, 0), end + 1 - offset)
      }
      offset += part.size
    }
  }

  async source(room, id) {
    const track = await this.#completeTrack(room, id)
    return Readable.from(this.#chunks(track, 0, track.bytes - 1), {objectMode:false})
  }

  async serve(room, id, req, res) {
    const track = await this.#completeTrack(room, id)
    const { bytes, mime } = track.done.meta
    const type = mime.split(';')[0].trim().toLowerCase()
    const filename = `${track.owner.role}-${track.owner.take}-${id.slice(0, 8)}.${type.split('/')[1]}`
    const header = req.headers['if-range'] ? null : req.headers.range
    const range = byteRange(header, bytes)
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Accept-Ranges', 'bytes')
    if (!range) {
      res.writeHead(416, { 'Content-Range': `bytes */${bytes}` })
      return res.end()
    }
    const [start, end] = range
    if (header) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes}`)
    res.writeHead(header ? 206 : 200, {
      'Content-Type': type,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': end - start + 1,
    })
    if (req.method === 'HEAD') return res.end()
    try { await pipeline(this.#chunks(track, start, end), res) }
    catch (e) { if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e }
  }
}
