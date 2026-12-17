// The isolated take uses only the native mix. The ordinary preview microphone
// and the computer's speakers are never part of this Web Audio graph.
export class NativeMix {
  constructor(onProblem = () => {}) {
    this.onProblem = onProblem
    this.received = 0
    this.lastPacket = -Infinity
    this.closed = this.warned = false
  }

  async prepare() {
    if (this.closed) return false
    if (this.setup) return this.setup
    this.setup = this.open()
    return this.setup
  }

  async open() {
    let timer
    try {
      const context = this.context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'})
      const module = new URL('./mix-worklet.js', import.meta.url)
      await Promise.race([
        Promise.all([context.resume(), context.audioWorklet.addModule(module)]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Audio setup timed out.')), 5000)
        })
      ])
      if (this.closed) return false
      this.node = new AudioWorkletNode(context, 'vocaster-mix', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1]
      })
      this.node.onprocessorerror = () => {
        this.failed = true
        this.problem('The Vocaster mix stopped. Check the separate WAV files.')
      }
      this.destination = context.createMediaStreamDestination()
      this.destination.channelCount = 1
      this.node.connect(this.destination)
      return true
    } catch {
      this.problem('Could not start the Vocaster mix. Enable browser audio and try again.')
      this.close()
      return false
    } finally { clearTimeout(timer) }
  }

  problem(message) {
    if (this.warned || this.closed) return
    this.warned = true
    this.onProblem(message)
  }

  push(buffer) {
    if (this.closed || !this.node || this.failed || !buffer?.byteLength) return
    if (this.context.state !== 'running') return
    try {
      const count = buffer.byteLength
      this.node.port.postMessage(buffer, [buffer])
      this.received += count
      this.lastPacket = performance.now()
      this.warned = false
    } catch {
      this.problem('Could not process Vocaster audio. Check the separate WAV files.')
    }
  }

  ready() {
    return !this.closed && !this.failed && this.received >= 2 &&
      this.context?.state === 'running' && performance.now() - this.lastPacket < 500
  }

  stream(videoTrack) {
    if (!this.ready()) throw new Error('No live Vocaster mix. Check the USB connection and try again.')
    const [audio] = this.destination.stream.getAudioTracks()
    clearInterval(this.watchdog)
    this.watchdog = setInterval(() => {
      if (!this.ready() || audio.readyState !== 'live') {
        this.problem('Vocaster audio has stopped reaching the video. Check the separate WAV files.')
      }
    }, 200)
    return new MediaStream([videoTrack, audio])
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.watchdog)
    if (this.node) {
      this.node.onprocessorerror = null
      this.node.disconnect()
      this.node.port.postMessage(null)
      this.node.port.close()
    }
    this.destination?.stream.getAudioTracks().forEach(track => track.stop())
    this.context?.close().catch(() => {})
  }
}
