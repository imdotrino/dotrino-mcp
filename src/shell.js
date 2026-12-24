/**
 * Con qué se corren los comandos en cada sistema: `bash -lc` en Linux y macOS, Windows
 * PowerShell en Windows (viene con el sistema; `bash` ahí puede ser WSL, otra máquina).
 *
 * En Windows el comando va en un `.ps1` temporal y no en la línea de órdenes: así no tiene el
 * tope de 32 mil caracteres ni hay comillas que escapar, y los errores salen como texto (con
 * `-EncodedCommand` salen como CLIXML). `-ExecutionPolicy Bypass` vale solo para ese proceso.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

export const MAX_OUTPUT = 256 * 1024      // salida de un comando

/** @param {string} s @param {number} max */
export const cut = (s, max) => s.length > max ? s.slice(0, max) + `\n… [cut: ${s.length - max} more characters]` : s

// La salida en UTF-8 (la consola usa la página de códigos del sistema), `>` en UTF-8 (en 5.1
// escribe UTF-16) y el PATH de ahora: el del proceso es el de cuando se inició la sesión.
const PRELUDE = [
  '[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$ProgressPreference = \'SilentlyContinue\'',
  '$PSDefaultParameterValues[\'Out-File:Encoding\'] = \'utf8\'',
  '$env:Path = (@([Environment]::GetEnvironmentVariable(\'Path\', \'Machine\'), [Environment]::GetEnvironmentVariable(\'Path\', \'User\'), $env:Path) -ne $null) -join \';\''
].join('; ')
// El código de salida es el del último comando, como en bash.
const EPILOGUE = '$__ok = $?\nif ($__ok) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1'

/** El `.ps1` de un comando. Con BOM: sin él, PowerShell 5.1 lo lee en la página de códigos. @param {string} cmd */
export const psScript = (cmd) => `\uFEFF${PRELUDE}\r\n${cmd}\r\n${EPILOGUE}\r\n`

/**
 * @param {string} cmd @param {string} cwd @param {number} timeoutS
 * @returns {Promise<{ code: number | null, out: string, timedOut: boolean }>}
 */
export function run (cmd, cwd, timeoutS) {
  const win = process.platform === 'win32'
  let tmp = ''
  let file = 'bash'
  let args = ['-lc', cmd]
  if (win) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dotrino-mcp-'))
    const script = path.join(tmp, 'command.ps1')
    fs.writeFileSync(script, psScript(cmd))
    file = 'powershell.exe'
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script]
  }
  return new Promise((resolve) => {
    // `detached` es el grupo de procesos en Linux y macOS; en Windows abriría una consola.
    const child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: !win, windowsHide: true })
    let out = ''
    let timedOut = false
    const add = (/** @type {string} */ d) => { if (out.length < MAX_OUTPUT * 2) out += d }
    child.stdout.setEncoding('utf8').on('data', add)
    child.stderr.setEncoding('utf8').on('data', add)
    const timer = setTimeout(() => {
      timedOut = true
      if (win) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      else try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL') } catch (_) {}
    }, timeoutS * 1000)
    const done = (/** @type {{ code: number | null, out: string, timedOut: boolean }} */ r) => {
      clearTimeout(timer)
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
      resolve(r)
    }
    child.on('close', (code) => done({ code, out: cut(win ? out.replace(/\r\n/g, '\n') : out, MAX_OUTPUT), timedOut }))
    child.on('error', (e) => done({ code: -1, out: e.message, timedOut: false }))
  })
}
