import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const packer = join(root, 'cli-ts', 'scripts', 'package-release.mjs')
const windows = process.platform === 'win32'
const python = process.env.PYTHON || (windows ? 'python' : 'python3')
const archives = [
  'x86_64-pc-windows-msvc.zip',
  'x86_64-unknown-linux-gnu.tar.xz',
  'aarch64-apple-darwin.tar.xz',
  'x86_64-apple-darwin.tar.xz',
].flatMap(target => [
  'obsidian-export-' + target,
  'obsidian-export-lite-' + target,
])
const expectedTag = 'v' + JSON.parse(await readFile(join(root, 'cli-ts', 'package.json'), 'utf8')).version

function run(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, ...options })
  assert.ifError(result.error)
  return result
}
function success(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  const result = run(command, args, options)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function archiveFiles(archive: string) {
  if (!archive.endsWith('.zip')) return success('tar', ['-tf', archive]).split(/\r?\n/)
  return JSON.parse(success(python, [
    '-c', 'import json, sys; from zipfile import ZipFile; print(json.dumps(ZipFile(sys.argv[1]).namelist()))',
    archive,
  ])) as string[]
}

test('an invalid release tag fails before writing any artifacts', async t => {
  const dest = await mkdtemp(join(tmpdir(), 'obsidian-release-tag-'))
  t.after(() => rm(dest, { recursive: true, force: true }))
  const result = run(process.execPath, [packer, dest, 'v0.0.0'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /tag.*v0\.0\.0.*does not match.*v\d+\.\d+\.\d+/i)
  assert.deepEqual(await readdir(dest), [])
})

async function taggedCheckout(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'obsidian-release-checkout-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'checkout')
  const pkg = join(cwd, 'cli-ts')
  const scripts = join(pkg, 'scripts')
  await mkdir(scripts, { recursive: true })
  const command = join(scripts, 'package-release.mjs')
  await copyFile(packer, command)
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ version: expectedTag.slice(1) }))
  await writeFile(join(scripts, 'build-cli.mjs'), "throw new Error('build should not run')\n")
  const git = (...args: string[]) => success('git', args, { cwd })
  git('init', '--quiet')
  git('config', 'user.name', 'Release Test')
  git('config', 'user.email', 'release-test@example.invalid')
  git('add', '--all')
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'release fixture')
  git('tag', '--no-sign', '--annotate', '-m', 'release fixture', expectedTag)
  return { git, command, scripts, dest: join(dir, 'release') }
}

test('a tagged release refuses a different commit even if the CLI version matches', async t => {
  const { git, command, dest } = await taggedCheckout(t)
  git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'different commit')
  const result = run(process.execPath, [command, dest, expectedTag])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /release tag .* does not point to HEAD/i)
  await assert.rejects(readdir(dest), { code: 'ENOENT' })
})

test('a tagged release refuses working-tree changes before building', async t => {
  const { command, dest, scripts } = await taggedCheckout(t)
  await writeFile(join(scripts, 'build-cli.mjs'), "throw new Error('changed build should not run')\n")
  const result = run(process.execPath, [command, dest, expectedTag])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /clean checkout/i)
  await assert.rejects(readdir(dest), { code: 'ENOENT' })
})

test('the checked-in release command creates matched runnerless artifacts and launches through PATH', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'obsidian-script-release-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dest = join(dir, 'release')
  success(process.execPath, [packer, dest])
  const names = await readdir(dest)
  const signedNames = [...archives, 'source.tar.gz']
  assert.deepEqual(names.sort(), [
    ...signedNames, ...signedNames.map(name => name + '.sha256'), 'sha256.sum',
  ].sort())
  const sums = new Set((await readFile(join(dest, 'sha256.sum'), 'utf8')).trim().split('\n'))
  assert.equal(sums.size, signedNames.length)

  const { releaseTarget } = await import('../src/update.ts')
  const script = 'obsidian-export.cjs'
  const notices = 'THIRD_PARTY_NOTICES.txt'
  for (const name of signedNames) {
    const archive = join(dest, name)
    const digest = createHash('sha256').update(await readFile(archive)).digest('hex')
    const line = digest + ' *' + name
    assert.equal((await readFile(archive + '.sha256', 'utf8')).trim(), line)
    assert.ok(sums.has(line), name)
    if (name === 'source.tar.gz') continue
    const isZip = name.endsWith('.zip')
    const launcher = isZip ? 'obsidian-export.cmd' : 'obsidian-export'
    const files = archiveFiles(archive).sort()
    assert.deepEqual(files, ['CHANGELOG.md', 'LICENSE', 'README.md', notices, launcher, script].sort(), name)
    if ((windows && !isZip) || (!windows && !name.endsWith(releaseTarget(process.platform, process.arch) + '.tar.xz'))) continue

    const unpacked = await mkdtemp(join(dir, '脚本路径 with space '))
    if (isZip) success(python, ['-m', 'zipfile', '-e', archive, unpacked])
    else success('tar', ['-xf', archive, '-C', unpacked])
    assert.doesNotMatch(await readFile(join(unpacked, notices), 'utf8'), /Node\.js is licensed for use as follows/)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'))
    const runLauncher = (args: string[], path: string) => {
      const options = { cwd: unpacked, env: { ...env, PATH: path } }
      return windows
        ? run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', launcher, ...args], options)
        : run(join(unpacked, launcher), args, options)
    }
    const nodeDir = dirname(process.execPath)
    const version = runLauncher(['--version'], nodeDir)
    assert.equal(version.status, 0, version.stderr)
    assert.equal(version.stdout.trim(), 'obsidian-export ' + expectedTag.slice(1))
    const full = !name.includes('-lite-')
    const update = runLauncher(['update', '--help'], nodeDir)
    assert.equal(update.status, 0, update.stderr)
    assert.equal(update.stdout.startsWith('Usage: obsidian-export update [OPTIONS]'), full)

    const source = '笔记 with space.md', output = '输出 with space'
    await writeFile(join(unpacked, source), '# Sample\n')
    await mkdir(join(unpacked, output))
    const exported = runLauncher(['--progress', 'json', source, output], nodeDir)
    assert.equal(exported.status, 0, exported.stderr)
    const events = exported.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.equal(events.at(-1)?.type, 'end')
    assert.equal(await readFile(join(unpacked, output, source), 'utf8'), '# Sample\n')

    // An executable in the launcher's current directory is not a system Node.
    await writeFile(join(unpacked, windows ? 'node.exe' : 'node'), 'not a valid executable')
    if (!windows) await chmod(join(unpacked, 'node'), 0o755)
    const absent = runLauncher(['--version'], join(dir, 'missing'))
    assert.equal(absent.status, 1)
    assert.equal(absent.stdout, '')
    assert.match(absent.stderr, /Node\.js \d+\.x LTS.*PATH/)

    // Run the actual released script with an injected version marker to
    // exercise the startup gate without downloading a second Node runtime.
    const versionShim = join(dir, 'old-version.cjs')
    await writeFile(versionShim, "Object.defineProperty(process, 'version', { value: 'v22.0.0' })\n")
    const incompatible = run(process.execPath, ['--require', versionShim, join(unpacked, script), '--version'])
    assert.equal(incompatible.status, 1)
    assert.equal(incompatible.stdout, '')
    assert.match(incompatible.stderr, /requires Node\.js \d+\.x LTS.*v22\.0\.0/)
  }
})

test('CLI updates target the runtime host rather than the build machine', async () => {
  const { releaseTarget } = await import('../src/update.ts')
  assert.equal(releaseTarget('win32', 'x64'), 'x86_64-pc-windows-msvc')
  assert.equal(releaseTarget('linux', 'x64'), 'x86_64-unknown-linux-gnu')
  assert.equal(releaseTarget('darwin', 'arm64'), 'aarch64-apple-darwin')
  assert.equal(releaseTarget('darwin', 'x64'), 'x86_64-apple-darwin')
  assert.equal(releaseTarget('linux', 'arm64'), undefined)
})
