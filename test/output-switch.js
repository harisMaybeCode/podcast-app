// A disposable loopback studio, two Chrome profiles and synthetic media.
// Only speaker discovery and routing are stubbed. WebRTC and MediaRecorder run.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {chromium, devices} from 'playwright-core'

const port = randomInt(49000, 54000)
const origin = 'http://127.0.0.1:' + port
const temp = await mkdtemp(join(tmpdir(), 'gah-output-'))
const errors = []
let proc, browser

async function participant(phone) {
  const viewport = phone ? {width:360, height:780} : {width:1440, height:960}
  const page = await browser.newPage({...(phone ? devices['Pixel 7'] : {}), viewport, screen:viewport})
  page.setDefaultTimeout(20000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort())
  await page.addInitScript(() => {
    const media = navigator.mediaDevices
    const list = media.enumerateDevices.bind(media)
    window.outputs = [
      {kind:'audiooutput', deviceId:'phones', label:'Bluetooth headphones with a deliberately long device name'},
      {kind:'audiooutput', deviceId:'speakers', label:'External speakers'}
    ]
    media.enumerateDevices = async () => [
      ...(await list()).filter(d => d.kind !== 'audiooutput'), ...window.outputs
    ]
    const sinks = new WeakMap()
    window.routes = []
    Object.defineProperties(HTMLMediaElement.prototype, {
      sinkId: {get() { return sinks.get(this) || '' }},
      setSinkId: {value:async function(id) {
        window.routes.push([this.id, id])
        sinks.set(this, id)
      }}
    })
    const capture = media.getUserMedia.bind(media)
    window.captures = 0
    media.getUserMedia = constraints => {
      window.captures++
      return capture(constraints)
    }
    const start = MediaRecorder.prototype.start
    MediaRecorder.prototype.start = function(...args) {
      window.recorder = this
      return start.apply(this, args)
    }
  })
  return page
}

async function layout(page, phone) {
  const {overflow, rects} = await page.evaluate(async () => {
    await document.fonts.ready
    const bounds = document.querySelector('.devices').getBoundingClientRect()
    const rects = ['camera','mic','audioOutput','quality'].map(id => {
      const field = document.getElementById(id)
      const box = field.closest('.device').getBoundingClientRect()
      const {left, right, width} = field.getBoundingClientRect()
      return {x:box.x, y:box.y, right:box.right, bottom:box.bottom,
        fits:left >= bounds.left && right <= bounds.right && width > 50}
    })
    return {overflow:document.documentElement.scrollWidth > innerWidth, rects}
  })
  assert.equal(overflow, false, 'Studio overflows the viewport')
  assert(rects.every(r => r.fits), 'Device selector is clipped')
  assert.equal(new Set(rects.map(r => r.y)).size, phone ? 2 : 1)
  if (phone) {
    assert(rects[0].bottom <= rects[2].y)
    assert.equal(rects[0].x, rects[2].x)
  }
  for (const [i, rect] of rects.entries()) {
    if (i && rect.y === rects[i-1].y) assert(rects[i-1].right <= rect.x, 'Device selectors overlap')
  }
}

async function switchWhileRecording(page, phone) {
  await page.waitForFunction(() => window.recorder?.state === 'recording')
  await page.waitForSelector('#mic:disabled')
  await page.waitForSelector('#audioOutput:enabled')
  await page.evaluate(() => {
    const preview = document.querySelector('#preview').srcObject
    window.before = {preview, recorder, captures, tracks:recorder.stream.getTracks()}
  })
  await page.selectOption('#audioOutput', 'phones')
  await page.waitForFunction(() => document.querySelector('#remote').sinkId === 'phones')
  await layout(page, phone)
  await page.evaluate(() => {
    window.outputs.shift()
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  })
  await page.waitForSelector('#outputHint:visible')
  assert.match(await page.innerText('#outputHint'), /Reconnect/)
  await page.selectOption('#audioOutput', 'speakers')
  await page.waitForSelector('#outputHint', {state:'hidden'})
  assert.deepEqual(await page.evaluate(() => window.routes), [['remote','phones'],['remote','speakers']])
  assert(await page.evaluate(() => {
    const {preview, tracks} = window.before
    return preview === document.querySelector('#preview').srcObject &&
      window.before.captures === window.captures && window.before.recorder === window.recorder &&
      recorder.state === 'recording' && tracks.length === 2 &&
      tracks.every(track => track.readyState === 'live' && recorder.stream.getTracks().includes(track)) &&
      document.querySelector('#remote').sinkId === 'speakers'
  }), 'Changing the speaker disrupted capture or routed audio to the wrong element')
}

try {
  proc = spawn(process.execPath, ['server.js'], {
    cwd:new URL('../', import.meta.url), stdio:['ignore','pipe','inherit'],
    env:{HOME:temp, TMPDIR:temp, PATH:process.env.PATH, DISABLE_VOCASTER:'1', STUDIO_DATA:temp, PORT:String(port)}
  })
  let log = ''
  proc.stdout.on('data', chunk => { log += chunk })
  for (let i=0; i<80 && !log.includes(origin) && proc.exitCode === null; i++) await wait(100)
  assert(log.includes(origin) && log.includes(temp), 'Disposable studio failed to start')
  browser = await chromium.launch({channel:'chrome', headless:true, args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
    '--autoplay-policy=no-user-gesture-required'
  ]})
  const host = await participant(false), guest = await participant(true)
  await host.goto(origin)
  await host.waitForSelector('#create:enabled')
  assert(await host.isHidden('#audioOutput'), 'In-person mode should have no remote speaker selector')
  await host.click('#remoteMode')
  await host.selectOption('#quality', '720')
  await host.fill('#title', 'Output switch')
  const created = host.waitForResponse(r => r.url() === origin + '/api/rooms' && r.status() === 201)
  await host.click('#create')
  const room = await (await created).json()
  await guest.goto(origin + '/#' + new URLSearchParams({room:room.id, guest:room.guestToken}))
  await guest.fill('#guestName', 'Guest')
  await guest.tap('#joinGuest')
  await guest.waitForSelector('#room:visible')
  await guest.selectOption('#quality', '720')
  await guest.waitForFunction(() => document.querySelector('#preview').videoHeight === 720)
  await host.click('#record')
  await Promise.all([switchWhileRecording(host, false), switchWhileRecording(guest, true)])
  await wait(1200)
  await host.click('#record')
  await host.waitForFunction(() => document.querySelector('#finishStatus').innerText.includes('Both recordings verified'))
  assert.deepEqual(errors, [])
  console.log('Both participants switched output during recording. Capture, desktop and 360px layout, and uploads verified.')
} finally {
  await browser?.close()
  if (proc && proc.exitCode === null && !proc.signalCode) { proc.kill(); await once(proc, 'exit') }
  await rm(temp, {recursive:true, force:true})
}
