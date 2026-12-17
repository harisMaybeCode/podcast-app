import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'

const binary = fileURLToPath(new URL('./mac/bin/vocaster', import.meta.url))
const run = promisify(execFile)

export class Vocaster {
  constructor(root, local) {
    this.dir = join(root, 'vocaster')
    this.enabled = local && process.platform === 'darwin'
  }
  async info() {
    if (!this.enabled) return {available:false, installed:false}
    try {
      const {stdout} = await run(binary, ['--list'], {timeout:4000})
      return {installed:true, available:!!JSON.parse(stdout).available}
    } catch { return {available:false,installed:false} }
  }
  async start(room, take, notify, {hostMuted, guestMuted}, feed) {
    if (!this.enabled || this.session) throw Error('Vocaster is unavailable or already recording.')
    const folder = join(this.dir,room,take)
    await mkdir(folder, {recursive:true, mode:0o700})
    if (this.session) throw Error('Vocaster is already recording.')
    const args=['--output',folder,'--mix']
    if (hostMuted) args.push('--mute-host')
    if (guestMuted) args.push('--mute-guest')
    const proc = spawn(binary, args, {stdio:['pipe','pipe','inherit','pipe']})
    proc.stdio[3].on('data',feed)
    proc.stdio[3].on('error',()=>notify({type:'mixError',take,message:'The video audio feed failed. Check your WAV files.'}))
    const session = this.session = {room,take,proc,canPause:false}
    proc.stdin.on('error',()=>{})
    return new Promise((resolve,reject) => {
      let started=false, stopped=false
      const fail = message => {
        if (stopped) return
        stopped=true
        if (started) notify({type:'nativeError',message,take})
        else reject(Error(message))
      }
      const limit = setTimeout(()=>{fail('Vocaster timed out. Check microphone permission.'); proc.kill('SIGINT')}, 30000)
      proc.on('error', () => fail('Run mac/build.sh to install the Vocaster helper.'))
      createInterface({input:proc.stdout}).on('line',line=>{
        try {
          const event = JSON.parse(line)
          if (event.event === 'started') {
            clearTimeout(limit)
            session.canPause=event.canPause===true
            started=true
            resolve(event.startedAt)
          }
          if (event.event === 'pause') {
            notify({type:'nativePause',take,paused:event.paused,frame:event.frame})
          }
          if (event.event === 'levels' || event.event === 'mutes') {
            notify({type:event.event,take,host:event.host,guest:event.guest,
              hostMuted:event.hostMuted,guestMuted:event.guestMuted,frame:event.frame})
          }
          if (event.event === 'mixError') notify({type:'mixError',take,message:event.message})
          if (event.event === 'error') fail(event.message || 'Vocaster stopped.')
          if (event.event === 'stopped') stopped=true
        } catch { /* Ignore non-JSON device diagnostics. */ }
      })
      proc.on('close',()=>{
        clearTimeout(limit)
        if (this.session?.proc === proc) this.session=null
        if(started) notify({type:'nativeDone',take})
        fail('Vocaster disconnected. Check the WAV files on this Mac.')
      })
    })
  }
  mute(room,take,speaker,muted) {
    const s = this.session
    if (!s || s.room!==room || s.take!==take || !s.proc.stdin.writable ||
        !['host','guest'].includes(speaker) || typeof muted!=='boolean') return false
    s.proc.stdin.write(speaker+(muted?' off':' on')+'\n')
    return true
  }
  pause(room,take,paused) {
    const s = this.session
    // Older helpers ignore unknown commands and would keep recording to disk.
    if (!s?.canPause || s.room!==room || s.take!==take || !s.proc.stdin.writable ||
        typeof paused!=='boolean') return false
    s.proc.stdin.write(paused?'pause\n':'resume\n')
    return true
  }
  stop(room) {
    const s = this.session
    if (s && s.room===room && !s.proc.stdin.writableEnded) s.proc.stdin.end('stop\n')
  }
  async files(room,take) {
    if (!this.enabled || this.session?.take===take) return []
    const result=[]
    for(const speaker of ['host','guest']) {
      const file=join(this.dir,room,take,speaker+'.wav')
      const size=(await stat(file).catch(()=>null))?.size
      if (size>44) result.push({take,speaker,size})
    }
    return result
  }
  async serve(room,take,speaker,res) {
    const file=join(this.dir,room,take,speaker+'.wav')
    const row=(await this.files(room,take)).find(r=>r.speaker===speaker)
    if (!row) throw Object.assign(Error('WAV file unavailable'),{status:404})
    res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':row.size,
      'Content-Disposition':'attachment; filename="'+speaker+'-'+take.slice(0,8)+'.wav"'})
    await pipeline(createReadStream(file),res)
  }
}
