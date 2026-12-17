// Fixed source format from the Mac helper. Worklet rendering can have its own
// clock, independent of the USB interface's nominal 48 kHz sample clock.
const inputRate = 48000
const prime = 3840 // 80 ms, typically eight packets
const target = 3600 // average fill between packets
const highWater = 7200 // reset excessive latency after a long scheduling stall
const capacity = 16384
const mask = capacity - 1

class VocasterMix extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ring = new Float32Array(capacity)
    this.read = this.written = this.error = this.gain = 0
    this.lowByte = -1
    this.playing = this.closed = false
    this.port.onmessage = ({data}) => {
      if (data === null) this.closed = true
      else if (data.byteLength) this.accept(data)
    }
  }

  accept(buffer) {
    // A socket frame can end halfway through a signed little-endian sample.
    const input = new DataView(buffer)
    let offset = 0
    if (this.lowByte !== -1) {
      this.ring[this.written++ & mask] = (this.lowByte + 256 * input.getInt8(0)) / 32768
      this.lowByte = -1
      offset++
    }
    const count = Math.floor((input.byteLength - offset) / 2)
    if (count > capacity) {
      offset += 2 * (count - capacity)
      this.written += count - capacity
    }
    for (; offset + 1 < input.byteLength; offset += 2) {
      this.ring[this.written++ & mask] = input.getInt16(offset, true) / 32768
    }
    if (offset < input.byteLength) this.lowByte = input.getUint8(offset)
    if (this.written - this.read > highWater) {
      this.read = this.written - prime
      this.error = this.gain = 0
    }
  }

  process(inputs, outputs) {
    if (this.closed) return false
    const out = outputs[0][0]
    const fill = this.written - this.read
    if (!this.playing && fill < prime) return true // Web Audio zero-initializes output
    this.playing = true

    // Smooth packet jitter over two seconds. Correct sustained clock error by
    // resampling at most 0.15% faster or slower, never by growing a delay queue.
    this.error += (fill - target - this.error) * out.length / (2 * sampleRate)
    const correction = Math.min(0.0015, Math.max(-0.0015, this.error * 0.0000015))
    const step = (inputRate / sampleRate) * (1 + correction)
    const ring = this.ring
    for (let n = 0; n < out.length; n++) {
      const remaining = this.written - this.read
      if (remaining < 3) {
        this.playing = false
        this.error = this.gain = 0
        this.read = this.written
        break
      }
      const i = Math.floor(this.read)
      const t = this.read - i
      // Cubic interpolation keeps speech harmonics intact at fractional positions.
      const a = ring[(i - 1) & mask], b = ring[i & mask]
      const c = ring[(i + 1) & mask], d = ring[(i + 2) & mask]
      const y = b + t * 0.5 * (c - a + t * (2*a - 5*b + 4*c - d + t * (3*(b-c) + d - a)))
      this.gain = Math.min(1, this.gain + 1/144, (remaining - 2)/144)
      out[n] = Math.max(-1, Math.min(1, y)) * this.gain
      this.read += step
    }
    return true
  }
}

registerProcessor('vocaster-mix', VocasterMix)
