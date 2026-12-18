import test from 'node:test'
import assert from 'node:assert/strict'
import {AudioOutputs} from '../public/outputs.js'

const headphones = {kind:'audiooutput', deviceId:'phones', label:'USB headphones'}
const speakers = {kind:'audiooutput', deviceId:'speakers', label:'Built-in speakers'}

function fixture(t, media = {}) {
  const original = globalThis.Option
  globalThis.Option = class {
    constructor(text, value) { Object.assign(this, {text, value}) }
  }
  t.after(() => {
    if (original) globalThis.Option = original
    else delete globalThis.Option
  })
  const row = {}, hint = {}, routes = []
  const select = {
    closest: () => row,
    replaceChildren(...options) { this.options = options },
    get selectedOptions() { return this.options.filter(option => option.value === this.value) }
  }
  const remote = {
    sinkId:'',
    async setSinkId(id) { routes.push(id); this.sinkId = id }
  }
  const outputs = new AudioOutputs(remote, select, hint, media)
  outputs.show(true)
  const choose = id => { select.value = id; return select.onchange() }
  return {outputs, remote, select, hint, row, routes, choose}
}

test('only playback devices are listed, and the same output survives a new call', async t => {
  const {outputs, remote, select, hint, row, routes, choose} = fixture(t)
  outputs.update([{kind:'audioinput', deviceId:'mic'}, {...speakers, deviceId:'default'},
    {...headphones, deviceId:''}, speakers, headphones, headphones])
  assert.deepEqual(select.options.map(o => o.value), ['', 'speakers', 'phones'])
  assert.equal(select.disabled, false)
  await choose('phones')
  remote.srcObject = {} // the call replaces its stream on reconnect
  outputs.update([headphones, speakers])
  assert.equal(select.title, 'USB headphones')
  assert.equal(outputs.id, 'phones')
  assert.equal(hint.hidden, true)
  outputs.show(false)
  assert.equal(row.hidden, true)
  outputs.show(true)
  assert.equal(select.value, 'phones')
  await choose('')
  assert.deepEqual(routes, ['phones', ''])
})

test('unplugging headphones asks for a choice instead of switching to speakers', async t => {
  const {outputs, select, hint, routes, choose} = fixture(t)
  outputs.update([headphones])
  await choose('phones')
  outputs.update([speakers])
  assert.deepEqual(routes, ['phones'])
  assert.equal(select.disabled, false)
  assert.match(hint.textContent, /Reconnect/)
  outputs.update([headphones, speakers])
  assert.equal(hint.hidden, true)
  assert.equal(select.value, 'phones')
})

test('device picker runs from the change event, and refreshes cannot replace an in-flight choice', async t => {
  const choice = Promise.withResolvers()
  let prompted = 0
  const {outputs, select, routes, choose} = fixture(t, {
    selectAudioOutput() { prompted++; return choice.promise }
  })
  outputs.update([])
  assert.equal(prompted, 0)
  const picking = choose(select.options.at(-1).value)
  assert.equal(prompted, 1)
  assert.equal(select.disabled, true)
  outputs.update([speakers])
  choice.resolve(headphones)
  await picking
  assert.deepEqual(routes, ['phones'])
  assert.equal(select.title, headphones.label)
  assert.equal(select.disabled, false)
})

test('a denied output change leaves the previous selection in place', async t => {
  const {outputs, remote, select, hint, choose} = fixture(t)
  outputs.update([headphones, speakers])
  await outputs.choose('phones') // restore a same-tab choice
  remote.setSinkId = async () => { throw new DOMException('Denied', 'NotAllowedError') }
  await choose('speakers')
  assert.equal(select.value, 'phones')
  assert.equal(select.disabled, false)
  assert.match(hint.textContent, /permissions/)
})

test('browsers without output routing provide a system settings fallback', async t => {
  const {select, hint} = fixture(t)
  const outputs = new AudioOutputs({}, select, hint, {})
  outputs.show(true)
  outputs.update([headphones])
  assert.equal(select.disabled, true)
  assert.match(hint.textContent, /sound settings/)
  outputs.show(false)
  assert.equal(hint.hidden, true)
})
