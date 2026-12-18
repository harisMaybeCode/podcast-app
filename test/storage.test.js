import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Storage } from '../storage.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'gah-storage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = { room: randomUUID(), id: randomUUID(), role: 'guest', take: randomUUID() }
  const meta = {
    ...owner, startedAt: Date.now(), name: 'Zaïd', mime: 'video/webm;codecs=vp9,opus',
    parts: 2, bytes: 11, interrupted: false,
  }
  function part(index, value) {
    const body = Buffer.from(value)
    return { ...owner, body, index, hash: createHash('sha256').update(body).digest('hex') }
  }
  const first = part(0, 'hello ')
  const second = part('1', 'world')
  const s = new Storage(root)
  return { s, root, first, second, meta, part, dir: join(root, 'media', owner.room, owner.id) }
}

test('out-of-order, duplicate, interrupted and repeated uploads survive restarts', async t => {
  const { s, root, first, second, meta, dir } = await setup(t)
  assert.deepEqual(await s.list(meta.room), [])
  await assert.rejects(s.finish(meta), { status: 409, missing: 0 })
  const results = await Promise.all([s.put(second), s.put(second), s.put(second)])
  for (const result of results) {
    assert.equal(result.parts, 1)
    assert.equal(result.bytes, 5)
    assert.equal(result.complete, false)
  }
  await assert.rejects(s.finish(meta), { status: 409, missing: 0 })
  await writeFile(join(dir, '.interrupted.tmp'), 'garbage')
  const restarted = new Storage(root)
  assert.deepEqual(await restarted.list(meta.room), [results[0]])
  assert.equal((await readdir(dir)).includes('.interrupted.tmp'), false)
  await restarted.put(first)
  const interrupted = { ...meta, interrupted: true }
  const finished = { ...interrupted, complete: true }
  assert.deepEqual(await restarted.finish(interrupted), finished)
  const storage = new Storage(root)
  assert.deepEqual(await storage.put(first), finished)
  assert.deepEqual(await storage.finish(interrupted), finished)
  assert.deepEqual(await storage.list(meta.room), [finished])
  assert.deepEqual(await storage.list(randomUUID()), [])
  assert.equal((await readdir(dir)).length, 4)
})

test('only the progress view gets a bounded size hint and only finish can verify a recording', async t => {
  const {s, first, second, meta} = await setup(t)
  const original = await s.put(first)
  const view = async () => (await s.list(meta.room, {progress:true}))[0]
  for (const expectedBytes of [NaN, Infinity, -1, 1, 6.5, 1e15]) {
    await s.put({...first, expectedBytes})
    assert.deepEqual(await view(), original)
  }
  await assert.rejects(s.put({...first, role:'host', expectedBytes:9}), {status:403})
  assert.deepEqual(await view(), original)
  await s.put({...first, expectedBytes:first.body.length})
  assert.equal((await view()).complete, false)
  assert.deepEqual(await s.list(meta.room), [original])
  await assert.rejects(s.finish(meta), {status:409, missing:1})
  await s.put({...second, expectedBytes:meta.bytes})
  assert.equal((await view()).expectedBytes, meta.bytes)
  assert.equal((await view()).complete, false)
  await s.finish(meta)
  assert.deepEqual(await view(), {...meta, complete:true})
})

test('rejects missing, conflicting, invalid and cross-owner media', async t => {
  const { s, first, second, meta, part } = await setup(t)
  await assert.rejects(s.put({ ...first, hash: second.hash }), { status: 422 })
  await assert.rejects(s.put(part(0, Buffer.alloc(4 * 1024 ** 2 + 1))), { status: 413 })
  for (const bad of [{ room: '../../' }, { id: '..' }, { role: 'admin' }, { take: 'test' },
    { index: '01' }, { index: -1 }, { index: 1.1 }, { index: 1e10 }, { body: Buffer.alloc(0) }]) {
    await assert.rejects(s.put({ ...first, ...bad }), { status: 400 })
  }
  const racing = await Promise.allSettled([s.put(first), s.put(part(0, 'other'))])
  assert.equal(racing[0].status, 'fulfilled')
  assert.equal(racing[1].reason.status, 409)
  for (const bad of [{ role: 'host' }, { take: randomUUID() }]) {
    await assert.rejects(s.put({ ...second, ...bad }), { status: 403 })
    await assert.rejects(s.finish({ ...meta, ...bad }), { status: 403 })
  }
  await assert.rejects(s.finish(meta), { status: 409, missing: 1 })
  await assert.rejects(s.serve(meta.room, meta.id, {}, {}), { status: 409 })
  await s.put(second)
  for (const bad of [{ bytes: 9 }, { bytes: 12 }, { parts: 1, bytes: 6 }]) {
    await assert.rejects(s.finish({ ...meta, ...bad }), { status: 409 })
  }
  for (const bad of [{ mime: 'text/html' }, { mime: 'video/webm\r\nX: inject' },
    { bytes: NaN }, { parts: false }, { name: 'Guest\n' }, { startedAt: -1 }]) {
    await assert.rejects(s.finish({ ...meta, ...bad }), { status: 400 })
  }
  await s.finish(meta)
  await assert.rejects(s.finish({ ...meta, name: 'Other' }), { status: 409 })
  await assert.rejects(s.put(part(2, 'extra')), { status: 409 })
  await assert.rejects(s.serve(randomUUID(), meta.id, {}, {}), { status: 404 })
})

test('a finalized recording missing a part after restart only accepts the original bytes', async t => {
  const { s, first, second, meta, part, root, dir } = await setup(t)
  await s.put(first)
  await s.put(second)
  await s.finish(meta)
  const lost = (await readdir(dir)).find(name => name.startsWith('0.'))
  await rm(join(dir, lost))
  const storage = new Storage(root)
  assert.equal((await storage.list(meta.room))[0].complete, false)
  await assert.rejects(storage.finish(meta), { status: 409, missing: 0 })
  await assert.rejects(storage.put(part(0, 'other')), { status: 409 })
  assert.equal((await storage.put(first)).complete, true)
})

test('a short write before finalization is repairable on the active server', async t => {
  const { s, first, second, meta, part, dir } = await setup(t)
  await s.put(first)
  await s.put(second)
  const name = (await readdir(dir)).find(name => name.startsWith('1.'))
  await writeFile(join(dir, name), 'wo')
  await assert.rejects(s.finish(meta), { status: 409, missing: 1 })
  await assert.rejects(s.put(part(1, 'other')), { status: 409 })
  assert.equal((await s.list(meta.room))[0].bytes, first.body.length)
  await s.put(second)
  assert.equal((await s.finish(meta)).complete, true)
})

test('storage quotas apply across concurrent tracks, restarts and disk reserve', async t => {
  const { root, first, second } = await setup(t)
  const before = { MAX_ROOM_BYTES: process.env.MAX_ROOM_BYTES, MIN_FREE_BYTES: process.env.MIN_FREE_BYTES }
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  process.env.MAX_ROOM_BYTES = '6'
  const s = new Storage(root)
  assert.equal((await s.capacity(first.room)).roomBytes, 6)
  const result = await Promise.allSettled([s.put(first), s.put({ ...second, id: randomUUID() })])
  assert.equal(result[0].status, 'fulfilled')
  assert.equal(result[1].reason.status, 507)
  assert.equal((await s.put(first)).bytes, 6)
  assert.equal((await new Storage(root).capacity(first.room)).roomBytes, 0)
  assert.equal((await s.capacity(randomUUID())).roomBytes, 6)
  await assert.rejects(new Storage(root).put(second), { status: 507 })
  await s.put({ ...second, room: randomUUID() })
  process.env.MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER)
  assert.deepEqual(await new Storage(root).capacity(randomUUID()), {serverBytes: 0, roomBytes: 0})
  await assert.rejects(new Storage(root).put({ ...second, room: randomUUID() }), { status: 507 })
})

test('host downloads retain byte order, MIME, length, ranges and suffixes', async t => {
  const { s, first, second, meta, root } = await setup(t)
  await s.put(second)
  await s.put(first)
  await s.finish({ ...meta, mime: 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"' })
  const storage = new Storage(root)
  const server = createServer((req, res) => storage.serve(meta.room, meta.id, req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/`
  const head = await fetch(url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'video/mp4')
  assert.match(head.headers.get('content-disposition'), /^attachment; filename="guest-.*\.mp4"$/)
  assert.equal(head.headers.get('content-length'), '11')
  assert.equal(await head.text(), '')
  assert.equal(await (await fetch(url)).text(), 'hello world')
  for (const [range, text, span] of [
    ['bytes=0-0', 'h', '0-0'], ['bytes=4-7', 'o wo', '4-7'], ['bytes=7-', 'orld', '7-10'],
    ['bytes=-2', 'ld', '9-10'], ['bytes=-99', 'hello world', '0-10'], ['bytes=10-99', 'd', '10-10'],
  ]) {
    const response = await fetch(url, { headers: { range } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), `bytes ${span}/11`)
    assert.equal(response.headers.get('content-length'), String(text.length))
    assert.equal(await response.text(), text)
  }
  for (const range of ['bytes=11-', 'bytes=8-5', 'bytes=-0', 'bytes=1-3,4-5', 'invalid']) {
    const response = await fetch(url, { headers: { range } })
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), 'bytes */11')
    await response.text()
  }
})

test('archive CLI clears only closed, verified exports after explicit offline acknowledgement', async t => {
  const { root, s, first, second, meta, dir } = await setup(t)
  const cli = fileURLToPath(new URL('../deploy/archive.js', import.meta.url))
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args])
  const exports = join(root, 'downloads')
  const manifest = join(root, 'hashes.json')
  const rooms = join(root, 'rooms')
  const roomFile = join(rooms, meta.room + '.json')
  const setClosed = closed => writeFile(roomFile, JSON.stringify({
    id: meta.room, takes: [{id: meta.take}], closed,
  }))
  const args = ['--data', root, '--room', meta.room, '--manifest', manifest]
  const remove = [...args, '--offline', '--delete']
  const hash = async () => writeFile(manifest, (await run('--exports', exports)).stdout)
  await mkdir(rooms)
  await mkdir(exports)
  await setClosed(false)
  const guestName = join(exports, 'guest-' + meta.take + '-' + meta.id.slice(0,8) + '.webm')
  const host = { role: 'host', id: randomUUID() }
  const hostName = join(exports, 'host-' + meta.take + '-' + host.id.slice(0,8) + '.webm')
  for (const owner of [{},host]) {
    await s.put({...first,...owner})
    await s.put({...second,...owner})
    await s.finish({...meta,...owner})
  }
  await s.put({...first, id: randomUUID()})
  await writeFile(join(dir, 'unrelated.wav'), 'keep')
  await writeFile(guestName, 'hello world')
  await hash()
  await assert.rejects(run(...remove), /ended room/)
  await setClosed(true)
  await assert.rejects(run(...args, '--delete'), /--offline/)
  await assert.rejects(run(...remove), /Missing or wrong-sized backup/)
  await writeFile(hostName, 'hello there')
  await hash()
  await assert.rejects(run(...remove), /Backup mismatch/)
  await writeFile(hostName, 'hello world')
  await hash()
  assert.match((await run(...args)).stdout, /Dry run/)
  assert.equal((await new Storage(root).list(meta.room)).filter(r => r.complete).length, 2)
  assert.match((await run(...remove)).stdout, /Cleared server parts for 2/)
  assert.match((await run(...remove)).stdout, /Cleared server parts for 0/)
  const after = new Storage(root)
  const rows = await after.list(meta.room)
  assert.equal(rows.filter(r => r.archived && !r.complete).length, 2)
  assert.equal(rows.filter(r => !r.archived && r.parts === 1).length, 1)
  await assert.rejects(after.serve(meta.room, meta.id, {}, {}), {status: 410})
  assert.equal((await after.put(first)).archived, true)
  assert.equal((await after.finish(meta)).archived, true)
  assert.equal((await readdir(dir)).filter(n => n.endsWith('.part')).length, 0)
  assert.equal(await readFile(join(dir, 'unrelated.wav'), 'utf8'), 'keep')
  assert.equal(await readFile(guestName, 'utf8'), 'hello world')
})
