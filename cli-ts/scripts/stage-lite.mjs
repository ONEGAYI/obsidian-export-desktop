import { copyFile, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function checksum(text, filename) {
  const match = /^([a-f0-9]{64}) [ *]([^\r\n]+)$/i.exec(text.trimEnd())
  if (!match || match[2] !== filename) throw new Error('Invalid digest for ' + filename)
  return match[1].toLowerCase()
}

export async function stageLite(source, destination, target) {
  if (!/^[a-z0-9_-]+$/.test(target)) throw new Error('Invalid dist target: ' + target)
  const suffix = target.endsWith('-windows-msvc') ? '.zip' : '.tar.xz'
  const from = 'obsidian-export-' + target + suffix
  const to = 'obsidian-export-lite-' + target + suffix
  const digest = checksum(await readFile(join(source, from + '.sha256'), 'utf8'), from)
  if (!(await stat(join(source, from))).size) throw new Error('Empty Lite archive: ' + from)
  await copyFile(join(source, from), join(destination, to))
  await writeFile(join(destination, to + '.sha256'), digest + ' *' + to + '\n')
}

export async function addLiteChecksums(distrib) {
  const names = (await readdir(distrib)).filter(name => /^obsidian-export-lite-.+\.(?:zip|tar\.xz)\.sha256$/.test(name)).sort()
  if (!names.length) throw new Error('No Lite checksums to include in sha256.sum')
  const sum = join(distrib, 'sha256.sum')
  const lines = (await readFile(sum, 'utf8')).trimEnd().split(/\r?\n/).filter(Boolean)
  for (const name of names) {
    const archive = name.slice(0, -7)
    const digest = checksum(await readFile(join(distrib, name), 'utf8'), archive)
    const existing = lines.find(line => line.endsWith(' *' + archive) || line.endsWith('  ' + archive))
    if (existing) {
      if (checksum(existing, archive) !== digest) throw new Error('Conflicting digest for ' + archive)
    } else lines.push(digest + ' *' + archive)
  }
  await writeFile(sum, lines.join('\n') + '\n')
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [first, second, target] = process.argv.slice(2)
  if (first === '--aggregate' && second && !target) await addLiteChecksums(second)
  else if (first && second && target) await stageLite(first, second, target)
  else throw new Error('Usage: stage-lite.mjs <lite-distrib> <full-distrib> <target> | --aggregate <distrib>')
}
