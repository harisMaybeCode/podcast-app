import { spawn } from 'node:child_process'
import { chmod, stat } from 'node:fs/promises'
import { setPriority } from 'node:os'
import { extname, isAbsolute } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const fps = 30
const extensions = new Map([
  ['host','.wav'], ['guest','.wav'], ['mix','.mp3'], ['video','.mp4'], ['video4k','.mp4']
])
class RenderError extends Error {}

function command(kind, inputs, output) {
  const suffix = extensions.get(kind)
  const video = suffix === '.mp4'
  const stem = suffix === '.wav'
  if (!suffix || typeof output !== 'string' || !isAbsolute(output) ||
      extname(output) !== suffix || output.includes('\0')) {
    throw new RenderError('Invalid export format or destination.')
  }
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > (stem ? 1 : 2)) {
    throw new RenderError('Choose the required recordings for this export.')
  }
  const args = ['-hide_banner','-nostdin','-nostats','-loglevel','error','-n','-xerror',
    '-abort_on','empty_output+empty_output_stream','-max_alloc','134217728',
    '-filter_threads','1','-filter_complex_threads','1']
  const filters = []
  const height = kind === 'video4k' ? 2160 : 1080
  const width = (kind === 'video4k' ? 3840 : 1920) / inputs.length
  const pair = inputs.length === 2
  for (const [i, input] of inputs.entries()) {
    const type = typeof input?.mime === 'string' && /^(audio|video)\/(webm|mp4)(?:\s*;|$)/i.exec(input.mime)
    const delay = input?.delayMs ?? 0
    if (!type || !(input.stream instanceof Readable) || !Number.isInteger(delay) || delay < 0 || delay > 60000) {
      throw new RenderError('Invalid recording or start delay.')
    }
    if (video && type[1].toLowerCase() !== 'video') throw new RenderError('This export needs a camera recording.')
    // No original filenames or user-supplied FFmpeg options. Each input gets
    // a separate inherited pipe and a fixed demuxer with no network access.
    const mov = type[2].toLowerCase() === 'mp4'
    args.push('-protocol_whitelist','pipe','-f',mov ? 'mov' : 'matroska',
      '-max_streams','8','-max_pixels','16777216','-threads','1',
      '-codec_whitelist','vp8,vp9,h264,hevc,av1,libdav1d,opus,libopus,vorbis,aac,mp3',
      '-thread_queue_size','16')
    if (mov) args.push('-enable_drefs','0','-use_absolute_path','0')
    if (!video) args.push('-vn')
    args.push('-i','pipe:' + (i + 3))

    // Pad the beginning, leaving any internal audio/video offset intact.
    const audio = ['aresample=48000:async=1:first_pts=0']
    if (!stem) audio.push('aformat=sample_fmts=fltp:channel_layouts=stereo')
    if (delay) audio.push('adelay=' + delay + ':all=1')
    filters.push('[' + i + ':a:0]' + audio.join(',') + '[a' + i + ']')
    if (video) {
      const start = Math.round(delay * fps / 1000)
      const panel = [
        'fps=' + fps + ':start_time=0',
        'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:force_divisible_by=2',
        'setsar=1','format=yuv420p',
        'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2:color=0x10141b',
        // hstack repeats its last frame. Give it black instead of a frozen face.
        'tpad=start=' + start + ':stop=' + Number(pair) + ':color=black'
      ]
      filters.push('[' + i + ':v:0]' + panel.join(',') + '[v' + i + ']')
    }
  }
  if (pair && video) filters.push('[v0][v1]hstack=inputs=2:shortest=0[v]')
  if (!stem) {
    const combine = pair ? '[a0][a1]amix=inputs=2:duration=longest:normalize=0,' : '[a0]'
    filters.push(combine + 'alimiter=limit=0.9:level=0:latency=1[a]')
  }
  args.push('-filter_complex',filters.join(';'),'-map_metadata','-1','-map_chapters','-1')
  if (video) args.push('-map',pair ? '[v]' : '[v0]','-c:v','libx264','-preset','veryfast',
    '-threads:v','2','-crf','20','-pix_fmt','yuv420p','-g','60','-movflags','+faststart')
  args.push('-map',stem ? '[a0]' : '[a]','-threads:a','1','-ar','48000')
  if (stem) args.push('-c:a','pcm_s16le','-rf64','auto','-f','wav')
  else args.push('-c:a',video ? 'aac' : 'libmp3lame','-b:a','192k','-f',video ? 'mp4' : 'mp3')
  return [...args, output]
}

// The job owner supplies a new path in a private working directory and owns
// removal of that directory, including any interrupted output.
export async function render({kind, inputs, output, signal}) {
  let child, closed, diskFull = false, reportedError = false, unavailable = false
  const stop = () => {
    if (child?.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    for (const input of Array.isArray(inputs) ? inputs : []) {
      if (input?.stream instanceof Readable && !input.stream.destroyed) input.stream.destroy()
    }
  }
  try {
    if (signal?.aborted) throw new RenderError('Export cancelled.')
    const args = command(kind, inputs, output)
    child = spawn('ffmpeg', args, {
      shell: false, windowsHide: true,
      env: {PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', LC_ALL: 'C'},
      stdio: ['ignore','ignore','pipe', ...inputs.map(() => 'pipe')]
    })
    closed = new Promise(resolve => {
      child.once('error', () => { unavailable = true })
      child.once('close', resolve)
    })
    if (child.pid) {
      try { setPriority(child.pid, 10) } catch { /* Optional on restricted hosts. */ }
    }
    // FFmpeg diagnostics can contain untrusted media metadata. Never expose them.
    child.stderr.on('data', chunk => {
      reportedError = true
      if (chunk.includes('No space left on device')) diskFull = true
    })
    signal?.addEventListener('abort', stop, {once:true})
    const writers = inputs.map(({stream}, i) => pipeline(stream, child.stdio[i + 3]))
    await Promise.all([...writers, closed.then(code => {
      if (code !== 0 || reportedError) throw new RenderError('Export failed.')
    })])
    if (!(await stat(output)).size) throw new RenderError('Empty export.')
    await chmod(output, 0o600)
    if (signal?.aborted) throw new RenderError('Export cancelled.')
  } catch (error) {
    stop()
    await closed
    if (signal?.aborted) throw Object.assign(new RenderError('Export cancelled.'), {name:'AbortError'})
    if (!child && error instanceof RenderError) throw error
    if (!child || unavailable) throw new RenderError('The export encoder is unavailable.')
    if (diskFull) throw new RenderError('The server ran out of space while exporting.')
    throw new RenderError('Could not render the recording. Check that the originals are complete and playable.')
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}
