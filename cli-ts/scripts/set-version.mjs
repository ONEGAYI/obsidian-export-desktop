import { readFile, writeFile } from 'node:fs/promises'

const version = process.argv[2]
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  throw new Error('expected an x.y.z CLI version')
}

const paths = ['package.json', 'package-lock.json', 'dist.toml'].map(file => new URL('../' + file, import.meta.url))
const [pkgRaw, lockRaw, distRaw] = await Promise.all(paths.map(path => readFile(path, 'utf8')))
const pkg = JSON.parse(pkgRaw), lock = JSON.parse(lockRaw)
const match = /^version = "([^"]+)"$/m.exec(distRaw)
if (!match || match[1] !== pkg.version || lock.version !== pkg.version || lock.packages[''].version !== pkg.version) {
  throw new Error('CLI package, lock and dist versions disagree; repair them before bumping')
}
pkg.version = lock.version = lock.packages[''].version = version
const json = value => JSON.stringify(value, null, 2) + '\n'
const files = [json(pkg), json(lock), distRaw.replace(match[0], 'version = "' + version + '"')]
for (let i = 0; i < paths.length; i++) await writeFile(paths[i], files[i])
