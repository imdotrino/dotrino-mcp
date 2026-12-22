#!/usr/bin/env node
/**
 * dotrino-mcp — tu proyecto, como conector MCP de Claude (Duet, claude.ai, Desktop).
 *
 *   dotrino-mcp start [--root <dir>] [--name <n>]   sirve el MCP y lo publica con el túnel
 *   dotrino-mcp approve <código>                    deja entrar a un cliente que lo pidió
 *   dotrino-mcp deny <código>
 *   dotrino-mcp pending | clients | revoke <id>
 *   dotrino-mcp info [--json]                       qué aparato es (el del túnel) y la URL
 *   dotrino-mcp update [--approval on|off] [--notify on|off]
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createServer } from '../src/server.js'
import { deviceInfo, formatDeviceInfo } from '@dotrino/vault/device-info'
import { loadLink } from '@dotrino/remote-agent/link'
import { watchSelfUpdateNpm, updatePrefsCommand, updateStatusText } from '@dotrino/update/npm'

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
const argv = process.argv.slice(2)
const flag = (/** @type {string} */ n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv.splice(i, 2)[1] : undefined }
const name = flag('name') || 'mcp'
const dir = path.join(os.homedir(), '.dotrino', 'mcp', name)
const sock = path.join(dir, 'ctl.sock')
const tunnelName = `dotrino-mcp-${name}`
const [cmd = 'help', ...rest] = argv

/** Habla con el servidor que corre, por su socket local (no por el túnel). @param {any} msg */
function ctl (msg) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock)
    let buf = ''
    c.on('connect', () => c.end(JSON.stringify(msg)))
    c.on('data', (d) => { buf += d })
    c.on('end', () => { try { resolve(JSON.parse(buf)) } catch (e) { reject(e) } })
    c.on('error', (e) => reject(Object.assign(new Error(`dotrino-mcp is not running (${/** @type {any} */ (e).code}): start it with "dotrino-mcp start"`), { code: 'not-running' })))
  })
}

/** @param {string} text */
function notifyOwner (text) {
  // Al messenger del dueño, si esta máquina tiene la terminal de Dotrino.
  const c = spawn('dotrino-terminal', ['send', text], { stdio: 'ignore' })
  c.on('error', () => {})
}

async function start () {
  const root = path.resolve(flag('root') || process.cwd())
  const port = Number(flag('port') || 0)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let base = ''
  const log = (/** @type {string} */ m) => console.log(`${new Date().toISOString()} ${m}`)
  const { server, oauth } = createServer({
    root,
    version: pkg.version,
    oauthFile: path.join(dir, 'oauth.json'),
    base: () => base,
    log,
    onPending: (p) => notifyOwner(`dotrino-mcp: "${p.clientName}" pide acceso a ${root}. Para dejarlo entrar: dotrino-mcp approve ${p.code}`)
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(null)))
  const local = /** @type {import('node:net').AddressInfo} */ (server.address()).port

  // El canal de control: un socket Unix de esta máquina, nunca el túnel.
  try { fs.unlinkSync(sock) } catch (_) {}
  const control = net.createServer((c) => {
    let buf = ''
    c.on('data', (d) => { buf += d })
    c.on('end', () => {
      let out
      try {
        const m = JSON.parse(buf)
        if (m.op === 'approve' || m.op === 'deny') {
          const p = oauth.decide(String(m.code), m.op === 'approve')
          log(`[oauth] ${m.op} ${p.code} "${p.clientName}"`)
          out = { ok: true, client: p.clientName }
        } else if (m.op === 'pending') out = { ok: true, pending: oauth.listPending().map((p) => ({ code: p.code, client: p.clientName, at: p.at })) }
        else if (m.op === 'clients') out = { ok: true, clients: oauth.clients() }
        else if (m.op === 'revoke') out = { ok: oauth.revoke(String(m.id)) }
        else if (m.op === 'info') out = { ok: true, url: `${base}/mcp`, root, version: pkg.version }
        else out = { ok: false, error: `unknown op ${m.op}` }
      } catch (e) { out = { ok: false, error: /** @type {any} */ (e)?.message } }
      c.end(JSON.stringify(out))
    })
  })
  control.listen(sock, () => fs.chmodSync(sock, 0o600))

  const { createTunnel } = await import('@dotrino/tunnel')
  const tunnel = await createTunnel({ target: local, name: tunnelName, quiet: true })
  base = tunnel.url.replace(/\/+$/, '')
  console.log(`dotrino-mcp ${pkg.version}`)
  console.log(`project:   ${root}`)
  console.log(`connector: ${base}/mcp`)
  console.log('Add it in claude.ai → Settings → Connectors → Add custom connector.')
  // §15: mira al arrancar y una vez al día; instala solo si es una instalación global de este
  // usuario, y se reinicia solo si hay quien lo levante (systemd, pm2).
  watchSelfUpdateNpm({
    pkg: pkg.name,
    current: pkg.version,
    repo: 'imdotrino/dotrino-mcp',
    dir,
    onInstalled: ({ version, restart }) => { if (restart) { log(`[update] restarting to run ${version}`); stop() } },
    log
  })
  const stop = () => { tunnel.close?.(); control.close(); server.close(); try { fs.unlinkSync(sock) } catch (_) {} ; process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

async function main () {
  switch (cmd) {
    case 'start': return start()
    case 'approve':
    case 'deny': {
      if (!rest[0]) throw new Error(`usage: dotrino-mcp ${cmd} <code>`)
      const r = await ctl({ op: cmd, code: rest[0] })
      if (!r.ok) throw new Error(r.error)
      return console.log(`${cmd === 'approve' ? 'approved' : 'denied'}: ${r.client}`)
    }
    case 'pending': {
      const r = await ctl({ op: 'pending' })
      return console.log(r.pending.length ? r.pending.map((/** @type {any} */ p) => `${p.code}  ${p.client}`).join('\n') : 'nothing pending')
    }
    case 'clients': {
      const r = await ctl({ op: 'clients' })
      return console.log(r.clients.length ? r.clients.map((/** @type {any} */ c) => `${c.id}  ${c.name}  ${new Date(c.at).toISOString()}`).join('\n') : 'no clients')
    }
    case 'revoke': {
      const r = await ctl({ op: 'revoke', id: rest[0] })
      return console.log(r.ok ? 'revoked' : 'no such client')
    }
    case 'info': {
      // §15.1: sin red y con el servidor apagado. El aparato es el del túnel.
      const { tunnelInstance, TUNNEL_KIND } = await import('@dotrino/tunnel')
      const inst = tunnelInstance(tunnelName)
      const link = loadLink(inst.dir)
      if (!link) throw new Error(`no identity yet (${inst.dir}): it is created the first time you run "dotrino-mcp start"`)
      const info = await deviceInfo(link, { kind: TUNNEL_KIND, name: inst.name, version: pkg.version, dir: inst.dir })
      if (link.self === true) info.vault = 'none (own identity)'
      /** @type {any} */
      let live = null
      try { live = await ctl({ op: 'info' }) } catch (_) {}
      const pending = updateStatusText({ dir, current: pkg.version, lang: 'en' })
      if (argv.includes('--json')) return console.log(JSON.stringify({ ...info, connector: live?.url || null, root: live?.root || null, update: pending || null }, null, 2))
      return console.log(formatDeviceInfo(info) + `\nConnector: ${live ? live.url : 'not running'}` + (live ? `\nProject:   ${live.root}` : '') + (pending ? '\n' + pending : ''))
    }
    case 'update': {
      const r = updatePrefsCommand(argv.slice(1), { dir, lang: 'en' })
      if (!r.handled) throw new Error('usage: dotrino-mcp update [--approval on|off] [--notify on|off]')
      console.log(r.text)
      if (!r.ok) process.exitCode = 1
      return
    }
    case '--version':
    case 'version': return console.log(pkg.version)
    default:
      console.log(`dotrino-mcp ${pkg.version}
  dotrino-mcp start [--root <dir>] [--name <n>]  serve the project as an MCP connector, published by the tunnel
  dotrino-mcp approve <code>                     let in a client that asked (the code shows in its browser)
  dotrino-mcp deny <code>
  dotrino-mcp pending                            requests waiting for approval
  dotrino-mcp clients                            clients that got in
  dotrino-mcp revoke <id>                        remove a client and its tokens
  dotrino-mcp info [--json]                      which device this is (the tunnel's) and the connector URL
  dotrino-mcp update [--approval on|off] [--notify on|off]   how it updates itself`)
  }
}

main().catch((e) => { console.error(`dotrino-mcp: ${e.message}`); process.exit(1) })
