import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, mkdir, open, readdir, rename, unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {byteRange} from './storage.js'
import {render} from './render.js'

const formats = {
  host:    ['wav', 'audio/wav', 'host-audio'],
  guest:   ['wav', 'audio/wav', 'guest-audio'],
  mix:     ['mp3', 'audio/mpeg', 'episode-audio'],
  video:   ['mp4', 'video/mp4', 'episode-1080p'],
  video4k: ['mp4', 'video/mp4', 'episode-4k']
}
const error = (status, message) => Object.assign(Error(message), {status})
const remove = file => unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e })


// Only derivatives go here. One bounded encoder queue shares the server with
// calls and uploads. The host can close the library while a job is running.
export class Exports {
  #jobs = new Map()
  #failures = new Map()
  #running = false
  constructor(root, media, encoder = render) {
    this.dir = join(root, 'exports')
    this.media = media
    this.encoder = encoder
  }

  busy(room) {
    return [...this.#jobs.values()].some(job => job.room===room)
  }

  async #existing(file) {
    const info = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (info && !info.isFile()) throw error(409,'Invalid export file.')
    return info
  }

  async files(room) {
    const dir = join(this.dir,room)
    const names = await readdir(dir).catch(e => { if (e.code==='ENOENT') return []; throw e })
    const files = []
    for (const name of names.sort()) {
      if (!/^[a-f0-9-]{36}-(host|guest|mix|video|video4k)\.(mp3|wav|mp4)$/.test(name)) continue
      const info = await this.#existing(join(dir,name))
      if (info) files.push({name,bytes:info.size,created:info.mtimeMs})
    }
    return files
  }

  async #plan(room, take, kind) {
    if (!room.takes.some(t => t.id === take) || !Object.hasOwn(formats, kind) ||
        (kind === 'guest' && room.mode !== 'remote')) throw error(404, 'Unknown export.')
    const [ext, type, label] = formats[kind]
    const file = join(this.dir,room.id,take + '-' + kind + '.' + ext)
    const plan = {room:room.id, take, kind, file, ext, type, label}
    // Generated files remain separately accessible even if a host has
    // manually archived an original to an offline drive.
    if (await this.#existing(file)) return plan
    const roles = kind === 'host' || kind === 'guest' ? [kind] :
      room.mode === 'remote' ? ['host','guest'] : ['host']
    const tracks = (await this.media.list(room.id)).filter(t => t.take === take)
    const inputs = []
    for (const role of roles) {
      const matches = tracks.filter(t => t.role === role)
      if (matches.length > 1) return {message:'Multiple originals for one person. Download them separately.'}
      const source = matches[0]
      if (source?.archived) return {message:'The original has been archived.'}
      if (!source?.complete) return {message:'Waiting for the ' + role + ' upload.'}
      if (kind.startsWith('video') && !source.mime.startsWith('video/')) return {message:'Video is unavailable for this take.'}
      inputs.push(source)
    }
    const start = Math.min(...inputs.map(t => t.startedAt))
    if (inputs.some(t => t.startedAt - start > 60000)) return {message:'Start times are too far apart. Align the originals manually.'}
    return {...plan,inputs,start}
  }

  async #state(plan) {
    if (plan.message) return {status:'waiting', message:plan.message}
    const cached = await this.#existing(plan.file)
    if (cached) return {status:'ready', bytes:cached.size}
    const active = this.#jobs.get(plan.file)
    if (active) return {status:active.status}
    const message = this.#failures.get(plan.file)
    return message ? {status:'failed', message} : {status:'available'}
  }

  async list(room, take) {
    const kinds = Object.keys(formats).filter(k => k !== 'guest' || room.mode === 'remote')
    const items = await Promise.all(kinds.map(async kind => ({kind,...await this.#state(await this.#plan(room,take,kind))})))
    return {items}
  }

  async prepare(room, take, kind) {
    const plan = await this.#plan(room, take, kind)
    const state = await this.#state(plan)
    if (state.status === 'waiting') throw error(409, state.message)
    if (state.status === 'ready') return state
    if (!plan.inputs) throw error(409, 'The export was just removed. Try again.')
    const existing = this.#jobs.get(plan.file)
    if (existing) return {status:existing.status}
    if (this.#jobs.size >= 12) throw error(429, 'The export queue is full. Try again later.')
    this.#failures.delete(plan.file)
    plan.status = 'queued'
    this.#jobs.set(plan.file, plan)
    void this.#run()
    return {status:plan.status}
  }

  async #run() {
    if (this.#running) return
    this.#running = true
    try {
      for (const job of this.#jobs.values()) {
        job.status = 'processing'
        try { await this.#encode(job) }
        catch (e) {
          const message = e.status === 507 ? 'Low disk space. Remove unused exports and retry.' :
            e.code === 'ENOENT' ? 'FFmpeg or an original file is unavailable on the studio server.' :
            'This export failed. Check the original recordings and retry.'
          this.#failures.set(job.file, message)
          if (this.#failures.size > 64) this.#failures.delete(this.#failures.keys().next().value)
        } finally { this.#jobs.delete(job.file) }
      }
    } finally { this.#running = false }
  }

  async #encode(job) {
    const dir = join(this.dir,job.room)
    await mkdir(dir,{recursive:true, mode:0o700})
    if (!(await lstat(dir)).isDirectory()) throw Error('Invalid export directory.')
    const output = join(dir, 'building-' + randomUUID() + '.' + job.ext)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12 * 3600 * 1000)])
    const capacity = async () => {
      const {serverBytes} = await this.media.capacity(job.room)
      // Preserve the recording reserve even while long exports are writing.
      if (serverBytes < 256 * 1024 ** 2) throw error(507, 'Low disk space.')
    }
    await capacity()
    const inputs = []
    const timer = setInterval(() => capacity().catch(e => controller.abort(e)), 2500)
    try {
      for (const t of job.inputs) {
        inputs.push({stream:await this.media.source(job.room, t.id), mime:t.mime, delayMs:t.startedAt - job.start})
      }
      await this.encoder({kind:job.kind, inputs, output, signal})
      signal.throwIfAborted()
      await capacity()
      const info = await lstat(output)
      if (!info.isFile() || info.size < 44) throw Error('Empty export.')
      await rename(output, job.file)
    } catch (e) {
      await remove(output)
      throw signal.reason || e
    } finally {
      clearInterval(timer)
      for (const {stream} of inputs) stream.destroy()
    }
  }

  async clear(room, take, kind) {
    const plan = await this.#plan(room, take, kind)
    if (!plan.file || this.#jobs.has(plan.file)) throw error(409, 'No finished export to remove.')
    await remove(plan.file)
    this.#failures.delete(plan.file)
    return {ok:true}
  }

  async serve(room, take, kind, req, res) {
    const plan = await this.#plan(room, take, kind)
    if (!plan.file || !await this.#existing(plan.file)) throw error(404, 'Prepare this export again.')
    const handle = await open(plan.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      .catch(() => { throw error(404, 'Prepare this export again.') })
    try {
      const {size} = await handle.stat()
      const header = req.headers['if-range'] ? null : req.headers.range
      const range = byteRange(header, size)
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Accept-Ranges', 'bytes')
      if (!range) {
        res.writeHead(416, {'Content-Range':'bytes */' + size})
        return res.end()
      }
      const [start,end] = range
      if (header) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
      res.writeHead(header ? 206 : 200, {
        'Content-Type':plan.type, 'Content-Length':end - start + 1,
        'Content-Disposition':'attachment; filename="' + plan.label + '-' + take + '.' + plan.ext + '"'
      })
      if (req.method === 'HEAD') return res.end()
      await pipeline(handle.createReadStream({start,end}), res)
    } finally { await handle.close() }
  }
}
