import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import type { DiagramFormat, DiagramRenderer, ToolName } from '../contracts.ts'

type ResolvedTool = { path: string }
export type Toolset = ReadonlyMap<ToolName, ResolvedTool>

type ToolRequirement = { renderer: DiagramRenderer; hint: string }
const requirements: Record<ToolName, ToolRequirement> = {
  dot: { renderer: 'dot', hint: 'install Graphviz (https://graphviz.org/download/)' },
  mmdc: { renderer: 'mermaid', hint: 'npm install -g @mermaid-js/mermaid-cli' },
  wavedrom: { renderer: 'wavedrom', hint: 'npm install -g wavedrom' },
  latex: { renderer: 'tikz', hint: 'install a TeX distribution with TikZ and dvisvgm (e.g. TeX Live)' },
  dvisvgm: { renderer: 'tikz', hint: 'install a TeX distribution with TikZ and dvisvgm (e.g. TeX Live)' },
  'excalidraw-export': { renderer: 'excalidraw', hint: 'npm install -g @moona3k/excalidraw-export' },
}

const windows = process.platform === 'win32'
const isCmdScript = (path: string) => /\.(?:cmd|bat)$/iu.test(path)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

async function matchesFile(file: string, executable = false): Promise<boolean> {
  try {
    const info = await stat(file)
    return info.isFile() && (!executable || (info.mode & 0o111) !== 0)
  } catch {
    return false
  }
}

/** Windows PATH may quote entries containing the separator. */
function splitPath(value: string): string[] {
  if (!windows) return value.split(delimiter)
  const paths = ['']
  let quoted = false
  for (const char of value) {
    if (char === '"') quoted = !quoted
    else if (char === delimiter && !quoted) paths.push('')
    else paths[paths.length - 1] += char
  }
  return paths
}

async function toolOnPath(tool: ToolName, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const extensions = windows
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => ext.toLowerCase())
    : ['']
  for (const path of splitPath(env.PATH ?? '')) {
    for (const ext of extensions) {
      const candidate = join(path, tool + ext)
      if (await matchesFile(candidate, !windows)) return candidate
    }
  }
  return undefined
}

/** Resolve only the renderers detected by the structural Markdown prescan. */
export async function resolveTools(
  renderers: readonly DiagramRenderer[],
  bins: ReadonlyMap<ToolName, string>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Toolset> {
  const tools = new Map<ToolName, ResolvedTool>()
  for (const name of Object.keys(requirements) as ToolName[]) {
    const { renderer, hint } = requirements[name]
    if (!renderers.includes(renderer)) continue
    const explicit = bins.get(name)
    const path = explicit ?? await toolOnPath(name, env)
    if (path === undefined || (explicit !== undefined && !await matchesFile(explicit))) {
      const reason = explicit === undefined ? hint : `explicit path '${explicit}' does not exist`
      throw new Error(`diagram tool '${name}' required by renderer '${renderer}' is unavailable: ${reason}`)
    }
    tools.set(name, { path })
  }
  return tools
}

export function percentCmdScripts(tools: Toolset): [ToolName, string][] {
  return Array.from(tools, ([name, tool]): [ToolName, string] => [name, tool.path])
    .filter(([, path]) => isCmdScript(path) && path.includes('%'))
}

function systemTool(name: string): string {
  return process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', name) : name
}

function spawnTool(tool: ResolvedTool, args: readonly string[]) {
  if (!windows || !isCmdScript(tool.path)) {
    return spawn(tool.path, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  }

  // .cmd/.bat shims are the only shell case. Transfer text through environment
  // slots, not through concatenation into cmd source. Each slot is quoted;
  // turn off expansion of ! and reject quotes/newlines before launching.
  const components = [resolve(tool.path), ...args]
  if (components.some(value => /["\r\n\0]/u.test(value))) {
    throw new Error('cannot pass a quote or line break to a cmd script')
  }
  const env = { ...process.env }
  const slots = components.map((value, index) => {
    const name = 'OBSIDIAN_EXPORT_TOOL_ARGUMENT_' + index
    env[name] = value
    return `"%${name}%"`
  })
  const operand = '"' + slots.join(' ') + '"'
  return spawn(systemTool('cmd.exe'), ['/d', '/s', '/v:off', '/c', operand], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
  })
}

const toolTimeoutMs = 60_000
const pipeGraceMs = 5_000

async function stopOwnedChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (windows && child.pid !== undefined) {
    // For npm shims the parent is cmd.exe, not the renderer. Let taskkill
    // walk the tree first; direct termination is the bounded fallback.
    await new Promise<void>(done => {
      execFile(systemTool('taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true, timeout: pipeGraceMs,
      }, () => done())
    })
  }
  child.kill('SIGKILL')
}

type ToolOutput = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
}

/** Drain child pipes without waiting indefinitely for inherited handles. */
export async function runCommand(
  tool: ResolvedTool,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = toolTimeoutMs,
): Promise<ToolOutput> {
  signal?.throwIfAborted()
  const child = spawnTool(tool, args)
  return new Promise((resolveOutput, reject) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (bytes: Buffer) => stdout.push(bytes))
    child.stderr.on('data', (bytes: Buffer) => stderr.push(bytes))
    child.stdout.on('error', () => {})
    child.stderr.on('error', () => {})
    let settled = false
    let stopping = false
    let readGrace: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(
      () => stop(new Error(`timed out after ${Math.ceil(timeoutMs / 1000)} seconds`)),
      timeoutMs,
    )

    const clean = () => {
      settled = true
      clearTimeout(timer)
      clearTimeout(readGrace)
      signal?.removeEventListener('abort', abort)
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const finish = (code: number | null, exitSignal: NodeJS.Signals | null, closed: boolean) => {
      if (settled || stopping) return
      const output = {
        code, signal: exitSignal,
        stdout: closed || child.stdout.readableEnded ? Buffer.concat(stdout) : Buffer.alloc(0),
        stderr: closed || child.stderr.readableEnded ? Buffer.concat(stderr) : Buffer.alloc(0),
      }
      clean()
      resolveOutput(output)
    }
    const stop = (error: unknown) => {
      if (settled || stopping) return
      stopping = true
      clearTimeout(timer)
      // Even if Windows rejects the tree kill, keep the original diagnosis.
      void stopOwnedChild(child).catch(() => {}).finally(() => {
        clean()
        reject(error)
      })
    }
    const abort = () => stop(signal?.reason)

    child.once('error', error => {
      if (settled || stopping) return
      clean()
      reject(new Error(`failed to start: ${error.message}`, { cause: error }))
    })
    child.once('exit', (code, exitSignal) => {
      if (settled || stopping) return
      clearTimeout(timer)
      readGrace = setTimeout(() => finish(code, exitSignal, false), pipeGraceMs)
    })
    child.once('close', (code, exitSignal) => finish(code, exitSignal, true))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

async function run(tool: ResolvedTool, args: readonly string[], signal?: AbortSignal): Promise<ToolOutput> {
  try {
    return await runCommand(tool, args, signal)
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(`failed to run '${tool.path}': ${message(error)}`, { cause: error })
  }
}

function tail(buffer: Buffer, bytes: number): string {
  return buffer.subarray(-bytes).toString('utf8')
}

function checkExit(tool: ResolvedTool, output: ToolOutput, detail = tail(output.stderr, 800)) {
  if (output.code === 0) return
  const status = output.code === null ? `signal: ${output.signal}` : `exit ${windows ? 'code' : 'status'}: ${output.code}`
  throw new Error(`'${tool.path}' exited with ${status}: ${detail}`)
}

function missingOutput(tool: ResolvedTool, expected: string): never {
  throw new Error(`'${tool.path}' produced no ${expected} output`)
}

export async function withRenderTemp<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(resolve(tmpdir()), 'obsidian-export-render-'))
    .catch(error => { throw new Error(`failed to create rendering work directory: ${message(error)}`, { cause: error }) })
  try {
    return await work(directory)
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

export function tikzWrapper(source: string): string {
  const body = source.includes('\\begin{tikzpicture}') ? source : `\\begin{tikzpicture}\n${source}\n\\end{tikzpicture}`
  return `\\documentclass{standalone}\n\\usepackage{tikz}\n\\begin{document}\n${body}\n\\end{document}\n`
}

export async function renderWithTool(
  renderer: DiagramRenderer,
  source: string,
  format: DiagramFormat,
  tools: Toolset,
  output: string,
  signal?: AbortSignal,
): Promise<void> {
  const get = (name: ToolName): ResolvedTool => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`tool '${name}' unavailable`)
    return tool
  }
  const invoke = async (name: ToolName, args: readonly string[]) => {
    const tool = get(name)
    checkExit(tool, await run(tool, args, signal))
  }
  await withRenderTemp(async directory => {
    const input = async (file: string, contents: string, context: string) => {
      const path = join(directory, file)
      await writeFile(path, contents).catch(error => {
        throw new Error(`${context}: ${message(error)}`, { cause: error })
      })
      return path
    }

    switch (renderer) {
      case 'dot': {
        const path = await input('diagram.dot', source, 'failed to write dot input')
        return invoke('dot', ['-T' + format, path, '-o', output])
      }
      case 'mermaid': {
        const path = await input('diagram.mmd', source, 'failed to write mermaid input')
        return invoke('mmdc', ['-i', path, '-o', output])
      }
      case 'wavedrom': {
        const path = await input('diagram.json5', source, 'failed to write wavedrom input')
        const tool = get('wavedrom')
        const result = await run(tool, ['--input', path], signal)
        checkExit(tool, result)
        if (result.stdout.length === 0) missingOutput(tool, 'SVG on stdout')
        return writeFile(output, result.stdout).catch(error => {
          throw new Error(`failed to write wavedrom output '${output}': ${message(error)}`, { cause: error })
        })
      }
      case 'tikz': {
        const tex = await input('diagram.tex', tikzWrapper(source), 'failed to write tikz input')
        const latex = get('latex')
        const result = await run(latex, ['-interaction=nonstopmode', '-halt-on-error', '-output-directory', directory, tex], signal)
        if (result.code !== 0) {
          let detail = tail(result.stderr, 800)
          if (!detail) {
            const log = await readFile(join(directory, 'diagram.log')).catch(() => undefined)
            if (log) detail = tail(log, 1600)
          }
          checkExit(latex, result, detail)
        }
        const dvi = join(directory, 'diagram.dvi')
        if (!await matchesFile(dvi)) missingOutput(latex, 'diagram.dvi')
        return invoke('dvisvgm', ['--no-fonts', '--exact', '-o', output, dvi])
      }
      case 'excalidraw': {
        const path = await input('drawing.excalidraw', source, 'failed to write excalidraw input')
        await invoke('excalidraw-export', format === 'svg' ? [path, '--svg', '-o', output] : [path, '-o', output])
        if (!await matchesFile(output)) missingOutput(get('excalidraw-export'), format)
      }
    }
  })
}
