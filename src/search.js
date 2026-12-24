/**
 * Buscar sin `grep`, para Windows: lo mismo que `grep -rnEI` con las carpetas de siempre fuera.
 * La expresión es de JavaScript. Va por partes (asíncrono) para que el servidor siga mandando
 * señales de vida mientras busca.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const SKIP_DIRS = ['node_modules', 'dist', '.git', 'target']
export const MAX_LINES = 500
const MAX_FILE = 20 * 1024 * 1024

/** `*.md` → expresión, sobre el nombre del archivo. @param {string} glob */
export function globToRegExp (glob) {
  const body = glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${body}$`, 'i')
}

/**
 * @param {{ root: string, dir: string, pattern: string, glob?: string, ignoreCase?: boolean, timeoutMs?: number }} o
 * @returns {Promise<string>}
 */
export async function searchTree ({ root, dir, pattern, glob, ignoreCase, timeoutMs = 60_000 }) {
  const re = new RegExp(pattern, ignoreCase ? 'i' : '')
  const only = glob ? globToRegExp(glob) : null
  const until = Date.now() + timeoutMs
  /** @type {string[]} */
  const hits = []
  let unreadable = 0
  let stopped = ''

  /** @param {string} file */
  async function searchFile (file) {
    if ((await fs.stat(file)).size > MAX_FILE) return
    const buf = await fs.readFile(file)
    if (buf.subarray(0, 8192).includes(0)) return   // binario
    const rel = path.relative(root, file).split(path.sep).join('/')
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue
      hits.push(`${rel}:${i + 1}:${lines[i]}`)
      if (hits.length >= MAX_LINES) { stopped = `[stopped at ${MAX_LINES} matches]`; return }
    }
  }

  /** @param {string} d */
  async function walk (d) {
    let entries
    try { entries = await fs.readdir(d, { withFileTypes: true }) } catch (_) { unreadable++; return }
    for (const e of entries) {
      if (stopped) return
      if (Date.now() > until) { stopped = `[stopped after ${timeoutMs / 1000} s: search a smaller path]`; return }
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (!SKIP_DIRS.includes(e.name)) await walk(p) } else if (e.isFile() && (!only || only.test(e.name))) {
        try { await searchFile(p) } catch (_) { unreadable++ }
      }
    }
  }

  if ((await fs.stat(dir)).isDirectory()) await walk(dir)
  else await searchFile(dir)
  if (stopped) hits.push(stopped)
  if (unreadable) hits.push(`[${unreadable} files or folders could not be read]`)
  return hits.join('\n') || 'no matches'
}
