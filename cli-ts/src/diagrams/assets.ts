import { dirname, relative } from 'node:path'
import type { DiagramFormat, DiagramRenderer } from '../contracts.ts'

const fnvOffset = 0xcbf29ce484222325n
const fnvPrime = 0x100000001b3n

/** Stable across runtimes and compatible with already-rendered Rust assets. */
export function assetFilename(
  stem: string,
  renderer: DiagramRenderer,
  language: string,
  source: string,
  format: DiagramFormat,
): string {
  let hash = 0n
  for (const part of [renderer, '\0', language, '\0', source, '\0', format]) {
    if (hash === 0n) hash = fnvOffset
    for (const byte of Buffer.from(part)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * fnvPrime)
  }
  const digest = (hash || fnvOffset).toString(16).padStart(16, '0')
  return `${[...stem].slice(0, 80).join('')}-${digest}.${format}`
}

export function imageUrl(asset: string, destination: string): string {
  return relative(dirname(destination), asset)
    .replace(/\\/gu, '/')
    .replace(/[\x00-\x20\x7f()%?#]/gu, char => '%' + char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase())
}
