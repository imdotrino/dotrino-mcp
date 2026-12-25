#!/usr/bin/env node
/**
 * dotrino-mcp — tu proyecto, como conector MCP de Claude (Duet, claude.ai, Desktop).
 *
 *   dotrino-mcp start [--root <dir>] [--name <n>]   sirve el MCP y lo publica con el túnel
 *   dotrino-mcp service install --root <dir>        lo mismo, como servicio de tu usuario
 *   dotrino-mcp service uninstall | status
 *   dotrino-mcp approve <código>                    deja entrar a un cliente que lo pidió
 *   dotrino-mcp deny <código>
 *   dotrino-mcp pending | clients | revoke <id>
 *   dotrino-mcp info [--json]                       qué aparato es (el del túnel) y la URL
 *   dotrino-mcp update [--approval on|off] [--notify on|off]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createServer, CLI } from '../src/server.js'
import { service, saveConfig, savedRoot, checkRoot, agentPidFile, dropStalePids } from '../src/service.js'
import { deviceInfo, formatDeviceInfo } from '@dotrino/vault/device-info'
import { loadLink } from '@dotrino/remote-agent/link'
import { hasOwnProfile } from '@dotrino/remote-agent/own-profile'
import { listenLocal, connectLocal } from '@dotrino/remote-agent/local'
import { watchSelfUpdateNpm, updatePrefsCommand, updateStatusText } from '@dotrino/update/npm'

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
const argv = process.argv.slice(2)
const flag = (/** @type {string} */ n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv.splice(i, 2)[1] : undefined }
const name = flag('name') || 'mcp'
// 20 y no 32: el aparato del túnel se llama `dotrino-mcp-<name>`, y ese nombre no pasa de 32.
if (!/^[a-z0-9-]{1,20}$/.test(name)) { console.error('dotrino-mcp: --name uses [a-z0-9-], up to 20'); process.exit(1) }
const dir = path.join(os.homedir(), '.dotrino', 'mcp', name)
const cli = fs.realpathSync(fileURLToPath(import.meta.url))
const tunnelName = `dotrino-mcp-${name}`
const [cmd = 'help', ...rest] = argv

/**
 * Habla con el servidor que corre, por el canal local de esta máquina (un socket Unix; en Windows,
 * una tubería con llave), nunca por el túnel.
 * @param {any} msg @returns {Promise<any>}
 */
async function ctl (msg) {
  let c
  try { c = await connectLocal(dir, { name: 'ctl' }) } catch (e) {
    if (/** @type {any} */ (e).code !== 'ENOAGENT') throw e
    throw Object.assign(new Error(`it is not running: start it with "${CLI} start"`), { code: 'not-running' })
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('the server did not answer')); c.close() }, 10_000)
    c.on('message', (m) => { clearTimeout(timer); resolve(m); c.close() })
    c.on('close', () => { clearTimeout(timer); reject(new Error('the server closed the connection')) })
    c.send(msg)
  })
}

/** @param {string} text */
function notifyOwner (text) {
  // Al messenger del dueño, si esta máquina tiene la terminal de Dotrino. En Windows no: su orden
  // es un `.cmd`, que solo corre a través de `cmd.exe`, y el texto lleva el nombre que puso el cliente.
  if (process.platform === 'win32') return
  const c = spawn('dotrino-terminal', ['send', text], { stdio: 'ignore' })
  c.on('error', () => {})
}

async function start () {
  const saved = argv.includes('--saved')
  const root = checkRoot(saved ? savedRoot(dir) : flag('root') || process.cwd())
  const port = Number(flag('port') || 0)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let base = ''
  const log = (/** @type {string} */ m) => console.log(`${new Date().toISOString()} ${m}`)
  // Con varios conectores en la máquina, la orden sin `--name` le hablaría a otro.
  const approveCommand = (/** @type {string} */ code) => `${CLI} approve ${code}${name === 'mcp' ? '' : ` --name ${name}`}`
  const { server, oauth } = createServer({
    root,
    approveCommand,
    version: pkg.version,
    oauthFile: path.join(dir, 'oauth.json'),
    base: () => base,
    log,
    onPending: (p) => notifyOwner(`dotrino-mcp: "${p.clientName}" pide acceso a ${root}. Para dejarlo entrar: ${approveCommand(p.code)}`)
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(null)))
  const local = /** @type {import('node:net').AddressInfo} */ (server.address()).port

  // El canal de control es de esta máquina, nunca el túnel. También es el candado: si ya hay un
  // servidor con este nombre, `listenLocal` falla aquí.
  const control = await listenLocal({
    dir,
    name: 'ctl',
    serve: (session) => session.on('message', (m) => {
      let out
      try {
        if (m.op === 'approve' || m.op === 'deny') {
          const p = oauth.decide(String(m.code), m.op === 'approve')
          log(`[oauth] ${m.op} ${p.code} "${p.clientName}"`)
          out = { ok: true, client: p.clientName }
        } else if (m.op === 'pending') out = { ok: true, pending: oauth.listPending().map((p) => ({ code: p.code, client: p.clientName, at: p.at })) }
        else if (m.op === 'clients') out = { ok: true, clients: oauth.clients() }
        else if (m.op === 'revoke') out = { ok: oauth.revoke(String(m.id)) }
        else if (m.op === 'info') out = { ok: true, url: base ? `${base}/mcp` : null, root, version: pkg.version }
        else out = { ok: false, error: `unknown op ${m.op}` }
      } catch (e) { out = { ok: false, error: /** @type {any} */ (e)?.message } }
      session.send(out)
    })
  })
  fs.writeFileSync(agentPidFile(dir), String(process.pid), { mode: 0o600 })

  const { createTunnel } = await import('@dotrino/tunnel')
  const tunnel = await createTunnel({ target: `http://127.0.0.1:${local}`, name: tunnelName, quiet: true, lock: false })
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
  const stop = () => { tunnel.close?.(); control.close(); server.close(); fs.rmSync(agentPidFile(dir), { force: true }); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

/** @param {string | undefined} action */
async function serviceCommand (action) {
  dropStalePids(dir)
  if (action === 'status') {
    const st = service.serviceStatus({ name, dir })
    return console.log(st.installed ? `installed (${st.file}), ${st.active ? 'running' : 'stopped'}` : 'not installed')
  }
  if (action === 'uninstall') {
    const r = service.uninstallService({ name, dir })
    return console.log(r.removed ? `removed: ${r.file}` : 'not installed')
  }
  if (action !== 'install') throw new Error('usage: dotrino-mcp service install --root <dir> | uninstall | status')
  const asked = flag('root')
  if (!asked) throw new Error('say which folder to share: dotrino-mcp service install --root <dir>')
  const root = checkRoot(asked)
  // Dos servidores con el mismo nombre son el mismo aparato: se quita el que hay antes de poner otro.
  if (await ctl({ op: 'info' }).then(() => true, () => false)) throw new Error(`"${name}" is already running: stop it first (${CLI} service uninstall), or use another --name`)
  saveConfig(dir, { root })
  const r = service.installService({ name, cli, dir })
  console.log(`installed: ${r.file}`)
  if (!r.started) return console.log(`it starts when you log in${r.startReason ? ` (${r.startReason})` : ''}`)
  for (let i = 0; i < 60; i++) {
    const live = await ctl({ op: 'info' }).catch(() => null)
    if (live?.url) {
      console.log(`project:   ${live.root}`)
      console.log(`connector: ${live.url}`)
      console.log('Add it in claude.ai → Settings → Connectors → Add custom connector.')
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`it did not start: see ${process.platform === 'linux' ? `journalctl --user -u ${service.unitName(name)}` : path.join(dir, 'agent.log')}`)
}

async function main () {
  switch (cmd) {
    case 'start': return start()
    case 'service': return serviceCommand(rest[0])
    // Windows: lo lanza el inicio de sesión. Se vuelve a lanzar sin ventana y ese levanta el servidor.
    case 'supervise': {
      dropStalePids(dir)
      if (service.superviseCommand({ name, dir, cli }).relaunched) process.exit(0)
      return
    }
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
      if (hasOwnProfile(inst.dir)) info.vault = 'none (own identity)'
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
  dotrino-mcp service install --root <dir>       the same, as a service of your user (starts by itself)
  dotrino-mcp service uninstall | status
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
