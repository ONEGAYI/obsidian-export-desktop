import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { packStandalone } from './standalone.mjs'
import { writeNotices } from './notices.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const binary = args[0] === '--binary'
if (binary) args.shift()
const selection = args.shift() ?? 'all'
if (args.length || !['full', 'lite', 'all'].includes(selection)) {
  console.error('Usage: node cli-ts/scripts/build-cli.mjs [--binary] [full|lite|all]')
  process.exitCode = 2
} else {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const triple = hostTriple()
  for (const flavor of selection === 'all' ? ['full', 'lite'] : [selection]) {
    const out = join(root, 'out', flavor)
    await mkdir(out, { recursive: true })
    const script = join(out, 'obsidian-export.cjs')
    const result = await build({
      absWorkingDir: root,
      entryPoints: [join(root, 'src', 'cli-' + flavor + '.ts')],
      outfile: script,
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      legalComments: 'eof',
      logLevel: 'warning',
      metafile: true,
      define: {
        OBSIDIAN_EXPORT_BUILD_VERSION: JSON.stringify(version),
        OBSIDIAN_EXPORT_BUILD_TARGET: JSON.stringify(triple),
      },
    })
    if (flavor === 'lite') {
      const inputs = Object.keys(result.metafile.inputs)
      if (inputs.some(input => /(^|\/)src\/update\.ts$|node_modules\/(?:https-proxy-agent|agent-base)\//.test(input))) {
        throw new Error('Lite build contains the updater or proxy dependencies')
      }
    }
    const candidate = binary ? join(out, 'obsidian-export' + (process.platform === 'win32' ? '.exe' : '')) : script
    if (binary) {
      await writeNotices(root, out, result.metafile.inputs)
      await packStandalone(script, candidate)
    }
    console.log(flavor + ' ' + triple + ': ' + candidate + ' (' + (await stat(candidate)).size + ' bytes)')
  }
}

function hostTriple() {
  if (process.platform === 'win32') {
    return process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  }
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  if (process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)) {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const libc = process.report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl'
    return arch + '-unknown-linux-' + libc
  }
  return 'unsupported'
}
