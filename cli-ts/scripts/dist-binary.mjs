import { spawnSync } from 'node:child_process'
import { chmod, copyFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))

const nativeTargets = {
  'win32:x64': 'x86_64-pc-windows-msvc',
  'linux:x64': 'x86_64-unknown-linux-gnu',
  'darwin:arm64': 'aarch64-apple-darwin',
  'darwin:x64': 'x86_64-apple-darwin',
}

async function stageBinary() {
  const flavor = process.env.OBSIDIAN_EXPORT_CLI_FLAVOR ?? 'full'
  if (flavor !== 'full' && flavor !== 'lite') {
    throw new Error('OBSIDIAN_EXPORT_CLI_FLAVOR must be full or lite')
  }

  const host = process.platform + ':' + process.arch
  const native = nativeTargets[host]
  const target = process.env.CARGO_DIST_TARGET
  if (!native || target !== native) {
    throw new Error(`CARGO_DIST_TARGET must match the native Node runtime (${host}: ${native ?? 'unsupported'}); got ${target ?? 'unset'}`)
  }
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) {
    throw new Error('the x86_64-unknown-linux-gnu target requires a glibc-linked Node runtime')
  }

  const built = spawnSync(process.execPath, ['scripts/build-cli.mjs', '--binary', flavor], {
    cwd: packageRoot,
    stdio: 'inherit',
  })
  if (built.error) throw built.error
  if (built.status !== 0) {
    console.error(`dist-binary: build-cli failed (${built.signal ?? built.status})`)
    process.exitCode = built.status ?? 1
    return
  }

  // cargo-dist 0.30.0 collects generic binaries at the package root, not at
  // the builder's out/<flavor> path. Only stage lite in an isolated local build.
  const executable = process.platform === 'win32' ? 'obsidian-export.exe' : 'obsidian-export'
  const source = join(packageRoot, 'out', flavor, executable)
  const targetPath = join(packageRoot, executable)
  const binary = await stat(source)
  if (!binary.isFile() || (process.platform !== 'win32' && !(binary.mode & 0o111))) {
    throw new Error(`builder did not produce an executable file at ${source}`)
  }
  await copyFile(source, targetPath)
  if (process.platform !== 'win32') await chmod(targetPath, binary.mode & 0o777)
  await copyFile(join(packageRoot, 'out', flavor, 'THIRD_PARTY_NOTICES.txt'),
    join(packageRoot, 'THIRD_PARTY_NOTICES.txt'))
}

try {
  await stageBinary()
} catch (error) {
  console.error('dist-binary: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
