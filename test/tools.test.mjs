// Las herramientas en el sistema donde corre la prueba (Linux y macOS con bash, Windows con
// PowerShell), y la búsqueda sin `grep`, que se prueba en todos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run, psScript } from '../src/shell.js'
import { searchTree, globToRegExp } from '../src/search.js'
import { makeTools, resolveIn } from '../src/tools.js'

const WIN = process.platform === 'win32'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcp tools ñ-'))

test('run: output, exit code of the last command, UTF-8 and errors as text', async () => {
  const dir = tmp()
  try {
    const ok = await run(WIN ? 'Write-Output "año €"; (Get-Location).Path' : 'echo "año €"; pwd', dir, 30)
    assert.equal(ok.code, 0)
    assert.match(ok.out, /^año €\r?\n/)
    assert.ok(ok.out.includes(path.basename(dir)))
    assert.equal((await run(WIN ? 'node -e "process.exit(3)"' : 'exit 3', dir, 30)).code, 3)
    const bad = await run(WIN ? 'Get-Item ./nope' : 'ls ./nope', dir, 30)
    assert.notEqual(bad.code, 0)
    assert.match(bad.out, /nope/)
    assert.doesNotMatch(bad.out, /CLIXML/)
    const recovered = await run(WIN ? 'node -e "process.exit(3)"\nWrite-Output fine' : 'false\necho fine', dir, 30)
    assert.equal(recovered.code, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('run: a long command and quotes', async () => {
  const text = `it's "quoted" $HOME \\ ${'x'.repeat(40_000)}`
  const r = await run(WIN ? `Write-Output '${text.replace(/'/g, "''")}'` : `echo '${text.replace(/'/g, `'\\''`)}'`, os.tmpdir(), 30)
  assert.equal(r.code, 0)
  assert.equal(r.out.trimEnd(), text)
})

test('run: the timeout kills the whole tree', async () => {
  const dir = tmp()
  try {
    const started = Date.now()
    const child = `setTimeout(() => require('fs').writeFileSync('late.txt', ''), 5000)`
    const r = await run(`node -e "${child}"`, dir, 2)
    assert.equal(r.timedOut, true)
    assert.ok(Date.now() - started < 4500)
    await new Promise((resolve) => setTimeout(resolve, 4500))
    assert.equal(fs.existsSync(path.join(dir, 'late.txt')), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('psScript starts with a BOM and exits with the code of the last command', () => {
  const s = psScript('dir')
  assert.equal(s.charCodeAt(0), 0xFEFF)
  assert.match(s, /\r\ndir\r\n\$__ok = \$\?/)
})

test('searchTree: skips folders and binaries, globs, case and paths with /', async () => {
  const dir = tmp()
  try {
    for (const d of ['src/deep', 'node_modules/x', '.git']) fs.mkdirSync(path.join(dir, d), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src/deep/a.md'), 'one\r\nTwo words\r\n')
    fs.writeFileSync(path.join(dir, 'src/b.js'), 'two words\n')
    fs.writeFileSync(path.join(dir, 'node_modules/x/c.js'), 'two words\n')
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from('two words\0'))
    const find = (/** @type {any} */ o) => searchTree({ root: dir, dir, pattern: 'two w', ...o })
    assert.equal(await find({}), 'src/b.js:1:two words')
    assert.equal(await find({ glob: '*.md', ignoreCase: true }), 'src/deep/a.md:2:Two words')
    assert.equal(await find({ dir: path.join(dir, 'src', 'b.js') }), 'src/b.js:1:two words')
    assert.equal(await find({ pattern: 'nothing here' }), 'no matches')
    assert.match(await find({ timeoutMs: -1 }), /stopped after/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  assert.ok(globToRegExp('*.test.m?s').test('a.test.mjs'))
  assert.ok(!globToRegExp('*.js').test('a.json'))
})

test('search and edit_file through the tools; Windows line endings survive an edit', async () => {
  const dir = tmp()
  try {
    const tools = new Map(makeTools({ root: dir }).map((t) => [t.name, t]))
    fs.writeFileSync(path.join(dir, 'w.txt'), 'uno\r\ndos\r\ntres\r\n')
    assert.match(await tools.get('search').call({ pattern: 'do[s]' }), /^w\.txt:2:dos/)
    await tools.get('edit_file').call({ path: 'w.txt', old_text: 'uno\ndos', new_text: '1\n2' })
    assert.equal(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8'), '1\r\n2\r\ntres\r\n')
    await tools.get('write_file').call({ path: 'sub/n.txt', content: 'hola' })
    assert.equal(await tools.get('list_dir').call({}), 'sub/\nw.txt')
    assert.throws(() => resolveIn(dir, '../x'), /outside/)
    if (WIN) assert.throws(() => resolveIn(dir, 'Z:\\x'), /outside/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
