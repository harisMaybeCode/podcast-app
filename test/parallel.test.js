import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {Vault} from '../public/recorder.js'

// Hold individual HTTP responses open to control which confirmations land
// first. The browser suite separately exercises real IndexedDB and Web Locks.
async function until(check) {
  for (let i=0; i<200; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail('Timed out waiting for upload progress')
}

function track(t, initial = {}) {
  const vault = new Vault()
  const row = {id:'track', room:'room', token:'test', take:'take', status:'pending',
    parts:6, bytes:21, uploaded:0, uploadedBytes:0, ...initial}
  const requests = [], finishes = []
  vault.database = async () => ({
    transaction() {
      return {objectStore:() => ({get:() => {
        const request = {result:structuredClone(row)}
        queueMicrotask(() => request.onsuccess())
        return request
      }})}
    }
  })
  vault.storedBytes = async (_, index) => new ArrayBuffer(index + 1)
  vault.change = async (id, update) => {
    const updated = update(row)
    if (updated !== row) Object.assign(row, updated)
    vault.publish(row)
  }
  function send(path, {body, headers, signal, priority}) {
    if (path.endsWith('/finish')) {
      finishes.push(JSON.parse(body))
      return Response.json({ok:true})
    }
    const index = Number(path.split('/').at(-1))
    const {resolve, promise} = Promise.withResolvers()
    requests.push({index, headers, signal, priority, reply:(response = Response.json({ok:true})) => resolve(response)})
    return promise
  }
  t.mock.method(globalThis, 'fetch', send)
  vault.directUpload = (_, path, body, headers) => send(path, {body, headers})
  const run = () => {
    const job = {controllers:new Set(), unreadable:[], direct:row.direct}
    vault.jobs.set(row.id, job)
    return vault.upload(row.id, job)
  }
  const restart = () => vault.restart(row.id)
  t.after(() => {
    for (const request of requests) request.reply()
    restart()
  })
  return {row, requests, finishes, run, restart, visible:() => vault.rows.get(row.id)}
}

test('three slots refill independently, count exact bytes and wait for every gap before finish', async t => {
  const {row, requests, finishes, run, visible} = track(t)
  const done = run()
  await until(() => requests.length >= 3)
  assert.deepEqual(requests.map(r => r.index).sort(), [0,1,2])
  const part = index => requests.find(r => r.index === index)
  assert.equal(part(1).headers['X-Track-Bytes'], '21')
  assert.equal(part(1).priority, 'auto')
  for (let i=1; i<=3; i++) {
    part(i).reply()
    await until(() => requests.length === i+3)
  }
  part(5).reply()
  part(4).reply()
  await until(() => visible()?.uploaded === 5)
  assert.equal(visible().uploadedBytes, 20)
  assert.equal(row.uploaded, 0)
  assert.equal(finishes.length, 0)
  part(0).reply()
  await done
  assert.equal(row.uploaded, 6)
  assert.equal(row.uploadedBytes, 21)
  assert(!row.sentAhead)
  assert.equal(row.status, 'synced')
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].bytes, 21)
})

test('manual retry aborts all outstanding PUTs and skips the acknowledged part', async t => {
  const {row, requests, finishes, run, restart} = track(t)
  const first = run()
  await until(() => requests.length === 3)
  requests.find(r => r.index === 2).reply()
  await until(() => requests.length === 4)
  restart()
  await assert.rejects(first, {name:'AbortError'})
  for (const r of requests) assert.equal(r.signal.aborted, r.index !== 2)
  assert.equal(row.uploadedBytes, 3)
  assert.equal(finishes.length, 0)
  const resumed = run()
  await until(() => requests.length >= 7)
  for (const r of requests.slice(4)) r.reply()
  await until(() => requests.length === 9)
  for (const r of requests.slice(7)) r.reply()
  await resumed
  assert.deepEqual(requests.slice(4).map(r => r.index).sort(), [0,1,3,4,5])
  assert.equal(row.uploadedBytes, 21)
  assert.equal(finishes.length, 1)
})

test('a failed PUT stops new work but retains sibling receipts before releasing the upload lock', async t => {
  const {row, requests, finishes, run} = track(t)
  let settled = false
  const pending = assert.rejects(run().finally(() => {settled = true}), /503/)
  await until(() => requests.length === 3)
  requests.find(r => r.index === 1).reply(Response.json({error:'Unavailable'}, {status:503}))
  await wait(0)
  assert.equal(settled, false)
  for (const r of requests) r.reply()
  await pending
  assert.equal(requests.length, 3)
  assert.equal(row.uploaded, 1)
  assert.equal(row.uploadedBytes, 4)
  assert.deepEqual(row.sentAhead, [2])
  assert.equal(finishes.length, 0)
})

test('capture limits active requests to two and sends the final size only after stopping', async t => {
  const {row, requests, finishes, run} = track(t, {status:'recording'})
  const pending = run()
  await until(() => requests.length >= 2)
  assert.equal(requests.length, 2)
  for (const r of requests) {
    assert.equal(r.priority, 'low')
    assert(!('X-Track-Bytes' in r.headers))
  }
  row.status = 'pending'
  for (const r of requests) r.reply()
  await until(() => requests.length === 5)
  for (const r of requests.slice(2)) r.reply()
  await until(() => requests.length === 6)
  requests[5].reply()
  await pending
  assert(requests.slice(2).every(r => r.headers['X-Track-Bytes'] === '21'))
  assert.equal(finishes.length, 1)
})

test('direct transfer keeps its ordered single-part protocol', async t => {
  const {requests, finishes, run} = track(t, {direct:true})
  const pending = run()
  for (let i=0; i<6; i++) {
    await until(() => requests.length > i)
    assert.equal(requests.length, i+1)
    assert.equal(requests[i].index, i)
    assert.equal(requests[i].signal, undefined)
    requests[i].reply()
  }
  await pending
  assert.equal(finishes.length, 1)
})
