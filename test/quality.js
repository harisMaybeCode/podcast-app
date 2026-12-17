// Run with node test/quality.js. Requires Chrome, FFmpeg and ffprobe.
// Chrome uses a fresh profile and file-backed camera and microphone.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {chromium} from 'playwright-core'

const dir = await mkdtemp(join(tmpdir(), 'gah-quality-'))
const camera = join(dir, 'camera.y4m')
const mic = join(dir, 'mic.wav')
const port = randomInt(22000, 29000)
const origin = 'http://127.0.0.1:' + port
let server, browser, page
const errors = []

try {
  // A short looping sequence keeps the uncompressed camera fixture near 112 MB.
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=30',
    '-frames:v', '9', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', camera])
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000:duration=1', mic])
  server = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url),
    env: {PORT: String(port), PUBLIC_ORIGIN: '', STUDIO_DATA: join(dir, 'server'), DISABLE_VOCASTER: '1'},
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const [ready] = await Promise.race([
    once(server.stdout, 'data', {signal: AbortSignal.timeout(10000)}),
    once(server, 'exit').then(() => [null])
  ])
  assert(ready?.toString().includes(origin), 'The isolated server did not start')
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--use-file-for-fake-video-capture=' + camera, '--use-file-for-fake-audio-capture=' + mic,
    '--autoplay-policy=no-user-gesture-required'
  ]})
  page = await browser.newPage({viewport: {width: 1440, height: 960}, acceptDownloads: true})
  page.on('pageerror', e => errors.push(e.message))
  const parts = new Set()
  let upload
  page.on('response', response => {
    if (!response.ok()) return
    const path = new URL(response.url()).pathname
    if (/\/tracks\/[^/]+\/parts\/\d+$/.test(path)) parts.add(path)
    if (path.endsWith('/finish')) upload = response.request().postDataJSON()
  })

  await page.goto(origin)
  await page.locator('#create:enabled').waitFor()
  await page.click('#inpersonMode')
  await page.selectOption('#quality', '2160')
  await page.click('#enable')
  await page.waitForFunction(() => document.getElementById('preview').videoWidth > 0)
  const input = await page.locator('#preview').evaluate(video => {
    const {width, height, frameRate} = video.srcObject.getVideoTracks()[0].getSettings()
    return {width, height, frameRate}
  })
  assert.deepEqual(input, {width: 3840, height: 2160, frameRate: 30})
  console.log('Camera negotiated', input)
  await page.fill('#name', 'Synthetic host')
  await page.fill('#title', '4K in-person test')
  await page.click('#create')
  await page.click('#record:enabled')
  await page.waitForFunction(() => document.getElementById('phase').textContent === 'Recording')
  await sleep(4200)
  await page.click('#record')
  await page.waitForFunction(() => document.getElementById('backupTitle').textContent === 'Upload complete')
  assert(upload && !upload.interrupted && upload.bytes > 0)
  assert.equal(parts.size, upload.parts)
  await page.click('#library')
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#sessions details[open] .file').filter({hasText: 'Host video'}).getByRole('button', {name:'Download'}).click()
  ])
  assert.match(download.url(), /\/tracks\/[^/]+\/download$/)
  assert.equal(await download.failure(), null)
  const file = await download.path()
  assert.equal((await stat(file)).size, upload.bytes)

  const {streams, packets} = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-count_frames', '-show_entries',
    'stream=index,codec_type,codec_name,width,height,sample_rate,channels,nb_read_frames:packet=stream_index,pts_time',
    '-of', 'json', file
  ]))
  const video = streams.find(s => s.codec_type === 'video')
  const audio = streams.find(s => s.codec_type === 'audio')
  assert.deepEqual([video.width, video.height], [3840, 2160])
  assert(+video.nb_read_frames > 1 && +audio.nb_read_frames > 1)
  const timestamps = packets.filter(p => p.stream_index === video.index).map(p => +p.pts_time)
  const duration = timestamps.at(-1) - timestamps[0]
  assert(duration >= 3, 'Expected at least three seconds of 4K video')
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-map', '0:a:0',
    '-ar', '48000', '-ac', '1', '-f', 's16le', '-'])
  let peak = 0
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  assert(pcm.length >= 3 * 48000 * 2 && peak > 327, 'Expected audible recorded audio')
  assert.deepEqual(errors, [])
  console.log('Verified server download', {
    parts: parts.size, bytes: upload.bytes, seconds: +duration.toFixed(3),
    framesPerSecond: +((+video.nb_read_frames - 1) / duration).toFixed(2),
    megabitsPerSecond: +(upload.bytes * 8 / duration / 1e6).toFixed(2),
    video, audio, audioPeakDBFS: +(20 * Math.log10(peak / 32768)).toFixed(2)
  })
} catch (error) {
  if (page) console.error(await page.locator('body').innerText(), errors)
  throw error
} finally {
  await browser?.close()
  if (server && server.exitCode === null && !server.signalCode) {
    server.kill()
    await once(server, 'exit')
  }
  await rm(dir, {recursive: true, force: true})
}
