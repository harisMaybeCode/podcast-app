import {Vault,encodingRates,checkRecorder} from './recorder.js'
import {deviceUploads,studioUploads} from './upload-progress.js'
import {PhoneTest} from './phone.js'
import {Call} from './call.js'
import {DirectTransfer} from './direct.js'
import {MicControls} from './mics.js'
import {AudioOutputs} from './outputs.js'
import {Library} from './library.js'
import {welcome} from './welcome.js'

const $=id=>document.getElementById(id)
const show=(id,yes=true)=>$(id).hidden=!yes
const write=(id,value)=>$(id).textContent=value
const link=new URLSearchParams(location.hash.slice(1))
const recoveryPage=location.pathname==='/recover'
let guest=recoveryPage||link.has('guest'),hostSession
const phone=matchMedia('(pointer:coarse)').matches||navigator.maxTouchPoints>1
let instance,temporaryGuest=false
const tabKey='gah-studio-tab'
let seatInvalid=false
let role=guest?'guest':'host'
let peer=guest?'host':'guest'
let local=true,relay=false,mode='remote',room,token,stream,call,socket,connected=false,peers={},skew=0
let vaultReady=false,ready=false,joining=false,joined=false,requesting=false,callState='',audio,meterLoop
let active,recordedId,started=false,starting,stopping=false,stopQueued,serverTake,countTimer,wake
let recoveryTimer,networkTimer,lastBackup,ownName,deviceBusy=false,guestLeft=false
let pausePending=false,finishedTake,receiptTimer,waitingForFiles=false,retryId,wakePending=false
const rows=new Map()
const mics=new MicControls(send)
const outputs=new AudioOutputs($('remote'),$('audioOutput'),$('outputHint'))
const phoneTest=new PhoneTest(api,note)
let detecting=false
const isolated=()=>joined && mode==='inperson' && local && $('isolated').checked
const vault=new Vault(change)
vault.directUpload=(row,path,body,headers)=>{
  if(!temporaryGuest||!joined||row.room!==room?.id||!call?.direct?.ready) throw Error('Rejoin this room to resume.')
  return call.direct.upload(row,path,body,headers)
}
function directReady() {
  if(!temporaryGuest||!joined) return
  for(const row of rows.values()) {
    if(row.direct&&row.room===room.id&&row.status!=='synced') void vault.retry(row.id).catch(warn)
  }
  status()
}
const library=new Library({vault,rows,api,context:()=>({guest,room,local}),resume,deleteProject})
const entrance=welcome({
  api,onHost:hostLogin,onGuest:guestLogin,report:note,
  available:()=>!!hostSession&&!guest&&mode==='remote'&&!peers.guest&&!active&&!serverTake&&!joining,
  admit:async()=>{
    if(!joined)await join()
    if(joined&&mode==='remote')return room.id
  }
})
const deviceIds=['mic','camera','quality']
const asSize=n=>n>=1e9?(n/1e9).toFixed(1)+' GB':(n/1e6).toFixed(1)+' MB'
const time=()=>Math.round(Date.now()+skew)
function note(message) {
  write('notice',message||'')
  show('notice',!!message)
}
function warn(e) {
  note(e?.message||String(e))
}
function run(fn) {
  return (...args)=>Promise.resolve().then(()=>fn(...args)).catch(warn)
}
async function api(path,{token:auth,method='GET',body}={}) {
  const credential=auth??hostSession
  const headers={'X-Studio':'1'}
  if(credential) headers.Authorization='Bearer '+credential
  if(body) headers['Content-Type']='application/json'
  const response=await fetch(path,{method,headers,body:body?JSON.stringify(body):undefined,
    signal:AbortSignal.timeout(path.endsWith('/project/delete')?180000:path.endsWith('/phone')?60000:15000)})
  const result=await response.json().catch(()=>null)
  if(!result) throw Error('The studio could not connect. Check the link and try again.')
  if(!response.ok) throw Object.assign(Error(result.error||'Server unavailable.'),{status:response.status})
  if(path.endsWith('/project')||path==='/api/rooms'&&method==='GET') void refreshSpace()
  return result
}
async function deleteProject(project,revision) {
  if(guest||!project.hostToken||!revision) throw Error('Open the studio as host first.')
  await vault.canRemoveProject(project.id)
  await api('/api/rooms/'+project.id+'/project/delete',{token:project.hostToken,method:'POST',body:{revision}})
  try { await vault.removeProject(project.id) }
  catch { note('Project deleted from the studio. Check On this device for any remaining browser copies.') }
  try { localStorage.removeItem('gah-stop-'+project.id) } catch {}
  library.rooms.delete(project.id)
  void refreshSpace()
  void checkCapacity()
}
async function initialRequest(path,options) {
  for(let n=0;;n++) {
    try {return await api(path,options)}
    catch(e) {
      if(!guest||!(e instanceof TypeError || e.name==='TimeoutError' || e.message.startsWith('The studio could not connect'))) throw e
      if(n===2) throw Error('Could not reach the studio. Check that the host still has the link open and reload this page.')
      await new Promise(resolve=>setTimeout(resolve,900*(n+1)))
    }
  }
}
function change(row) {
  deviceUploads.local(row)
  if(row.deleted) rows.delete(row.id)
  else rows.set(row.id,row)
  if(row.id===recordedId && row.interrupted && row.status!=='recording' && active && !stopping) {
    note(row.error||'The recording was interrupted. Check your local copy.')
    void stopTake(true)
  }
  if(row.unsaved) note(row.error)
  if(temporaryGuest && joined && !active && row.direct && row.room===room?.id) {
    render()
  }
  library.update()
  backups()
  syncScreen()
}
// A successful local recording is not a receipt for the other device.
// Poll until the studio has checked every expected track, even if an upload
// notification was missed while a browser was reconnecting.
let receipts,checkingReceipts
function finishView(take,tracks,wav) {
  const roleTrack=who=>tracks.find(t=>t.take===take.id&&t.role===who)
  const video=mode==='remote'?[roleTrack('host'),roleTrack('guest')]:[roleTrack('host')]
  const complete=t=>t?.complete||t?.archived
  const details=$('finishDetails')
  details.replaceChildren()
  video.forEach((t,i)=>{
    const speaker=i?'Guest':'Host'
    const line=document.createElement('span')
    line.className='trackProgress'
    details.append(line)
    if(!t) {
      line.textContent=speaker+' · Waiting for upload'
      return
    }
    const progress=studioUploads.remote(t)
    if(complete(t)) {
      line.textContent=speaker+' · '+asSize(t.bytes)+(t.interrupted?' · Interrupted':' · Verified')
    } else if(!t.expectedBytes) {
      line.textContent=speaker+' · '+t.parts+' parts received · '+asSize(t.bytes)
    } else {
      line.textContent=speaker+' · '+progress.label
      const bar=document.createElement('progress')
      bar.max=t.expectedBytes
      bar.value=t.bytes
      bar.setAttribute('aria-label',speaker+' upload')
      const size=document.createElement('small')
      size.textContent=asSize(t.bytes)+' of '+asSize(t.expectedBytes)+' received'
      line.append(bar,size)
    }
  })
  const lines=[]
  let ready=video.every(complete)
  if(take.isolated) {
    const saved=wav.filter(t=>t.take===take.id).length
    lines.push('Microphones · '+saved+' of 2 WAVs saved')
    ready=ready&&saved===2
  }
  const interrupted=video.some(t=>t?.interrupted)
  if(take.guestLeftAt) lines.push('The guest left early. Their file ends sooner.')
  if(!ready) lines.push(mode==='remote'?'Keep both tabs open until uploads finish.':'Keep this tab open until the files are saved.')
  waitingForFiles=!ready
  show('finish')
  $('finish').classList.toggle('verified',ready&&!interrupted)
  write('finishStatus',!ready?'Finishing uploads…':interrupted?'Check the interrupted recording':
    mode==='remote'?'Both recordings verified':'Recording verified')
  if(lines.length) details.append(lines.join('\n'))
  render()
}
async function checkGuestFiles() {
  if(guest||!joined||!room?.hostToken) return
  clearTimeout(receiptTimer)
  const source=room
  const request=checkingReceipts={}
  try {
    const {tracks,takes,wav}=await api('/api/rooms/'+source.id+'/tracks',{token:source.hostToken})
    if(room!==source||!joined||request!==checkingReceipts) return
    const saved=new Map()
    for(const track of tracks) {
      if(track.role==='guest'&&(track.complete||track.archived)) saved.set(track.take,track)
    }
    receipts={source,saved}
    const take=takes.find(t=>t.id===finishedTake)
    if(take&&!active&&!serverTake&&!stopQueued) finishView(take,tracks,wav)
  } catch {
    if(room!==source||!joined||request!==checkingReceipts)return
    if(waitingForFiles) write('finishDetails','Waiting for the server to confirm the files. Keep this tab open.')
  }
  if(waitingForFiles) receiptTimer=setTimeout(checkGuestFiles,3000)
  backups()
}
function recoveryView(all) {
  const files=all.filter(row=>row.role==='guest'&&(!guest||recoveryPage||row.room===link.get('room')))
  const pending=files.find(r=>r.status!=='synced'||r.unsaved)
  const file=pending||files[0]
  show('recoveryPanel',recoveryPage||!!file&&(guest||!!pending))
  $('recoveryPanel').classList.toggle('verified',!!file&&!pending&&!file.interrupted)
  write('recoveryStatus',!file?'No guest recordings here':pending?'Upload pending':
    file.interrupted?'Recovered portion uploaded':'Upload complete')
  const estimate=pending&&deviceUploads.local(file).label
  write('recoveryHelp',!file?'Open this link in the browser you recorded with.':
    pending?file.uploaded+' of '+file.parts+' parts confirmed. '+(estimate?estimate+'\n':'')+(file.error||'Keep this tab visible and your screen unlocked.'):
    file.interrupted?'The recording may end early.':'The host has your recording. You can close this tab.')
  show('recover',!!file)
  write('recover',pending?'Recover recordings':'View recordings')
}
let progressTimer
function backups() {
  clearTimeout(progressTimer)
  const all=[...rows.values()].sort((a,b)=>b.startedAt-a.startedAt)
  const pending=all.filter(r=>r.status!=='synced'||r.unsaved)
  // Expire an old speed estimate even if a slow request has stopped responding.
  if(pending.some(r=>r.status==='pending'&&r.uploaded<r.parts&&!r.error)) {
    progressTimer=setTimeout(()=>{backups();library.update()},5000)
  }
  recoveryView(all)
  const scope=joined&&room?all.filter(r=>r.room===room.id && r.role===role):all
  const current=scope.find(r=>r.id===recordedId) || scope.find(r=>r.status!=='synced'||r.unsaved) || scope[0]
  retryId=current?.id
  show('retryUpload',!!current?.parts && current.status!=='synced' &&
    (!!current.error||current.status!=='recording'&&current.uploaded<current.parts))
  show('count',pending.length>0)
  write('count',pending.length)
  show('files',all.length>0||!!room)
  show('progress',!!current&&current.status!=='synced')
  if(!current) {
    write('backupTitle','Local backup')
    write('backupInfo',lastBackup||'Checking browser storage…')
    write('backupHelp',mode==='inperson'&&local?'The browser saves your take first. A second copy stays on this Mac.':'Each person records on their own device. Interrupted uploads resume automatically.')
    return
  }
  const done=current.status==='synced'
  const status=done?'Upload complete':current.unreadable?'Recovery needed':current.status==='recording'?
    active?.pausedAt?'Paused':'Recording locally':current.uploaded===current.parts?'Verifying upload…':'Uploading…'
  write('backupTitle',current.unsaved?'Save your file now':current.interrupted?'Interrupted take':status)
  const progress=deviceUploads.local(current)
  write('backupInfo',asSize(current.bytes)+' · '+current.uploaded+' of '+current.parts+' parts confirmed')
  if(progress.label&&current.uploaded<current.parts) {
    const estimate=document.createElement('strong')
    estimate.textContent=progress.label
    $('backupInfo').append(estimate)
  }
  $('progress').value=progress.percent
  if(temporaryGuest&&!done) {
    write('backupHelp',(current.error?current.error+' ':'')+'Keep both people in the room. If the link expires, use Recordings → Save copy here.')
    return
  }
  if(done&&!current.unsaved&&!current.interrupted&&!guest) {
    if(!joined) {
      write('backupTitle','Your video saved')
      write('backupHelp','This status covers your file only. Check each guest upload in Recordings.')
      return
    }
    if(mode==='remote') {
      const guestFile=receipts?.source===room&&receipts.saved.get(current.take)
      if(!guestFile) {
        write('backupTitle','Host video saved')
        write('backupHelp','Guest upload unconfirmed. Keep both tabs open and stay in the room until both videos are saved.')
      } else {
        write('backupInfo','Host · '+asSize(current.bytes)+'   Guest · '+asSize(guestFile.bytes))
        if(guestFile.interrupted) write('backupTitle','Guest recording interrupted')
        write('backupHelp',guestFile.interrupted?'The guest file may end early. Check both tracks in Recordings.':'Both videos are saved. Review them in Recordings.')
      }
      return
    }
  }
  write('backupHelp',current.error || (done?'The host has a copy. Your local file stays here until you remove it.':
    'Keep this tab visible and your screen unlocked. Uploads resume in this browser.'))
}
let updatingSpace=false
async function refreshSpace() {
  if(guest||!vaultReady||!local&&!hostSession||updatingSpace) return
  updatingSpace=true
  let low=true, text='Storage information unavailable. Check your connection.'
  const session=hostSession
  try {
    const {freeBytes,totalBytes,serverBytes}=await api('/api/storage')
    const rates=encodingRates({width:3840,height:2160,frameRate:30})
    const minutes=Math.floor(serverBytes*8/((rates.videoBitsPerSecond+rates.audioBitsPerSecond)*60*2))
    low=minutes<30
    text=(low?'Low storage. ':'')+asSize(freeBytes)+' free of '+asSize(totalBytes)+
      (local?' on this Mac.':' on the server.')+' '+asSize(serverBytes)+' available after the reserve.'+
      (low?' Less than 30 minutes for two 4K cameras.':'')
  } catch {} finally { updatingSpace=false }
  if(guest||hostSession!==session) return
  for(const id of ['hostStorage','libraryCapacity']) {
    write(id,text)
    $(id).classList.toggle('low',low)
    show(id)
  }
}
async function checkCapacity() {
  if(guest||local||!joined||!room?.hostToken) return
  const source=room
  try {
    const {serverBytes,roomBytes}=await api('/api/rooms/'+source.id+'/capacity',{token:source.hostToken})
    if(room!==source||!joined) return
    const rates=encodingRates({width:3840,height:2160,frameRate:30})
    const count=mode==='remote'?2:1
    const minutes=Math.floor(roomBytes*8/((rates.videoBitsPerSecond+rates.audioBitsPerSecond)*60*count))
    const low=minutes<30
    $('capacity').classList.toggle('low',low)
    const estimate=minutes<1?'Less than one minute':('About '+minutes+' min')
    const limits=asSize(serverBytes)+' available on server · '+asSize(roomBytes)+' in this room.'
    write('capacity',limits+' '+estimate+' at 4K/30 for '+(count===2?'two cameras.':'one camera.')+
      (low?' Check space before another take.':'')+' Excludes pending uploads.')
    show('capacity')
  } catch {
    if(room===source&&joined) {
      write('capacity','Server space unavailable. Check your connection before recording.')
      show('capacity')
    }
  }
}
async function storageInfo() {
  const config=await initialRequest('/api/config')
  temporaryGuest=!!config.guestOnly
  local=config.local
  relay=config.relay
  if(config.guestOnly&&!guest) throw Error('Open the private guest link from the host or scan their QR code.')
  // Browser quota estimates can be fixed privacy values. Only report actual disk space on loopback.
  lastBackup=Number.isFinite(config.diskFree)?asSize(config.diskFree)+' free on this Mac':'Browser storage ready'
  if(config.diskFree<5e9) note('Less than 5 GB of disk space remains. Free up space before recording.')
  backups()
}
function setMode(m) {
  mode=m
  outputs.show(mode==='remote')
  void refreshSpace()
  if(hostSession)void entrance.refresh()
  backups()
  $('remoteMode').setAttribute('aria-pressed',mode==='remote')
  $('inpersonMode').setAttribute('aria-pressed',mode==='inperson')
  write('modeHelp',guest?'Your camera and microphone are private until you join.':mode==='remote'?
    (local?'Invite a guest on another device with a temporary phone link, or test in two profiles on this Mac.':'Let in a waiting guest or open a room to copy a private invitation.'):
    (local?'One camera for both speakers. Connect your Vocaster Two for separate microphone tracks.':'One camera and a shared mic mix. Use the Mac studio for separate Vocaster tracks.'))
  write('createText',mode==='remote'?(local?'Create room':'Open room'):'Set up recording')
}
function release() {
  cancelAnimationFrame(meterLoop)
  $('meter').getContext('2d')?.clearRect(0,0,$('meter').width,$('meter').height)
  audio?.close().catch(()=>{})
  stream?.getTracks().forEach(t=>t.stop())
  stream=null
  if(guest && call) call.stream=new MediaStream()
  show('estimate',false)
  show('qualityHint',false)
  ready=false
  $('preview').srcObject=null
}
function levels() {
  const ctx=audio=new AudioContext()
  ctx.resume().catch(()=>{})
  const analyser=ctx.createAnalyser()
  analyser.fftSize=1024
  ctx.createMediaStreamSource(stream).connect(analyser)
  const buf=new Float32Array(analyser.fftSize)
  const canvas=$('meter').getContext('2d')
  function draw() {
    analyser.getFloatTimeDomainData(buf)
    let peak=0
    for(const value of buf) peak=Math.max(peak,Math.abs(value))
    const count=Math.max(0,Math.ceil(15+5*Math.log10(peak||1e-8)))
    for(let i=0;i<15;i++) {
      canvas.fillStyle=i>=count?'#564c45':i>13?'#ff736b':i>=11?'#ff8758':'#73e8b3'
      canvas.fillRect(i*6,0,4,12)
    }
    meterLoop=requestAnimationFrame(draw)
  }
  draw()
}
async function devices() {
  if(!stream&&!joined) return
  const available=await navigator.mediaDevices.enumerateDevices()
  outputs.update(available)
  if(!stream) return
  for(const [id,kind,track] of [['mic','audioinput',stream?.getAudioTracks()[0]],['camera','videoinput',stream?.getVideoTracks()[0]]]) {
    if(!track) continue
    const input=$(id)
    const options=available.filter(d=>d.kind===kind && d.deviceId).map(d=>new Option(d.label||id,d.deviceId))
    input.replaceChildren(...options)
    input.value=track.getSettings().deviceId
    if(!input.value) input.add(new Option(track.label||id,track.getSettings().deviceId,true,true))
  }
}
function liveSession() {
  return call?.pc?.connectionState==='connected' ? call.session : null
}
function status() {
  if(connected) send({type:'status',session:liveSession(),format:stream?$('format').textContent:'',ready:ready && (mode==='inperson'||(callState==='connected'&&(!temporaryGuest||call?.direct?.ready))),recording:started?active?.id:null,paused:!!active?.pausedAt})
  render()
}
function pendingDirect() {
  return temporaryGuest && joined && [...rows.values()].some(row=>
    row.room===room?.id && row.direct && (row.status!=='synced'||row.unsaved))
}
// A host stop must outlive a signaling reconnect. Store only identifiers.
// The server still checks the host's room token and the current take ID.
function rememberStop(take) {
  stopQueued=take
  if(guest || !room || mode!=='remote') return
  try {
    const key='gah-stop-'+room.id
    if(take) localStorage.setItem(key,take)
    else localStorage.removeItem(key)
  } catch {} // Keep retrying in memory when site storage is restricted.
}
function render() {
  const busy=!!(active||requesting||stopping||serverTake||stopQueued||deviceBusy)
  const hostOnly=guest && !!serverTake && !active
  const hasStream=!!stream
  for(const id of deviceIds) $(id).disabled=busy||joining||(!hasStream && id!=='quality')
  for(const id of ['micToggle','camToggle']) $(id).disabled=busy||!hasStream||joining
  $('isolated').disabled=busy||$('isolated').dataset.detected!=='yes'
  $('rescan').disabled=busy||detecting
  $('create').disabled=joining||deviceBusy||!vaultReady||(guest&&!room)
  $('signOut').disabled=busy||joining||joined
  for(const id of ['remoteMode','inpersonMode']) $(id).disabled=joining
  $('closeRoom').disabled=busy
  $('leave').disabled=guest?!!(stopping||deviceBusy):busy
  show('enable',!serverTake||!!active)
  show('preview',hasStream)
  show('slate',!hasStream)
  show('format',hasStream)
  show('frameTop',hasStream)
  show('lower',hasStream)
  show('other',!!joined && (!!peers[peer] || !!(active && liveSession())) && !peers[peer]?.stopped && mode==='remote')
  const paused=!!active?.pausedAt
  show('localRec',started&&!paused)
  show('otherRec',!!peers[peer]?.recording&&!peers[peer]?.paused)
  $('source').classList.toggle('on',hasStream)
  phoneTest.render({enabled:joined&&!guest&&local&&mode==='remote',room,active:busy,connected})
  mics.render({enabled:isolated(),connected,waiting:requesting||detecting,stopping,active:!!(active||serverTake)})
  if(!joined) return
  const onlineReady=ready && (mode==='inperson'||(callState==='connected'&&(!temporaryGuest||call?.direct?.ready)))
  const canStart=!deviceBusy&&!detecting&&connected&&onlineReady&&(mode==='inperson'||peers[peer]?.ready)
  const stop=!!(active||serverTake)
  const linking=!stop&&connected&&mode==='remote'&&!!peers[peer]&&!peers[peer].stopped&&callState!=='connected'
  show('record',!guest)
  $('record').disabled=guest||stopping||requesting||!!stopQueued||(!stop&&!canStart)
  show('pause',!guest&&started&&!stopping)
  $('pause').disabled=guest||!started||!connected||pausePending||stopping||!!stopQueued
  write('pause',paused?'Resume recording':'Pause recording')
  $('record').classList.toggle('stop',stop)
  write('recordText',stopping?'Saving…':requesting?'Preparing…':stop?'Finish recording':'Start recording')
  write('meStatus',hostOnly?'Stopped':paused?'Paused':started&&!ready?'Check devices':started?'Recording':!connected?'Reconnecting':!ready?'Check devices':linking?'Connecting':'Ready')
  $('meStatus').classList.toggle('ready',ready && connected && !linking)
  write('them',peers[peer]?.name||(guest?'Host':'Guest'))
  write('otherName',peers[peer]?.name||peer)
  write('themStatus',!peers[peer]?(guestLeft?'Left':'Waiting'):peers[peer].stopped?'Left':peers[peer].paused?'Paused':peers[peer].recording?(peers[peer].ready?'Recording':'Check devices'):peers[peer].ready?'Ready':'Connecting')
  $('themStatus').classList.toggle('ready',!!peers[peer]?.ready)
  show('peerFormat',mode==='remote'&&!!peers[peer]?.format)
  write('peerFormat',(guest?'Host':'Guest')+' camera · '+(peers[peer]?.format||''))
  let instruction=''
  if(!connected && active?.isolated) instruction='Studio connection lost. Use the physical mute buttons. Check your WAVs after reconnecting.'
  else if(!connected && mode==='remote' && !guest && stopQueued && !active) instruction='Stopped here. Your guest may still be recording. Keep this tab open to send the stop when you reconnect.'
  else if(!connected) instruction=paused?'Connection lost. Your recording is paused.':active?'Connection lost. Local recording continues. Keep this tab open.':'Reconnecting to the studio…'
  else if(paused) instruction=!guest&&mode==='remote'&&!peers.guest?.paused?
    'Paused here. Guest pause unconfirmed. They may still be recording.':
    mode==='remote'?'Recording paused. You can still see and hear each other.':'Recording paused. Your preview stays live.'
  else if(active && !ready) instruction='Check your camera and microphone. Your recording may have a gap.'
  else if(started && !guest && mode==='remote' && (!peers.guest||peers.guest.stopped)) {
    instruction=(guestLeft?'Your guest left.':peers.guest?'Your guest stopped recording.':'Your guest disconnected.')+' Your recording continues.'
  }
  else if(started&&!guest&&peers.guest?.paused) instruction='Waiting for your guest to resume recording.'
  else if(active) instruction=started?(phone?'Recording on this phone. Stay on this screen.':'Recording to this computer. Keep this tab open.'):active.isolated?'Vocaster is recording. Video starts after the countdown.':'Recording starts after the countdown.'
  else if(pendingDirect()) instruction='Stay in the room until your transfer finishes. Keep this screen unlocked.'
  else if(hostOnly) instruction='Your camera and microphone are off. The host can keep recording. You can leave the room.'
  else if(serverTake) instruction='Choose Finish recording to end the interrupted take before starting a new one.'
  else if(!ready) instruction='Enable your camera and microphone to record.'
  else if(linking) instruction=call?.relay?'You’re both here. Connecting audio and video through the studio relay…':
    call?.retries>=2?'Still trying to connect audio and video. Try a different network if this continues.':
    'You’re both here. Connecting audio and video…'
  else if(temporaryGuest&&!call?.direct?.ready) instruction='Connecting to the host for direct transfer…'
  else if(guest) instruction='The host controls recording. Leave room turns off your camera and microphone.'
  else if(waitingForFiles) instruction='Check the upload status before starting another take.'
  else if(mode==='remote'&&!canStart) instruction='Recording unlocks when both people are ready.'
  else if(isolated()) instruction='WAVs start during the video countdown.'
  else instruction='Ready to record. Each take saves separately.'
  write('instruction',instruction)
  $('clock').classList.toggle('live',started&&!paused)
  $('clock').classList.toggle('paused',paused)
  write('phase',paused?'Paused':started?'Recording':active?'Starting':hostOnly?'Stopped':canStart?'Ready':'Standby')
}
function toggle(kind) {
  if(!stream||active) return
  const track=stream.getTracks().find(t=>t.kind===kind)
  track.enabled=!track.enabled
  updateDevices()
}
function updateDevices() {
  for(const t of stream.getTracks()) {
    const id=t.kind==='video'?'camToggle':'micToggle'
    const icon=t.kind==='video'?'video':'mic'
    $(id).classList.toggle('off',!t.enabled)
    $(id).firstElementChild.className=icon+(t.enabled?'':'-off')
    $(id).setAttribute('aria-pressed',String(t.enabled))
  }
  ready=stream.getTracks().every(t=>t.kind==='audio'&&isolated()||t.readyState==='live' && t.enabled && !t.muted)
  status()
}
async function enable() {
  if(active||deviceBusy||(guest&&serverTake)) return false
  deviceBusy=true
  render()
  $('enable').disabled=true
  note()
  const selection=$('quality').value
  const height=selection==='max'?2160:Number(selection)
  show('qualityHint',false)
  const device=id=>$(id).selectedOptions[0]?.hasAttribute('value')?{exact:$(id).value}:undefined
  const video={deviceId:device('camera'),width:{ideal:Math.round(height*16/9)},height:{ideal:height},
    frameRate:{ideal:30,max:30},aspectRatio:{ideal:16/9}}
  const audio={deviceId:device('mic'),autoGainControl:false,noiseSuppression:false,echoCancellation:false,sampleRate:{ideal:48000},channelCount:{ideal:2}}
  if(height<2160) video.height.max=height
  if(phone && !video.deviceId) video.facingMode={ideal:'user'}
  if(stream) {release();status()}
  try {
    if(selection==='2160') {
      // Some cameras report portrait dimensions when held upright.
      try {
        stream=await navigator.mediaDevices.getUserMedia({audio,video:{...video,
          width:{exact:3840},height:{exact:2160}}})
      } catch(error) {
        if(!['OverconstrainedError','NotFoundError','NotReadableError'].includes(error.name)) throw error
      }
    }
    if(!stream) stream=await navigator.mediaDevices.getUserMedia({video,audio})
    checkRecorder(stream)
    $('preview').srcObject=stream
    const v=stream.getVideoTracks()[0].getSettings()
    const rates=encodingRates(v)
    const perHour=(rates.videoBitsPerSecond+rates.audioBitsPerSecond)*450
    const copies=local ? 2 : 1
    write('estimate','Allow about '+asSize(perHour*copies)+' per hour for '+(local?'both video copies.':'the video on this device. Check your free disk space.'))
    show('estimate')
    const is4K=Math.max(v.width,v.height)>=3840 && Math.min(v.width,v.height)>=2160
    const format=(is4K?'4K · ':'')+v.width+' × '+v.height+(v.frameRate?' · '+Math.round(v.frameRate)+' fps':'')
    write('format',format)
    if(selection==='2160'&&!is4K) {
      const current=stream.getVideoTracks()[0].label
      const reason=/iphone/i.test(current)&&!phone?'This iPhone webcam connection does not offer 4K.':'4K unavailable on this camera connection.'
      write('qualityHint',reason+' The recording will use '+format+'.')
      show('qualityHint')
    }
    $('preview').classList.toggle('rear',v.facingMode==='environment')
    for(const t of stream.getTracks()) {
      const changed=()=>{
        if(!stream?.getTracks().includes(t) || (t.kind==='audio'&&isolated())) return
        updateDevices()
        if(t.muted) note('Your '+(t.kind==='video'?'camera':'microphone')+' paused. Keep this screen unlocked and the studio visible.')
        else if(ready && $('notice').textContent.includes('paused. Keep this screen')) {
          note(active?'Capture resumed. Check this part of your recording for a gap.':'')
        }
      }
      t.addEventListener('mute',changed)
      t.addEventListener('unmute',changed)
    }
    for(const t of stream.getTracks()) t.addEventListener('ended',()=>{
      if(!stream?.getTracks().includes(t) || (t.kind==='audio'&&isolated()))return
      release()
      note('A device disconnected. Reconnect your camera and microphone.')
      status()
    })
    await devices()
    levels()
    if(call) {call.stream=stream;if(peers[peer])call.restart()}
    inputMode()
    return true
  } catch(e) {
    release()
    for(const id of ['camera','mic']) $(id).replaceChildren(new Option(id==='mic'?'Default microphone':'Default camera'))
    note(e.name==='NotAllowedError'?'Allow camera and microphone access in your browser and device settings, then try again.':'Check your camera and microphone. '+e.message)
    status()
    return false
  } finally {deviceBusy=false;$('enable').disabled=false;render()}
}
function inputMode() {
  const enabled=isolated()
  if($('isolated').dataset.detected==='yes') {
    write('vocHelp',enabled?'Mute either mic in the video and its own WAV. The headphone mix stays unchanged.':'Only the browser microphone will be recorded. Individual mutes are off.')
  }
  if(stream) {
    // When the Vocaster drives the video mix, the browser's original microphone
    // must not enter any recording or continue capturing a second unmuted mix.
    const input=stream.getAudioTracks()[0]
    if(input && enabled && input.enabled) {
      input.enabled=false
      $('browserMic').dataset.restore='yes'
    } else if(input && !enabled && $('browserMic').dataset.restore==='yes') {
      input.enabled=true
      delete $('browserMic').dataset.restore
    }
    updateDevices()
  } else render()
}
async function nativeInfo() {
  const current=room
  detecting=true
  render()
  try {
    const info=await api('/api/rooms/'+room.id+'/native',{token})
    if(current!==room||!joined) return
    $('isolated').checked=info.available
    $('isolated').dataset.detected=info.available?'yes':'no'
    if(!info.available) write('vocHelp',info.installed?'Connect your Vocaster Two over USB and check again. For now, only the selected browser input will record.':'Run the Mac launcher to install the helper. Only the selected browser input will record.')
    inputMode()
  } finally {detecting=false;render()}
}
function send(msg) {
  if(socket?.readyState!==WebSocket.OPEN) return false
  socket.send(JSON.stringify(msg))
  return true
}
function clock() {send({type:'clock',at:Date.now()})}
function openSocket() {
  const ws=socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/signal')
  ws.onopen=()=>{
    if(socket!==ws || !joined) return ws.close()
    send({type:'join',room:room.id,token,instance,name:ownName,session:liveSession(),recording:started?active?.id:null,paused:!!active?.pausedAt})
  }
  ws.binaryType='arraybuffer'
  ws.onmessage=event=>{
    if(ws!==socket || !joined) return
    if(event.data instanceof ArrayBuffer) return mics.mix?.push(event.data)
    handle(JSON.parse(event.data))
  }
  ws.onclose=({code})=>{
    if(ws!==socket || !joined) return
    connected=false
    pausePending=false
    if(temporaryGuest) note('Connection lost. Keep this tab open. If the phone link expired, leave the room and use Recordings → Save copy.')
    if(requesting && !active) mics.close()
    requesting=false
    clearInterval(networkTimer)
    render()
    if([4001,4003,4009].includes(code)) {
      seatInvalid=true
      rememberTab()
      note(code===4009?'Your seat is open in another tab. Close that tab before rejoining.':'This room is closed or the link has expired.')
      if (active) void stopTake(false)
      return
    }
    recoveryTimer=setTimeout(openSocket,2200)
  }
}
function handle(msg) {
  switch(msg.type) {
    case 'welcome':
      void checkGuestFiles()
      void checkCapacity()
      connected=true
      if(temporaryGuest&&$('notice').textContent.startsWith('Connection lost.')) note()
      skew=msg.now-Date.now()
      clock()
      clearInterval(networkTimer)
      networkTimer=setInterval(()=>{clock();void checkCapacity()},20000)
      peers={}
      if(active && msg.active?.id!==active.id) void stopTake(false)
      serverTake=msg.active
      if(active&&msg.active?.id===active.id) applyPause(msg.active)
      if(!guest && stopQueued && serverTake?.id===stopQueued) send({type:'stop',take:stopQueued})
      else if(stopQueued) rememberStop(null)
      // Reconnect as a receiver if the host is still recording and our local
      // recorder has already finished. Do not reopen the camera or mic.
      if(guest && serverTake && (!active || active.id!==serverTake.id || stopping)) {
        release()
        send({type:'stopGuest',take:serverTake.id})
      }
      if(mode==='remote') {
        // Signaling and media can fail independently. Keep a working call
        // until presence confirms the other browser needs a fresh offer.
        if(active && msg.active?.id===active.id && liveSession()) {
          call.ice=msg.ice
          status()
          break
        }
        call?.close()
        callState=''
        const direct=temporaryGuest||(!guest&&local)?new DirectTransfer({
          room:room.id,guestToken:guest?undefined:room.guestToken,onReady:directReady,
          onClosed:()=>{
            if(!joined||call?.direct!==direct||!temporaryGuest) return
            status()
            if(connected && peers.host) call.restart()
          }
        }):undefined
        const retryNotice='The video call could not connect. Retrying…'
        call=new Call({stream:stream||new MediaStream(),direct,ice:msg.ice,host:!guest,send:data=>send({type:'signal',data}),
          onState:state=>{
            callState=state
            status()
            if(state==='failed' && active && !$('notice').textContent) note(retryNotice)
            if(state==='connected' && $('notice').textContent===retryNotice) note()
          },onError:warn})
      }
      status()
      break
    case 'ice': if(call) call.ice=msg.ice; break
    case 'title':
      room.title=msg.title
      write('heading',msg.title)
      break
    case 'phoneClosed':
      phoneTest.render({enabled:false,room,active:false,connected})
      note('The temporary phone link disconnected. Keep any local files until you have a backup.')
      render()
      break
    case 'clock': skew=msg.now-Math.round((Date.now()+msg.at)/2);break
    case 'presence': {
      const wasPresent=!!peers[peer]
      peers=msg.peers
      guestLeft=!guest && !!msg.guestLeft
      const session=active && liveSession()
      if(peers[peer] && !wasPresent && !guest && stream &&
        (!session || peers[peer].session!==session)) call?.restart()
      if(!peers[peer] && (!session || guestLeft)) {call?.close();callState=''}
      render()
      break
    }
    case 'peerReplaced': if(!guest && stream) call?.restart();break
    case 'signal': if(stream||guest) call?.receive(msg.data);break
    case 'start': void begin(msg.take);break
    case 'pause': if(active?.id===msg.take) applyPause(msg);break
    case 'stop':
      if(stopQueued===msg.take) rememberStop(null)
      if(serverTake?.id===msg.take) serverTake=null
      if(active?.id===msg.take) void stopTake(false)
      else status()
      break
    case 'uploaded':
      void checkGuestFiles()
      void checkCapacity()
      if(phoneTest.link&&msg.role==='guest') phoneTest.received(msg.take)
      void library.refresh()
      break
    case 'nativeDone': void checkGuestFiles();void library.refresh();break
    case 'closed':
      note(temporaryGuest?'Session ended. Save any unfinished take here with Recordings → Save copy.':'Session ended. Keep this page open until all uploads finish.')
      leave(false)
      break
    case 'levels': case 'mutes':mics.receive(msg);break
    case 'mixError': case 'muteError':
      if(active?.id===msg.take||requesting) mics.alert(msg.message)
      break
    case 'nativeError':
      if(active?.id===msg.take||requesting) note('Vocaster stopped. '+msg.message+' Check the saved files.')
      break
    case 'warning':
      // Keep the specific reload instructions on the interrupted device.
      if(msg.code!=='missingRecording'||active) note(msg.message)
      break
    case 'error':if(!active)mics.close();requesting=pausePending=false;note(msg.message);render();break
  }
}
function pauseRecording() {
  if(guest||!started||!active||stopping||pausePending||!connected) return
  pausePending=send({type:'pause',take:active.id,paused:!active.pausedAt})
  render()
}
function applyPause({pausedAt=0,pausedMs=0}) {
  if(!active||stopping) return
  pausePending=false
  try {
    if(started||starting) vault.setPaused(!!pausedAt)
    active.pausedAt=pausedAt
    active.pausedMs=pausedMs
    timer()
    status()
    backups()
  } catch(e) {
    note('This device could not change recording state. Capture is ending here. '+e.message)
    void stopTake(true)
  }
}
function timer() {
  if(!active)return
  const delta=(active.pausedAt||time())-active.start-(active.pausedMs||0)
  show('countdown',delta<0)
  if(delta<0) write('countdown',Math.ceil(-delta/1000))
  const seconds=Math.max(0,Math.floor(delta/1000))
  write('elapsed',[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':'))
}
function needsScreen() {
  return !document.hidden && (!!active || [...rows.values()].some(r=>
    r.parts && r.status!=='synced' && r.status!=='error' && (!r.direct||pendingDirect())))
}
async function syncScreen() {
  if(!needsScreen()) return unlockScreen()
  if(wakePending||wake&&!wake.released||!navigator.wakeLock) return
  wakePending=true
  try {
    wake=await navigator.wakeLock.request('screen')
    if(!needsScreen()) unlockScreen()
  } catch {} finally {wakePending=false}
}
function unlockScreen() {
  wake?.release().catch(()=>{})
  wake=null
}
async function begin(take) {
  requesting=false
  if(active) return
  if(!ready || !joined) {
    note('Your devices are unavailable. Try another take.')
    serverTake=take
    return stopTake(true)
  }
  note()
  finishedTake=null
  waitingForFiles=pausePending=false
  clearTimeout(receiptTimer)
  show('finish',false)
  active=serverTake=take
  rememberTab()
  if(phoneTest.link) phoneTest.started(take.id)
  if(take.isolated) mics.start(take.id)
  recordedId=null
  void syncScreen()
  render()
  timer()
  countTimer=setInterval(timer,150)
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,take.start-time())))
  if(active!==take||stopping) return
  try {
    const source=take.isolated?mics.mix.stream(stream.getVideoTracks()[0]):stream
    starting=vault.start(source,{room:room.id,role,token,direct:temporaryGuest,take:take.id,name:ownName,startedAt:time()})
    if(take.pausedAt) vault.setPaused(true)
    const row=await starting
    recordedId=row.id
    if(!stopping) {started=true;status()}
  } catch(e) {warn(e);void stopTake(true)}
  finally {starting=null}
}
async function stopTake(tell) {
  if(stopping) return
  const id=active?.id||serverTake?.id
  if(!id) return
  stopping=true
  pausePending=false
  if(!guest&&(started||starting||!active)) {
    finishedTake=id
    waitingForFiles=true
    show('finish')
    $('finish').classList.remove('verified')
    write('finishStatus','Finishing uploads…')
    write('finishDetails','Keep this tab open while the studio checks your files.')
  }
  if(tell) {
    if(!guest) rememberStop(id)
    if(connected) send({type:guest?'stopGuest':'stop',take:id})
  }
  if(!guest || !tell) serverTake=null
  clearInterval(countTimer)
  show('countdown',false)
  render()
  try {
    if(starting) await starting.catch(()=>{})
    const saved=vault.stop()
    // Stop physical capture immediately after asking MediaRecorder for its
    // final chunk. Leave the peer connection alive for the guest's upload.
    if(guest && tell) release()
    await saved
  } finally {
    mics.close()
    active=null
    rememberTab()
    started=stopping=false
    void syncScreen()
    status()
    backups()
    void checkGuestFiles()
    void storageInfo().catch(()=>{})
  }
}
async function record() {
  if(guest) return
  if(active||serverTake) return stopTake(true)
  if(!connected||requesting||detecting||stopping||stopQueued) return
  if(waitingForFiles&&!confirm('Some files are still unconfirmed. Uploads will continue. Start a new take anyway?')) return
  requesting=true
  render()
  try {
    if(isolated()) await mics.prepare()
    if(!connected || !send({type:'start',isolated:isolated(),...mics.settings}))
      throw Error('Reconnect to the studio and try again.')
  } catch(e) {
    requesting=false
    mics.close()
    render()
    throw e
  }
}
function inviteURL() {
  return location.origin+'/#'+new URLSearchParams({room:room.id,guest:room.guestToken})
}
async function invite() {
  try {
    await navigator.clipboard.writeText(inviteURL())
    write('inviteText','Link copied')
    setTimeout(()=>write('inviteText',local?'Copy Mac-only test link':'Copy guest link'),2200)
  } catch {prompt('Copy this private guest link',inviteURL())}
}
async function enter(r,vocaster) {
  room=r
  mode=r.mode
  outputs.show(mode==='remote')
  recordedId=null
  finishedTake=guest||r.activeTake?null:r.takes?.at(-1)?.id
  waitingForFiles=false
  show('finish',false)
  stopQueued=null
  if(!guest && mode==='remote') {
    try {stopQueued=localStorage.getItem('gah-stop-'+r.id)} catch {}
  }
  token=guest?link.get('guest'):room.hostToken
  mics.reset()
  if(vocaster?.enabled) mics.muted={host:!!vocaster.host,guest:!!vocaster.guest}
  $('isolated').checked=false
  $('isolated').dataset.detected='no'
  joined=true
  seatInvalid=false
  guestLeft=false
  peers={}
  ownName=$('name').value.trim().slice(0,48)||(guest?'Guest':'Host')
  rememberTab()
  write('selfName',ownName+' · You')
  write('me',ownName+' (you)')
  write('heading',room.title)
  write('roomTitle',mode==='remote'?'Remote session':'In-person session')
  show('room')
  show('setup',false)
  show('editTitle',!guest)
  show('rename',false)
  show('signOut',false)
  studioView(true)
  show('otherRow',mode==='remote')
  show('invite',!guest&&mode==='remote')
  show('closeRoom',!guest)
  show('connectionHelp',mode==='remote'&&!guest)
  show('vocaster',mode==='inperson'&&local)
  write('inviteText',local?'Copy Mac-only test link':'Copy guest link')
  write('connectionHelp',local?'Use the Mac-only link in a second browser profile.':!relay?'Direct calls only. Some networks require a relay.':'Only share the private link with your guest.')
  note()
  backups()
  render()
  openSocket()
  if(mode==='inperson'&&local) {
    await nativeInfo()
    if(vocaster?.enabled===false&&room===r&&$('isolated').checked) {
      $('isolated').checked=false
      inputMode()
    }
  }
}
async function resume(session) {
  if(active||serverTake||stopQueued||requesting||guest||session.closed) return
  if(joined) leave()
  if($('drawer').open) $('drawer').close()
  if(!stream && !await enable()) return
  await enter(session)
}
async function join(e) {
  e?.preventDefault()
  if(!vaultReady) return note('Local backup is unavailable. Use a regular browser window with site storage enabled.')
  if(joining||joined||(!guest&&!local&&!hostSession)) return
  joining=true
  $('create').disabled=true
  try {
    if(!stream && !await enable()) return
    if(!guest) room=await api('/api/rooms',{method:'POST',body:{mode,title:$('title').value.trim()||'Session · '+new Date().toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'})}})
    if(!room) throw Error('Check your invitation link.')
    await enter(room)
  } catch(e) {warn(e)}
  finally {joining=false;$('create').disabled=false;render()}
}
function leave(reset=true) {
  if(active||requesting||stopping||stopQueued||(!guest&&serverTake)) return
  clearTimeout(recoveryTimer)
  clearTimeout(receiptTimer)
  checkingReceipts=finishedTake=null
  waitingForFiles=false
  show('finish',false)
  clearInterval(networkTimer)
  joined=connected=false
  mics.reset()
  delete $('browserMic').dataset.restore
  socket?.close(1000,'leave')
  call?.close()
  call=null
  peers={}
  serverTake=null
  void syncScreen()
  release()
  if(!guest) room=null
  show('room',false)
  show('capacity',false)
  show('setup',!guest)
  show('signOut',!!hostSession)
  if(guest) {studioView(false);entrance.open(true)}
  else $('title').value=''
  write('heading',guest?room.title:local?'Recording studio':'Your studio')
  write('elapsed','00:00:00')
  write('phase','Standby')
  if(reset) note()
  rememberTab()
  setMode(mode)
  render()
}
async function endRoom() {
  const warning=phoneTest.link||phoneTest.pending==='start'?
    'End this session and stop the phone link? Unfinished phone uploads will stop. Check that the phone says Upload complete first.':
    waitingForFiles?'The server has not confirmed all recordings. End the session anyway? Keep both tabs open to finish uploading.':
    'End the session and disable the guest link? Pending uploads can still finish.'
  if(!confirm(warning)) return
  await api('/api/rooms/'+room.id+'/close',{method:'POST',token})
}

function studioView(inside) {
  show('welcome',!inside)
  show('studioBar',inside)
  show('studio',inside)
}
function hostLogin(name,session) {
  hostSession=session
  $('name').value=name
  rememberTab()
  write('heading','Your studio')
  write('setupTitle','Session settings')
  show('nameField',false)
  show('signOut')
  show('setup')
  setMode('remote')
  note()
  studioView(true)
  entrance.host(true)
  render()
}
async function guestLogin(name,invitation) {
  if(invitation) {
    link.set('room',invitation.room)
    link.set('guest',invitation.guest)
    guest=true
    role='guest'
    peer='host'
    // Keep the private rejoin link in the fragment, never in the request URL.
    history.replaceState(null,'','#'+link)
  }
  token=link.get('guest')
  room=await initialRequest('/api/rooms/'+encodeURIComponent(link.get('room')),{token})
  $('name').value=name
  await join()
}
function signOut() {
  if(joined||joining)return
  hostSession=null
  rememberTab()
  room=token=receipts=null
  entrance.host(false)
  $('title').value=$('hostName').value=$('name').value=''
  $('drawer').close()
  $('sessions').replaceChildren()
  library.rooms.clear()
  for(const id of ['hostStorage','libraryCapacity']) {show(id,false);write(id,'')}
  release()
  note()
  studioView(false)
  entrance.open(false)
}

// Keep only this tab's short-lived sign-in and seat. A fresh visit, a copied
// invitation or browser history traversal must never turn on the camera.
function rememberTab() {
  const seated=joined&&!seatInvalid
  try {
    if(!seated&&!hostSession) return sessionStorage.removeItem(tabKey)
    if(history.state?.studioTab!==instance) history.replaceState({studioTab:instance},'')
    sessionStorage.setItem(tabKey,JSON.stringify({
      instance,role,session:hostSession,name:seated?ownName:$('name').value,
      room:seated?room.id:undefined,mode,title:seated?'':$('title').value,
      capture:seated&&!!stream&&stream.getTracks().every(t=>t.enabled&&t.readyState==='live'),
      vocaster:seated&&$('isolated').dataset.detected==='yes'?{enabled:isolated(),...mics.muted}:undefined,
      interrupted:seated&&!!active,quality:$('quality').value,
      mic:$('mic').value,camera:$('camera').value,output:outputs.id
    }))
  } catch {} // Private browsers may disable tab storage.
}
async function restoreTab() {
  let saved
  try {saved=JSON.parse(sessionStorage.getItem(tabKey))} catch {}
  if(!saved||saved.role!==role||!saved.instance||saved.instance!==history.state?.studioTab||
     performance.getEntriesByType('navigation')[0]?.type!=='reload') return false
  if(guest&&(!saved.room||saved.room!==link.get('room'))) return false
  if(!guest&&!local&&!saved.session) return false
  let previous
  joining=true
  try {
    if(guest) {
      previous=await initialRequest('/api/rooms/'+encodeURIComponent(saved.room),{token:link.get('guest')})
    } else {
      const rooms=await api('/api/rooms',{token:saved.session})
      previous=rooms.find(r=>r.id===saved.room&&!r.closed)
    }
    instance=saved.instance
    $('name').value=saved.name
    if(!guest) {
      if(local) studioView(true)
      else hostLogin(saved.name,saved.session)
      $('title').value=saved.title
      setMode(saved.mode)
    }
    if([...$('quality').options].some(o=>o.value===saved.quality)) $('quality').value=saved.quality
    if(!previous) {
      rememberTab()
      if(saved.room) note('That session has ended. Your saved recordings are still in Recordings.')
      return true
    }
    const interrupted=saved.interrupted||!!previous.activeTake
    if(saved.capture&&!interrupted) {
      for(const id of ['mic','camera']) {
        if(saved[id]) $(id).replaceChildren(new Option(id,saved[id],true,true))
      }
      await enable()
    }
    if(previous.mode==='remote'&&saved.output) await outputs.choose(saved.output)
    await enter(previous,saved.vocaster)
    if(interrupted) note('Refresh interrupted recording on this device. Check saved parts in Recordings. '+
      (guest?'Wait for the host to finish, then enable your camera and mic.':
        'Finish any active take, then enable your camera and mic and start a new take.'))
    else if(!stream) note('You’re back in the room. Enable your camera and mic when you’re ready.')
    return true
  } catch(error) {
    if(joined) {warn(error);return true}
    if([401,403,404,410].includes(error.status)) rememberTab()
    note(error.status===401?'Your host session expired. Sign in again.':error.message)
    return false
  } finally {joining=false}
}
async function init() {
  $('signOut').onclick=signOut
  $('editTitle').onclick=()=>{
    $('roomName').value=room.title
    show('rename')
    show('editTitle',false)
    $('roomName').select()
  }
  $('cancelRename').onclick=()=>{show('rename',false);show('editTitle')}
  $('rename').onsubmit=event=>{
    event.preventDefault()
    const source=room
    void api('/api/rooms/'+room.id+'/title',{method:'POST',token,body:{title:$('roomName').value}})
      .then(({title})=>{
        if(room!==source)return
        room.title=title
        write('heading',title)
        $('cancelRename').click()
      }).catch(warn)
  }
  $('newRoom').addEventListener('submit',join)
  $('remoteMode').onclick=()=>setMode('remote')
  $('inpersonMode').onclick=()=>setMode('inperson')
  $('enable').onclick=run(enable)
  $('invite').onclick=run(invite)
  $('record').onclick=run(record)
  $('pause').onclick=pauseRecording
  $('retryUpload').onclick=run(()=>retryId&&vault.retry(retryId))
  $('rescan').onclick=run(nativeInfo)
  $('isolated').onchange=()=>{
    if(!$('isolated').checked && (mics.muted.guest||mics.muted.host)) {
      $('isolated').checked=true
      return mics.alert('Unmute both mics before switching to a shared microphone.')
    }
    mics.reset()
    inputMode()
  }
  $('leave').onclick=run(async()=>{
    if(guest&&active) await stopTake(true)
    if(!guest&&waitingForFiles&&!confirm('Some uploads are unconfirmed. Leave the room and keep uploading in this tab?')) return
    if(pendingDirect() && !confirm('Your recording has not finished transferring. Leaving stops the transfer. Stay here to finish, or save a copy in Recordings before leaving. Leave anyway?')) return
    if(phoneTest.link && !confirm('Leaving disconnects direct file transfer. Check that the phone says Upload complete first. Leave room?')) return
    if(phoneTest.pending==='start') return note('Wait for the phone link to finish starting before leaving.')
    const linkOpen=!!phoneTest.link
    leave()
    if(linkOpen) note('The phone link is still open. Reopen this session in Recordings to resume transfers or stop the link.')
  })
  $('closeRoom').onclick=run(endRoom)
  $('library').onclick=$('files').onclick=run(()=>library.open())
  $('recover').onclick=run(()=>guest?library.open():location.assign('/recover'))
  $('coverButton').onclick=()=>$('cover').showModal()
  $('hideCover').onclick=()=>$('cover').close()
  $('cover').onclick=e=>{if(e.target===$('cover')) $('cover').close()}
  $('home').onclick=()=>$('drawer').close()
  $('camToggle').onclick=()=>toggle('video')
  $('micToggle').onclick=()=>toggle('audio')
  for(const id of deviceIds) $(id).onchange=run(()=>stream && enable())
  navigator.mediaDevices?.addEventListener('devicechange',run(devices))
  document.addEventListener('visibilitychange',()=>{void syncScreen()})
  window.addEventListener('beforeunload',event=>{
    if(active||stopQueued||[...rows.values()].some(r=>r.unsaved||r.status!=='synced')) {
      event.preventDefault()
      event.returnValue=true
    }
  })
  $('create').disabled=true
  await vault.init()
  if(recoveryPage) {
    studioView(false)
    show('guestPanel',false)
    backups()
    return library.open()
  }
  instance=crypto.randomUUID()
  await storageInfo()
  if(phone) write('listeningHint','Use headphones. Keep this tab visible and your screen unlocked until the upload finishes.')
  if(temporaryGuest) write('listeningHint','Short test. Video transfers directly to the host. Use headphones and stay here until Upload complete.')
  write('location',local?'On this Mac':temporaryGuest?'Phone test':'Online studio')
  setMode(local&&!guest?'inperson':'remote')
  vaultReady=true
  void refreshSpace()
  setInterval(()=>{if(!document.hidden)void refreshSpace()},30000)
  window.addEventListener('pagehide',rememberTab)
  if(await restoreTab()) return render()
  if(local&&!guest) {
    $('name').value='Haris'
    studioView(true)
  } else {
    studioView(false)
    entrance.open(guest)
  }
  render()
}
init().catch(warn)
