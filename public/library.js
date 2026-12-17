const byId = id => document.getElementById(id)
const when = time => new Date(time).toLocaleString(undefined, {dateStyle:'medium',timeStyle:'short'})
const role = value => value === 'guest' ? 'Guest' : 'Host'
const path = room => '/api/rooms/' + encodeURIComponent(room.id)
function size(bytes) {
  if (bytes < 1000) return bytes + ' B'
  if (bytes < 1e6) return Math.ceil(bytes / 1000) + ' KB'
  if (bytes < 1e9) return (bytes / 1e6).toFixed(1) + ' MB'
  return (bytes / 1e9).toFixed(2) + ' GB'
}
function offset(start, take) {
  if (!Number.isFinite(start) || !Number.isFinite(take.start)) return ''
  const ms = Math.round(start - take.start)
  return ' · Start ' + (ms > 0 ? '+' : '') + ms + ' ms'
}
function node(tag, text, style) {
  const el = document.createElement(tag)
  if (text) el.textContent = text
  if (style) el.className = style
  return el
}
function file(title, description, note) {
  const line = node('div', null, 'file')
  const info = node('div', null, 'fileInfo')
  info.append(node('strong', title), node('small', description))
  if (note) info.append(node('small', note))
  line.append(info)
  return line
}
function message(text) {
  byId('fileError').hidden = !text
  byId('fileError').textContent = text || ''
}
function button(label, icon, action) {
  const el = node('button', null, 'text')
  el.type = 'button'
  el.append(node('i', null, icon), label)
  el.onclick = async () => {
    el.disabled = true
    message()
    try { await action() }
    catch (error) {
      if (error.name !== 'AbortError') message(error.message || 'Please try again.')
    } finally { el.disabled = false }
  }
  return el
}

export class Library {
  constructor({vault, rows, api, context, resume}) {
    Object.assign(this, {vault, rows, api, context, resume})
    this.drawer = byId('drawer')
    this.rooms = new Map()
    this.version = 0
    byId('dismiss').onclick = () => this.drawer.close()
    byId('serverTitle').classList.add('row')
    byId('serverTitle').append(button('Refresh', 'refresh-cw', () => this.refresh()))
  }

  open() {
    message()
    const {guest, room} = this.context()
    this.rooms.clear()
    if (room) this.rooms.set(room.id, room)
    byId('sessions').replaceChildren()
    byId('serverFiles').hidden = guest
    if (!this.drawer.open) this.drawer.showModal()
    this.update()
    return this.refresh()
  }

  update() {
    if (!this.drawer.open) return
    const {guest, room} = this.context()
    const guestRoom = guest && (room?.id || new URLSearchParams(location.hash.slice(1)).get('room'))
    const rows = [...this.rows.values()]
      .filter(row => !guest || (row.role === 'guest' && (!guestRoom || row.room === guestRoom)))
      .sort((a,b) => b.startedAt - a.startedAt)
    const container = byId('localFiles')
    const lines = rows.map(row => {
      const session = this.rooms.get(row.room)?.title || 'Session ' + row.room.slice(0,8)
      const title = (row.name || role(row.role)) + ' · ' + session
      const status = row.unreadable && row.status!=='synced' ? 'Recovery needed' : {
        synced: row.interrupted ? 'Recovered portion saved to host' : 'Saved to host',
        recording: 'Recording',
        pending: row.uploaded < row.parts ? 'Uploading' : 'Checking upload',
        interrupted: 'Interrupted',
        error: row.parts ? 'Upload failed' : 'Recording stopped'
      }[row.status]
      const pending = row.status !== 'synced' && row.parts
      const progress = pending ? ' · ' + row.uploaded + ' of ' + row.parts + ' parts confirmed' : ''
      const line = file(title, when(row.startedAt) + ' · ' + size(row.bytes), status + progress)
      const info = line.firstElementChild
      if (pending) {
        const bar = node('progress')
        bar.max = row.parts
        bar.value = row.uploaded
        bar.setAttribute('aria-label','Parts confirmed')
        info.append(bar)
      }
      if (row.error) info.append(node('small',row.error,'problem'))
      if (row.status !== 'recording' && (row.parts || row.unsaved)) {
        line.append(button(row.unsaved ? 'Save now' : 'Save copy', 'download', () => this.vault.download(row.id)))
      }
      if (row.parts && row.status !== 'synced' && (row.error || row.status !== 'recording')) {
        line.append(button('Retry', 'refresh-cw', () => this.vault.retry(row.id)))
      }
      if (!row.unsaved && (row.status === 'synced' || (!row.parts && row.status === 'error'))) {
        line.append(button('Remove', 'trash-2', () => {
          const note = row.parts ? ' The host’s copy will remain.' : ''
          if (confirm('Remove “' + title + '” from this browser?' + note)) return this.vault.remove(row.id)
        }))
      }
      return line
    })
    container.replaceChildren(...(lines.length ? lines : [node('p', 'No local recordings yet.')]))
  }

  async refresh() {
    if (!this.drawer.open) return
    const version = ++this.version
    const {guest, room, local} = this.context()
    byId('serverFiles').hidden = guest
    if (guest) return
    const container = byId('sessions')
    const expanded = new Set([...container.querySelectorAll('details[open]')].map(el => el.dataset.session))
    const initial = !container.querySelector('details')
    if (initial) container.replaceChildren(node('p','Loading sessions…'))
    let rooms, warning
    try { rooms = await this.api('/api/rooms') }
    catch (error) {
      rooms = room?.hostToken ? [room] : []
      warning = local ? error.message : 'Check your connection and sign in as the host to see all sessions.'
    }
    if (!this.drawer.open || version !== this.version || this.context().guest) return
    const current = rooms.find(r => r.id === room?.id)
    if (current) rooms = [current, ...rooms.filter(r => r !== current)]
    this.rooms = new Map(rooms.map(r => [r.id, r]))
    this.update()
    container.replaceChildren()
    if (warning) container.append(node('p',warning))
    if (!rooms.length && !warning) container.append(node('p','No sessions yet.'))
    for (const [index,r] of rooms.entries()) {
      const details = node('details')
      details.dataset.session = r.id
      const suffix = r.closed ? ' · Ended' : r === current ? ' · Current session' : ''
      details.append(node('summary', r.title + ' · ' + when(r.created) + suffix))
      if (!r.closed && !room) {
        details.append(button('Open session','arrow-right',async () => {
          await this.resume(r)
          this.drawer.close()
        }))
      }
      const files = node('div')
      details.append(files)
      container.append(details)
      details.ontoggle = () => {
        if (details.open) this.load(r,files)
      }
      details.open = initial ? index === 0 : expanded.has(r.id)
    }
  }

  async load(room, files) {
    files.replaceChildren(node('p','Loading recordings…'))
    try {
      const {takes,tracks,wav} = await this.api(path(room) + '/tracks', {token: room.hostToken})
      if (!files.isConnected || this.context().guest) return
      files.replaceChildren()
      if (!takes.length) files.append(node('p','No takes yet.'))
      for (let i = takes.length - 1; i >= 0; i--) {
        const take = takes[i]
        files.append(node('h3','Take ' + (i + 1) + ' · ' + when(take.start)))
        if (take.guestLeftAt) files.append(node('p','The guest left before the host finished. Their file ends earlier.'))
        const video = tracks.filter(t => t.take === take.id)
        const audio = wav.filter(t => t.take === take.id)
        if (video.length || audio.length) files.append(node('p','Start times are estimates relative to the take.'))
        for (const speaker of room.mode === 'remote' ? ['host','guest'] : ['host']) {
          const matching = video.filter(t => t.role === speaker)
          if (!matching.length) files.append(file(role(speaker) + ' video','Waiting for upload'))
          for (const t of matching) {
            const title = (t.name ? t.name + ' · ' : '') + role(t.role) + ' video'
            const info = (t.archived ? 'Archived' : t.complete ? 'WebM' : 'Incomplete upload') + ' · ' + size(t.bytes) + offset(t.startedAt,take)
            const note = t.interrupted ? 'Recording interrupted. Check the end of the file.'
              : !t.complete && !t.archived ? 'Received ' + t.parts + ' parts so far. The full file has not been confirmed.' : ''
            const line = file(title,info,note)
            if (t.complete) line.append(this.download(room, '/tracks/' + encodeURIComponent(t.id) + '/download'))
            files.append(line)
          }
        }
        for (const t of audio) {
          const line = file(role(t.speaker) + ' mic', 'WAV · ' + size(t.size) + offset(take.wavStart,take))
          line.append(this.download(room, '/wav/' + encodeURIComponent(t.take) + '/' + encodeURIComponent(t.speaker)))
          files.append(line)
        }
        if (take.isolated && audio.length < 2) files.append(node('p','The separate microphone files are not both available yet.'))
      }
    } catch (error) {
      files.replaceChildren(node('p', error.message), button('Retry','refresh-cw',() => this.load(room,files)))
    }
  }

  download(room, suffix) {
    return button('Download','download',async () => {
      // The HttpOnly cookie is scoped to this room. Let the browser stream the
      // attachment without putting a token in the URL or buffering it in RAM.
      await this.api(path(room) + '/download',{method:'POST',token:room.hostToken})
      const link = node('a')
      link.href = path(room) + suffix
      link.download = ''
      link.click()
    })
  }
}
