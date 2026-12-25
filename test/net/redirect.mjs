/**
 * Los dominios de Dotrino, servidos por esta máquina. Se carga con `--import` DESPUÉS de
 * `dotrino-tunnel/lib/test/offline.mjs`, que corta todo lo que no sea loopback: aquí solo se desvían
 * los nombres de `MCP_TEST_HOSTS` (`{ "r.dotrino.com": <puerto TLS local>, … }`). Así se prueba el
 * programa tal como se instala, sin opciones de prueba en su código.
 */
import net from 'node:net'

const hosts = JSON.parse(process.env.MCP_TEST_HOSTS || '{}')
const connect = net.Socket.prototype.connect
/** @param {any[]} args */
net.Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0])
  const o = normalized ? args[0][0] : args[0]
  const port = o && typeof o === 'object' && Object.hasOwn(hosts, o.host) ? hosts[o.host] : null
  if (!port) return connect.apply(this, /** @type {any} */ (args))
  const local = { ...o, host: '127.0.0.1', port }
  return connect.call(this, local, normalized ? args[0][1] : args[1])
}
