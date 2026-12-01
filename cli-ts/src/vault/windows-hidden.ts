import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// Node's fs.Dirent does not expose FILE_ATTRIBUTE_HIDDEN. The inbox
// PowerShell queries attributes in batches for the entries the walker
// actually visits. It never recurses into ignored dirs or junctions. User
// paths are JSON on stdin, never part of the command line or script.
const script = `
$utf8 = [Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
while (($line = $reader.ReadLine()) -ne $null) {
  $decoded = ConvertFrom-Json -InputObject $line -ErrorAction Stop
  $paths = @($decoded)
  $hidden = [Collections.Generic.List[int]]::new()
  for ($i = 0; $i -lt $paths.Length; $i++) {
    try {
      $attributes = [IO.File]::GetAttributes([string]$paths[$i])
      if ($attributes -band [IO.FileAttributes]::Hidden) { $hidden.Add($i) }
    } catch {
      # Rust ignores an unavailable hidden attribute for individual entries.
    }
  }
  $writer.WriteLine((ConvertTo-Json -InputObject $hidden.ToArray() -Compress))
}
`;

type HiddenProbe = {
  hidden(paths: readonly string[]): Promise<ReadonlySet<string>>;
  close(): Promise<void>;
};

export function windowsHiddenProbe(): HiddenProbe {
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const rows = createInterface({input: child.stdout.setEncoding('utf8'), crlfDelay: Infinity});
  const lines = rows[Symbol.asyncIterator]();
  let failure: Error | undefined;
  const stopped = new Promise<void>(resolve => {
    child.on('error', error => { failure = error; });
    child.stdin.on('error', error => { failure = error; });
    child.once('close', () => resolve());
  });

  return {
    async hidden(paths) {
      const hidden = new Set<string>();
      // Bound each JSON line even in flat, attachment-heavy vaults.
      for (let offset = 0; offset < paths.length; offset += 256) {
        const batch = paths.slice(offset, offset + 256);
        const request = JSON.stringify(batch) + '\n';
        await new Promise<void>((resolve, reject) => {
          child.stdin.write(request, error => error ? reject(error) : resolve());
        });
        const row = await lines.next();
        if (row.done) throw new Error('Could not read Windows hidden-file attributes', {cause: failure});
        const indices = JSON.parse(row.value) as number[];
        for (const index of indices) hidden.add(batch[index]!);
      }
      return hidden;
    },
    async close() {
      child.stdin.end();
      try {
        await stopped;
      } finally {
        rows.close();
      }
    },
  };
}
