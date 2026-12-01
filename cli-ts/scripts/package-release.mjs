import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [dest, tag, ...extra] = process.argv.slice(2)
const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(root, 'cli-ts')
const { version } = JSON.parse(await readFile(join(cli, 'package.json'), 'utf8'))
const expectedTag = 'v' + version

async function main() {
  if (!dest || extra.length) {
    throw new Error('Usage: node cli-ts/scripts/package-release.mjs <output-directory> [vYY.MM.PATCH]')
  }
  if (tag !== undefined && tag !== expectedTag) {
    throw new Error('release tag ' + tag + ' does not match CLI version ' + expectedTag)
  }
  const output = resolve(dest)
  await mkdir(output, { recursive: true })
  if ((await readdir(output)).length) {
    throw new Error('release output directory must be empty: ' + output)
  }

  execFileSync(process.execPath, [join(cli, 'scripts', 'build-cli.mjs'), 'all'], { stdio: 'inherit' })
  execFileSync('git', [
    'archive', '--format=tar.gz', '--prefix=obsidian-export-' + version + '/',
    '-o', join(output, 'source.tar.gz'), 'HEAD',
  ], { cwd: root, stdio: 'inherit' })
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  execFileSync(python, [join(cli, 'scripts', 'pack-release.py'), output], { stdio: 'inherit' })
}

try { await main() }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
