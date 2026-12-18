// One request at a time. A JSON envelope precedes ordered binary packets.
// The guest advances its durable cursor only after the studio API confirms.
const label='gah-media-v1'
const packet=16384
const maxPart=4*1024*1024
const deadline=120000
const encoder=new TextEncoder()
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const validId=value=>typeof value==='string' && uuid.test(value)
function check(ok) {
  if(!ok) throw Error('Invalid direct recording transfer.')
}
function validate(meta,room) {
  check(meta && meta.room===room && validId(meta.request) && validId(meta.id) && validId(meta.take))
  check(Number.isInteger(meta.size) && meta.size>0)
  if(meta.path==='/finish') {
    check(meta.size<=packet)
  } else {
    check(typeof meta.path==='string' && /^\/parts\/(0|[1-9]\d{0,5})$/.test(meta.path)
      && Number(meta.path.slice(7))<120000 && meta.size<=maxPart)
    check(typeof meta.hash==='string' && /^[a-f0-9]{64}$/.test(meta.hash))
  }
}

// Rebuild JSON on both ends. Neither arbitrary row properties nor request
// headers (in particular the guest's credentials) go through the channel.
function completion(text,expectedTake) {
  check(typeof text==='string' && text.length<=packet && encoder.encode(text).length<=packet)
  const {take,name,startedAt,mime,bytes,parts,interrupted}=JSON.parse(text)
  check(take===expectedTake && typeof name==='string' && name.length<=120
    && Number.isSafeInteger(startedAt) && startedAt>0 && typeof mime==='string' && mime.length<=192
    && /^(audio|video)\/(webm|mp4)(?: *; *codecs *= *(?:"[a-z0-9.,_ -]+"|[a-z0-9.,_ -]+))?$/i.test(mime)
    && Number.isSafeInteger(bytes) && bytes>0 && Number.isInteger(parts) && parts>0 && parts<=120000
    && typeof interrupted==='boolean')
  return JSON.stringify({take,name,startedAt,mime,bytes,parts,interrupted})
}
function parse(text) {
  check(typeof text==='string' && text.length<=packet && encoder.encode(text).length<=packet)
  return JSON.parse(text)
}
function ack(status,body) {
  if(status===200 && body?.ok===true) return {ok:true}
  check(Number.isInteger(status) && status>=400 && status<=599 && typeof body?.error==='string')
  const result={error:'Studio rejected this recording upload.'}
  if(status===409 && Number.isInteger(body.missing) && body.missing>=0 && body.missing<120000) {
    result.missing=body.missing
  }
  return result
}

export class DirectTransfer {
  #guestToken
  constructor({room,guestToken,onReady,onClosed}) {
    check(validId(room))
    this.room=room
    this.#guestToken=guestToken
    this.onReady=onReady
    this.onClosed=onClosed
    this.queue=[]
  }
  get ready() {return this.channel?.readyState==='open'}

  bind(pc) {
    this.close()
    this.pc=pc
    if(this.#guestToken) this.attach(pc.createDataChannel(label,{ordered:true}))
    else {
      this.accept=event=>{
        const ch=event.channel
        if(this.pc!==pc || this.channel || ch.label!==label || !ch.ordered ||
          ch.maxPacketLifeTime!=null || ch.maxRetransmits!=null) return ch.close()
        this.attach(ch)
      }
      pc.ondatachannel=this.accept
    }
  }

  attach(ch) {
    this.channel=ch
    ch.binaryType='arraybuffer'
    ch.bufferedAmountLowThreshold=64*1024
    let notified=false
    ch.onopen=()=>{
      if(this.channel!==ch || notified || !this.ready) return
      notified=true
      this.onReady?.()
    }
    ch.onclose=ch.onerror=ch.onclosing=()=>{if(this.channel===ch)this.interrupt()}
    ch.onbufferedamountlow=()=>{if(this.channel===ch)this.pump()}
    ch.onmessage=({data})=>{
      if(this.channel!==ch) return
      try {
        if(this.#guestToken) this.receive(data,ch)
        else this.confirm(parse(data))
      } catch {this.interrupt()}
    }
    if(ch.readyState==='open') ch.onopen()
  }

  interrupt() {
    const notify=!this.#guestToken && !!this.channel
    this.close()
    if(notify) this.onClosed?.()
  }

  close() {
    const ch=this.channel
    this.channel=null
    if(this.pc && this.pc.ondatachannel===this.accept) this.pc.ondatachannel=null
    this.pc=this.accept=null
    if(ch) {
      ch.onmessage=ch.onopen=ch.onclosing=ch.onclose=ch.onerror=ch.onbufferedamountlow=null
      ch.close()
    }
    this.incoming?.controller.abort()
    clearTimeout(this.incoming?.timer)
    clearTimeout(this.incoming?.saveTimer)
    this.incoming=null
    for(const job of this.queue) {
      clearTimeout(job.timer)
      job.reject(Error('Direct recording transfer interrupted.'))
    }
    this.queue=[]
  }

  async upload(row,path,body,headers) {
    check(!this.#guestToken && this.ready && this.queue.length<16 && row.room===this.room
      && (!row.role || row.role==='guest'))
    const meta={room:this.room,request:crypto.randomUUID(),id:row.id,take:row.take,path}
    if(path==='/finish') {
      body=encoder.encode(completion(body,row.take))
    } else {
      const fields=new Headers(headers)
      check(fields.get('X-Take')===row.take)
      meta.hash=fields.get('X-SHA256')
      const total=Number(fields.get('X-Track-Bytes'))
      if(Number.isSafeInteger(total) && total>0) meta.expectedBytes=total
    }
    check(body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body))
    meta.size=body instanceof Blob?body.size:body.byteLength
    validate(meta,this.room)
    return new Promise((resolve,reject)=>{
      const job={meta,body,resolve,reject,offset:0}
      job.timer=setTimeout(()=>{
        const index=this.queue.indexOf(job)
        if(index===0) this.interrupt() // partial bytes must not reach a later request
        if(index>0) {
          this.queue.splice(index,1)
          reject(Error('Direct recording transfer timed out.'))
        }
      },deadline)
      this.queue.push(job)
      if(this.queue.length===1) void this.sendNext()
    })
  }

  async sendNext() {
    const job=this.queue[0]
    if(!job) return
    try {
      const {body}=job
      const buffer=body instanceof Blob?await body.arrayBuffer():body
      if(job!==this.queue[0]) return
      job.data=ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer,buffer.byteOffset,buffer.byteLength):new Uint8Array(buffer)
      check(job.data.length===job.meta.size)
      this.channel.send(JSON.stringify(job.meta))
      this.pump()
    } catch {if(job===this.queue[0])this.interrupt()}
  }

  pump() {
    const job=this.queue[0]
    if(!job?.data) return
    try {
      while(job.offset<job.data.length && this.channel.bufferedAmount<=256*1024-packet) {
        const end=Math.min(job.offset+packet,job.data.length)
        this.channel.send(job.data.subarray(job.offset,end))
        job.offset=end
      }
    } catch {this.interrupt()}
  }

  confirm(message) {
    const job=this.queue[0]
    check(job && job.offset===job.meta.size && message.request===job.meta.request)
    const result=ack(message.status,message.body)
    this.queue.shift()
    clearTimeout(job.timer)
    job.resolve(new Response(JSON.stringify(result),{status:message.status,headers:{'Content-Type':'application/json'}}))
    void this.sendNext()
  }

  receive(data,ch) {
    const current=this.incoming
    if(!current) {
      const meta=parse(data)
      validate(meta,this.room)
      this.incoming={meta,body:new Uint8Array(meta.size),offset:0,controller:new AbortController(),
        timer:setTimeout(()=>{if(ch===this.channel)this.close()},deadline)}
      return
    }
    const {meta,body,offset}=current
    check(data instanceof ArrayBuffer && offset<meta.size && data.byteLength===Math.min(packet,meta.size-offset))
    body.set(new Uint8Array(data),offset)
    current.offset+=data.byteLength
    if(current.offset===meta.size) {
      const payload=meta.path==='/finish'
        ? completion(new TextDecoder('utf-8',{fatal:true}).decode(body),meta.take):body
      void this.store(current,ch,payload)
    }
  }

  async store(job,ch,payload) {
    // A failed local write can be retried over the same healthy channel.
    // No success acknowledgement is synthesized, even for an HTTP 200.
    let status=503,reply={error:'The studio did not confirm the upload.'}
    job.saveTimer=setTimeout(()=>job.controller.abort(),30000)
    try {
      const {meta,controller}=job
      const finish=meta.path==='/finish'
      const url='/api/rooms/'+this.room+'/tracks/'+meta.id+meta.path
      const headers=finish?{'Content-Type':'application/json'}:{
        'Content-Type':'application/octet-stream','X-SHA256':meta.hash,'X-Take':meta.take,
      }
      if(!finish && Number.isSafeInteger(meta.expectedBytes) && meta.expectedBytes>0) {
        headers['X-Track-Bytes']=String(meta.expectedBytes)
      }
      headers.Authorization='Bearer '+this.#guestToken
      const response=await fetch(url,{
        method:finish?'POST':'PUT',headers,mode:'same-origin',credentials:'omit',
        redirect:'error',cache:'no-store',signal:controller.signal,priority:'low',
        body:payload,
      })
      check(/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))
      reply=ack(response.status,parse(await response.text()))
      status=response.status
    } catch { /* Leave the cursor unchanged and send a retryable failure. */ }
    clearTimeout(job.saveTimer)
    if(this.channel!==ch || this.incoming!==job) return
    clearTimeout(job.timer)
    this.incoming=null
    try {
      ch.send(JSON.stringify({request:job.meta.request,status,body:reply}))
    } catch {if(this.channel===ch)this.close()}
  }
}
