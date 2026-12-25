import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from '../src/server.js'

test('OAuth + MCP: register, authorize, approve, token, tools', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'))
  fs.writeFileSync(path.join(tmp, 'a.txt'), 'hola\nmundo\n')
  let base = ''
  const { server, oauth } = createServer({ root: tmp, version: 't', oauthFile: path.join(tmp, '.o', 'oauth.json'), base: () => base, approveCommand: (code) => `dotrino-mcp approve ${code}` })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
  try {
    const un = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })
    assert.equal(un.status, 401)
    assert.match(un.headers.get('www-authenticate'), /resource_metadata=/)
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
    assert.equal(as.issuer, base)

    const reg = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json()
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' })
    const pg = await (await fetch(`${as.authorization_endpoint}?${q}`)).text()
    const id = /const id = "([^"]+)"/.exec(pg)[1]
    assert.deepEqual(await (await fetch(`${base}/authorize/wait?id=${id}`)).json(), { pending: true })
    const [p] = oauth.listPending()
    assert.throws(() => oauth.decide('000000x', true))
    oauth.decide(p.code, true)
    const { redirect } = await (await fetch(`${base}/authorize/wait?id=${id}`)).json()
    const ru = new URL(redirect)
    assert.equal(ru.searchParams.get('state'), 'xyz')

    const bad = await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, code: ru.searchParams.get('code'), code_verifier: 'wrong', redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }) })
    assert.equal(bad.status, 400)
    // el código ya se gastó en el intento malo: hay que volver a pedir
    oauth.decide(oauth.authorize(q).code, true)
    const id2 = [...oauth.pending.values()].find((x) => x.status === 'approved').id
    const code2 = new URL(oauth.redirectFor(id2)).searchParams.get('code')
    const tok = await (await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, code: code2, code_verifier: verifier, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }) })).json()
    assert.ok(tok.access_token && tok.refresh_token)
    assert.ok(!fs.readFileSync(path.join(tmp, '.o', 'oauth.json'), 'utf8').includes(tok.access_token))

    const call = async (body, accept = 'application/json, text/event-stream') => fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept }, body: JSON.stringify(body) })
    const init = await (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json()
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
    const list = await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()
    assert.ok(list.result.tools.some((t) => t.name === 'run_command'))
    const sse = await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'a.txt', offset: 2 } } })).text()
    assert.match(sse, /event: message\ndata: .*2\\tmundo/)
    const esc = await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_file', arguments: { path: '../etc/passwd' } } }, 'application/json')).json()
    assert.equal(esc.result.isError, true)
    await call({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'edit_file', arguments: { path: 'a.txt', old_text: 'mundo', new_text: 'world' } } }, 'application/json')
    assert.equal(fs.readFileSync(path.join(tmp, 'a.txt'), 'utf8'), 'hola\nworld\n')
    const run = await (await call({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'run_command', arguments: { command: 'echo one; echo hi' } } }, 'application/json')).json()
    assert.match(run.result.content[0].text, /exit 0\n.*\nhi/)

    const ref = await (await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tok.refresh_token }) })).json()
    assert.ok(ref.access_token)
    const again = await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tok.refresh_token }) })
    assert.equal(again.status, 400)
  } finally {
    server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
