import {NativeMix} from './mix.js'
const $=id=>document.getElementById(id)
const speakers=['host','guest']
const idFor=speaker=>speaker==='host'?'muteHost':'muteGuest'

// Await the helper's acknowledgement before showing a live mic as muted.
export class MicControls {
  constructor(send) {
    this.send=send
    for(const speaker of speakers) $(idFor(speaker)).onclick=()=>this.toggle(speaker)
    this.reset()
  }
  reset() {
    this.close()
    this.muted={host:false,guest:false}
    this.alert('')
    this.draw()
  }
  close() {
    this.mix?.close()
    this.mix=null
    this.take=null
    this.live=false
    this.peaks={}
    for(const item of Object.values(this.pending||{})) clearTimeout(item.timer)
    this.pending={}
    for(const speaker of speakers) $(speaker+'Meter').value=-60
  }
  alert(text) {
    $('micAlert').hidden=!text
    $('micAlert').textContent=text
  }
  async prepare() {
    this.close()
    this.alert('')
    const mix=this.mix=new NativeMix(message=>{if(this.mix===mix) this.alert(message)})
    if(!await mix.prepare()) throw Error('Could not start the Vocaster video soundtrack. Check audio access and try again.')
  }
  start(take) {
    this.take=take
    this.live=true
  }
  get settings() {
    return {hostMuted:this.muted.host,guestMuted:this.muted.guest,mixVersion:1}
  }
  toggle(speaker) {
    if(this.pending[speaker] || this.locked) return
    const muted=!this.muted[speaker]
    if(!this.live) {
      this.muted[speaker]=muted
      this.alert('')
    }
    else {
      if(!this.send({type:'mute',take:this.take,speaker,muted}))
        return this.alert('No response from the recorder. Use the Vocaster’s physical mute buttons.')
      const timer=setTimeout(()=>{
        delete this.pending[speaker]
        this.alert('Mute unconfirmed. Use the Vocaster’s physical mute buttons.')
        this.draw()
      },1500)
      this.pending[speaker]={timer,muted}
    }
    this.draw()
  }
  receive(msg) {
    if(!this.live||msg.take!==this.take) return
    for(const speaker of speakers) {
      const confirmed=msg[speaker+'Muted']
      if(typeof confirmed!=='boolean') continue
      this.muted[speaker]=confirmed
      const request=this.pending[speaker]
      if(request && request.muted===confirmed) {
        clearTimeout(request.timer)
        delete this.pending[speaker]
      }
      if(confirmed) this.peaks[speaker]=null
      if(msg.type==='levels') {
        const db=Math.max(-60,Math.min(0,20*Math.log10(msg[speaker]||0)))
        $(speaker+'Meter').value=confirmed?-60:db
        const held=this.peaks[speaker]
        if(!confirmed && (!held||held.db<=db||held.until<performance.now()))
          this.peaks[speaker]={db,until:performance.now()+1400}
      }
    }
    this.draw()
  }
  render({enabled,waiting,connected,stopping,active}) {
    $('waveMeters').hidden=!enabled
    $('browserMic').hidden=enabled
    $('nativeDevice').hidden=!enabled
    this.locked=!enabled || waiting || stopping || !connected || (active && !this.live)
    this.unknown=this.live && !connected
    if(enabled) this.draw()
  }
  draw() {
    const warning=$('bothMuted')
    if(warning) warning.hidden=!(this.muted.host&&this.muted.guest)
    for(const speaker of speakers) {
      const muted=this.muted[speaker]
      const button=$(idFor(speaker))
      const pending=this.pending[speaker]
      const label=pending?'Changing…':(muted?'Unmute ':'Mute ')+speaker
      button.disabled=this.locked||!!pending
      button.setAttribute('aria-pressed',String(muted))
      const span=button.querySelector('span')
      if(span.textContent!==label) span.textContent=label
      button.querySelector('i').className=muted?'mic-off':'mic'
      const value=this.peaks[speaker]?.db
      const level=value===undefined||value<=-60?'−∞ dB':Math.round(value)+' dB'
      const message=this.unknown?'Check device':muted?'Muted':this.live?level:speaker==='host'?'Input 5':'Input 6'
      const output=$(speaker+'Db')
      if(output.textContent!==message) output.textContent=message
    }
  }
}
