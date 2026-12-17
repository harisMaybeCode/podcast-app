import test from 'node:test'
import assert from 'node:assert/strict'
import {greetings,quips,makePicker} from '../public/welcome.js'

for(const [kind,lines] of Object.entries({greetings,quips})) {
  test(kind+' run through a whole shuffle before repeating, even across reloads',()=>{
    assert(lines.length && lines.every(line=>line.trim()))
    assert.equal(new Set(lines).size,lines.length)
    const saved=new Map()
    const storage={
      getItem:key=>saved.get(key)??null,
      setItem:(key,value)=>saved.set(key,value)
    }
    let last
    for(let n=0;n<4;n++) {
      const cycle=new Set()
      let pick=makePicker(lines,kind,storage)
      for(let i=0;i<lines.length;i++) {
        if(i%3===0) pick=makePicker(lines,kind,storage)
        const line=pick()
        if(lines.length>1) assert.notEqual(line,last)
        cycle.add(line)
        last=line
      }
      assert.deepEqual(cycle,new Set(lines))
    }
  })
}

test('one-line customizations and restricted storage still work',()=>{
  const unavailable={getItem(){throw Error()},setItem(){throw Error()}}
  const pick=makePicker(['Hello'],'test',unavailable)
  assert.equal(pick(),'Hello')
  assert.equal(pick(),'Hello')
  const pair=makePicker(['Hi','Hey'],'test',unavailable)
  assert.notEqual(pair(),pair())
})
