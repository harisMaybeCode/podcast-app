// The recorder uses the original device stream. Only the WebRTC sender scales down.
export class Call {
  constructor({stream,ice,host,send,onState,onError,direct}) {
    this.direct=direct
    this.host=host
    this.send=send
    this.onState=onState
    this.onError=onError
    this.stream=stream
    this.ice=ice
    this.forceRelay=new URLSearchParams(location.search).has('relay')
    this.retries=0
  }
  get hasRelay() {
    return this.ice.some(server=>[server.urls].flat().some(url=>/^turns?:/.test(url)))
  }
  close() {
    clearTimeout(this.timer)
    this.timer=null
    // An old offer can still be awaiting a browser promise. It must not
    // delay the next attempt or send messages under the new session ID.
    this.queue=Promise.resolve()
    this.direct?.close()
    const old=this.pc
    this.pc=null
    old?.close()
    document.getElementById('remote').srcObject=null
    document.getElementById('unmute').onclick=null
    document.getElementById('unmute').hidden=true
  }
  retryAfter(pc,delay) {
    clearTimeout(this.timer)
    this.timer=setTimeout(()=>{
      if(this.pc!==pc || pc.connectionState==='connected') return
      this.restart(!this.relay,true)
    },delay)
  }
  create(relay) {
    this.close()
    this.relay=this.forceRelay || (relay && this.hasRelay)
    const pc=this.pc=new RTCPeerConnection({iceServers:this.ice,iceTransportPolicy:this.relay?'relay':'all'})
    this.pendingLocal=[]
    this.pendingRemote=[]
    this.direct?.bind(pc)
    const remote=document.getElementById('remote')
    const unmute=document.getElementById('unmute')
    pc.ontrack=({streams})=>{
      if(this.pc!==pc) return
      remote.srcObject=streams[0]
      const play=async()=>{
        try {await remote.play();if(this.pc===pc) unmute.hidden=true}
        catch {if(this.pc===pc) unmute.hidden=false}
      }
      unmute.onclick=play
      void play()
    }
    pc.onicecandidate=({candidate})=>{
      if(!candidate || this.pc!==pc) return
      if(this.pendingLocal) this.pendingLocal.push(candidate)
      else this.send({candidate,session:this.session})
    }
    pc.onconnectionstatechange=()=>{
      if (this.pc!==pc) return
      const state=pc.connectionState
      if(state==='connected'||state==='closed') {
        clearTimeout(this.timer)
        this.timer=null
        this.retries=0
      } else if(state==='failed'||state==='disconnected') {
        this.retryAfter(pc,state==='failed'&&this.retries<2?1000:6000)
      } else if(this.host&&!this.timer) {
        this.retryAfter(pc,12000)
      }
      this.onState(state)
    }
    // addTrack lets an answering peer reuse the offer's video transceiver.
    // Pre-creating an extra transceiver on the answerer can leave its camera unsent.
    for(const track of this.stream.getTracks()) pc.addTrack(track,this.stream)
    // The host drives negotiation. A missing offer/answer can otherwise
    // leave both browsers stuck in "new" or "connecting" forever.
    if(this.host) this.retryAfter(pc,12000)
    this.onState('connecting')
    return pc
  }
  async publish(pc,description) {
    if(pc!==this.pc) return
    await pc.setLocalDescription(description)
    if(pc!==this.pc) return
    const session=this.session
    this.send({description:pc.localDescription,session,relay:this.relay})
    for(const candidate of this.pendingLocal) this.send({candidate,session})
    this.pendingLocal=null
  }
  async limitVideo(pc) {
    const sender=pc.getSenders().find(s=>s.track?.kind==='video')
    if(!sender) return
    const params=sender.getParameters()
    if(!params.encodings?.length) return
    Object.assign(params.encodings[0],{maxBitrate:1000000,maxFramerate:24,
      scaleResolutionDownBy:Math.max(1,(sender.track.getSettings().height||720)/540)})
    try {await sender.setParameters(params)} catch {
      if(pc===this.pc) this.onError(Error('Could not limit the live preview bandwidth.'))
    }
  }
  restart(relay=false,retrying=false) {
    if(!this.host) return this.send({restart:true,session:this.session,relay,retrying})
    this.retries=retrying?this.retries+1:0
    this.session=crypto.randomUUID()
    const pc=this.create(relay)
    this.enqueue(pc,async()=>this.publish(pc,await pc.createOffer()))
  }
  enqueue(pc,task) {
    this.queue=this.queue.then(()=>pc===this.pc&&task()).catch(error=>{
      if(pc===this.pc) this.onError(error)
    })
  }
  receive(data) {
    if(data?.restart && this.host) {
      if(data.session && (!this.pc||data.session!==this.session)) return
      return this.restart(data.relay===true,data.retrying===true)
    }
    if(!data || typeof data.session!=='string') return
    if(!this.host && data.description?.type==='offer') {
      this.session=data.session
      const pc=this.create(data.relay===true)
      this.enqueue(pc,async()=>{
        await pc.setRemoteDescription(data.description)
        if(pc!==this.pc) return
        await this.publish(pc,await pc.createAnswer())
        if(pc===this.pc) await this.limitVideo(pc)
      })
      return
    }
    const pc=this.pc
    if(!pc || data.session!==this.session) return
    this.enqueue(pc,async()=>{
      if(this.host && data.description?.type==='answer') {
        await pc.setRemoteDescription(data.description)
        if(pc!==this.pc) return
        for(const candidate of this.pendingRemote.splice(0)) {
          if(pc!==this.pc) return
          await pc.addIceCandidate(candidate).catch(()=>{})
        }
        if(pc===this.pc) await this.limitVideo(pc)
      } else if(data.candidate) {
        if(pc.remoteDescription) await pc.addIceCandidate(data.candidate)
        else if(this.pendingRemote.length<64) this.pendingRemote.push(data.candidate)
      }
    })
  }
}
