import { randomBytes, randomUUID } from 'node:crypto'

function fail(status, message) {
  throw Object.assign(Error(message), { status })
}

// A host sees only request IDs. Only the guest's separate ticket can fetch
// an invitation. The server checks room ownership and occupancy before decide.
export function createLobby(now = Date.now) {
  const entries = new Map()
  function current() {
    const time = now()
    for (const [ticket, row] of entries) {
      if (row.expires <= time) entries.delete(ticket)
    }
    return [...entries.values()]
  }
  function reserved(room) {
    return current().some(row => row.status === 'admitted' && row.room === room)
  }
  return {
    request(name, ip) {
      name = typeof name === 'string' ? name.trim() : ''
      if (!name || name.length > 48 || /[\p{Cc}\p{Bidi_Control}]/u.test(name) || !/[^\p{Cf}\s]/u.test(name)) {
        fail(400, 'Enter a name of up to 48 characters.')
      }
      const active = current()
      if (active.length >= 32 || active.filter(row => row.ip === ip).length >= 4) {
        fail(429, 'Too many requests. Wait a minute before trying again.')
      }
      const ticket = randomBytes(32).toString('base64url')
      entries.set(ticket, { id: randomUUID(), name, ip, status: 'waiting', expires: now() + 45000 })
      return { ticket }
    },
    poll(ticket) {
      current()
      const row = entries.get(ticket)
      if (!row) fail(410, 'This request expired. Please join again.')
      if (row.status === 'waiting') row.expires = now() + 45000
      if (row.status === 'admitted') return { status: row.status, room: row.room, guest: row.guest }
      return { status: row.status }
    },
    cancel(ticket) {
      entries.delete(ticket)
    },
    list() {
      return current().filter(row => row.status === 'waiting').map(({ id, name }) => ({ id, name }))
    },
    reserved,
    decide(id, admit, room, guest) {
      const row = current().find(row => row.id === id && row.status === 'waiting')
      if (!row) fail(410, 'This guest is no longer waiting.')
      if (typeof admit !== 'boolean') fail(400, 'Choose admit or decline.')
      if (admit) {
        if (!room || !guest) fail(400, 'A guest invitation is required.')
        if (reserved(room)) fail(409, 'A guest is already joining this room.')
        Object.assign(row, { status: 'admitted', room, guest })
      } else row.status = 'declined'
      // Permit retries after a lost response, without extending the reservation.
      row.expires = now() + 20000
    },
    clearRoom(room) {
      for (const [ticket, row] of entries) {
        if (row.status === 'admitted' && row.room === room) entries.delete(ticket)
      }
    },
  }
}
