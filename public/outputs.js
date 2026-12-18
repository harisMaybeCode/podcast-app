// The remote video element outlives each WebRTC connection. Route playback
// there alone so a speaker change never reopens a device or changes a take.
const picker = ':choose-output:'

export class AudioOutputs {
  constructor(remote, select, hint, media = navigator.mediaDevices) {
    this.remote = remote
    this.select = select
    this.hint = hint
    this.media = media
    this.supported = typeof remote.setSinkId === 'function'
    this.canPick = typeof media?.selectAudioOutput === 'function'
    this.devices = new Map()
    select.onchange = () => this.choose(select.value)
  }

  get id() { return this.remote.sinkId || '' }

  show(visible) {
    this.visible = visible
    this.select.closest('.device').hidden = !visible
    this.draw()
  }

  update(available) {
    this.listed = true
    this.devices.clear()
    for (const {kind, deviceId, label} of available) {
      if (kind !== 'audiooutput' || !deviceId || deviceId === 'default') continue
      this.devices.set(deviceId, label || 'Output ' + (this.devices.size + 1))
    }
    this.draw()
  }

  draw() {
    if (!this.visible) {
      this.hint.hidden = true
      return
    }
    if (this.switching) return
    const options = [new Option('System default', '')]
    const missing = this.id && !this.devices.has(this.id)
    if (this.supported) {
      for (const [id, label] of this.devices) options.push(new Option(label, id))
      // Do not silently route a private call to speakers if headphones go away.
      if (missing) options.push(new Option('Disconnected', this.id))
      if (this.canPick) options.push(new Option('Choose another output…', picker))
    }
    this.select.replaceChildren(...options)
    this.select.value = this.id
    this.select.disabled = options.length === 1
    this.select.title = this.select.selectedOptions[0]?.text || ''
    const systemOnly = this.select.disabled && (this.listed || !this.supported)
    this.hint.textContent = this.error || (missing ? 'Reconnect your audio output or choose another one.' :
      systemOnly ? 'Change audio output in your device’s sound settings.' : '')
    this.hint.hidden = !this.hint.textContent
  }

  async choose(id) {
    if (!this.supported || this.switching) return
    this.switching = this.select.disabled = true
    this.error = ''
    try {
      // Call the browser picker directly in the user gesture. Some browsers
      // reveal only the system default until an output is explicitly granted.
      const chosen = id === picker ? await this.media.selectAudioOutput() : null
      if (chosen) id = chosen.deviceId === 'default' ? '' : chosen.deviceId
      await this.remote.setSinkId(id)
      if (id && !this.devices.has(id)) this.devices.set(id, chosen?.label || 'Selected output')
    } catch (error) {
      if (error.name !== 'AbortError') {
        this.error = error.name === 'NotAllowedError' ?
          'Audio output access was not granted. Check site permissions or use your device’s sound settings.' :
          'Could not switch audio output. Check your headphones or choose another output.'
      }
    } finally {
      this.switching = false
      this.draw()
    }
  }
}
