// Sample confirmed data only. Parallel requests can finish out of order or
// arrive in bursts, so use a rolling window rather than timing the last part.
const windowMs = 20000
const idleMs = 30000

function remaining(seconds) {
  if (seconds < 60) return 'About ' + Math.max(5, Math.round(seconds / 5) * 5) + ' sec left'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return 'About ' + minutes + ' min left'
  return 'About ' + Math.floor(minutes / 60) + ' hr' + (minutes % 60 ? ' ' + minutes % 60 + ' min' : '') + ' left'
}

export class UploadMeter {
  constructor(clock = () => performance.now()) {
    this.clock = clock
    this.samples = new Map()
  }

  local(row) {
    const {id, parts, uploaded, bytes, uploadedBytes, status} = row
    if (row.deleted || status === 'synced') {
      this.samples.delete(id)
      return {percent:100, label:''}
    }
    // Older backups only tracked part counts. Never pretend those are bytes.
    const exact = Number.isSafeInteger(uploadedBytes) && uploadedBytes >= 0 && uploadedBytes <= bytes
    return this.observe(id, exact ? uploadedBytes : uploaded, exact ? bytes : parts,
      {exact, recording:status === 'recording', error:!!row.error})
  }

  remote(track) {
    if (track.complete || track.archived) {
      this.samples.delete(track.id)
      return {percent:100, label:''}
    }
    return this.observe(track.id, track.bytes, track.expectedBytes)
  }

  observe(id, count, total, {exact = true, recording = false, error = false} = {}) {
    const now = this.clock()
    let points = this.samples.get(id)
    const last = points?.at(-1)
    if (!last || count < last.count || last.exact !== exact ||
        (count > last.count && now - last.at >= idleMs)) {
      points = []
      this.samples.set(id, points)
    }
    if (points.at(-1)?.count !== count) points.push({count, at:now, exact})
    // Retain one point before the window, including on slow connections.
    while (points.length > 2 && points[1].at <= now - windowMs) points.shift()
    if (!total || total < count) return {percent:0, label:''}
    const percent = Math.floor(100 * count / total)
    if (recording) return {percent, label:''}
    if (count === total) return {percent, label:'Verifying upload…'}
    const prefix = percent + '% · '
    if (error) return {percent, label:percent + '%'}
    if (now - points.at(-1).at >= idleMs) return {percent, label:prefix + 'Waiting for more data…'}
    const elapsed = now - points[0].at
    const delta = count - points[0].count
    if (elapsed < 2000 || !delta) return {percent, label:prefix + 'Calculating time…'}
    const rate = 1000 * delta / elapsed
    const speed = exact ? ' · ' + (rate < 12500 ? '<0.1' : (rate * 8 / 1e6).toFixed(1)) + ' Mbps' : ''
    return {percent, label:prefix + remaining((total - count) / rate) + speed}
  }
}

export const deviceUploads = new UploadMeter()
export const studioUploads = new UploadMeter()
