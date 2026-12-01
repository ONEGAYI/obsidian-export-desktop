import type { CheckOptions, CheckSummary, ExportOptions, ExportRuntime, LinkCheckStatus } from './contracts.ts'
import type { Progress, UpdateOptions } from './arguments.ts'
import { parseCommand } from './arguments.ts'

export interface CliIO {
  stdout(line: string): void
  stderr(line: string): void
  stderrRaw?(text: string): void
  stderrIsTerminal?: boolean
  signal?: AbortSignal
}

export interface CliServices {
  version: string
  isDirectory(path: string): boolean
  exportVault(options: ExportOptions, runtime: ExportRuntime): Promise<void>
  checkVault(options: CheckOptions, signal?: AbortSignal): Promise<CheckSummary>
  update?(options: UpdateOptions, progress: Progress, io: CliIO): Promise<number>
}

/** serde_json's object keys were ordered lexically in the reference CLI. */
export function eventLine(event: object): string {
  return JSON.stringify(event, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]))
  })
}

function formatStatus(status: LinkCheckStatus): string {
  switch (status.type) {
    case 'ok': return 'ok'
    case 'missing-file': return "broken: file not found '" + status.target + "'"
    case 'out-of-bounds': return "broken: escapes the checked root '" + status.target + "'"
    case 'missing-section': return "broken: section '" + status.section + "' not found in '" + status.target + "'"
    case 'missing-block': return "broken: block '" + status.block + "' not found in '" + status.target + "'"
    case 'file-unreadable': return 'unreadable: ' + status.message
    case 'external-skipped': return "skipped: external '" + status.url + "'"
    case 'unknown': return 'unknown'
  }
}

function errorDiagnostic(error: unknown): string {
  const seen = new Set<unknown>()
  let diagnostic = ''
  while (!seen.has(error)) {
    seen.add(error)
    const message = error instanceof Error ? error.message : String(error)
    if (message && message !== diagnostic && !diagnostic.endsWith(': ' + message)) {
      diagnostic += (diagnostic ? ': ' : '') + message
    }
    if (!(error instanceof Error) || error.cause === undefined) break
    error = error.cause
  }
  return diagnostic
}

export async function runCli(argv: readonly string[], services: CliServices, io: CliIO): Promise<number> {
  if (argv[0] === 'check' && services.isDirectory('check')) {
    io.stderr("Warning: 'check' was interpreted as the link-check subcommand, but a directory "
      + "named 'check' exists here. To export from it, use './check' as the source instead.")
  }
  const command = parseCommand(argv, { version: services.version, updates: !!services.update })
  if (command.kind === 'print') {
    if (command.code === 0) io.stdout(command.text)
    else io.stderr(command.text)
    return command.code
  }
  if (command.kind === 'export' && command.warning) io.stderr(command.warning)
  const emit = command.progress === 'json' ? (event: object) => io.stdout(eventLine(event)) : undefined
  emit?.({ type: 'schema', version: 1 })
  try {
    if (io.signal?.aborted) return 1
    if (command.kind === 'update') return await services.update!(command.options, command.progress, io)
    if (command.kind === 'export') {
      await services.exportVault(command.options, {
        emit, stderr: line => io.stderr(line), signal: io.signal,
      })
      return io.signal?.aborted ? 1 : 0
    }

    const { filesChecked, totalLinks, broken, skipped, reports } =
      await services.checkVault(command.options, io.signal)
    if (io.signal?.aborted) return 1
    if (emit) {
      emit({ type: 'check-start', files: filesChecked })
      for (const report of reports) emit({ type: 'link-report', ...report })
      emit({ type: 'check-end', filesChecked, totalLinks, broken, skipped })
    } else {
      for (const report of reports) {
        io.stdout(report.source + ':' + report.line + ': ' + formatStatus(report.status) + ' [' + report.raw + ']')
      }
      io.stdout('\n' + filesChecked + ' file(s) checked, ' + totalLinks + ' link(s) found, '
        + broken + ' broken, ' + skipped + ' skipped (external)')
    }
    return broken > 0 ? 1 : 0
  } catch (error) {
    if (!io.signal?.aborted) {
      const message = errorDiagnostic(error)
      io.stderr(message.startsWith('Error:') ? message : 'Error: ' + message)
    }
    return 1
  }
}
