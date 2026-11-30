import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

async function bundledLicenses(root, inputs) {
  const packages = new Set()
  for (const input of Object.keys(inputs)) {
    const parts = input.split('/')
    const at = parts.lastIndexOf('node_modules')
    if (at >= 0) packages.add(parts.slice(0, at + (parts[at + 1].startsWith('@') ? 3 : 2)).join('/'))
  }
  const texts = []
  for (const relative of [...packages].sort()) {
    const dir = resolve(root, relative)
    const { name, version, license } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /^(license|licence|copying|notice)(?:[.-].+)?$/i.test(entry.name))
      .map(entry => entry.name).sort()
    if (!files.length) throw new Error('Bundled dependency is missing license text: ' + name)
    const terms = await Promise.all(files.map(file => readFile(join(dir, file), 'utf8')))
    texts.push(name + ' ' + version + ' (' + license + ')\n\n' + terms.map(text => text.trimEnd()).join('\n\n'))
  }
  return texts
}

async function runtimeLicense(root) {
  const version = process.versions.node
  // The official node archive has LICENSE next to its binary on Windows,
  // or one level above bin/ on Unix. Tool managers may omit it.
  const node = dirname(process.execPath)
  const cache = join(root, 'out', 'LICENSE.node-v' + version + '.txt')
  for (const path of [cache, join(node, 'LICENSE'), join(node, '..', 'LICENSE')]) {
    try {
      const text = await readFile(path, 'utf8')
      if (text.includes('Node.js is licensed for use as follows')) return text
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const url = 'https://raw.githubusercontent.com/nodejs/node/v' + version + '/LICENSE'
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error('Could not get Node runtime LICENSE: HTTP ' + response.status)
  const text = await response.text()
  if (!text.includes('Node.js is licensed for use as follows')) throw new Error('Unexpected Node runtime LICENSE')
  await writeFile(cache, text)
  return text
}

export async function writeNotices(root, out, inputs) {
  const texts = [
    'Node.js v' + process.versions.node + '\n\n' + (await runtimeLicense(root)).trimEnd(),
    ...await bundledLicenses(root, inputs),
  ]
  await writeFile(join(out, 'THIRD_PARTY_NOTICES.txt'), texts.join('\n\n---\n\n') + '\n')
}
