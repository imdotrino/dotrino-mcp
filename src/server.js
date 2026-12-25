/**
 * El servidor HTTP local: MCP (Streamable HTTP, sin sesión) detrás de OAuth 2.1.
 *
 * Escucha solo en 127.0.0.1; lo publica el túnel. `base` es la URL pública (la del túnel)
 * y con ella se escriben los metadatos de OAuth: el cliente solo conoce esa.
 */
import http from 'node:http'
import os from 'node:os'
import { OAuth, OAuthError } from './oauth.js'
import { makeTools } from './tools.js'

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const KEEPALIVE_MS = 10_000   // el relay del túnel corta a los 30 s sin datos
const MAX_BODY = 8 * 1024 * 1024
const SYSTEM = { win32: 'Windows', darwin: 'macOS' }[/** @type {string} */ (process.platform)] || 'Linux'
// En PowerShell la política por defecto no deja correr el `.ps1` que npm pone junto al `.cmd`.
export const CLI = process.platform === 'win32' ? 'dotrino-mcp.cmd' : 'dotrino-mcp'

/**
 * @typedef {object} ServerOptions
 * @property {string} root            carpeta del proyecto
 * @property {string} oauthFile
 * @property {string} version
 * @property {() => string} base      URL pública, sin barra final
 * @property {(code: string) => string} approveCommand   la orden con la que se deja entrar a un cliente
 * @property {(p: import('./oauth.js').Pending) => void} [onPending]
 * @property {(m: string) => void} [log]
 */

/** @param {ServerOptions} opts */
export function createServer (opts) {
  const log = opts.log || (() => {})
  const oauth = new OAuth({ file: opts.oauthFile })
  const tools = makeTools({ root: opts.root })
  const byName = new Map(tools.map((t) => [t.name, t]))

  const asMeta = () => {
    const b = opts.base()
    return {
      issuer: b,
      authorization_endpoint: `${b}/authorize`,
      token_endpoint: `${b}/token`,
      registration_endpoint: `${b}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp']
    }
  }
  const prMeta = () => ({
    resource: `${opts.base()}/mcp`,
    authorization_servers: [opts.base()],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp'],
    resource_name: 'Dotrino MCP'
  })

  /** @param {http.ServerResponse} res @param {number} status @param {any} body @param {Record<string, string>} [h] */
  const json = (res, status, body, h = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors, ...h })
    res.end(JSON.stringify(body))
  }
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'access-control-expose-headers': 'www-authenticate, mcp-session-id' }

  /** @param {http.IncomingMessage} req @returns {Promise<string>} */
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new OAuthError('too_large', 'body too large', 413)); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  /** @param {any} msg @returns {Promise<any | null>} null: es una notificación */
  async function rpc (msg) {
    const { id, method, params } = msg || {}
    const ok = (/** @type {any} */ result) => ({ jsonrpc: '2.0', id, result })
    const err = (/** @type {number} */ code, /** @type {string} */ message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    if (id === undefined || id === null) return null   // notificación: no lleva respuesta
    if (method === 'initialize') {
      const asked = params?.protocolVersion
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'dotrino-mcp', title: 'Dotrino', version: opts.version },
        instructions: `Access to a folder on its owner's ${SYSTEM} machine "${os.hostname()}" (root: ${opts.root}). If there is a CLAUDE.md at the root, read it before changing anything: it holds the project's rules. Files are read and written with the file tools; git, npm and the Dotrino CLIs run with run_command.`
      })
    }
    if (method === 'ping') return ok({})
    if (method === 'tools/list') return ok({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    if (method === 'tools/call') {
      const t = byName.get(params?.name)
      if (!t) return err(-32602, `unknown tool: ${params?.name}`)
      const started = Date.now()
      try {
        const text = await t.call(params.arguments || {})
        log(`[tool] ${t.name} ok ${Date.now() - started} ms`)
        return ok({ content: [{ type: 'text', text }] })
      } catch (e) {
        log(`[tool] ${t.name} error: ${/** @type {any} */ (e)?.message}`)
        return ok({ content: [{ type: 'text', text: String(/** @type {any} */ (e)?.message || e) }], isError: true })
      }
    }
    return err(-32601, `method not found: ${method}`)
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function mcp (req, res) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
    if (!oauth.check(req.headers.authorization)) {
      return json(res, 401, { error: 'invalid_token' }, {
        'www-authenticate': `Bearer realm="dotrino-mcp", resource_metadata="${opts.base()}/.well-known/oauth-protected-resource/mcp"`
      })
    }
    let parsed
    try { parsed = JSON.parse(await readBody(req)) } catch { return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) }
    const batch = Array.isArray(parsed)
    const msgs = batch ? parsed : [parsed]
    if (msgs.every((m) => m?.id === undefined || m?.id === null)) { res.writeHead(202, cors); res.end(); return }

    const sse = String(req.headers.accept || '').includes('text/event-stream') && msgs.some((m) => m?.method === 'tools/call')
    if (!sse) {
      const out = (await Promise.all(msgs.map(rpc))).filter(Boolean)
      return json(res, 200, batch ? out : out[0])
    }
    // Una herramienta puede tardar minutos: la respuesta va por SSE con comentarios de vida
    // para que el túnel no la dé por muerta.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...cors })
    res.write(': start\n\n')
    const alive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    try {
      const out = (await Promise.all(msgs.map(rpc))).filter(Boolean)
      for (const o of out) res.write(`event: message\ndata: ${JSON.stringify(o)}\n\n`)
    } finally {
      clearInterval(alive)
      res.end()
    }
  }

  /** @param {URL} url @param {http.ServerResponse} res */
  function authorizePage (url, res) {
    let p
    try {
      p = oauth.authorize(url.searchParams)
    } catch (e) {
      const m = /** @type {any} */ (e)
      res.writeHead(m.status || 400, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(page('No se puede autorizar · Cannot authorize', `<p>${esc(m.message)}</p>`))
    }
    log(`[oauth] pending ${p.code} for "${p.clientName}"`)
    opts.onPending?.(p)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(page('Aprueba el acceso · Approve access', `
<p><b>${esc(p.clientName)}</b> pide acceso a tu máquina.<br><small>${esc(p.clientName)} asks for access to your machine.</small></p>
<p class="code">${p.code}</p>
<p>Apruébalo en tu máquina · Approve it on your machine:</p>
<pre>${esc(opts.approveCommand(p.code))}</pre>
<p id="s">Esperando… · Waiting…</p>
<script>
const id = ${JSON.stringify(p.id)}
async function poll () {
  try {
    const r = await fetch('authorize/wait?id=' + encodeURIComponent(id), { cache: 'no-store' })
    const j = await r.json()
    if (j.redirect) { location.href = j.redirect; return }
    if (j.error) { document.getElementById('s').textContent = j.error; return }
  } catch (e) {}
  setTimeout(poll, 2000)
}
poll()
</script>`))
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const p = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, POST, OPTIONS' }); return res.end() }
      if (p === '/mcp') return await mcp(req, res)
      if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') return json(res, 200, prMeta())
      if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration') return json(res, 200, asMeta())
      if (p === '/register' && req.method === 'POST') return json(res, 201, oauth.register(JSON.parse(await readBody(req) || '{}')))
      if (p === '/authorize' && req.method === 'GET') return authorizePage(url, res)
      if (p === '/authorize/wait') {
        const to = oauth.redirectFor(url.searchParams.get('id') || '')
        return json(res, 200, to ? { redirect: to } : { pending: true })
      }
      if (p === '/token' && req.method === 'POST') {
        const body = await readBody(req)
        const f = String(req.headers['content-type'] || '').includes('json') ? new URLSearchParams(JSON.parse(body)) : new URLSearchParams(body)
        const t = oauth.token(f)
        log('[oauth] token issued')
        return json(res, 200, t)
      }
      if (p === '/') return json(res, 200, { name: 'dotrino-mcp', mcp: `${opts.base()}/mcp` })
      return json(res, 404, { error: 'not found' })
    } catch (e) {
      const m = /** @type {any} */ (e)
      if (m instanceof OAuthError) return json(res, m.status, { error: m.code, error_description: m.message })
      log(`[http] ${req.method} ${p}: ${m?.message}`)
      if (!res.headersSent) json(res, 500, { error: 'server_error', error_description: m?.message })
    }
  })
  return { server, oauth }
}

/** @param {string} s */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c)

/** @param {string} title @param {string} body */
function page (title, body) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1b1c1e;background:#f8f9fb}h1{color:#00658c;font-size:1.3rem}.code{font-size:2.4rem;letter-spacing:.3rem;font-weight:700;color:#00658c}pre{background:#e7eaef;padding:.6rem;border-radius:.4rem}@media(prefers-color-scheme:dark){body{background:#111417;color:#e1e2e5}pre{background:#23272c}.code,h1{color:#7fcfff}}</style>
</head><body><h1>${esc(title)}</h1>${body}</body></html>`
}
