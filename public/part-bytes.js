// Old recordings may contain Blob slices backed by browser-managed files.
// Read and validate each one separately. Never let a stalled read hold the
// upload lock indefinitely, or treat an empty read as a successful part.
const limit = 4 * 1024 * 1024

function bounded(signal, read) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', abort, {once:true})
  const timer = setTimeout(() => controller.abort(new DOMException('Reading timed out.', 'TimeoutError')), 15000)
  const local = controller.signal
  return Promise.race([
    new Promise((_, reject) => local.addEventListener('abort', () => reject(local.reason), {once:true})),
    Promise.resolve().then(() => read(local))
  ]).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  })
}

function fromReader(blob, signal) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    signal.addEventListener('abort', () => reader.abort(), {once:true})
    reader.readAsArrayBuffer(blob)
  })
}

async function fromURL(blob, signal) {
  const url = URL.createObjectURL(blob)
  try {
    const response = await fetch(url, {signal})
    if (!response.ok) throw Error('Could not read the local file.')
    return await response.arrayBuffer()
  } finally { URL.revokeObjectURL(url) }
}

export async function partBytes(part, signal, group) {
  signal?.throwIfAborted()
  if (part instanceof ArrayBuffer && part.byteLength > 0 && part.byteLength <= limit) return part
  if (part instanceof Blob && part.size <= limit) {
    for (const read of [blob => blob.arrayBuffer(), fromReader, fromURL]) {
      try {
        const bytes = await bounded(signal, local => read(part, local))
        if (group && bytes instanceof ArrayBuffer && bytes.byteLength > limit) {
          const restored=await restoreSlice(bytes,part.size,group,signal)
          if (restored) return restored
          break
        }
        if (bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= limit &&
            (!part.size || bytes.byteLength === part.size)) return bytes
      } catch {
        signal?.throwIfAborted()
      }
    }
  }
  throw Error('Could not read a complete part from this device.')
}

// Older versions stored each encoder event as adjacent 4 MiB Blob slices,
// followed by the remaining bytes. In WebKit a restored slice can advertise
// the right .size but read back the *entire* event. Recover only when one
// unambiguous group of neighboring records accounts for every byte.
async function restoreSlice(buffer, size, {index,count,readAt}, signal) {
  const length=buffer.byteLength
  const pieces=Math.ceil(length / limit)
  if (pieces<2 || pieces>16 || !size) return
  const full=new Uint8Array(buffer)
  let match
  for (let position=0; position<pieces; position++) {
    const start=index-position
    if (start<0 || start+pieces>count || size!==Math.min(limit,length-position*limit)) continue
    let valid=true
    for (let j=0; j<pieces; j++) {
      if (j===position) continue
      const neighbor=await readAt(start+j)
      const expected=Math.min(limit,length-j*limit)
      if (!(neighbor instanceof Blob) || neighbor.size!==expected) { valid=false; break }
      const other=new Uint8Array(await bounded(signal,()=>neighbor.arrayBuffer()))
      const offset=other.length===length?0:j*limit
      if (other.length!==length && other.length!==expected) { valid=false; break }
      for (let k=0; k<other.length; k++) {
        if (other[k]!==full[offset+k]) { valid=false; break }
      }
      if (!valid) break
    }
    if (!valid) continue
    if (match!==undefined) throw Error('Ambiguous recording slices.')
    match=position*limit
  }
  if (match!==undefined) return buffer.slice(match,match+size)
}
