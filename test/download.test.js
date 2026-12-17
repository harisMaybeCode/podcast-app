import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {download} from '../deploy/download.js'

const digest = data => createHash('sha256').update(data).digest('hex')
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'gah-download-'))
  t.after(() => rm(home, {recursive: true, force: true}))
  const key = digest(randomUUID())
  const keyDir = join(home, 'Library/Application Support/GAH Studio')
  await mkdir(keyDir, {recursive: true})
  const keyFile = join(keyDir, 'host-key')
  await writeFile(join(keyDir, 'origin'), 'https://studio.example.com\n', {mode: 0o600})
  await writeFile(keyFile, key + '\n', {mode: 0o600})
  const room = randomUUID(), take = randomUUID()
  const session = {id: room, hostToken: digest(randomUUID()), guestToken: digest(randomUUID()),
    mode: 'remote', closed: true, created: Date.now(), title: 'Two voices\n' + key}
  const dir = join(home, 'Movies/GAH Studio/Downloads', room)
  const tracks = ['host','guest'].map((role, i) => ({
    role, id: randomUUID(), room, take, bytes: 11, complete: true, interrupted: !!i,
    mime: i ? 'video/mp4' : 'video/webm;codecs=vp9,opus'
  }))
  const names = tracks.map((track, i) => track.role + '-' + take + '-' + track.id.slice(0,8) + (i ? '.mp4' : '.webm'))
  const cookie = 'download=1234.' + digest(randomUUID())
  const messages = [], calls = []
  const options = {home, env: {}, log: msg => messages.push(msg), request: async (url, opts) => {
    const {method, headers} = opts
    assert.equal(opts.redirect, 'error')
    assert.equal(headers['X-Studio'], '1')
    const {origin, pathname} = new URL(url)
    assert.equal(origin, 'https://studio.example.com')
    assert.equal(url, origin + pathname)
    const path = pathname.slice(('/api/rooms/' + room).length)
    calls.push(method + ' ' + pathname)
    if (pathname === '/api/rooms') {
      assert.equal(headers.Authorization, 'Bearer ' + key)
      assert.equal(method, 'GET')
      return Response.json([session])
    }
    if (path === '/tracks' || path === '/download') {
      assert.equal(headers.Authorization, 'Bearer ' + session.hostToken)
      if (path === '/tracks') return Response.json({tracks, takes: [{id: take}]})
      assert.equal(method, 'POST')
      return Response.json({ok: true}, {headers: {'Set-Cookie': cookie + '; HttpOnly; Secure'}})
    }
    const track = tracks.find(r => path === '/tracks/' + r.id + '/download')
    assert(track?.complete)
    assert.equal(method, 'GET')
    assert.equal(headers.Cookie, cookie)
    assert.equal(headers.Authorization, undefined)
    return new Response(new ReadableStream({start(controller) {
      controller.enqueue(Buffer.from('hello '))
      if (track.id !== options.truncate) controller.enqueue(Buffer.from('world'))
      controller.close()
    }}), {headers: {'Content-Length': '11', 'Content-Type': track.mime.split(';')[0],
      'Content-Disposition': 'attachment; filename="../../unsafe"'}})
  }}
  return {home, room, dir, tracks, names, options, keyFile, session, messages, calls,
    run: (args = ['--room', room]) => download(args, options)}
}

test('host list hides secrets, streams private originals and matches archive.js hashes', async t => {
  const f = await fixture(t)
  await f.run(['--list'])
  assert.equal(f.calls.length, 1)
  assert(f.messages[0].includes(f.room) && f.messages[0].includes('Two voices'))
  assert(!/[a-f0-9]{64}|\n/.test(f.messages[0]))
  await f.run()
  assert.equal((await stat(f.dir)).mode & 0o777, 0o700)
  assert.deepEqual((await readdir(f.dir)).sort(), [...f.names,'hashes.json'].sort())
  for (const name of f.names) {
    assert.equal((await stat(join(f.dir, name))).mode & 0o777, 0o600)
    assert.equal(await readFile(join(f.dir, name), 'utf8'), 'hello world')
  }
  const {stdout} = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('../deploy/archive.js',import.meta.url)), '--exports', f.dir
  ], {env: {HOME: f.home}})
  assert.deepEqual(JSON.parse(await readFile(join(f.dir, 'hashes.json'))), JSON.parse(stdout))
  assert(f.messages.some(s => s.includes('interrupted')))
  await f.run()
  assert.equal(f.calls.filter(c => c.endsWith('/download') && c.startsWith('GET ')).length, 2)
  assert.equal((await readdir(f.dir)).length, 3)
  await writeFile(join(f.dir, f.names[0]), 'HELLO WORLD')
  await assert.rejects(f.run(), /local recording changed/)
  assert.equal(await readFile(join(f.dir, f.names[0]), 'utf8'), 'HELLO WORLD')
})

test('an unfinished upload stays pending and a short stream leaves no partial or manifest', async t => {
  const f = await fixture(t)
  f.tracks[1].complete = false
  await f.run()
  assert.deepEqual(await readdir(f.dir), [f.names[0]])
  f.tracks[1].complete = true
  f.options.truncate = f.tracks[1].id
  await assert.rejects(f.run(), /Incomplete download/)
  assert.deepEqual(await readdir(f.dir), [f.names[0]])
  delete f.options.truncate
  await f.run()
  assert.equal(f.calls.filter(c => c.includes(f.tracks[0].id)).length, 1)
  assert.equal((await readdir(f.dir)).length, 3)
})

test('blocks unsafe paths, secret arguments, redirects, symlinks and existing files', async t => {
  const f = await fixture(t)
  for (const args of [['--room','../path'], ['--list','--key','PRIVATE'], ['--list','--room',f.room]]) {
    await assert.rejects(f.run(args), /Run node/)
  }
  for (const origin of ['http://studio.invalid','https://guest:pass@studio.invalid','https://studio.invalid/a']) {
    f.options.env.STUDIO_ORIGIN = origin
    await assert.rejects(f.run(), /HTTPS origin/)
  }
  assert.equal(f.calls.length, 0)
  delete f.options.env.STUDIO_ORIGIN
  const request = f.options.request
  f.options.request = async () => Response.redirect('https://unrelated.invalid')
  await assert.rejects(f.run(), /HTTP 302/)
  f.options.request = request
  await mkdir(f.dir, {recursive: true, mode: 0o700})
  const dest = join(f.dir, f.names[0])
  await symlink(f.keyFile, dest)
  await assert.rejects(f.run(), /cannot be verified/)
  await rm(dest)
  await writeFile(dest, 'edited')
  await assert.rejects(f.run(), /cannot be verified/)
  assert.equal(await readFile(dest, 'utf8'), 'edited')
  f.tracks[0].role = '../host'
  await assert.rejects(f.run(), /metadata/)
})

test('key material stays in a private file and CLI errors omit argument values', async t => {
  const f = await fixture(t)
  await chmod(f.keyFile, 0o644)
  await assert.rejects(f.run(), /private host-key/)
  await chmod(f.keyFile, 0o600)
  await writeFile(f.keyFile, 'STUDIO_KEY=' + digest('synthetic'))
  await assert.rejects(f.run(), /only the key/)
  assert.equal(f.calls.length, 0)
  const script = fileURLToPath(new URL('../deploy/download.js',import.meta.url))
  await assert.rejects(promisify(execFile)(process.execPath, [script, '--list', '--PRIVATE_SENTINEL'], {
    env: {HOME: f.home, STUDIO_ORIGIN: 'http://localhost.invalid'}
  }), e => e.code === 1 && e.stdout === '' && /Run node/.test(e.stderr) && !e.stderr.includes('PRIVATE_SENTINEL'))
})
