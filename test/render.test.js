import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {render} from '../render.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gah-render-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  return name => join(dir, name)
}

function ffmpeg(...args) {
  return execFileSync('ffmpeg', ['-nostdin','-v','error','-threads','1', ...args, 'pipe:1'],
    {maxBuffer: 8 * 1024 ** 2})
}
function probe(output) {
  return JSON.parse(execFileSync('ffprobe', ['-v','error','-show_streams','-of','json',output])).streams
}
function sample(portrait, mp4 = false) {
  const size = portrait ? '180x320' : '320x180'
  const color = portrait ? 'blue' : 'red'
  const duration = portrait ? 1 : 0.6
  const picture = 'color=c=' + color + ':r=30:s=' + size + ':d=' + duration +
    ',drawbox=x=0:y=0:w=24:h=ih:color=lime:t=fill'
  const tone = 'sine=frequency=' + (portrait ? 880 : 440) + ':sample_rate=48000:d=' + duration + ',volume=7'
  return ffmpeg('-f','lavfi','-i',picture,'-f','lavfi','-i',tone,'-threads','1',
    ...(mp4 ? ['-c:v','libx264','-c:a','aac','-movflags','+frag_keyframe+empty_moov','-f','mp4'] :
      ['-c:v','libvpx-vp9','-c:a','libopus','-f','webm']))
}
function track(bytes, delayMs = 0, mime = 'video/webm;codecs=vp9,opus') {
  return {stream: Readable.from([bytes.subarray(0, 29), bytes.subarray(29)]), mime, delayMs}
}
function audio(path) {
  const pcm = ffmpeg('-i',path,'-vn','-ac','1','-ar','48000','-f','s16le')
  return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
}
function power(pcm, start, frequency) {
  let sin = 0, cos = 0
  for (let i = 0; i < 4800; i++) {
    const theta = 2 * Math.PI * i * frequency / 48000
    const s = pcm[start * 48 + i] / 32768
    sin += Math.sin(theta) * s
    cos += Math.cos(theta) * s
  }
  return Math.hypot(sin, cos) / 2400
}

test('48 kHz WAV stems and nonclipping MP3 preserve silence, offsets and both voices', async t => {
  const path = await fixture(t)
  const a = sample(false), b = sample(true)
  for (const [kind, bytes] of [['host', a], ['guest', b]]) {
    const output = path(kind + '.wav')
    await render({kind, inputs:[track(bytes,200)], output})
    const [stream] = probe(output)
    assert.equal(stream.codec_name, 'pcm_s16le')
    assert.equal(stream.sample_rate, '48000')
    const pcm = audio(output)
    assert(pcm.slice(0, 9000).every(v => v === 0))
    assert(power(pcm, 320, kind === 'host' ? 440 : 880) > 0.5)
    assert.equal((await stat(output)).mode & 0o777, 0o600)
  }
  const output = path('mix.mp3')
  await render({kind:'mix', inputs:[track(a), track(b,300)], output})
  assert.equal(probe(output)[0].codec_name, 'mp3')
  const pcm = audio(output)
  assert(pcm.every(s => Math.abs(s) < 32767))
  assert(power(pcm, 80, 440) > 0.3 && power(pcm, 80, 880) < 0.03)
  assert(power(pcm, 400, 440) > 0.2 && power(pcm, 400, 880) > 0.2)
  assert(power(pcm, 1050, 440) < 0.03 && power(pcm, 1050, 880) > 0.3)
})

test('1080p preserves landscape and portrait edges, starts on time and pads an ended feed black', async t => {
  const path = await fixture(t)
  const output = path('two.mp4')
  await render({kind:'video', inputs:[track(sample(false)), track(sample(true),300)], output})
  const [v,a] = probe(output)
  assert.deepEqual([v.codec_name,v.width,v.height,a.codec_name], ['h264',1920,1080,'aac'])
  const pixels = ffmpeg('-i',output,'-vf','scale=192:108:flags=area','-an','-pix_fmt','rgb24','-f','rawvideo')
  const pixel = (frame, x, y = 54) => {
    const pos = ((frame * 108 + y) * 192 + x) * 3
    return [...pixels.subarray(pos,pos+3)]
  }
  assert(pixel(4,48)[0] > 220)
  assert(pixel(4,144).every(n => n < 8))
  assert(pixel(12,48)[0] > 220 && pixel(12,144)[2] > 220)
  assert(pixel(12,3)[1] > 210 && pixel(12,117)[1] > 210, 'The outside edges should be visible.')
  assert(pixel(12,48,8).every(n => n < 40) && pixel(12,104).every(n => n < 40))
  assert(pixel(31,48).every(n => n < 8) && pixel(31,144)[2] > 220)
  assert(power(audio(output), 1050, 880) > 0.3)
})

test('one camera renders 4K and an audio mix from a fragmented MP4 pipe', async t => {
  const path = await fixture(t)
  const original = sample(false, true)
  const input = () => track(original, 0, 'video/mp4')
  await render({kind:'video4k', inputs:[input()], output:path('solo.mp4')})
  const [v,a] = probe(path('solo.mp4'))
  assert.deepEqual([v.width, v.height, v.codec_name, a.codec_name], [3840,2160,'h264','aac'])
  await render({kind:'mix', inputs:[input()], output:path('solo.mp3')})
  assert(power(audio(path('solo.mp3')), 200, 440) > 0.3)
})

test('rejects invalid media and conflicting output safely, and abort closes both input streams', async t => {
  const path = await fixture(t)
  const output = path('private.mp4')
  const invalid = track(Buffer.from('sensitive metadata'))
  await assert.rejects(render({kind:'video', inputs:[invalid], output}),
    err => err.message.includes('recording') && !/private|metadata|ffmpeg/i.test(err.message))
  assert(invalid.stream.destroyed)
  const video = sample(false)
  await writeFile(output,'keep')
  await assert.rejects(render({kind:'video', inputs:[track(video)], output}))
  assert.equal(await readFile(output,'utf8'), 'keep')
  const bad = track(video,60001)
  await assert.rejects(render({kind:'video', inputs:[bad], output}), /delay/)
  assert(bad.stream.destroyed)
  const controller = new AbortController()
  const inputs = [0,1].map(() => ({mime:'video/webm', stream:new Readable({read() {}})}))
  const pending = render({kind:'video', inputs, output:path('abort.mp4'), signal:controller.signal})
  setTimeout(() => controller.abort('private'), 50)
  await assert.rejects(pending, {name:'AbortError', message:'Export cancelled.'})
  assert(inputs.every(input => input.stream.destroyed))
})
