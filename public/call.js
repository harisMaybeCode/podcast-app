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
    this.queue=Promise.resolve()
  }
  close() {
    clearTimeout(this.timer)
    this.direct?.close()
    this.pc?.close()
    this.pc=null
    document.getElementById('remote').srcObject=null
    document.getElementById('unmute').hidden=true
  }
  create() {
    this.close()
    const pc=this.pc=new RTCPeerConnection({iceServers:this.ice,iceTransportPolicy:new URLSearchParams(location.search).has('relay')?'relay':'all'})
    this.direct?.bind(pc)
    const remote=document.getElementById('remote')
    const unmute=document.getElementById('unmute')
    pc.ontrack=({streams})=>{
      if(this.pc!==pc) return
      remote.srcObject=streams[0]
      remote.play().then(()=>unmute.hidden=true).catch(()=>unmute.hidden=false)
      unmute.onclick=async()=>{await remote.play();unmute.hidden=true}
    }
    pc.onicecandidate=({candidate})=>{
      if(candidate && this.pc===pc) this.send({candidate,session:this.session})
    }
    pc.onconnectionstatechange=()=>{
      if (this.pc!==pc) return
      const state=pc.connectionState
      this.onState(state)
      clearTimeout(this.timer)
      if(state==='failed'||state==='disconnected') {
        this.timer=setTimeout(()=>this.restart(),state==='failed'?1000:6000)
      }
    }
    // addTrack lets an answering peer reuse the offer's video transceiver.
    // Pre-creating an extra transceiver on the answerer can leave its camera unsent.
    for(const track of this.stream.getTracks()) pc.addTrack(track,this.stream)
    return pc
  }
  async limitVideo(pc) {
    const sender=pc.getSenders().find(s=>s.track?.kind==='video')
    if(!sender) return
    const params=sender.getParameters()
    if(!params.encodings?.length) return
    Object.assign(params.encodings[0],{maxBitrate:1000000,maxFramerate:24,
      scaleResolutionDownBy:Math.max(1,(sender.track.getSettings().height||720)/540)})
    try {await sender.setParameters(params)} catch {this.onError(Error('Could not limit the live preview bandwidth.'))}
  }
  restart() {
    if(!this.host) return this.send({restart:true})
    this.enqueue(async()=>{
      this.session=crypto.randomUUID()
      const pc=this.create()
      this.onState('connecting')
      await pc.setLocalDescription(await pc.createOffer())
      if(pc===this.pc) this.send({description:pc.localDescription,session:this.session})
    })
  }
  enqueue(task) {
    this.queue=this.queue.then(task).catch(error=>{
      if(this.pc) this.onError(error)
    })
  }
  receive(data) {
    if(data?.restart && this.host) return this.restart()
    if(!data || typeof data.session!=='string') return
    this.enqueue(async()=>{
      if(!this.host && data.description?.type==='offer') {
        this.session=data.session
        const pc=this.create()
        this.onState('connecting')
        await pc.setRemoteDescription(data.description)
        await pc.setLocalDescription(await pc.createAnswer())
        if(this.pc===pc) this.send({description:pc.localDescription,session:this.session})
        await this.limitVideo(pc)
      } else if(this.pc && data.session===this.session) {
        if(this.host && data.description?.type==='answer') {
          const pc=this.pc
          await pc.setRemoteDescription(data.description)
          await this.limitVideo(pc)
        }
        else if(data.candidate) await this.pc.addIceCandidate(data.candidate)
      }
    })
  }
}
