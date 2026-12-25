/**
 * EL CONECTOR DE PUNTA A PUNTA, con el relay y el proxio de verdad en esta máquina (`net/world.mjs`):
 * se crea desde cero sin bóveda, contesta por su dirección pública, y la conserva al reiniciar,
 * también con el proxio apagado.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { skip, startWorld, connectClient, until } from './net/world.mjs'

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url))

test('service install: creates the connector, answers, and keeps its URL across restarts', { skip, timeout: 180_000 }, async (t) => {
  const world = await startWorld()
  t.after(() => world.stop())
  const mcp = (...args) => world.run(process.execPath, [CLI, ...args])
  const root = path.join(world.home, 'project')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'a.txt'), 'hola\n')

  const before = await mcp('info', '--name', 'nuevo')
  assert.equal(before.code, 1)
  assert.match(before.err, /no identity yet/)

  const started = Date.now()
  const installed = await mcp('service', 'install', '--root', root, '--name', 'nuevo')
  assert.equal(installed.code, 0, installed.err + world.log('units/dotrino-mcp-nuevo.service.log'))
  t.diagnostic(`created and installed in ${Date.now() - started} ms`)
  const url = /connector: (https:\/\/r\.dotrino\.com\/\w+\/mcp)/.exec(installed.out)[1]
  await until(async () => await world.status(url) === 401, 'the connector')

  const call = await connectClient(world, url, async (code, command) => {
    // Lo que se aprueba es lo que dice la página: sin `--name` iría a otro conector.
    assert.equal(command, `dotrino-mcp approve ${code} --name nuevo`)
    assert.equal((await mcp(...command.split(' ').slice(1))).code, 0)
  })
  assert.match((await call('read_file', { path: 'a.txt' })).text, /hola/)

  const info = JSON.parse((await mcp('info', '--json', '--name', 'nuevo')).out)
  assert.equal(info.vault, 'none (own identity)')
  assert.equal(info.connector, url)
  assert.equal(info.root, root)
  assert.match(info.id, /^[0-9A-F]{4}-[0-9A-F]{4}$/)

  // Ya creado no necesita el proxio: con él apagado, reinicia y sigue en la misma dirección.
  await world.stopProxy()
  await world.run('systemctl', ['--user', 'restart', 'dotrino-mcp-nuevo.service'])
  await until(async () => await world.status(url) === 401, 'the connector after a restart')
  assert.match((await call('read_file', { path: 'a.txt' })).text, /hola/)
  await world.restartRelay()
  await until(async () => await world.status(url) === 401, 'the connector after the relay restarts')

  // Un segundo servidor con el mismo nombre se para y lo dice.
  assert.match((await mcp('service', 'install', '--root', root, '--name', 'nuevo')).err, /already running/)
  assert.match((await mcp('service', 'uninstall', '--name', 'nuevo')).out, /removed/)
  assert.equal(await world.status(url), 502)

  // Apagado, `info` lee el enlace sin red y no lo toca.
  const dir = path.join(world.home, '.dotrino', 'agent', 'tunnel', 'dotrino-mcp-nuevo')
  const link = fs.readFileSync(path.join(dir, 'link.json'), 'utf8')
  const off = JSON.parse((await mcp('info', '--json', '--name', 'nuevo')).out)
  assert.deepEqual([off.id, off.connector], [info.id, null])
  assert.equal(fs.readFileSync(path.join(dir, 'link.json'), 'utf8'), link)
})

test('a --name that the tunnel would not accept is refused up front', { skip }, async (t) => {
  const world = await startWorld()
  t.after(() => world.stop())
  const r = await world.run(process.execPath, [CLI, 'info', '--name', 'a'.repeat(21)])
  assert.equal(r.code, 1)
  assert.match(r.err, /up to 20/)
  // Con el máximo se llega a preguntar por el aparato: el nombre vale.
  assert.match((await world.run(process.execPath, [CLI, 'info', '--name', 'a'.repeat(20)])).err, /no identity yet/)
})
