import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as settle} from 'node:timers/promises'
import {Call} from '../public/call.js'

// No network, devices or real clock. Simulate ICE discovery before the
// setLocalDescription promise resolves, including on the answering browser.
class Peer {
  constructor(config) {
    this.config=config
    this.connectionState='new'
    this.candidates=[]
  }
  getConfiguration() {return this.config}
  getSenders() {return []}
  async createOffer() {return {type:'offer',sdp:'offer'}}
  async createAnswer() {return {type:'answer',sdp:'answer'}}
  async setLocalDescription(description) {
    this.localDescription=description
    this.onicecandidate({candidate:{candidate:'early-1'}})
    this.onicecandidate({candidate:{candidate:'early-2'}})
  }
  async setRemoteDescription(description) {this.remoteDescription=description}
  async addIceCandidate(candidate) {
    assert(this.remoteDescription,'ICE was applied before the remote description')
    this.candidates.push(candidate.candidate)
  }
  state(value) {
    this.connectionState=value
    this.onconnectionstatechange()
  }
  close() {this.connectionState='closed'}
}

function setup(t) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000})
  const globals={RTCPeerConnection:Peer,location:{search:''},document:{getElementById:()=>({})}}
  for(const [name,value] of Object.entries(globals)) {
    const old=Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{value,configurable:true})
    t.after(()=>{if(old) Object.defineProperty(globalThis,name,old); else delete globalThis[name]})
  }
  const errors=[]
  t.after(()=>assert.deepEqual(errors,[]))
  const turn={urls:['turn:relay.example:3478?transport=udp'],username:'test',credential:'test'}
  return (host,ice=[turn])=>{
    const sent=[]
    const call=new Call({
      host,stream:{getTracks:()=>[]},ice,
      onState:()=>{},onError:error=>errors.push(error),send:data=>{sent.push(data);return true}
    })
    return {call,sent}
  }
}

for(const state of ['new','connecting']) {
  test('host switches a stalled '+state+' call to relay on both peers after 12 s',async t=>{
    const make=setup(t)
    const host=make(true), guest=make(false)
    host.call.restart()
    await settle()
    const first=host.call.pc
    assert.equal(first.getConfiguration().iceTransportPolicy,'all')
    if(state==='connecting') first.state(state)
    t.mock.timers.tick(11999)
    await settle()
    assert.equal(host.call.pc,first)
    t.mock.timers.tick(1)
    await settle()
    assert.equal(first.connectionState,'closed')
    assert.equal(host.call.pc.getConfiguration().iceTransportPolicy,'relay')
    const offers=host.sent.filter(m=>m.description?.type==='offer')
    assert.equal(offers.length,2)
    assert.notEqual(offers[0].session,offers[1].session)
    assert.equal(offers[1].relay,true)
    guest.call.receive(offers[1])
    await settle()
    assert.equal(guest.call.pc.getConfiguration().iceTransportPolicy,'relay')
    assert.equal(guest.sent[0].session,offers[1].session)
  })
}

for(const state of ['closed','connected']) {
  test('no delayed negotiation after the call is '+state,async t=>{
    const {call,sent}=setup(t)(true)
    const schedule=globalThis.setTimeout
    let fired=0
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>schedule(()=>{
      fired++
      fn(...args)
    },ms))
    call.restart()
    await settle()
    const first=call.pc, count=sent.length
    first.state('connecting')
    if(state==='closed') call.close()
    else first.state(state)
    t.mock.timers.tick(60000)
    await settle()
    assert.equal(fired,0,'A pending retry timer survived '+state)
    assert.equal(sent.length,count)
    assert.equal(call.pc,state==='closed'?null:first)
    assert.equal(first.connectionState,state)
  })
}

test('both peers signal their description before any early ICE candidates',async t=>{
  const make=setup(t)
  const host=make(true),guest=make(false)
  host.call.restart()
  for(const [sender,receiver,type] of [[host,guest,'offer'],[guest,host,'answer']]) {
    await settle()
    sender.call.pc.onicecandidate({candidate:{candidate:'late'}})
    assert.deepEqual(sender.sent.map(m=>m.description?.type||m.candidate?.candidate),[type,'early-1','early-2','late'])
    assert(sender.sent.every(m=>m.session===host.sent[0].session))
    for(const message of sender.sent) receiver.call.receive(message)
    await settle()
    assert.deepEqual(receiver.call.pc.candidates,['early-1','early-2','late'])
  }
})

test('a guest from an earlier release can send ICE before its answer',async t=>{
  const {call}=setup(t)(true)
  call.restart()
  await settle()
  const {session,pc}=call
  for(const candidate of ['first','second']) call.receive({session,candidate:{candidate}})
  await settle()
  assert.deepEqual(pc.candidates,[])
  call.receive({session,description:{type:'answer',sdp:'legacy'}})
  call.receive({session,candidate:{candidate:'after answer'}})
  await settle()
  assert.deepEqual(pc.candidates,['first','second','after answer'])
})

test('an unfinished local offer cannot delay recovery or publish after a replacement',async t=>{
  const {call,sent}=setup(t)(true)
  const blocked=Promise.withResolvers()
  const original=Peer.prototype.setLocalDescription
  t.mock.method(Peer.prototype,'setLocalDescription',async function(description) {
    await original.call(this,description)
    await blocked.promise
  },{times:1})
  call.restart()
  await settle()
  const old=call.pc, previous=call.session
  assert.equal(old.localDescription.type,'offer')
  assert.equal(sent.length,0)
  t.mock.timers.tick(12000)
  await settle()
  assert.notEqual(call.session,previous)
  assert.equal(sent.length,3,'The replacement was blocked by the old negotiation')
  old.onicecandidate({candidate:{candidate:'obsolete'}})
  blocked.resolve()
  await settle()
  assert.equal(sent.length,3)
  assert(sent.every(m=>m.session===call.session))
})

test('delayed answer, ICE and restart for an old session leave the new live call alone',async t=>{
  const {call,sent}=setup(t)(true)
  call.restart()
  await settle()
  const previous=call.session
  call.receive({session:previous,candidate:{candidate:'queued before reconnect'}})
  await settle()
  call.restart(true)
  await settle()
  const {session,pc}=call
  call.receive({session,description:{type:'answer',sdp:'current'}})
  await settle()
  pc.state('connected')
  const count=sent.length
  call.receive({session:previous,description:{type:'answer',sdp:'obsolete'}})
  call.receive({session:previous,candidate:{candidate:'late'}})
  call.receive({session:previous,restart:true,retrying:true})
  t.mock.timers.tick(30000)
  await settle()
  assert.equal(call.pc,pc)
  assert.equal(pc.connectionState,'connected')
  assert.equal(pc.remoteDescription.sdp,'current')
  assert.deepEqual(pc.candidates,[])
  assert.equal(sent.length,count)
})

test('without TURN, a stalled host and the answering guest can still try a direct path',async t=>{
  const make=setup(t)
  const host=make(true,[{urls:'stun:stun.example:3478'}]), guest=make(false,[])
  host.call.restart()
  await settle()
  t.mock.timers.tick(12000)
  await settle()
  const offers=host.sent.filter(m=>m.description?.type==='offer')
  assert.equal(offers.length,2)
  assert.equal(offers[1].relay,false)
  assert.equal(host.call.pc.getConfiguration().iceTransportPolicy,'all')
  guest.call.receive({...offers[1],relay:true})
  await settle()
  assert.equal(guest.call.pc.getConfiguration().iceTransportPolicy,'all')
  assert.equal(guest.sent[0].description.type,'answer')
})

test('a guest retry cannot reopen a closed host connection',async t=>{
  const make=setup(t)
  const host=make(true), guest=make(false)
  host.call.restart()
  await settle()
  guest.call.receive(host.sent[0])
  await settle()
  guest.call.pc.state('failed')
  t.mock.timers.tick(1000)
  const retry=guest.sent.at(-1)
  assert.equal(retry.restart,true)
  assert.equal(retry.session,host.call.session)
  host.call.close()
  host.call.receive(retry)
  await settle()
  assert.equal(host.call.pc,null)
})

test('an automatic relay attempt can fall back, while explicit relay stays enforced',async t=>{
  const make=setup(t)
  const automatic=make(true)
  location.search='?relay'
  const forced=make(true)
  for(const {call} of [automatic,forced]) call.restart()
  await settle()
  for(const policy of ['relay','all']) {
    t.mock.timers.tick(12000)
    await settle()
    assert.equal(automatic.call.pc.config.iceTransportPolicy,policy)
    assert.equal(forced.call.pc.config.iceTransportPolicy,'relay')
  }
})
