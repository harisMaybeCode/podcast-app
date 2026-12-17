import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, readdir, rm, utimes, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Readable} from 'node:stream'
import {setTimeout as delay} from 'node:timers/promises'
import {Exports} from '../exports.js'

async function setup(t, encode) {
  const root=await mkdtemp(join(tmpdir(),'gah-cache-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const take=randomUUID()
  const room={id:randomUUID(),mode:'remote',takes:[{id:take}]}
  const tracks=['host','guest'].map((role,i)=>({
    id:randomUUID(),role,take,complete:true,mime:'video/webm',startedAt:1700000000000+30*i
  }))
  const media={
    list:async()=>tracks, capacity:async()=>({serverBytes:2**30}),
    source:async()=>Readable.from([Buffer.alloc(64)])
  }
  const cache=new Exports(root,media,encode)
  const item=async kind=>(await cache.list(room,take)).items.find(v=>v.kind===kind)
  const poll=async(kind,status)=>{
    for(let i=0;i<100;i++) {
      const row=await item(kind)
      if(row.status===status)return row
      await delay(10)
    }
    assert.fail('Timed out waiting for '+kind+' '+status)
  }
  return {room,take,media,cache,folder:join(root,'exports',room.id),item,poll}
}

test('exports are opt-in, reuse identical work and remain until explicitly removed',async t=>{
  const started=[]
  let release
  const pause=new Promise(resolve=>{release=resolve})
  const {room,take,cache,folder,poll,item}=await setup(t,async({kind,output,inputs})=>{
    started.push(kind)
    if(kind==='mix') {
      assert.deepEqual(inputs.map(i=>i.delayMs),[0,30])
      await pause
    }
    await writeFile(output,Buffer.alloc(180))
  })
  assert.equal((await item('host')).status,'available')
  await assert.rejects(readdir(folder),{code:'ENOENT'})
  await Promise.all(Array.from({length:6},()=>cache.prepare(room,take,'mix')))
  assert.equal((await cache.prepare(room,take,'video')).status,'queued')
  await poll('mix','processing')
  await assert.rejects(cache.clear(room,take,'mix'),{status:409})
  release()
  await poll('video','ready')
  const ready=await cache.prepare(room,take,'mix')
  assert.equal(ready.status,'ready')
  assert.equal(ready.bytes,180)
  assert(!('expiresAt' in ready))
  assert.deepEqual(started,['mix','video'])
  const cached=(await readdir(folder)).find(f=>f.endsWith('.mp3'))
  const old=new Date(Date.now()-25*3600000)
  await utimes(join(folder,cached),old,old)
  assert.equal((await item('mix')).status,'ready')
  await cache.clear(room,take,'mix')
  assert.equal((await item('mix')).status,'available')
  assert.deepEqual((await readdir(folder)).map(f=>f.slice(-4)),['.mp4'])
  assert.equal((await item('video')).status,'ready')
  await assert.rejects(cache.prepare(room,take,'constructor'),{status:404})
})

test('failed or low-space jobs publish nothing and support retry',async t=>{
  let attempts=0
  const {room,take,media,cache,folder,poll}=await setup(t,async({output})=>{
    await writeFile(output,Buffer.alloc(64))
    if(++attempts===1)throw Error('opaque encoder detail')
  })
  const trigger=()=>cache.prepare(room,take,'host')
  await trigger()
  assert.doesNotMatch((await poll('host','failed')).message,/opaque/)
  assert.deepEqual(await readdir(folder),[])
  const capacity=media.capacity
  media.capacity=async()=>({serverBytes:1024})
  await trigger()
  assert.match((await poll('host','failed')).message,/disk space/)
  assert.equal(attempts,1)
  media.capacity=capacity
  await trigger()
  await poll('host','ready')
  assert.equal(attempts,2)
})
