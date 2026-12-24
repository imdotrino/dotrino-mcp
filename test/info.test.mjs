import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url))

// El túnel trae su propio `@dotrino/remote-agent`, más viejo que el de esta pieza, y los dos leen el
// mismo enlace. De su llave sale la URL del conector: si `info` lo reescribiera, cambiaría.
test('info reads the link the tunnel made and leaves it byte for byte', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-info-'))
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  try {
    const { tunnelInstance, TUNNEL_KIND } = await import('@dotrino/tunnel')
    const fromTunnel = createRequire(import.meta.resolve('@dotrino/tunnel'))
    const old = await import(pathToFileURL(fromTunnel.resolve('@dotrino/remote-agent/link')).href)
    const { dir } = tunnelInstance('dotrino-mcp-mcp')
    assert.ok(dir.startsWith(home), dir)
    const link = await old.selfLink({ label: TUNNEL_KIND, dir })

    const snapshot = () => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'base64')]))
    const before = snapshot()
    const info = JSON.parse(execFileSync(process.execPath, [CLI, 'info', '--json'], { encoding: 'utf8', env: process.env }))
    assert.equal(info.vault, 'none (own identity)')
    assert.equal(info.connector, null)
    assert.deepEqual(snapshot(), before)
    assert.equal(old.loadLink(dir).device.publickey, link.device.publickey)
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    fs.rmSync(home, { recursive: true, force: true })
  }
})
