import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLobby } from '../lobby.js'

test('only the separate polling ticket receives an admitted invitation', () => {
  const lobby = createLobby()
  const { ticket } = lobby.request('  Zaïd  ', 'a')
  const second = lobby.request('Zaïd', 'a').ticket
  const [{ id }, other] = lobby.list()
  assert.notEqual(id, other.id)
  assert.notEqual(ticket, second)
  assert.deepEqual(lobby.list(), [{ id, name: 'Zaïd' }, { id: other.id, name: 'Zaïd' }])
  assert.throws(() => lobby.poll(id), { status: 410 })
  assert.throws(() => lobby.decide(ticket, true, 'one', 'invite'), { status: 410 })
  assert.deepEqual(lobby.poll(ticket), { status: 'waiting' })
  lobby.decide(id, true, 'one', 'invite')
  assert.deepEqual(lobby.poll(ticket), { status: 'admitted', room: 'one', guest: 'invite' })
  assert.throws(() => lobby.decide(id, false), { status: 410 })
  assert.deepEqual(lobby.list(), [other])
  assert.deepEqual(lobby.poll(second), { status: 'waiting' })
  lobby.decide(other.id, false)
  assert.deepEqual(lobby.poll(second), { status: 'declined' })
  assert.deepEqual(lobby.list(), [])
})

test('one reservation per room, released by cancellation, join or closure', () => {
  const lobby = createLobby()
  const a = lobby.request('A', 'a').ticket
  const b = lobby.request('B', 'b').ticket
  const c = lobby.request('C', 'c').ticket
  const [first, second, third] = lobby.list()
  lobby.decide(first.id, true, 'one', 'invite')
  assert.throws(() => lobby.decide(second.id, true, 'one', 'invite'), { status: 409 })
  assert.equal(lobby.reserved('one'), true)
  lobby.decide(third.id, true, 'two', 'another')
  lobby.cancel(a)
  assert.equal(lobby.reserved('one'), false)
  assert.throws(() => lobby.poll(a), { status: 410 })
  lobby.decide(second.id, true, 'one', 'invite')
  lobby.clearRoom('one')
  assert.throws(() => lobby.poll(b), { status: 410 })
  assert.equal(lobby.reserved('one'), false)
  assert.equal(lobby.poll(c).room, 'two')
})

test('only pending requests extend on polling, never on a host refresh', () => {
  let time = 0
  const lobby = createLobby(() => time)
  const a = lobby.request('A', 'a').ticket
  const b = lobby.request('B', 'b').ticket
  const c = lobby.request('C', 'c').ticket
  const [first, second, third] = lobby.list()
  time = 44000
  lobby.poll(b)
  lobby.poll(c)
  assert.equal(lobby.list().length, 3)
  time = 45000
  assert.throws(() => lobby.decide(first.id, true, 'one', 'invite'), { status: 410 })
  assert.throws(() => lobby.poll(a), { status: 410 })
  lobby.decide(second.id, true, 'one', 'invite')
  lobby.decide(third.id, false)
  time += 19999
  assert.equal(lobby.poll(b).status, 'admitted')
  assert.equal(lobby.poll(c).status, 'declined')
  time++
  assert.equal(lobby.reserved('one'), false)
  for (const ticket of [b, c]) assert.throws(() => lobby.poll(ticket), { status: 410 })
})

test('names, decisions and pending entries are bounded', () => {
  let time = 0
  const lobby = createLobby(() => time)
  for (const name of ['', '   ', null, {}, 'x'.repeat(49), 'A\nB', '\u200b', 'A\u202eB']) {
    assert.throws(() => lobby.request(name, 'a'), { status: 400 })
  }
  for (let i = 0; i < 4; i++) lobby.request('A', 'a')
  const [{ id }] = lobby.list()
  assert.throws(() => lobby.decide(id, 'false', 'one', 'invite'), { status: 400 })
  assert.throws(() => lobby.decide(id, true), { status: 400 })
  assert.throws(() => lobby.request('A', 'a'), { status: 429 })
  for (let i = 0; i < 28; i++) lobby.request('B', String(i))
  assert.throws(() => lobby.request('C', 'c'), { status: 429 })
  time += 45000
  assert.deepEqual(lobby.list(), [])
  lobby.request('A', 'a')
})
