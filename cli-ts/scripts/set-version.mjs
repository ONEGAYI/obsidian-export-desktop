import { readFile, writeFile } from 'node:fs/promises'

const version = process.argv[2]
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  throw new Error('expected an x.y.z CLI version')
}

const paths = ['package.json', 'package-lock.json'].map(file => new URL('../' + file, import.meta.url))
const [pkg, lock] = await Promise.all(paths.map(async path => JSON.parse(await readFile(path, 'utf8'))))
if (lock.version !== pkg.version || lock.packages[''].version !== pkg.version) {
  throw new Error('CLI package and lock versions disagree; repair them before bumping')
}
pkg.version = lock.version = lock.packages[''].version = version
const json = value => JSON.stringify(value, null, 2) + '\n'
await Promise.all([pkg, lock].map((value, i) => writeFile(paths[i], json(value))))
