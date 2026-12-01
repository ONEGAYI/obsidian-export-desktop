import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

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

export async function writeNotices(root, out, inputs) {
  const texts = await bundledLicenses(root, inputs)
  await writeFile(join(out, 'THIRD_PARTY_NOTICES.txt'), texts.join('\n\n---\n\n') + '\n')
}
