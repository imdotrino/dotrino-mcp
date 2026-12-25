/**
 * UNA MÁQUINA DE PRUEBA: el relay de `dotrino-tunnel/server` y el proxio de `dotrino-proxy`, los dos
 * aquí, y una carpeta personal temporal. Los dominios de Dotrino llegan a ellos (`redirect.mjs`) y
 * nada más sale (`offline.mjs` del túnel). Nunca se usan la bóveda, la Identidad ni el systemd de
 * quien corre las pruebas.
 *
 * Necesita los repos hermanos: al lado de este, o en `DOTRINO_ROOT`.
 */
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Dónde están los repos hermanos: junto al repo, aunque esto corra en un worktree en otra carpeta. */
const siblings = () => {
  try { return path.resolve(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: HERE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), '..', '..') } catch { return path.join(HERE, '..', '..', '..') }
}
const ROOT = process.env.DOTRINO_ROOT || siblings()
const RELAY = path.join(ROOT, 'dotrino-tunnel', 'server', 'index.js')
const OFFLINE = path.join(ROOT, 'dotrino-tunnel', 'lib', 'test', 'offline.mjs')
const PROXY = process.env.MCP_TEST_PROXY || path.join(ROOT, 'dotrino-proxy', 'server.js')

const missing = [RELAY, OFFLINE, PROXY].filter((f) => !fs.existsSync(f))
/** Por qué no se puede probar aquí, o `false`. */
export const skip = process.platform !== 'linux' ? 'needs Linux' : missing.length ? `needs ${missing.join(', ')} (or DOTRINO_ROOT)` : false

export const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @returns {Promise<number>} */
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = /** @type {net.AddressInfo} */ (s.address())
    s.close(() => resolve(port))
  })
})

/** Espera a que `fn` dé algo verdadero. @template T @param {() => Promise<T> | T} fn @param {string} what @param {number} [ms] */
export async function until (fn, what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const r = await fn()
    if (r) return r
  }
  throw new Error(`timed out waiting for ${what}`)
}

/**
 * @param {{ hosts?: Record<string, number>, proxyEnv?: Record<string, string> }} [o]  `hosts`: más dominios → su puerto local
 */
export async function startWorld ({ hosts = {}, proxyEnv = {} } = {}) {
  // Ruta corta: el socket de control cuelga de aquí y una ruta de socket no pasa de 103 bytes.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-w-'))
  const home = path.join(tmp, 'h')
  const bin = path.join(tmp, 'bin')
  const units = path.join(tmp, 'units')
  for (const d of [home, bin, units]) fs.mkdirSync(d)
  fs.copyFileSync(path.join(HERE, 'systemctl.mjs'), path.join(tmp, 'systemctl.mjs'))
  fs.chmodSync(path.join(tmp, 'systemctl.mjs'), 0o755)
  fs.symlinkSync(path.join(tmp, 'systemctl.mjs'), path.join(bin, 'systemctl'))
  // Los que hablarían con el dueño de la máquina no hacen nada.
  for (const f of ['loginctl', 'dotrino-terminal']) fs.writeFileSync(path.join(bin, f), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  /** @type {NodeJS.ProcessEnv} */
  const base = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: 'C.UTF-8',
    HOME: home,
    TMPDIR: tmp,
    // Con esto puesto, `offline.mjs` no cambia la carpeta personal: es la de aquí.
    TUNNEL_TEST_HOME: home,
    XDG_RUNTIME_DIR: path.join(tmp, 'none'),
    DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/nonexistent',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
    DOTRINO_IDENTITY_SOCKET: '/nonexistent',
    MCP_TEST_UNITS: units
  }

  const [relayPort, proxyPort] = [await freePort(), await freePort()]
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = []
  const offline = `--import ${pathToFileURL(OFFLINE).href}`
  /** @param {string} file @param {NodeJS.ProcessEnv} env @param {string} log */
  const serve = (file, env, log) => {
    const fd = fs.openSync(path.join(tmp, log), 'a')
    const p = spawn(process.execPath, [file], { cwd: tmp, env: { ...base, NODE_OPTIONS: offline, ...env }, stdio: ['ignore', fd, fd] })
    fs.closeSync(fd)
    children.push(p)
    return p
  }
  const startRelay = () => serve(RELAY, { PORT: String(relayPort) }, 'relay.log')
  const startProxy = () => serve(PROXY, { PORT: String(proxyPort), HOST: '127.0.0.1', PROXY_DB_FILE: path.join(tmp, 'proxy.db'), USAGE_STATS_FILE: path.join(tmp, 'usage.json'), VAULT_SERVICE_DIR: path.join(tmp, 'vault-service'), ...proxyEnv }, 'proxy.log')
  let relay = startRelay()
  let proxy = startProxy()

  const all = /** @type {Record<string, number>} */ ({ 'r.dotrino.com': relayPort, 'proxy.dotrino.com': proxyPort, ...hosts })
  const [cert, key] = [path.join(tmp, 'cert.pem'), path.join(tmp, 'key.pem')]
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=dotrino test', '-addext', `subjectAltName=${Object.keys(all).map((h) => `DNS:${h}`).join(',')}`, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const front = tls.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (sock) => {
    const up = net.connect(all[/** @type {string} */ (sock.servername)], '127.0.0.1')
    sock.on('error', () => up.destroy()); up.on('error', () => sock.destroy())
    sock.pipe(up).pipe(sock)
  })
  await new Promise((resolve) => front.listen(0, '127.0.0.1', () => resolve(null)))
  const frontPort = /** @type {net.AddressInfo} */ (front.address()).port

  const env = {
    ...base,
    NODE_EXTRA_CA_CERTS: cert,
    MCP_TEST_HOSTS: JSON.stringify(Object.fromEntries(Object.keys(all).map((h) => [h, frontPort]))),
    NODE_OPTIONS: `${offline} --import ${pathToFileURL(path.join(HERE, 'redirect.mjs')).href}`
  }

  const up = (/** @type {number} */ port) => () => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true) }); s.on('error', () => resolve(false)) })
  await until(up(relayPort), 'the relay')
  await until(up(proxyPort), 'the proxy')

  /**
   * Corre una orden en esa máquina hasta que termina.
   * @param {string} cmd @param {string[]} args @param {NodeJS.ProcessEnv} [extra]
   */
  async function run (cmd, args, extra = {}) {
    const p = spawn(cmd, args, { cwd: home, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    const [code] = await once(p, 'close')
    return { code, out, err }
  }

  /** Lo que ve un cliente en la dirección pública. @param {string} connector `https://r.dotrino.com/<llave>/mcp` */
  const local = (connector) => connector.replace('https://r.dotrino.com', `http://127.0.0.1:${relayPort}`)

  return {
    tmp, home, env, run, units, relayPort, local,
    log: (/** @type {string} */ f) => { try { return fs.readFileSync(path.join(tmp, f), 'utf8') } catch { return '' } },
    /** 401 con sus metadatos: el conector atiende. 502: no hay nadie. */
    status: async (/** @type {string} */ connector) => (await fetch(local(connector), { method: 'POST', body: '{}' })).status,
    stopProxy: async () => { proxy.kill('SIGKILL'); await once(proxy, 'exit') },
    startProxy: async () => { proxy = startProxy(); await until(up(proxyPort), 'the proxy') },
    restartRelay: async () => { relay.kill('SIGKILL'); await once(relay, 'exit'); relay = startRelay(); await until(up(relayPort), 'the relay') },
    async stop () {
      for (const f of fs.readdirSync(units).filter((f) => f.endsWith('.pid'))) await run('systemctl', ['--user', 'stop', f.slice(0, -4)])
      for (const p of children) p.kill('SIGKILL')
      front.close()
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
}

/**
 * Un cliente MCP que entra como claude.ai: descubre, se registra, pide acceso, lo aprueban en la
 * máquina y cambia el código por tokens. Devuelve cómo llamar a una herramienta.
 * @param {Awaited<ReturnType<typeof startWorld>>} world
 * @param {string} connector
 * @param {(code: string, command: string) => Promise<unknown>} approve  `command`: la orden que enseña la página
 */
export async function connectClient (world, connector, approve) {
  const at = world.local
  const un = await fetch(at(connector), { method: 'POST', body: '{}' })
  const meta = /resource_metadata="([^"]+)"/.exec(un.headers.get('www-authenticate') || '')?.[1]
  if (!meta) throw new Error(`no OAuth metadata: ${un.status}`)
  const { authorization_servers: [issuer] } = await (await fetch(at(meta))).json()
  // RFC 8414: el nombre va delante de la ruta del emisor.
  const as = await (await fetch(at(issuer).replace(/(\/[^/]+)$/, '/.well-known/oauth-authorization-server$1'))).json()
  const redirect = 'https://claude.ai/api/mcp/auth_callback'
  const reg = await (await fetch(at(as.registration_endpoint), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }) })).json()
  const verifier = randomBytes(32).toString('base64url')
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's' })
  const page = await (await fetch(`${at(as.authorization_endpoint)}?${q}`)).text()
  await approve(String(/class="code">(\d{6})</.exec(page)?.[1]), String(/<pre>([^<]+)<\/pre>/.exec(page)?.[1]))
  const id = /const id = "([^"]+)"/.exec(page)?.[1]
  const { redirect: to } = await (await fetch(`${at(as.authorization_endpoint)}/wait?id=${id}`)).json()
  const tok = await (await fetch(at(as.token_endpoint), { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, code: String(new URL(to).searchParams.get('code')), code_verifier: verifier, redirect_uri: redirect }) })).json()
  /** @param {string} name @param {object} args */
  return async (name, args) => {
    const r = await fetch(at(connector), { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    if (r.status !== 200) return { status: r.status, text: '' }
    return { status: 200, text: String((await r.json()).result.content[0].text) }
  }
}
