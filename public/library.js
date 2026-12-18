import {deviceUploads, studioUploads} from './upload-progress.js'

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
function uploadNote(track) {
  return studioUploads.remote(track).label || 'Received ' + track.parts + ' parts so far. The full file has not been confirmed.'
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

function projectActions(library, room) {
  const panel = node('div',null,'projectActions')
  const info = node('div')
  const total = node('strong','Checking project size…','projectSize')
  const reason = node('small')
  reason.setAttribute('role','status')
  const remove = node('button',null,'text deleteProject')
  remove.type = 'button'
  remove.disabled = true
  remove.append(node('i',null,'trash-2'),'Delete project')
  info.append(total,reason)
  panel.append(info,remove)
  let project, problem, deleting = false, checking = false, writes = 0, revision = 0
  const active = () => panel.isConnected && panel.closest('details[data-session]')?.open &&
    library.drawer.open && !library.context().guest

  function update() {
    const unsynced = [...library.rows.values()].find(row => row.room === room.id &&
      (row.unsaved || (row.status !== 'synced' && !(row.status === 'error' && !row.parts && !row.bytes))))
    const blocked = project?.canDelete !== true || project.revision == null
    const note = problem || (blocked && project ? project.reason || 'This project cannot be deleted yet.'
      : unsynced?.unsaved ? 'Save the unsaved recording on this device first.'
      : unsynced ? 'Finish uploading the recordings on this device first.' : '')
    remove.disabled = checking || deleting || writes > 0 || blocked || !!unsynced
    if (reason.textContent !== note) reason.textContent = note
  }
  async function refresh() {
    if (!active()) return
    const check = ++revision
    checking = true
    remove.disabled = true
    try {
      const current = await library.api(path(room) + '/project',{token:room.hostToken})
      if (check !== revision || !active()) return
      project = current
      problem = ''
      total.textContent = size(project.bytes) + ' in studio · ' + project.takes + (project.takes === 1 ? ' take' : ' takes')
    } catch (error) {
      if (check !== revision || !active()) return
      project = null
      total.textContent = 'Project size unavailable'
      problem = (error.message || 'Could not check the project.') + ' Refresh to try again.'
    }
    checking = false
    update()
    if (!remove.disabled) return project
  }
  remove.onclick = async () => {
    if (remove.disabled || !active()) return
    message()
    // Recheck the scope before confirming. The server must reject a stale revision.
    const current = await refresh()
    if (!current || !active()) return
    const partials = current.incomplete > 0 ? 'This includes ' + current.incomplete +
      (current.incomplete === 1 ? ' incomplete upload. ' : ' incomplete uploads. ') : ''
    const revoke = !room.closed && room.mode === 'remote' ? 'The guest link will stop working. ' : ''
    if (!confirm('Permanently delete “' + room.title + '” from ' + when(room.created) + ' (' + size(current.bytes) + ')?\n\n' +
      'This deletes all takes, videos, audio files and exports for this project from the studio, ' +
      'plus its synced copies in this browser on this device. ' + partials + revoke + '\n\n' +
      'Downloaded files and copies on other devices stay untouched. This cannot be undone.')) return
    deleting = true
    update()
    try {
      await library.deleteProject(room,current.revision)
    } catch (error) {
      deleting = false
      if (!active()) return
      await refresh()
      reason.textContent = error.message || 'Could not delete the project. Refresh to try again.'
      return
    }
    panel.closest('details[data-session]')?.remove()
    for (const key of library.openExports) {
      if (key.startsWith(path(room) + '/exports/')) library.openExports.delete(key)
    }
    await library.refresh()
  }
  function writing(started) {
    writes += started ? 1 : -1
    if (writes) update()
    else void refresh()
  }
  return {panel,refresh,update,writing}
}

function takeExports(library, room, take, number, project) {
  const remote = room.mode === 'remote'
  const layout = remote ? 'Side by side' : 'Single camera'
  const formats = {
    host: ['WAV', remote ? 'Host audio' : 'Audio track'],
    guest: ['WAV', 'Guest audio'],
    mix: ['MP3', remote ? 'Both voices' : 'Audio track'],
    video: ['MP4', '1080p video', layout],
    video4k: ['MP4', '4K video', layout + ' · Large file, slow to prepare']
  }
  const suffix = '/exports/' + encodeURIComponent(take.id)
  const endpoint = path(room) + suffix
  const panel = node('details',null,'takeExports')
  panel.dataset.take = take.id
  const summary = node('summary')
  summary.append(node('i',null,'audio-lines'),node('span','Audio & video exports'),
    node('small','WAV · MP3 · MP4'),node('i',null,'chevron-down'))
  summary.setAttribute('aria-label','Audio & video exports for take ' + number)
  const list = node('div',null,'exportList')
  const notice = node('p',null,'exportNotice')
  notice.setAttribute('role','status')
  panel.append(summary,node('p','Exports are created only when requested and stay until you remove them. Originals stay untouched.'),notice,list)

  const active = () => panel.isConnected && panel.open && panel.closest('details[data-session]')?.open &&
    library.drawer.open && !library.context().guest
  const pending = new Set()
  let timer, revision = 0, preparing = false
  async function changeExport(kind, remove = false) {
    if (!active() || pending.has(kind)) return
    const [format,title] = formats[kind]
    if (remove && !confirm('Remove the ' + title + ' ' + format + ' export for take ' + number +
      '? Your original recordings will stay untouched.')) return
    pending.add(kind)
    project.writing(true)
    try {
      await library.api(endpoint + '/' + kind + (remove?'/remove':''),{method:'POST',token:room.hostToken})
    } finally {
      pending.delete(kind)
      await refresh()
      project.writing(false)
    }
  }

  function render(item) {
    const {kind,status,bytes} = item
    const [format,title,description] = formats[kind]
    let row = list.querySelector('[data-kind="' + kind + '"]')
    if (!row) {
      row = node('div',null,'exportRow')
      row.dataset.kind = kind
      row.setAttribute('aria-live','polite')
      row.setAttribute('aria-atomic','true')
      list.append(row)
    }
    // Keep focus on unrelated actions while other exports progress.
    const state = JSON.stringify([status,bytes,item.message])
    if (row.dataset.state === state || pending.has(kind)) return
    row.dataset.state = state
    row.dataset.status = status
    const info = node('div')
    info.append(node('strong',title))
    if (description) info.append(node('small',description))
    if (item.message) info.append(node('small',item.message))
    if (status === 'ready') info.append(node('small',Number.isFinite(bytes)?'Ready · ' + size(bytes):'Ready','exportReady'))
    row.replaceChildren(node('span',format,'exportFormat'),info)
    const actions = node('div',null,'exportActions')
    let action
    if (status === 'ready') action = library.download(room,suffix + '/' + kind)
    else if (status === 'available' || status === 'failed') {
      const failed = status === 'failed'
      if (failed && !item.message) info.append(node('small','Preparation failed.'))
      action = button(failed?'Retry':'Prepare',failed?'refresh-cw':'arrow-right',()=>changeExport(kind))
    }
    if (action) {
      action.setAttribute('aria-label',action.textContent + ' ' + title + ' ' + format + ' for take ' + number)
      actions.append(action)
      if (status === 'ready') {
        const clear = button('Clear','trash-2',()=>changeExport(kind,true))
        clear.classList.add('clearExport')
        clear.setAttribute('aria-label','Clear ' + title + ' ' + format + ' export for take ' + number)
        clear.title = 'Remove export'
        actions.append(clear)
      }
      row.append(actions)
    } else {
      const progress = {waiting:'Waiting for uploads',queued:'Queued',processing:'Preparing…'}
      row.append(node('span',progress[status] || 'Unavailable','exportState'))
    }
  }

  async function refresh() {
    clearTimeout(timer)
    if (!active()) return
    const check = ++revision
    if (!list.childElementCount) notice.textContent = 'Checking formats…'
    try {
      const {items} = await library.api(endpoint,{token:room.hostToken})
      if (check !== revision || !active()) return
      const rows = new Map(items.map(item=>[item.kind,item]))
      for (const row of [...list.children]) {
        if (!rows.has(row.dataset.kind)) row.remove()
      }
      for (const kind of Object.keys(formats)) {
        if (rows.has(kind)) render(rows.get(kind))
      }
      notice.textContent = list.childElementCount ? '' : 'No exports available for this take.'
      const busy = items.some(item=>['queued','processing'].includes(item.status))
      if (preparing && !busy) void project.refresh()
      preparing = busy
      if (busy) timer = setTimeout(refresh,2500)
    } catch (error) {
      if (check !== revision || !active()) return
      notice.replaceChildren(node('span',error.message || 'Could not check the exports.'),
        button('Check again','refresh-cw',refresh))
    }
  }
  panel.ontoggle = () => {
    if (panel.open) {
      library.openExports.add(endpoint)
      void refresh()
    } else {
      library.openExports.delete(endpoint)
      clearTimeout(timer)
      revision++
    }
  }
  panel.open = library.openExports.has(endpoint)
  return panel
}

export class Library {
  constructor({vault, rows, api, context, resume, deleteProject}) {
    Object.assign(this, {vault, rows, api, context, resume, deleteProject})
    this.drawer = byId('drawer')
    this.rooms = new Map()
    this.projects = new Map()
    this.drawer.addEventListener('close',()=>{ if (!this.drawer.open) this.projects.clear() })
    this.openExports = new Set()
    this.version = 0
    byId('dismiss').onclick = () => this.drawer.close()
    byId('serverTitle').classList.add('row')
    byId('serverTitle').append(button('Refresh', 'refresh-cw', () => this.refresh()))
  }

  open() {
    message()
    const {guest, room} = this.context()
    this.rooms.clear()
    this.projects.clear()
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
    if (!guest) for (const project of this.projects.values()) project.update()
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
      const estimate = pending && deviceUploads.local(row).label
      const progress = pending ? ' · ' + row.uploaded + ' of ' + row.parts + ' parts confirmed' +
        (estimate ? ' · ' + estimate : '') : ''
      const line = file(title, when(row.startedAt) + ' · ' + size(row.bytes), status + progress)
      const info = line.firstElementChild
      if (pending) {
        const bar = node('progress')
        bar.max = 100
        bar.value = deviceUploads.local(row).percent
        bar.setAttribute('aria-label','Upload progress')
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
    const expanded = new Set([...container.querySelectorAll('details[data-session][open]')].map(el => el.dataset.session))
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
    this.projects.clear()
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
      const project = room.hostToken && projectActions(this,room)
      const uploading = new Map()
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
              : !t.complete && !t.archived ? uploadNote(t) : ''
            const line = file(title,info,note)
            if (!t.complete && !t.archived) uploading.set(t.id, line.firstElementChild)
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
        if (project) files.append(takeExports(this,room,take,i + 1,project))
      }
      if (project) {
        files.append(project.panel)
        this.projects.set(room.id,project)
        void project.refresh()
      }
      if (uploading.size) this.followUploads(room, files, uploading)
    } catch (error) {
      files.replaceChildren(node('p', error.message), button('Retry','refresh-cw',() => this.load(room,files)))
    }
  }

  // Keep the open project up to date if the host left the room. Only
  // refresh the affected labels so an open export or download stays usable.
  followUploads(room, files, uploading) {
    const visible = () => this.drawer.open && !this.context().guest &&
      files.closest('details')?.open && uploading.values().next().value.isConnected
    const poll = async () => {
      if (!visible()) return
      try {
        const {tracks} = await this.api(path(room) + '/tracks', {token:room.hostToken})
        if (!visible()) return
        for (const track of tracks) {
          const info = uploading.get(track.id)
          if (!info) continue
          if (track.complete || track.archived) return this.load(room, files)
          info.children[1].textContent = 'Incomplete upload · ' + size(track.bytes)
          info.lastElementChild.textContent = uploadNote(track)
        }
      } catch {
        for (const info of uploading.values()) info.lastElementChild.textContent = 'Waiting for the studio to reconnect…'
      }
      if (visible()) setTimeout(poll, 4000)
    }
    setTimeout(poll, 4000)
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
