import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import postject from 'postject'

const exec = promisify(execFile)
const fuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'

async function windowsSigntool() {
  const sdk = process.env['ProgramFiles(x86)']
  if (sdk) {
    const versions = join(sdk, 'Windows Kits', '10', 'bin')
    if (existsSync(versions)) {
      const paths = (await readdir(versions))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map(version => join(versions, version, process.arch === 'arm64' ? 'arm64' : 'x64', 'signtool.exe'))
      const found = paths.find(existsSync)
      if (found) return found
    }
  }
  return 'signtool.exe'
}

/** Node 24 SEA, using the same runtime binary both to create and to host the application blob. */
export async function packStandalone(input, output) {
  const out = resolve(output)
  const win = process.platform === 'win32'
  const mac = process.platform === 'darwin'
  const parent = dirname(out)
  await mkdir(parent, { recursive: true })
  const temp = await mkdtemp(join(parent, '.sea-'))
  try {
    const config = join(temp, 'sea.json')
    const blob = join(temp, 'sea.blob')
    const binary = join(temp, win ? 'obsidian-export.exe' : 'obsidian-export')
    await writeFile(config, JSON.stringify({
      main: resolve(input), output: blob,
      disableExperimentalSEAWarning: true, execArgvExtension: 'none',
    }))
    await exec(process.execPath, ['--experimental-sea-config', config])
    await copyFile(process.execPath, binary)
    if (win) {
      try { await exec(await windowsSigntool(), ['remove', '/s', binary]) }
      catch (error) {
        // The documented Node SEA Windows flow also permits postject to replace an
        // existing signature if the SDK isn't installed on a CLI-only build host.
        if (error.code !== 'ENOENT') throw error
        process.stderr.write('Windows SDK signtool unavailable; embedding an unsigned CLI binary.\n')
      }
    } else {
      await chmod(binary, 0o755)
      if (mac) await exec('codesign', ['--remove-signature', binary])
    }
    await postject.inject(binary, 'NODE_SEA_BLOB', await readFile(blob), {
      sentinelFuse: fuse,
      ...(mac ? { machoSegmentName: 'NODE_SEA' } : {}),
    })
    if (mac) await exec('codesign', ['--sign', '-', binary])
    await rename(binary, out)
  } finally {
    await rm(temp, { force: true, recursive: true })
  }
}
