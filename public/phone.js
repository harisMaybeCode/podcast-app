function element(tag, id, text) {
  const item = document.createElement(tag)
  if (id) item.id = id
  if (text) item.textContent = text
  return item
}
function button(id, label, style, onClick) {
  const item = element('button', id, label)
  item.type = 'button'
  item.className = style
  item.onclick = onClick
  return item
}

export class PhoneTest {
  constructor(api, notify) {
    this.api = api
    this.notify = notify
    this.root = document.getElementById('phoneTest')
    this.root.setAttribute('aria-label', 'Phone guest test')
    this.help = element('p', 'phoneHelp', 'Short tests only. The invite uses localhost.run. Video transfers directly to this Mac. Use headphones.')
    this.start = button('phoneStart','Test on phone','wide',() => this.request('start'))
    this.start.setAttribute('aria-describedby','phoneHelp')
    this.live = element('div','phoneLive')
    this.qr = element('img','phoneQR')
    this.qr.alt = 'Scan this private QR code with the guest phone to join'
    this.qr.draggable = false
    this.copy = button('phoneCopy','Copy phone link','text',() => this.copyLink())
    this.stop = button('phoneStop','Stop phone link','text',() => this.request('stop'))
    const controls = element('div','phoneControls')
    this.scan = element('strong',null,'Scan to join')
    controls.append(this.scan,this.copy,this.stop)
    this.live.append(this.qr,controls)
    this.manual = element('input','phoneManual')
    this.manual.readOnly = true
    this.manual.autocomplete = 'off'
    this.manual.setAttribute('aria-label','Private phone invitation')
    this.reminder = element('p','phoneKeep','Stay in the room on both devices until the phone says Upload complete.')
    this.stop.setAttribute('aria-describedby','phoneKeep')
    this.error = element('p','phoneError')
    this.error.setAttribute('role','status')
    this.retry = button('phoneCheck','Check phone link','text',() => this.request('check'))
    this.root.replaceChildren(this.help,this.start,this.live,this.manual,this.reminder,this.error,this.retry)
  }

  render({enabled,room,active,connected}) {
    const next = enabled && room?.hostToken && room?.guestToken ? room : null
    this.root.hidden = !next
    this.active = !!active
    this.connected = connected
    if (this.room?.id !== next?.id || this.room?.guestToken !== next?.guestToken) {
      // Ignore stale responses after leaving or switching rooms. Never start a
      // tunnel on render, including when restoring an existing test session.
      this.room = next && {id:next.id,hostToken:next.hostToken,guestToken:next.guestToken}
      this.pending = null
      this.error.textContent = ''
      this.clearLink()
      if (next) void this.request('check')
    }
    if (next) this.draw()
  }

  started(take) {
    this.take=take
    this.reminder.textContent='Receiving guest video. Stay in the room on both devices until the upload finishes.'
  }

  received(take) {
    if(this.take===take) this.reminder.textContent='Guest video saved to this Mac. Check both tracks in Recordings.'
  }

  clearLink() {
    this.take=null
    this.reminder.textContent='Stay in the room on both devices until the phone says Upload complete.'
    clearTimeout(this.copiedTimer)
    this.link = ''
    this.qr.removeAttribute('src')
    this.manual.hidden = true
    this.manual.value = ''
    this.copy.textContent = 'Copy phone link'
  }

  draw() {
    const busy = !!this.pending
    const blocked = busy || this.active || !this.connected
    const failed = !!this.error.textContent
    this.root.setAttribute('aria-busy',String(busy))
    this.help.hidden = !!this.link
    this.start.hidden = !!this.link || failed
    this.start.disabled = blocked
    this.start.textContent = this.pending === 'start' ? 'Creating phone link…' :
      this.pending === 'check' ? 'Checking phone link…' : 'Test on phone'
    this.live.hidden = this.reminder.hidden = !this.link
    this.copy.disabled = this.stop.disabled = blocked
    this.stop.textContent = this.pending === 'stop' ? 'Stopping…' : 'Stop phone link'
    this.error.hidden = this.retry.hidden = !failed
    this.retry.disabled = busy || !this.connected
  }

  async request(action) {
    const room = this.room
    const check = action === 'check'
    if (!room || this.pending || (!check && (this.active || !this.connected))) return
    if (action === 'stop' && !confirm('Stop the phone link? Any unfinished phone uploads will stop. Check that the phone says Upload complete first.')) return
    this.pending = action
    this.error.textContent = ''
    this.draw()
    try {
      const path = '/api/rooms/' + encodeURIComponent(room.id) + '/phone' + (action === 'stop' ? '/stop' : '')
      const result = await this.api(path,{method:check ? 'GET' : 'POST',token:room.hostToken})
      if (room !== this.room) return
      if (action === 'stop' || (check && result.origin === null)) {
        this.clearLink()
      } else {
        const {origin,protocol} = new URL(result.origin)
        if (protocol !== 'https:' || origin !== result.origin) throw new Error('The studio returned an invalid phone link.')
        this.clearLink()
        this.link = origin + '/#' + new URLSearchParams({room:room.id,guest:room.guestToken})
        if (result.qr?.startsWith('data:image/png;base64,')) {
          this.scan.hidden = false
          this.qr.src = result.qr
        } else {
          this.scan.hidden = true
          this.error.textContent = 'QR code unavailable. Copy the phone link instead.'
        }
      }
    } catch (error) {
      if (room === this.room) this.error.textContent = error.message || 'Could not check the phone link.'
    } finally {
      if (room === this.room) {
        this.pending = null
        this.draw()
      }
    }
  }

  async copyLink() {
    const link = this.link
    if (!link || this.copy.disabled) return
    try {
      await navigator.clipboard.writeText(link)
      if (this.link !== link) return
      this.copy.textContent = 'Link copied'
      clearTimeout(this.copiedTimer)
      this.copiedTimer = setTimeout(() => { this.copy.textContent = 'Copy phone link' }, 2000)
    } catch {
      if (this.link !== link) return
      this.manual.value = link
      this.manual.hidden = false
      this.manual.focus()
      this.manual.select()
      this.notify('Copy the selected private link and share it only with your guest.')
    }
  }
}
