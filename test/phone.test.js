import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'
import {spawn} from 'node:child_process'
import {once} from 'node:events'

// Copy the helper and substitute its absolute executable before importing it.
// Fail closed if its spawn path changes. No real SSH process runs here.
async function fixture(t,code) {
  const dir=await mkdtemp(join(tmpdir(),'gah-phone-test-'))
  const saved={...process.env}
  t.after(async()=>{
    for(const k of ['PUBLIC_ORIGIN','NODE_ENV','SSH_AUTH_SOCK']) {
      if(saved[k]===undefined) delete process.env[k]
      else process.env[k]=saved[k]
    }
    await rm(dir,{recursive:true,force:true})
  })
  const file=join(dir,'phone.mjs')
  const info=join(dir,'info.json')
  const binary=join(dir,'stub')
  const source=await readFile(new URL('../phone.js',import.meta.url),'utf8')
  const copy=source.replace("const ssh='/usr/bin/ssh'",'const ssh='+JSON.stringify(binary))
  assert(copy!==source&&!copy.includes('/usr/bin/ssh'))
  assert(copy.includes('spawn(ssh,['))
  await writeFile(file,copy)
  delete process.env.PUBLIC_ORIGIN
  delete process.env.NODE_ENV
  process.env.SSH_AUTH_SOCK='test-only-sentinel'
  if(code) {
    const stub=`#!${process.execPath}
const fs=require('node:fs')
const args=process.argv.slice(2)
const knownHosts=args.find(a=>a.startsWith('UserKnownHostsFile=')).split('=')[1]
const key=fs.readFileSync(knownHosts,'utf8')
fs.writeFileSync(${JSON.stringify(info)},JSON.stringify({
  args,key,home:process.env.HOME,pid:process.pid,
  isolated:!process.env.SSH_AUTH_SOCK && fs.realpathSync(process.env.HOME)===process.cwd(),
}))
function announce(address,port=80) {console.log(JSON.stringify({data:{address,port}}))}
${code}`
    await writeFile(binary,stub,{mode:0o700})
  }
  const {startTunnel}=await import(pathToFileURL(file))
  return {startTunnel,file,info:async()=>JSON.parse(await readFile(info,'utf8'))}
}
const ready="announce('quiet-test.lhr.life')\n"

test('accepts a pinned, anonymous SSH forward with a valid JSON origin and idempotent shutdown',async t=>{
  const {startTunnel,info}=await fixture(t,`
console.log('unrelated banner https://not-this.lhr.life')
announce('wrong-port.lhr.life',443)
process.stdout.write('{"data":{"address":"quiet-test')
setTimeout(()=>console.log('.app.lhr.life","port":80}}'),80)
setInterval(()=>{},1000)
`)
  let exited=0
  const started=Date.now()
  const link=await startTunnel(12123,()=>exited++)
  t.after(()=>link.close())
  assert(Date.now()-started>=70)
  assert.equal(link.origin,'https://quiet-test.app.lhr.life')
  const {home,args,isolated,key}=await info()
  assert(ownedTemp(home))
  assert.equal(isolated,true)
  assert.deepEqual(args.slice(0,3),['-F','/dev/null','-T'])
  assert.deepEqual(args.slice(-6),['-R','80:127.0.0.1:12123','nokey@localhost.run','--','--output','json'])
  for(const option of ['UserKnownHostsFile='+join(home,'known_hosts'),'GlobalKnownHostsFile=/dev/null',
    'StrictHostKeyChecking=yes','HostKeyAlgorithms=ssh-ed25519','BatchMode=yes','IdentityFile=none',
    'IdentityAgent=none','ExitOnForwardFailure=yes','ServerAliveInterval=15','ServerAliveCountMax=3']) {
    assert(args.includes(option),option)
  }
  assert.equal(key.trim(),'localhost.run ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9')
  await Promise.all([link.close(),link.close()])
  assert.equal(exited,0)
  assert(!existsSync(home))
})
function ownedTemp(home) {
  return home.startsWith(join(tmpdir(),'gah-phone-'))&&existsSync(home)
}

test('unexpected SSH exit reports once and clears configuration',async t=>{
  const {startTunnel,info}=await fixture(t,ready+'setTimeout(()=>process.exit(1),100)')
  let exited=0
  const link=await startTunnel(11111,()=>exited++)
  for(let i=0;i<100&&!exited;i++) await wait(10)
  await link.close()
  assert.equal(exited,1)
  assert(!existsSync((await info()).home))
})

test('failed provisioning does not leak process output or accept invalid domains',async t=>{
  const {startTunnel,info}=await fixture(t,`
console.error('ERR private-field')
announce('wrong.lhr.life.unsafe.example')
process.exitCode=1
`)
  await assert.rejects(startTunnel(10999),e=>/Invalid phone link/.test(e.message)&&!e.message.includes('private-field'))
  assert(!existsSync((await info()).home))
})

test('a process that only prints a banner times out and is killed',async t=>{
  const {startTunnel,info}=await fixture(t,`
process.on('SIGTERM',()=>{})
console.log('https://unregistered.lhr.life')
setInterval(()=>{},1000)
`)
  const schedule=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>schedule(fn,ms===30000?600:ms===2500?150:ms,...args))
  await assert.rejects(startTunnel(12345),/timed out/)
  const {home,pid}=await info()
  assert(!existsSync(home))
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
})

test('no executable or invalid port fails closed and cloud mode is disabled',async t=>{
  const {startTunnel}=await fixture(t)
  for(const port of [0,-5,65536,'80/other',123.5]) await assert.rejects(startTunnel(port),/Invalid/)
  await assert.rejects(startTunnel(12123),/SSH/)
  process.env.PUBLIC_ORIGIN='https://invalid.example'
  await assert.rejects(startTunnel(12123),/local studio/)
})

test('parent exit and terminal signals clean up the temporary process',async t=>{
  const {file,info}=await fixture(t,ready+'setInterval(()=>{},1000)')
  for(const exit of ['process.exit(0)',"process.kill(process.pid,'SIGTERM')"]) {
    const command=`import {startTunnel} from ${JSON.stringify(pathToFileURL(file).href)}
      await startTunnel(11223)
      ${exit}`
    const child=spawn(process.execPath,['--input-type=module','-e',command],{stdio:'ignore',timeout:4500})
    const [code,signal]=await once(child,'exit')
    if(exit.startsWith('process.exit')) assert.equal(code,0)
    else assert.equal(signal,'SIGTERM')
    const {home,pid}=await info()
    assert(!existsSync(home))
    for(let i=0;i<50;i++) {
      try {process.kill(pid,0)} catch {break}
      await wait(10)
    }
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
  }
})

test('repeat announcements preserve the session and a rotated origin closes it',async t=>{
  const {startTunnel,info}=await fixture(t,ready+`
announce('quiet-test.lhr.life')
setTimeout(()=>announce('rotated.app.lhr.life'),120)
setInterval(()=>{},1000)
`)
  let exited=0
  const link=await startTunnel(11223,()=>exited++)
  t.after(()=>link.close())
  assert.equal(link.origin,'https://quiet-test.lhr.life')
  await wait(50)
  assert.equal(exited,0)
  for(let i=0;i<100&&!exited;i++) await wait(10)
  assert.equal(exited,1)
  await link.close()
  assert(!existsSync((await info()).home))
})

test('rejects domains outside the exact suffix, authority confusion and invalid labels',async t=>{
  for(const host of ['lhr.life','notlhr.life','other@foo.lhr.life','https://foo.lhr.life',
    'foo.lhr.life:443','-bad.lhr.life','foo..lhr.life','bad.lhr.life/private']) {
    const {startTunnel}=await fixture(t,'announce('+JSON.stringify(host)+')')
    await assert.rejects(startTunnel(12123),/Invalid phone link/)
  }
})
