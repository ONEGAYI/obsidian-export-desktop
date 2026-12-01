import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { writeNotices } from './notices.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const selection = process.argv[2] ?? 'all'
if (process.argv.length > 3 || !['full', 'lite', 'all'].includes(selection)) {
  console.error('Usage: node cli-ts/scripts/build-cli.mjs [full|lite|all]')
  process.exitCode = 2
} else {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const nodeMajor = (await readFile(join(root, '.node-version'), 'utf8')).trim()
  if (!/^\d+$/.test(nodeMajor)) throw new Error('expected a Node major version in .node-version')
  const versionPattern = '^v' + nodeMajor + '\\.\\d+\\.\\d+$'
  const runtimeCheck = [
    'if (!new RegExp(' + JSON.stringify(versionPattern) + ').test(process.version)) {',
    '  console.error("Error: obsidian-export requires Node.js ' + nodeMajor + '.x LTS; found " + process.version +',
    '    " (" + process.execPath + "). Put Node.js ' + nodeMajor + '.x LTS on PATH and retry.");',
    '  process.exit(1);',
    '}',
  ].join('\n')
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
      banner: { js: runtimeCheck },
      define: {
        OBSIDIAN_EXPORT_BUILD_VERSION: JSON.stringify(version),
      },
    })
    if (flavor === 'lite') {
      const inputs = Object.keys(result.metafile.inputs)
      if (inputs.some(input => /(^|\/)src\/update\.ts$|node_modules\/(?:https-proxy-agent|agent-base)\//.test(input))) {
        throw new Error('Lite build contains the updater or proxy dependencies')
      }
    }
    await writeNotices(root, out, result.metafile.inputs)
    console.log(flavor + ': ' + script + ' (' + (await stat(script)).size + ' bytes)')
  }
}
