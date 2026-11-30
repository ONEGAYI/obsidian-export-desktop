import { statSync } from 'node:fs'
import type { CliServices } from './dispatch.ts'
import { runCli } from './dispatch.ts'

declare const OBSIDIAN_EXPORT_BUILD_VERSION: string
declare const OBSIDIAN_EXPORT_BUILD_TARGET: string

export const version = OBSIDIAN_EXPORT_BUILD_VERSION
export const target = OBSIDIAN_EXPORT_BUILD_TARGET
type Engines = Pick<CliServices, 'exportVault' | 'checkVault' | 'update'>

export function launch(engines: Engines): void {
  const controller = new AbortController()
  process.stdout.on('error', () => {
    // Match print_line in Rust: the consumer can close its pipe early.
    process.exitCode = 1
    controller.abort()
  })
  const writeStdout = (line: string) => {
    if (!controller.signal.aborted) process.stdout.write(line + '\n')
  }
  const services: CliServices = {
    version,
    ...engines,
    isDirectory(path) {
      try { return statSync(path).isDirectory() }
      catch { return false }
    },
  }
  void runCli(process.argv.slice(2), services, {
    stdout: writeStdout,
    stderr: line => { process.stderr.write(line + '\n') },
    stderrRaw: text => { process.stderr.write(text) },
    stderrIsTerminal: process.stderr.isTTY,
    signal: controller.signal,
  }).then(code => {
    process.exitCode = controller.signal.aborted ? 1 : code
  }, failure => {
    process.stderr.write('Error: ' + (failure instanceof Error ? failure.message : String(failure)) + '\n')
    process.exitCode = 1
  })
}
