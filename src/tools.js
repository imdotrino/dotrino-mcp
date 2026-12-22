/**
 * Las herramientas que ve el cliente MCP: leer, escribir y ejecutar dentro de `root`.
 *
 * Es lectura y escritura a propósito (dueño, 2026-12-22): el cliente es la misma cuenta del
 * dueño. La raíz no es una jaula: `run_command` corre con los permisos del usuario. Lo que sí
 * se comprueba es que las rutas de los archivos no salgan de `root`, para que un error de ruta
 * no escriba donde no se quería.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const MAX_READ = 512 * 1024        // lo que se devuelve de un archivo de una vez
const MAX_OUTPUT = 256 * 1024      // salida de un comando
const DEFAULT_TIMEOUT = 120        // s
const MAX_TIMEOUT = 1800           // s

/** @param {string} root @param {string} p */
export function resolveIn (root, p) {
  const abs = path.resolve(root, String(p ?? '.'))
  const rel = path.relative(root, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`path outside the project root: ${p}`)
  return abs
}

/** @param {string} s @param {number} max */
const cut = (s, max) => s.length > max ? s.slice(0, max) + `\n… [cut: ${s.length - max} more characters]` : s

/**
 * @param {string} cmd @param {string} cwd @param {number} timeoutS
 * @returns {Promise<{ code: number | null, out: string, timedOut: boolean }>}
 */
function run (cmd, cwd, timeoutS) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', cmd], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let out = ''
    let timedOut = false
    const add = (/** @type {Buffer} */ d) => { if (out.length < MAX_OUTPUT * 2) out += d.toString() }
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL') } catch (_) {}
    }, timeoutS * 1000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: cut(out, MAX_OUTPUT), timedOut }) })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: e.message, timedOut: false }) })
  })
}

/**
 * @typedef {object} Tool
 * @property {string} name
 * @property {string} description
 * @property {object} inputSchema
 * @property {(args: any) => Promise<string>} call
 */

/** @param {{ root: string }} opts @returns {Tool[]} */
export function makeTools ({ root }) {
  return [
    {
      name: 'read_file',
      description: `Read a text file of the project (root: ${root}). Paths are relative to the root. Optional 1-based line offset and limit.`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer', minimum: 1 },
          limit: { type: 'integer', minimum: 1 }
        },
        required: ['path']
      },
      async call ({ path: p, offset, limit }) {
        const text = fs.readFileSync(resolveIn(root, p), 'utf8')
        if (!offset && !limit) return cut(text, MAX_READ)
        const lines = text.split('\n')
        const from = (offset || 1) - 1
        return cut(lines.slice(from, limit ? from + limit : undefined).map((l, i) => `${from + i + 1}\t${l}`).join('\n'), MAX_READ)
      }
    },
    {
      name: 'list_dir',
      description: 'List a directory of the project (folders end with /).',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      async call ({ path: p }) {
        const dir = resolveIn(root, p || '.')
        return fs.readdirSync(dir, { withFileTypes: true })
          .map((d) => d.name + (d.isDirectory() ? '/' : ''))
          .sort()
          .join('\n')
      }
    },
    {
      name: 'search',
      description: 'Search the project for a regular expression (grep -rnE), skipping node_modules, dist and .git. Optional sub-path and glob (e.g. "*.md").',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
          glob: { type: 'string' },
          ignore_case: { type: 'boolean' }
        },
        required: ['pattern']
      },
      async call ({ pattern, path: p, glob, ignore_case: ic }) {
        const dir = resolveIn(root, p || '.')
        const args = ['-rnEI', '--exclude-dir=node_modules', '--exclude-dir=dist', '--exclude-dir=.git', '--exclude-dir=target']
        if (ic) args.push('-i')
        if (glob) args.push(`--include=${glob}`)
        const q = (/** @type {string} */ s) => `'${s.replace(/'/g, `'\\''`)}'`
        const r = await run(`grep ${args.map(q).join(' ')} -e ${q(pattern)} ${q(dir)} | head -500`, root, 60)
        return r.out.split(root + '/').join('') || 'no matches'
      }
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a file of the project with the given content. Creates missing folders.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content']
      },
      async call ({ path: p, content }) {
        const abs = resolveIn(root, p)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, String(content))
        return `wrote ${Buffer.byteLength(String(content))} bytes to ${path.relative(root, abs)}`
      }
    },
    {
      name: 'edit_file',
      description: 'Replace an exact piece of text in a file. old_text must appear exactly once, unless replace_all is true.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' }
        },
        required: ['path', 'old_text', 'new_text']
      },
      async call ({ path: p, old_text: a, new_text: b, replace_all: all }) {
        const abs = resolveIn(root, p)
        const text = fs.readFileSync(abs, 'utf8')
        const n = text.split(a).length - 1
        if (n === 0) throw new Error('old_text not found')
        if (n > 1 && !all) throw new Error(`old_text appears ${n} times: add context or set replace_all`)
        fs.writeFileSync(abs, all ? text.split(a).join(b) : text.replace(a, () => b))
        return `replaced ${all ? n : 1} occurrence(s) in ${path.relative(root, abs)}`
      }
    },
    {
      name: 'run_command',
      description: `Run a bash command on the owner's machine (git, npm, node, grep, the Dotrino CLIs…). cwd is relative to the project root. Timeout in seconds (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT}). Returns the exit code and the combined output.`,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string' },
          timeout: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT }
        },
        required: ['command']
      },
      async call ({ command, cwd, timeout }) {
        const r = await run(String(command), resolveIn(root, cwd || '.'), Math.min(timeout || DEFAULT_TIMEOUT, MAX_TIMEOUT))
        return `${r.timedOut ? 'TIMED OUT, killed' : `exit ${r.code}`}\n${r.out}`
      }
    }
  ]
}
