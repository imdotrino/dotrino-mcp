/**
 * El servidor como servicio del usuario: arranca solo con la máquina (o con la sesión, en
 * Windows y macOS). La pieza es común, `@dotrino/remote-agent/service`; aquí solo va quién es.
 *
 * Un servicio arranca con la carpeta que se eligió al instalarlo: queda en `config.json`, en la
 * carpeta de la instancia, y `start --saved` la lee de ahí.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { makeService, supervisorPidFile } from '@dotrino/remote-agent/service'

export const service = makeService({
  id: 'mcp',
  title: 'Dotrino MCP',
  runPrefix: 'DotrinoMcp',
  agentArgs: (name) => ['start', '--saved', '--name', name]
})

/** @param {string} dir */
const configFile = (dir) => path.join(dir, 'config.json')

/** @param {string} dir @param {{ root: string }} config */
export function saveConfig (dir, { root }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(configFile(dir), JSON.stringify({ root }, null, 2) + '\n', { mode: 0o600 })
}

/** @param {string} dir @returns {string} la carpeta que se eligió al instalar el servicio */
export function savedRoot (dir) {
  const { root } = JSON.parse(fs.readFileSync(configFile(dir), 'utf8'))
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error(`${configFile(dir)} has no folder: run "dotrino-mcp service install --root <dir>" again`)
  return root
}

/** Una carpeta que existe, en ruta absoluta. @param {string} dir */
export function checkRoot (dir) {
  const root = path.resolve(dir)
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`there is no folder ${root}`)
  return root
}

/** @param {string} dir */
export const agentPidFile = (dir) => path.join(dir, 'agent.pid')

/**
 * Windows no borra los archivos de pid al apagar y reutiliza los números enseguida: tras un
 * reinicio, el pid apuntado puede ser de otro programa, y el supervisor creería que ya hay uno.
 * Se olvidan los que no son de un proceso de Node.
 * @param {string} dir
 */
export function dropStalePids (dir) {
  if (process.platform !== 'win32') return
  for (const file of [supervisorPidFile(dir), agentPidFile(dir)]) {
    const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0
    if (!pid) continue
    const line = String(execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }))
    if (!/^"node\.exe"/im.test(line)) fs.rmSync(file, { force: true })
  }
}
