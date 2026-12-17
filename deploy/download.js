// Node 22+. Only the short-lived room cookie is sent to media endpoints.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const usage = 'Run node deploy/download.js --list or node deploy/download.js --room UUID.'
class Problem extends Error {}
function check(ok, message) {
  if (!ok) throw new Problem(message)
}
const inspect = path => lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })

async function hostKey(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Problem('Cannot open the local host-key file.') })
  try {
    const info = await file.stat()
    check(info.isFile() && info.size < 4096 && !(info.mode & 0o077), 'Use a private host-key file with mode 0600.')
    const key = (await file.readFile('utf8')).trim()
    check(key.length >= 32 && !/\s|^STUDIO_KEY=/.test(key), 'The host-key file must contain only the key.')
    return key
  } finally { await file.close() }
}

async function directory(home, room) {
  let path = home
  for (const name of ['Movies', 'GAH Studio', 'Downloads', room]) {
    path = join(path, name)
    await mkdir(path, {mode: 0o700}).catch(e => { if (e.code !== 'EEXIST') throw e })
    const info = await lstat(path)
    check(info.isDirectory(), 'The download path contains a symlink or a file.')
    if (name === room) check(!(info.mode & 0o077), 'The existing room directory must be private (mode 0700).')
  }
  return path
}

// Publish only a finished file. A hard link fails atomically on an existing
// destination, including a symlink or another concurrent download.
async function save(path, write) {
  const tmp = path + '.' + randomUUID() + '.partial'
  const file = await open(tmp, 'wx', 0o600)
  try {
    try {
      await write(file)
      await file.sync()
    } finally { await file.close() }
    await link(tmp, path)
  } finally { await unlink(tmp) }
}

function original(track, room, takes) {
  const type = track.mime?.split(';')[0].trim().toLowerCase()
  check(uuid(track.id) && track.room === room && uuid(track.take) && takes.some(t => t.id === track.take)
    && ['host','guest'].includes(track.role) && Number.isSafeInteger(track.bytes) && track.bytes > 0
    && /^(audio|video)\/(webm|mp4)$/.test(type), 'Invalid recording metadata.')
  return { ...track, type, filename: track.role + '-' + track.take + '-' + track.id.slice(0,8) + '.' + type.split('/')[1] }
}

async function receive(get, base, track, path) {
  // Obtain a fresh cookie for each file in case earlier transfers took over an hour.
  const auth = await get(base + '/download', 'POST')
  const cookie = auth.headers.get('set-cookie')?.split(';')[0]
  check((await auth.json()).ok === true && /^download=\d+\.[\w-]+$/.test(cookie), 'Download authorization failed.')
  const response = await get(base + '/tracks/' + track.id + '/download', 'GET', cookie)
  const hash = createHash('sha256')
  let bytes = 0
  try {
    check(response.headers.get('content-type') === track.type && Number(response.headers.get('content-length')) === track.bytes,
      'Unexpected recording format or size.')
    await save(path, async file => {
      for await (const chunk of response.body) {
        bytes += chunk.length
        check(bytes <= track.bytes, 'Received too many bytes.')
        hash.update(chunk)
        await file.writeFile(chunk)
      }
      check(bytes === track.bytes && (await file.stat()).size === bytes, 'Incomplete download.')
    })
  } finally { await response.body?.cancel().catch(() => {}) }
  return { bytes, sha256: hash.digest('hex') }
}

export async function download(args, {home = homedir(), env = process.env, request = fetch, log = console.log} = {}) {
  let options
  try {
    options = parseArgs({args, options: {list: {type: 'boolean'}, room: {type: 'string'}}}).values
  } catch { throw new Problem(usage) }
  const {list, room} = options
  check(list ? room === undefined : uuid(room), usage)
  const config = join(home, 'Library/Application Support/GAH Studio')
  const target = env.STUDIO_ORIGIN || (await readFile(join(config, 'origin'), 'utf8')
    .catch(() => { throw new Problem('Set STUDIO_ORIGIN to your hosted studio address.') })).trim()
  const origin = URL.canParse(target) && new URL(target).origin
  check(origin && origin.startsWith('https://') && (target === origin || target === origin + '/'),
    'STUDIO_ORIGIN must be an HTTPS origin without a path or credentials.')
  const key = await hostKey(env.STUDIO_KEY_FILE || join(config, 'host-key'))
  let token = key
  async function get(path, method = 'GET', cookie) {
    const auth = cookie ? {Cookie: cookie} : {Authorization: 'Bearer ' + token}
    const response = await request(origin + path, {redirect: 'error', method,
      headers: {'X-Studio': '1', 'Accept-Encoding': 'identity', ...auth}})
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Problem('Studio request failed (HTTP ' + response.status + ').')
    }
    return response
  }
  const rooms = await (await get('/api/rooms')).json()
  check(Array.isArray(rooms) && rooms.every(r => uuid(r.id)), 'Invalid room list.')
  if (list) {
    if (!rooms.length) log('No sessions yet.')
    for (const r of rooms) {
      const title = String(r.title).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replaceAll(key, '[private]')
        .replace(/[\w-]{43,}/g, '[private]')
      log([r.id, new Date(r.created).toISOString(), r.closed ? 'closed' : 'open', title].join('\t'))
    }
    return
  }
  const session = rooms.find(r => r.id === room)
  check(session?.hostToken, 'Room not found. Use --list to check the UUID.')
  token = session.hostToken
  const base = '/api/rooms/' + room
  const {tracks, takes} = await (await get(base + '/tracks')).json()
  const ready = tracks.filter(t => t.complete === true && !t.archived).map(t => original(t, room, takes))
  check(ready.length, 'No completed originals available in this room.')
  check(new Set(ready.map(t => t.filename)).size === ready.length, 'Duplicate recording filenames.')
  const dir = await directory(home, room)
  log('Saving originals in ~/Movies/GAH Studio/Downloads/' + room)
  const receipt = join(dir, 'hashes.json')
  const prior = await inspect(receipt)
  let previous
  if (prior) {
    check(prior.isFile() && prior.size < 1024 ** 2, 'Move the unexpected hashes.json file aside and retry.')
    previous = JSON.parse(await readFile(receipt, {encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW}))
    check(previous?.version === 1 && previous.files, 'Invalid previous download manifest.')
  }
  const files = {}
  for (const track of ready) {
    const path = join(dir, track.filename)
    const existing = await inspect(path)
    if (existing) {
      check(existing.isFile() && existing.size === track.bytes && !(existing.mode & 0o077),
        'An existing file cannot be verified. Move it aside and retry.')
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const hash = createHash('sha256')
      try {
        for await (const chunk of file.createReadStream({autoClose: false})) hash.update(chunk)
      } finally { await file.close() }
      files[track.filename] = {bytes: existing.size, sha256: hash.digest('hex')}
      const proof = previous?.files[track.filename]
      check(!proof || isDeepStrictEqual(files[track.filename], proof), 'A local recording changed. Move it aside and retry.')
      log('Kept existing local copy ' + track.filename)
    } else {
      files[track.filename] = await receive(get, base, track, path)
      log('Saved ' + track.filename)
    }
    if (track.interrupted) log('This recording was interrupted. Check the end before editing.')
  }
  const roles = session.mode === 'remote' ? ['host','guest'] : ['host']
  if (session.activeTake || tracks.some(t => !t.complete && !t.archived) ||
      takes.some(t => roles.some(role => !tracks.some(r => r.take === t.id && r.role === role && (r.complete || r.archived))))) {
    log('Some recordings are missing or pending. Run again after uploads finish. No manifest written.')
    return
  }
  const manifest = {version: 1, files}
  if (isDeepStrictEqual(previous, manifest)) return log('All recordings match the existing hashes.json.')
  const name = prior ? 'hashes-' + Date.now() + '.json' : 'hashes.json'
  await save(join(dir, name), file => file.writeFile(JSON.stringify(manifest, null, 2) + '\n'))
  log('Saved ' + name + ' for server-side verification with archive.js.')
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  download(process.argv.slice(2)).catch(error => {
    // URL, network, JSON, argument and filesystem errors can contain private values.
    console.error(error instanceof Problem ? error.message : error.code === 'EEXIST'
      ? 'A file already exists. Nothing was overwritten.' : 'Download failed. Check your connection and free disk space, then retry.')
    process.exitCode = 1
  })
}
