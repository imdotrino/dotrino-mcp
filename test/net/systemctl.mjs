#!/usr/bin/env node
/**
 * Un `systemctl --user` de mentira para las pruebas: nunca se habla con el systemd de quien las corre.
 * Hace lo que `@dotrino/remote-agent/service` le pide a la unidad: `ExecStart`, `Environment`,
 * `Restart=always` con `RestartSec`, y parar con SIGTERM. El diario queda en `<unidad>.log`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const RUN = String(process.env.MCP_TEST_UNITS)
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const now = process.argv.includes('--now')
const [op, unit] = args
const pidFile = path.join(RUN, `${unit}.pid`)
const unitFile = () => path.join(String(process.env.HOME), '.config', 'systemd', 'user', unit)
const readPid = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')) } catch { return 0 } }
const alive = (/** @type {number} */ pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch { return false } }
const words = (/** @type {string} */ s) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2])

/** El que mantiene viva la unidad. */
function supervise () {
  const text = fs.readFileSync(unitFile(), 'utf8').replaceAll('%h', String(process.env.HOME))
  const get = (/** @type {string} */ k) => [...text.matchAll(new RegExp(`^${k}=(.*)$`, 'gm'))].map((m) => m[1])
  const [cmd, ...argv] = words(get('ExecStart')[0])
  const env = { ...process.env, INVOCATION_ID: 'test', ...Object.fromEntries(get('Environment').flatMap(words).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])) }
  const log = fs.openSync(path.join(RUN, `${unit}.log`), 'a')
  let stopping = false
  /** @type {import('node:child_process').ChildProcess} */
  let child
  const start = () => {
    child = spawn(cmd, argv, { env, stdio: ['ignore', log, log] })
    child.on('exit', (code) => {
      fs.writeSync(log, `[unit] exited with ${code}\n`)
      if (stopping) { fs.rmSync(pidFile, { force: true }); process.exit(0) }
      setTimeout(start, Number(get('RestartSec')[0] || 0) * 1000)
    })
  }
  process.on('SIGTERM', () => { stopping = true; if (child.exitCode === null && child.signalCode === null) child.kill(); else { fs.rmSync(pidFile, { force: true }); process.exit(0) } })
  start()
}

function start () {
  if (alive(readPid())) return
  const p = spawn(process.execPath, [fileURLToPath(import.meta.url), 'supervise', unit], { detached: true, stdio: 'ignore' })
  fs.writeFileSync(pidFile, String(p.pid))
  p.unref()
}

async function stop () {
  const pid = readPid()
  if (!pid || !alive(pid)) return
  process.kill(pid)
  while (alive(pid)) await new Promise((resolve) => setTimeout(resolve, 50))
}

if (op === 'supervise') supervise()
else if (op === 'start') start()
else if (op === 'stop' || (op === 'disable' && now)) await stop()
else if (op === 'restart') { await stop(); start() }
else if (op === 'is-active') process.exitCode = alive(readPid()) ? 0 : 3
else if (!['show-environment', 'daemon-reload', 'enable', 'disable'].includes(op)) { console.error(`fake systemctl: ${op}?`); process.exitCode = 1 }
