import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const idPattern = new RegExp('^' + uuid + '$')
const download = new RegExp('^(host|guest)-' + uuid + '-[0-9a-f]{8}\\.(webm|mp4)$')
const part = /^(\d+)\.(\d+)\.([a-f0-9]{64})\.part$/
const help = `node archive.js --exports DIRECTORY > hashes.json
node archive.js --data DIRECTORY --room UUID --manifest hashes.json [--offline --delete]`

function check(ok, message) {
  if (!ok) throw new Error(message)
}

async function folder(path) {
  check((await lstat(path)).isDirectory(), 'Expected a directory without symlinks: ' + path)
  return path
}

async function json(path) {
  check((await lstat(path)).isFile(), 'Expected a regular file: ' + path)
  return JSON.parse(await readFile(path, 'utf8'))
}

async function hashExports(path) {
  const files = {}
  for (const name of await readdir(await folder(path))) {
    if (!download.test(name)) continue
    const file = join(path, name)
    const info = await lstat(file)
    check(info.isFile() && info.size > 0, 'Invalid export: ' + name)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    files[name] = { bytes: info.size, sha256: hash.digest('hex') }
  }
  check(Object.keys(files).length, 'No full host downloads found. Keep their original filenames.')
  console.log(JSON.stringify({version: 1, files}, null, 2))
}

// Verify the whole room before changing even one track. Incomplete uploads
// and anything outside these exact track paths are never selected.
async function verify(dir, room, id, files) {
  const names = await readdir(await folder(dir))
  if (!names.includes('complete.json')) {
    console.log('Keeping unfinished upload ' + id)
    return
  }
  const owner = await json(join(dir, 'owner.json'))
  const {meta, hashes} = await json(join(dir, 'complete.json'))
  check(owner.id === id && owner.room === room.id && idPattern.test(owner.take)
    && room.takes.some(t => t.id === owner.take) && ['host','guest'].includes(owner.role),
    'Unexpected track owner: ' + id)
  check(Array.isArray(hashes) && hashes.length === meta.parts && meta.parts > 0,
    'Invalid completion record: ' + id)
  const ext = meta.mime.split(';')[0].trim().toLowerCase().split('/')[1]
  const filename = owner.role + '-' + owner.take + '-' + id.slice(0, 8) + '.' + ext
  const proof = files[filename]
  const marker = join(dir, 'archived.json')
  const archived = names.includes('archived.json') && await json(marker)
  const chunks = names.filter(name => part.test(name))
    .sort((a,b) => Number(a.split('.')[0]) - Number(b.split('.')[0]))
  if (archived && !chunks.length) return
  check(download.test(filename) && proof?.bytes === meta.bytes && /^[a-f0-9]{64}$/.test(proof.sha256),
    'Missing or wrong-sized backup: ' + filename)
  if (archived) {
    // Cleanup can resume if power failed after the marker was committed.
    check(archived.sha256 === proof.sha256 && archived.filename === filename,
      'Archive proof changed: ' + filename)
  } else {
    check(chunks.length === meta.parts, 'Missing server part: ' + filename)
  }
  const full = createHash('sha256')
  let bytes = 0
  for (const [i, name] of chunks.entries()) {
    const [, index, size, hash] = name.match(part)
    const path = join(dir, name)
    const info = await lstat(path)
    check((archived || i === Number(index)) && hash === hashes[index] && info.isFile()
      && info.size === Number(size) && info.size <= 4 * 1024 ** 2, 'Invalid part: ' + path)
    const buf = await readFile(path)
    check(createHash('sha256').update(buf).digest('hex') === hash, 'Damaged part: ' + path)
    full.update(buf)
    bytes += buf.length
  }
  if (!archived) {
    check(bytes === proof.bytes && full.digest('hex') === proof.sha256, 'Backup mismatch: ' + filename)
  }
  console.log('Verified ' + filename + ' (' + bytes + ' bytes on server)')
  return { dir, marker, archived, chunks, filename, sha256: proof.sha256 }
}

async function clear({dir, marker, archived, chunks, filename, sha256}) {
  const directory = await open(dir, 'r')
  try {
    if (!archived) {
      const temp = join(dir, '.' + randomUUID() + '.tmp')
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({filename, sha256, archivedAt: Date.now()}))
        await handle.sync()
      } finally { await handle.close() }
      await rename(temp, marker)
      await directory.sync()
    }
    for (const name of chunks) await unlink(join(dir, name))
    await directory.sync()
  } finally { await directory.close() }
}

async function main() {
  const {values: args} = parseArgs({options: {
    exports: {type: 'string'}, data: {type: 'string'}, room: {type: 'string'},
    manifest: {type: 'string'}, offline: {type: 'boolean'}, delete: {type: 'boolean'},
  }})
  if (args.exports && Object.keys(args).length === 1) return hashExports(resolve(args.exports))
  check(!args.exports && args.data && args.manifest && idPattern.test(args.room), help)
  check(!args.delete || args.offline, 'Stop the studio server first, then acknowledge with --offline.')
  const base = await folder(resolve(args.data))
  const rooms = await folder(join(base, 'rooms'))
  const room = await json(join(rooms, args.room + '.json'))
  check(room.id === args.room && room.closed === true, 'Only an ended room can be archived.')
  const media = await folder(join(base, 'media'))
  const dir = await folder(join(media, args.room))
  const manifest = await json(args.manifest)
  check(manifest.version === 1 && manifest.files, 'Invalid backup manifest.')
  const selected = []
  for (const id of await readdir(dir)) {
    if (!idPattern.test(id)) continue
    const track = await verify(join(dir, id), room, id, manifest.files)
    if (track) selected.push(track)
  }
  if (!args.delete) return console.log('Dry run. No files changed.')
  for (const track of selected) await clear(track)
  console.log('Cleared server parts for ' + selected.length + ' backed-up track(s).')
}

main().catch(e => {
  console.error(e.message)
  process.exitCode = 1
})
