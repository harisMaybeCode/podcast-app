import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const digest = value => createHash('sha256').update(value).digest()
const lifetime = 12 * 60 * 60 * 1000
const windowMs = 5 * 60 * 1000

// Keep the cost fixed by version. Each in-flight check uses about 64 MiB.
function passwordDigest(password, salt) {
  return derive(password, salt, 32, {N: 65536, r: 8, p: 2, maxmem: 96 * 1024 ** 2})
}

export async function hashHostPassword(password) {
  const salt = randomBytes(16)
  const hash = await passwordDigest(password, salt)
  return 'scrypt-v1:' + salt.toString('hex') + ':' + hash.toString('hex')
}

function deny(status, message) {
  throw Object.assign(new Error(message), {status})
}

export function createHostAuth({key, passwordHash}) {
  const enabled = typeof key === 'string' && key.length >= 32
  const keyDigest = enabled && digest(key)
  const parts = passwordHash && /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(passwordHash)
  if (passwordHash && !parts) throw new Error('Invalid STUDIO_PASSWORD_HASH format.')
  const salt = parts && Buffer.from(parts[1], 'hex')
  const expected = parts && Buffer.from(parts[2], 'hex')
  const isKey = value => enabled && typeof value === 'string' && timingSafeEqual(digest(value), keyDigest)
  // Changing either credential revokes all previously issued web sessions.
  const sign = payload => createHmac('sha256', key).update('gah:host:v1\0')
    .update(passwordHash || '').update('\0').update(payload).digest('base64url')

  function valid(bearer) {
    if (!enabled || typeof bearer !== 'string') return false
    if (isKey(bearer)) return true
    const token = /^(host1\.(\d{1,15})\.[\w-]{32})\.([\w-]{43})$/.exec(bearer)
    if (!token || Number(token[2]) <= Date.now()) return false
    return timingSafeEqual(Buffer.from(sign(token[1])), Buffer.from(token[3]))
  }

  // Count failed and outstanding attempts before awaiting scrypt. The global
  // ceiling also bounds memory if every request has a different address.
  let attempts = []
  let busy = 0
  async function login(password, ip) {
    const now = Date.now()
    const client = typeof ip === 'string' && ip.length <= 64 ? ip : 'unknown'
    attempts = attempts.filter(a => a.time > now - windowMs)
    if (attempts.length >= 40 || attempts.filter(a => a.client === client).length >= 6) {
      deny(429, 'Too many sign-in attempts. Try again in five minutes.')
    }
    if (busy >= 2) deny(429, 'Sign-in is busy. Try again in a few seconds.')
    const attempt = {time: now, client}
    attempts.push(attempt)
    let accepted = isKey(password)
    if (!accepted && enabled && expected && typeof password === 'string' && password.length <= 256) {
      busy++
      try {
        accepted = timingSafeEqual(await passwordDigest(password, salt), expected)
      } finally { busy-- }
    }
    if (!accepted) deny(401, 'Incorrect host password. Please try again.')
    attempts = attempts.filter(a => a !== attempt)
    const payload = 'host1.' + (Date.now() + lifetime) + '.' + randomBytes(24).toString('base64url')
    return payload + '.' + sign(payload)
  }
  return {login, valid}
}
