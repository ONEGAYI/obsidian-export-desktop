import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { ToolName } from '../src/contracts.ts'

const windows = process.platform === 'win32'

export async function mockTools(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'obsidian-render-mock-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const driver = join(dir, 'mock.cjs')
  await writeFile(driver, `const fs = require('node:fs'); const path = require('node:path');
const [, , name, ...args] = process.argv;
fs.appendFileSync(path.join(__dirname, 'calls'), JSON.stringify([name, ...args]) + '\\n');
const file = name === 'dot' || name === 'mmdc' || name === 'wavedrom' ? args[1]
  : name === 'excalidraw-export' ? args[0] : name === 'latex' ? args[4] : undefined;
const source = file ? fs.readFileSync(file, 'utf8') : '';
if (source.includes('FAIL')) {
  if (name === 'latex') fs.writeFileSync(path.join(args[3], 'diagram.log'), 'TeX failed intentionally');
  else process.stderr.write('renderer failed intentionally');
  process.exit(1);
}
if (source.includes('NO_OUTPUT')) process.exit(0);
if (name === 'latex') fs.writeFileSync(path.join(args[3], 'diagram.dvi'), source);
else if (name === 'wavedrom') process.stdout.write('<svg/>\\n');
else fs.writeFileSync(args[args.indexOf('-o') + 1], '<svg/>\\n');`)
  const result = new Map<ToolName, string>()
  for (const tool of ['dot', 'mmdc', 'wavedrom', 'latex', 'dvisvgm', 'excalidraw-export'] as const) {
    // An npm-like shim, including literal cmd punctuation in its path.
    const leaf = windows ? `${tool} %OBS_EXPORT_TEST_NAME% 图 & shim.cmd` : tool
    const file = join(dir, leaf)
    await writeFile(file, windows
      ? `@"${process.execPath}" "%~dp0mock.cjs" ${tool} %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/mock.cjs" ${tool} "$@"\n`,
    { mode: 0o755 })
    result.set(tool, file)
  }
  return { dir, paths: result, calls: join(dir, 'calls') }
}
