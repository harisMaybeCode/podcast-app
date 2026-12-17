// Real top-level navigations in disposable Chrome profiles. No live studio,
// microphone, camera, account, clipboard or project directory is used.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {cp, mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {chromium, devices} from 'playwright-core'

const source = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'gah-reload-'))
const cwd = join(temp, 'studio'), data = join(temp, 'data')
const port = randomInt(46000,49000)
const origin = 'http://127.0.0.1:' + port
const pages = {}, errors = []
let proc, browser, room, base

async function person(role, url) {
  const phone = role === 'guest' ? devices['Pixel 7'] : {}
  const page = await browser.newPage(phone)
  pages[role] = page
  page.setDefaultTimeout(25000)
  page.on('pageerror', e => errors.push(e.name))
  await page.addInitScript(() => {
    // Measure real encoder starts and camera requests on every new document.
    window.starts = window.captures = 0
    const start = MediaRecorder.prototype.start
    MediaRecorder.prototype.start = function(...args) {
      window.encoder = this
      window.starts++
      return start.apply(this,args)
    }
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = (...args) => { window.captures++; return capture(...args) }
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) {
      if (typeof data === 'string') {
        const msg = JSON.parse(data)
        if (msg.type === 'join') window.joinedRoom = msg.room
      }
      return send.call(this,data)
    }
  })
  await page.goto(url)
  return page
}

async function snapshot(condition) {
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    const response = await fetch(base + '/tracks', {headers:{Authorization:'Bearer ' + room.hostToken},redirect:'error'})
    assert(response.ok)
    const state = await response.json()
    if (condition(state)) return state
    await wait(150)
  }
  throw Error('Timed out waiting for the expected server recordings.')
}

async function start(number) {
  await Promise.all(Object.values(pages).map(page => page.waitForFunction(() => {
    const video = document.querySelector('#remote')
    return video.videoWidth > 0 && !video.paused && video.currentTime > 0
  })))
  await pages.host.waitForFunction(() => !document.querySelector('#record').disabled &&
    document.querySelector('#recordText').innerText === 'Start recording')
  await pages.host.click('#record')
  await Promise.all(Object.values(pages).map(p => p.waitForFunction(() =>
    document.querySelector('#phase').innerText === 'Recording' && window.encoder?.state === 'recording')))
  const {takes} = await snapshot(state => state.takes.length === number)
  return takes.at(-1).id
}

async function reloadDuringTake(role, number) {
  const page = pages[role]
  const otherRole = role === 'guest' ? 'host' : 'guest'
  const other = pages[otherRole]
  // Withhold part 2 so successful recovery requires reading IndexedDB. A
  // server-side copy of the preceding two parts alone cannot pass this check.
  const pattern = base + '/tracks/*/parts/2'
  let blocked = true, interrupted
  await page.route(pattern, route => {
    const req = route.request()
    if (!blocked) return route.continue()
    interrupted = {url:req.url(), hash:req.headers()['x-sha256']}
    return route.abort('internetdisconnected')
  })
  const take = await start(number)
  const before = await snapshot(({tracks}) => interrupted &&
    tracks.filter(t => t.take === take && t.parts >= 2).length === 2)
  const current = who => before.tracks.find(t => t.take === take && t.role === who)
  assert.equal(current(role).parts, 2)
  assert.equal(interrupted.url, base + '/tracks/' + current(role).id + '/parts/2')
  assert(interrupted.hash)
  await other.evaluate(() => {window.originalEncoder = window.encoder})
  const dialogs = []
  page.once('dialog', async dialog => {
    dialogs.push(dialog.type())
    blocked = false
    await dialog.accept()
  })
  const retried = page.waitForResponse(r => r.url() === interrupted.url && r.ok() &&
    r.request().headers()['x-sha256'] === interrupted.hash)
  await Promise.all([page.reload(), retried])
  await page.unroute(pattern)
  assert.deepEqual(dialogs,['beforeunload'])
  await page.waitForSelector('#room:visible')
  await page.waitForFunction(() => /interrupted/i.test(document.querySelector('#notice').innerText))
  assert(await page.isVisible('#notice'))
  await page.waitForFunction(id => window.joinedRoom === id, room.id)
  assert.equal(await page.innerText('#heading'), room.title)
  assert(await page.isHidden('#welcome') && await page.isHidden('#localRec'))
  assert(await page.isHidden('#preview'))
  if (role === 'guest') assert(await page.isHidden('#record'))
  // Keep the other camera recording beyond the server's delayed readiness
  // check. A generic message must not replace the instruction to finish.
  const after = await snapshot(({tracks}) => tracks.some(t => t.id === current(role).id && t.complete &&
    t.interrupted && t.parts >= 3) && tracks.some(t => t.id === current(otherRole).id &&
    !t.complete && t.parts >= current(otherRole).parts + 3))
  assert.equal(after.tracks.filter(t => t.take === take).length, 2)
  assert.match(await page.innerText('#notice'), /interrupted/i)
  assert.deepEqual(await page.evaluate(() => [window.starts,window.captures]), [0,0])
  assert(await other.evaluate(() => window.originalEncoder === window.encoder &&
    window.encoder.state === 'recording' && document.querySelector('#phase').innerText === 'Recording'))
  await finish(take,role)
  console.log(role + ' reload recovered the withheld part and rejoined with capture off. The other encoder kept recording.')
}

async function finish(take, interrupted) {
  await pages.host.waitForFunction(() => !document.querySelector('#record').disabled &&
    document.querySelector('#recordText').innerText === 'Finish recording')
  await pages.host.click('#record')
  const state = await snapshot(({tracks,takes}) => takes.find(t => t.id === take)?.end &&
    tracks.filter(t => t.take === take && t.complete).length === 2)
  const both = state.tracks.filter(t => t.take === take)
  assert.deepEqual(both.map(t => t.role).sort(), ['guest','host'])
  assert(both.every(t => t.bytes > 0 && t.interrupted === (t.role === interrupted)))
  await pages.host.waitForFunction(expected => document.querySelector('#finishStatus').innerText === expected,
    interrupted ? 'Check the interrupted recording' : 'Both recordings verified')
  await Promise.all(Object.values(pages).map(p => p.waitForSelector('#localRec', {state:'hidden'})))
}

try {
  for (const name of ['server.js','host-auth.js','lobby.js','native.js','storage.js','exports.js','render.js',
    'package.json','public','node_modules/ws']) {
    await cp(join(source,name),join(cwd,name),{recursive:true})
  }
  proc = spawn(process.execPath,['server.js'],{cwd, stdio:['ignore','pipe','inherit'],
    env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,STUDIO_DATA:data,PORT:String(port),DISABLE_VOCASTER:'1'}})
  let ready = ''
  proc.stdout.on('data', chunk => {ready += chunk})
  for (let i=0; i<80 && !ready.includes(data) && proc.exitCode===null; i++) await wait(100)
  assert(ready.includes(origin) && ready.includes(data), 'Temporary studio did not start.')
  browser = await chromium.launch({channel:'chrome',headless:true,args:[
    '--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ]})
  const host = await person('host',origin)
  await host.waitForSelector('#create:enabled')
  await host.click('#remoteMode')
  await host.fill('#title','Reload fixture')
  await host.selectOption('#quality','720')
  const created = host.waitForResponse(r => r.url() === origin + '/api/rooms' && r.status() === 201)
  await host.click('#create')
  room = await (await created).json()
  base = origin + '/api/rooms/' + room.id
  await host.evaluate(() => { navigator.clipboard.writeText = async url => {window.inviteURL = url} })
  await host.click('#invite')
  const invite = await host.evaluate(() => window.inviteURL)
  assert(invite === origin + '/#' + new URLSearchParams({room:room.id,guest:room.guestToken}))
  const guest = await person('guest',invite)
  await guest.fill('#guestName','Test guest')
  await guest.tap('#joinGuest:enabled')
  await guest.waitForSelector('#preview:visible')
  await guest.selectOption('#quality','720')
  await guest.waitForFunction(() => document.querySelector('#preview').videoHeight === 720)

  await reloadDuringTake('guest',1)
  await guest.tap('#enable:visible:enabled')
  await guest.waitForSelector('#preview:visible')
  const clean = await start(2)
  await snapshot(({tracks}) => tracks.filter(t => t.take === clean && t.parts >= 2).length === 2)
  await finish(clean)
  console.log('Both participants recorded a fresh, complete take after the guest re-enabled the camera.')
  await reloadDuringTake('host',3)

  const {tracks} = await snapshot(state => state.tracks.length === 6 && state.tracks.every(t => t.complete))
  assert((await host.request.post(base + '/download',{headers:{Authorization:'Bearer '+room.hostToken}})).ok())
  for (const track of tracks) {
    const response = await host.request.get(base + '/tracks/' + track.id + '/download')
    assert(response.ok())
    const input = await response.body()
    assert.equal(input.length,track.bytes)
    // A renderer unload can leave a partial cluster at EOF. Require actual
    // audio and video frames from each recovered prefix as well as clean takes.
    const frames = execFileSync('ffmpeg',['-v','fatal','-i','pipe:0','-map','0:v:0','-map','0:a:0',
      '-vf','scale=16:16','-f','framemd5','pipe:1'],{input,encoding:'utf8'})
    assert.match(frames,/^0,/m)
    assert.match(frames,/^1,/m)
  }
  assert.deepEqual(errors,[])
  console.log('All six uploaded files have decodable video and audio.')
} finally {
  await browser?.close()
  if (proc && proc.exitCode===null && !proc.signalCode) {
    const stopped = once(proc,'exit')
    proc.kill()
    await stopped
  }
  await rm(temp,{recursive:true,force:true})
}
