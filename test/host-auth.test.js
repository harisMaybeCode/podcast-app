import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseEnv, promisify} from 'node:util'
import {createHostAuth, hashHostPassword} from '../host-auth.js'

const script = fileURLToPath(new URL('../deploy/password.js',import.meta.url))
const secret = () => randomBytes(32).toString('hex')

async function setup(t, suffix = '') {
  const dir = await mkdtemp(join(tmpdir(), 'gah-auth-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const key = secret()
  const text = '# keep this comment\nSTUDIO_KEY=' + key + '\nTURN_SECRET=' + secret() + suffix
  const env = join(dir,'studio.env')
  const out = join(dir,'host-password')
  await writeFile(env, text, {mode: 0o444})
  const run = (dest = out) => promisify(execFile)(process.execPath, [script,'--env',env,'--out',dest],
    {env: {HOME: dir}, cwd: dir})
  return {dir, env, out, key, text, run}
}

test('one-time provisioning preserves the Docker env, protects credentials and works for login', async t => {
  const {env, out, dir, key, text, run} = await setup(t)
  const {stdout, stderr} = await run()
  const password = (await readFile(out,'utf8')).trim()
  const updated = await readFile(env,'utf8')
  const passwordHash = parseEnv(updated).STUDIO_PASSWORD_HASH
  assert.match(password, /^[a-z]+-[a-z]+-[a-z]+[0-9]{2}$/)
  assert.match(passwordHash, /^scrypt-v1:[0-9a-f]{32}:[0-9a-f]{64}$/)
  assert.equal(updated, text + '\nSTUDIO_PASSWORD_HASH=' + passwordHash + '\n')
  assert(!updated.includes(password))
  assert([key, password, passwordHash].every(value => !(stdout+stderr).includes(value)))
  assert.equal((await stat(out)).mode & 0o777, 0o600)
  assert.equal((await stat(env)).mode & 0o777, 0o444)
  const auth = createHostAuth({key, passwordHash})
  assert(auth.valid(key))
  assert(!auth.valid(password))
  assert(!auth.valid(passwordHash))
  await assert.rejects(auth.login(password + 'x', 'one'), {status: 401})
  const token = await auth.login(password, 'one')
  assert(auth.valid(token))
  assert(!token.includes(key) && !token.includes(password))
  await assert.rejects(run(join(dir,'other')), e => e.code === 1 && e.stderr.includes('already configured'))
  assert.equal(await readFile(env,'utf8'), updated)
  assert.deepEqual((await readdir(dir)).sort(), ['host-password','studio.env'])
})

test('signed sessions survive restarts, expire after 12 hours and reject tampering and key changes', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const key = secret()
  const auth = createHostAuth({key})
  const a = await auth.login(key, 'a')
  const b = await auth.login(key, 'a')
  assert(a !== b && a !== key && b !== key)
  assert(createHostAuth({key}).valid(a))
  assert(!createHostAuth({key: secret()}).valid(a))
  assert(!createHostAuth({key, passwordHash: 'scrypt-v1:' + '0'.repeat(32) + ':' + '0'.repeat(64)}).valid(a))
  for (const invalid of ['', null, undefined, {}, 1, a + 'a', a.slice(0,-1),
    a.slice(0,-1) + (a.endsWith('x') ? 'y' : 'x'), a.replace(/\.\d+\./, '.9999999999999.')]) {
    assert(!auth.valid(invalid))
  }
  now += 12 * 60 * 60 * 1000 - 1
  assert(auth.valid(a))
  now++
  assert(!auth.valid(a))
  assert(auth.valid(key))
  assert(!createHostAuth({}).valid(key))
  await assert.rejects(createHostAuth({}).login('', 'a'), {status: 401})
  assert.throws(() => createHostAuth({key,passwordHash:'bad'}), /Invalid STUDIO_PASSWORD_HASH/)
})

test('bad attempts are limited per client and globally, then expire', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const key = secret()
  const auth = createHostAuth({key})
  for (let i=0; i<6; i++) await assert.rejects(auth.login('wrong','a'), {status: 401})
  await assert.rejects(auth.login(key,'a'), {status: 429})
  assert(auth.valid(await auth.login(key,'b')))
  for (let i=0; i<34; i++) await assert.rejects(auth.login('wrong','other'+i), {status: 401})
  await assert.rejects(auth.login(key,'new'), {status: 429})
  assert(auth.valid(key))
  now += 5 * 60 * 1000
  assert(auth.valid(await auth.login(key,'a')))
})

test('concurrent scrypt checks have a cap and release capacity', async () => {
  const key = secret(), password = secret()
  const auth = createHostAuth({key, passwordHash: await hashHostPassword(password)})
  const results = await Promise.allSettled(['a','b','c'].map(ip => auth.login(password,ip)))
  assert(results.slice(0,2).every(r => auth.valid(r.value)))
  assert.equal(results[2].reason.status, 429)
  assert(auth.valid(await auth.login(password,'c')))
})

test('pre-existing credentials and empty hash settings cannot be overwritten', async t => {
  const old = await setup(t)
  await writeFile(old.out,'already here')
  await assert.rejects(old.run(), e => e.code === 1 && !e.stderr.includes(old.key))
  assert.equal(await readFile(old.out,'utf8'), 'already here')
  assert.equal(await readFile(old.env,'utf8'), old.text)
  const empty = await setup(t,'\nexport STUDIO_PASSWORD_HASH = ""\n')
  await assert.rejects(empty.run(), e => e.code === 1 && !e.stderr.includes(empty.key))
  assert.equal(await readFile(empty.env,'utf8'), empty.text)
  assert.deepEqual(await readdir(empty.dir), ['studio.env'])
})

test('parallel setup writes just one credential and the matching environment hash', async t => {
  const {dir, env, key, run} = await setup(t)
  const outputs = ['first','second']
  const attempts = await Promise.allSettled(outputs.map(name => run(join(dir, name))))
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1)
  const winner = outputs[attempts.findIndex(a => a.status === 'fulfilled')]
  assert.deepEqual((await readdir(dir)).sort(), [winner, 'studio.env'].sort())
  const password = (await readFile(join(dir,winner),'utf8')).trim()
  const passwordHash = parseEnv(await readFile(env,'utf8')).STUDIO_PASSWORD_HASH
  const auth = createHostAuth({key, passwordHash})
  assert(auth.valid(await auth.login(password,'test')))
})
