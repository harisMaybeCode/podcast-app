import test from 'node:test'
import assert from 'node:assert/strict'
import {UploadMeter} from '../public/upload-progress.js'

test('time left uses confirmed bytes, even with uneven part sizes and duplicate updates', () => {
  let now=0
  const meter=new UploadMeter(()=>now)
  const row={id:'a', status:'recording', bytes:500e6, uploadedBytes:0, parts:472, uploaded:0}
  assert.equal(meter.local(row).label,'')
  now=1000
  Object.assign(row,{status:'pending',uploaded:2,uploadedBytes:1e6})
  assert.match(meter.local(row).label,/Calculating/)
  now=10000
  Object.assign(row,{uploaded:3,uploadedBytes:5e6})
  const estimate=meter.local(row)
  assert.deepEqual(estimate,{percent:1,label:'1% · About 17 min left · 4.0 Mbps'})
  assert.deepEqual(meter.local(row),estimate)
  now=41000
  assert.match(meter.local(row).label,/Waiting for more data/)
  assert.match(meter.local({...row,uploadedBytes:6e6}).label,/Calculating/)
  assert.equal(meter.local({...row,status:'synced'}).label,'')
  assert.equal(meter.samples.size,0)
})

test('the host measures separate tracks and never infers verification from size', () => {
  let now=0
  const meter=new UploadMeter(()=>now)
  const track={id:'guest',bytes:100e6}
  assert.equal(meter.remote(track).label,'')
  now=5000
  Object.assign(track,{expectedBytes:135e6,bytes:105e6})
  assert.equal(meter.remote(track).label,'77% · About 30 sec left · 8.0 Mbps')
  assert.match(meter.remote({...track,id:'host'}).label,/Calculating/)
  assert.match(meter.remote({...track,bytes:135e6}).label,/Verifying/)
  assert.equal(meter.remote({...track,complete:true}).label,'')
})

test('a recovery or gap drops stale speed, and older uploads estimate by part count', () => {
  let now=0
  const meter=new UploadMeter(()=>now)
  const row={id:'legacy',status:'pending',parts:100,bytes:1e6,uploaded:0}
  meter.local(row)
  now=5000
  row.uploaded=50
  assert.equal(meter.local(row).label,'50% · About 5 sec left')
  assert.equal(meter.local({...row,error:'Upload timed out'}).label,'50%')
  now=6000
  assert.match(meter.local({...row,uploaded:5}).label,/Calculating/)
})
