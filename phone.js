import {spawn} from 'node:child_process'
import {rmSync} from 'node:fs'
import {mkdtemp,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'

const ssh='/usr/bin/ssh'
// Pinned Ed25519 host key from https://localhost.run/docs/security
const hostKey='localhost.run ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9'
const addressPattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+lhr\.life$/i

// Pass only the guest-facing loopback listener. The caller must enforce guest
// privileges independently of the public URL and keep host endpoints private.
export async function startTunnel(port,onExit=()=>{}) {
  if(process.env.PUBLIC_ORIGIN || process.env.NODE_ENV==='production') {
    throw Error('Phone test links are only available in the local studio.')
  }
  if(!Number.isInteger(port)||port<1||port>65535) throw Error('Invalid guest port.')
  const home=await mkdtemp(join(tmpdir(),'gah-phone-'))
  const knownHosts=join(home,'known_hosts')
  function clean() {
    try {rmSync(home,{recursive:true,force:true})} catch {}
  }
  let child
  try {
    await writeFile(knownHosts,hostKey+'\n',{mode:0o600})
    child=spawn(ssh,[
      '-F','/dev/null','-T','-o','UserKnownHostsFile='+knownHosts,
      '-o','GlobalKnownHostsFile=/dev/null','-o','StrictHostKeyChecking=yes',
      '-o','HostKeyAlgorithms=ssh-ed25519','-o','BatchMode=yes',
      '-o','IdentityFile=none','-o','IdentityAgent=none','-o','ExitOnForwardFailure=yes',
      '-o','ConnectTimeout=12','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
      '-R','80:127.0.0.1:'+port,'nokey@localhost.run','--','--output','json',
    ],{
      cwd:home,stdio:['ignore','pipe','ignore'],
      env:{PATH:'/usr/bin:/bin',HOME:home},
    })
  } catch {
    clean()
    throw Error('Could not launch the phone link helper.')
  }

  return new Promise((resolve,reject)=>{
    let origin,ending=false,finished=false,failure,force
    let stopped
    const shutdown=new Promise(done=>{stopped=done})
    const signals=['SIGINT','SIGTERM','SIGHUP']
    function emergency() {
      if(child.pid && child.exitCode===null && !child.signalCode) child.kill('SIGKILL')
      clean()
    }
    function signal(name) {
      emergency()
      if(!process.listenerCount(name)) process.kill(process.pid,name)
    }
    process.once('exit',emergency)
    for(const name of signals) process.once(name,signal)
    const timeout=setTimeout(()=>fail('Phone link timed out. Check the connection and try again.'),30000)

    function fail(message) {
      failure=Error(message)
      close()
    }
    function close() {
      if(!ending&&!finished) {
        ending=true
        child.kill('SIGTERM')
        force=setTimeout(emergency,2500)
      }
      return shutdown
    }
    function finish() {
      if(finished) return
      finished=true
      clearTimeout(timeout)
      clearTimeout(force)
      process.off('exit',emergency)
      for(const name of signals) process.off(name,signal)
      clean()
      stopped()
      if(!origin) reject(failure||Error('The phone link could not connect. Try again.'))
      else if(!ending||failure) onExit()
    }
    child.on('error',()=>{
      fail('Could not run the SSH phone link helper.')
      if(!child.pid) finish()
    })
    child.once('close',finish)

    // The address is the guest origin. A rotated hostname must close this
    // session, since browser storage and pending uploads belong to the first.
    const reader=createInterface({input:child.stdout,crlfDelay:Infinity})
    reader.on('line',line=>{
      if(ending||finished) return
      let data
      try {data=JSON.parse(line)?.data} catch {return}
      if(data?.port!==80 || !data.address) return
      const {address}=data
      if(typeof address!=='string'||address.length>253||!addressPattern.test(address)) {
        return fail('Invalid phone link address.')
      }
      const next='https://'+address.toLowerCase()
      if(origin && origin!==next) return fail('Phone link changed. Create a new link.')
      if(origin) return
      origin=next
      clearTimeout(timeout)
      resolve({origin,close})
    })
    reader.on('error',()=>fail('Lost the phone link connection.'))
  })
}
