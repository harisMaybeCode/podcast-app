import {test} from 'node:test'
import assert from 'node:assert/strict'
import {partBytes} from '../public/part-bytes.js'

test('both old Blob slices and new buffers preserve the exact byte range',async()=>{
  const values = new Uint8Array([0,8,7,6,5])
  const part = new Blob([values]).slice(1,4)
  assert.deepEqual(new Uint8Array(await partBytes(part)),values.slice(1,4))
  assert.equal(await partBytes(values.buffer),values.buffer)
})

test('fallback reads an old file when the initial Blob read fails or returns short',async()=>{
  for (const result of [async()=>{throw Error('Read failed')}, async()=>new ArrayBuffer(2)]) {
    const blob = new Blob(['media'])
    blob.arrayBuffer=result
    const bytes=await partBytes(blob)
    assert.equal(new TextDecoder().decode(bytes),'media')
  }
})

test('no empty, missing, oversized or cancelled reads are sent',async()=>{
  for(const item of [undefined, new Blob(), new ArrayBuffer(0), new ArrayBuffer(4*1024*1024+1)]) {
    await assert.rejects(partBytes(item), /complete part/)
  }
  const controller = new AbortController()
  const stuck = new Blob(['more'])
  stuck.arrayBuffer = () => new Promise(()=>{})
  const pending = partBytes(stuck, controller.signal)
  controller.abort()
  await assert.rejects(pending, {name:'AbortError'})
})

test('WebKit whole-event reads restore only matching legacy slices',async()=>{
  const length=4*1024*1024
  const payload=new Uint8Array(length+5)
  payload.fill(3,0,length)
  payload.set([4,5,6,7,8],length)
  const event=new Blob([payload])
  const parts=[event.slice(0,length),event.slice(length)]
  for(const part of parts) part.arrayBuffer=async()=>payload.buffer
  const at=index=>partBytes(parts[index],undefined,{index,count:parts.length,readAt:i=>parts[i]})
  assert.deepEqual(new Uint8Array(await at(0)),payload.subarray(0,length))
  assert.deepEqual(new Uint8Array(await at(1)),payload.subarray(length))
  parts[0]=new Blob([new Uint8Array(length)])
  await assert.rejects(at(1),/complete part/)
})
