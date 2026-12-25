import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { webcrypto } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { saveLink } from '@dotrino/remote-agent/link'
import { OWN_VAULT_DIR } from '@dotrino/remote-agent/own-profile'

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url))

// De la llave del enlace sale la URL del conector: si `info` lo reescribiera, cambiaría. El conector
// de verdad, creado por el túnel, se prueba en `connector.test.mjs`; esto no necesita red ni proxio.
test('info says it has its own identity, without network, and leaves the link byte for byte', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-info-'))
  try {
    const dir = path.join(home, '.dotrino', 'agent', 'tunnel', 'dotrino-mcp-mcp')
    const { publicKey } = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const publickey = JSON.stringify(await webcrypto.subtle.exportKey('jwk', publicKey))
    saveLink(dir, { device: { publickey }, cert: { seq: 2 }, iss: publickey })
    fs.mkdirSync(path.join(dir, OWN_VAULT_DIR))
    fs.writeFileSync(path.join(dir, OWN_VAULT_DIR, 'profiles.json'), '{}')

    const file = path.join(dir, 'link.json')
    const before = fs.readFileSync(file, 'base64')
    const env = { ...process.env, HOME: home, USERPROFILE: home, DOTRINO_AGENT_HOME: '', DOTRINO_IDENTITY_SOCKET: '/nonexistent' }
    const info = JSON.parse(execFileSync(process.execPath, [CLI, 'info', '--json'], { encoding: 'utf8', env }))
    assert.match(info.id, /^[0-9A-F]{4}-[0-9A-F]{4}$/)
    assert.equal(info.vault, 'none (own identity)')
    assert.equal(info.connector, null)
    assert.equal(fs.readFileSync(file, 'base64'), before)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
