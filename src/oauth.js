/**
 * OAuth 2.1 del conector: lo que pide claude.ai para un conector MCP propio.
 *
 * - Registro dinámico de clientes (RFC 7591), código de autorización con PKCE S256 y
 *   refresh token que rota.
 * - Nadie entra sin que el dueño lo apruebe en esta máquina: /authorize deja el pedido
 *   pendiente con un código corto y espera a `dotrino-mcp approve <código>`.
 * - En el disco solo van hashes de los tokens: quien lea el archivo no puede usarlos.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const ACCESS_TTL = 60 * 60 * 1000              // 1 h
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000   // 30 días; cada uso lo renueva
const CODE_TTL = 5 * 60 * 1000                 // código de autorización
const PENDING_TTL = 10 * 60 * 1000             // pedido esperando aprobación

const sha = (s) => createHash('sha256').update(s).digest('hex')
const token = (n = 32) => randomBytes(n).toString('base64url')

export class OAuthError extends Error {
  /** @param {string} code @param {string} [description] @param {number} [status] */
  constructor (code, description = code, status = 400) {
    super(description)
    this.code = code
    this.status = status
  }
}

/**
 * @typedef {object} Pending
 * @property {string} id
 * @property {string} code        lo que el dueño teclea para aprobar
 * @property {string} clientId
 * @property {string} clientName
 * @property {string} redirectUri
 * @property {string} challenge
 * @property {string} state
 * @property {string} scope
 * @property {number} at
 * @property {'pending' | 'approved' | 'denied'} status
 * @property {string} [authCode]
 */

export class OAuth {
  /** @param {{ file: string, now?: () => number }} opts */
  constructor ({ file, now = Date.now }) {
    this.file = file
    this.now = now
    /** @type {{ clients: Record<string, { name: string, redirectUris: string[], at: number }>, access: Record<string, { clientId: string, exp: number }>, refresh: Record<string, { clientId: string, exp: number }> }} */
    this.db = { clients: {}, access: {}, refresh: {} }
    if (fs.existsSync(file)) this.db = JSON.parse(fs.readFileSync(file, 'utf8'))
    /** @type {Map<string, Pending>} */
    this.pending = new Map()
    /** @type {Map<string, { clientId: string, redirectUri: string, challenge: string, exp: number }>} */
    this.codes = new Map()
  }

  save () {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  /** RFC 7591. @param {any} body */
  register (body) {
    const uris = body?.redirect_uris
    if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === 'string' && /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u))) {
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https (or localhost)')
    }
    const id = token(16)
    const name = String(body.client_name || 'MCP client').slice(0, 100)
    this.db.clients[id] = { name, redirectUris: uris, at: this.now() }
    this.save()
    return {
      client_id: id,
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(this.now() / 1000)
    }
  }

  /**
   * GET /authorize: comprueba el pedido y lo deja pendiente.
   * @param {URLSearchParams} q
   * @returns {Pending}
   */
  authorize (q) {
    const clientId = q.get('client_id') || ''
    const client = this.db.clients[clientId]
    if (!client) throw new OAuthError('invalid_client', 'unknown client_id')
    const redirectUri = q.get('redirect_uri') || ''
    if (!client.redirectUris.includes(redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri not registered')
    if (q.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type')
    const challenge = q.get('code_challenge') || ''
    if (!challenge || q.get('code_challenge_method') !== 'S256') throw new OAuthError('invalid_request', 'PKCE S256 required')
    this.gc()
    /** @type {Pending} */
    const p = {
      id: token(16),
      code: String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, '0'),
      clientId,
      clientName: client.name,
      redirectUri,
      challenge,
      state: q.get('state') || '',
      scope: q.get('scope') || '',
      at: this.now(),
      status: 'pending'
    }
    this.pending.set(p.id, p)
    return p
  }

  /** El dueño decide desde la consola. @param {string} code @param {boolean} ok */
  decide (code, ok) {
    this.gc()
    const p = [...this.pending.values()].find((x) => x.code === code && x.status === 'pending')
    if (!p) throw new OAuthError('not_found', `no pending request with code ${code}`, 404)
    p.status = ok ? 'approved' : 'denied'
    if (ok) {
      p.authCode = token()
      this.codes.set(sha(p.authCode), { clientId: p.clientId, redirectUri: p.redirectUri, challenge: p.challenge, exp: this.now() + CODE_TTL })
    }
    return p
  }

  /** @returns {Pending[]} */
  listPending () {
    this.gc()
    return [...this.pending.values()].filter((p) => p.status === 'pending')
  }

  /**
   * Adónde vuelve el navegador cuando el pedido se decidió (null: sigue pendiente).
   * @param {string} id
   */
  redirectFor (id) {
    const p = this.pending.get(id)
    if (!p) throw new OAuthError('not_found', 'request expired', 404)
    if (p.status === 'pending') return null
    const u = new URL(p.redirectUri)
    if (p.status === 'approved' && p.authCode) u.searchParams.set('code', p.authCode)
    else u.searchParams.set('error', 'access_denied')
    if (p.state) u.searchParams.set('state', p.state)
    this.pending.delete(id)
    return u.toString()
  }

  /** POST /token. @param {URLSearchParams} f */
  token (f) {
    const grant = f.get('grant_type')
    const clientId = f.get('client_id') || ''
    if (!this.db.clients[clientId]) throw new OAuthError('invalid_client', 'unknown client_id', 401)
    if (grant === 'authorization_code') {
      const key = sha(f.get('code') || '')
      const c = this.codes.get(key)
      this.codes.delete(key)   // un código sirve una vez, salga bien o mal
      if (!c || c.exp < this.now() || c.clientId !== clientId) throw new OAuthError('invalid_grant', 'bad or expired code')
      if (f.get('redirect_uri') && f.get('redirect_uri') !== c.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch')
      const verifier = f.get('code_verifier') || ''
      const expected = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
      const got = Buffer.from(c.challenge)
      if (!verifier || expected.length !== got.length || !timingSafeEqual(expected, got)) throw new OAuthError('invalid_grant', 'PKCE verification failed')
      return this.issue(clientId)
    }
    if (grant === 'refresh_token') {
      const key = sha(f.get('refresh_token') || '')
      const r = this.db.refresh[key]
      if (!r || r.exp < this.now() || r.clientId !== clientId) throw new OAuthError('invalid_grant', 'bad or expired refresh_token')
      delete this.db.refresh[key]   // rota: el viejo no vuelve a servir
      return this.issue(clientId)
    }
    throw new OAuthError('unsupported_grant_type')
  }

  /** @param {string} clientId */
  issue (clientId) {
    const access = token()
    const refresh = token()
    this.db.access[sha(access)] = { clientId, exp: this.now() + ACCESS_TTL }
    this.db.refresh[sha(refresh)] = { clientId, exp: this.now() + REFRESH_TTL }
    this.gc()
    this.save()
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh }
  }

  /** @param {string | undefined} header  Authorization */
  check (header) {
    const m = /^Bearer\s+(\S+)$/i.exec(header || '')
    if (!m) return null
    const a = this.db.access[sha(m[1])]
    if (!a || a.exp < this.now() || !this.db.clients[a.clientId]) return null
    return a
  }

  /** Quita un cliente y todos sus tokens. @param {string} clientId */
  revoke (clientId) {
    if (!this.db.clients[clientId]) return false
    delete this.db.clients[clientId]
    for (const t of ['access', 'refresh']) {
      const table = /** @type {Record<string, { clientId: string }>} */ (this.db[/** @type {'access'|'refresh'} */ (t)])
      for (const [k, v] of Object.entries(table)) if (v.clientId === clientId) delete table[k]
    }
    this.save()
    return true
  }

  clients () {
    return Object.entries(this.db.clients).map(([id, c]) => ({ id, name: c.name, at: c.at }))
  }

  gc () {
    const now = this.now()
    for (const [k, p] of this.pending) if (p.at + PENDING_TTL < now) this.pending.delete(k)
    for (const [k, c] of this.codes) if (c.exp < now) this.codes.delete(k)
    for (const t of /** @type {const} */ (['access', 'refresh'])) {
      for (const [k, v] of Object.entries(this.db[t])) if (v.exp < now) delete this.db[t][k]
    }
  }
}
