// Gumdrop's v26.11.0 usage is part of the CLI contract, including argument names.
export const usage = {
  export: `Positional arguments:
  source                      Read notes from this source
  destination                 Write notes to this destination

Optional arguments:
  -h, --help                  Display program help
  -v, --version               Display version information
  --start-at START-AT         Only export notes under this sub-path
  --frontmatter FRONTMATTER-STRATEGY
                              Frontmatter strategy (one of: always, never, auto) (default: auto)
  --ignore-file IGNORE-FILE   Read ignore patterns from files with this name (default: .export-ignore)
  --skip-tags SKIP-TAGS       Exclude files with this tag from the export
  --only-tags ONLY-TAGS       Export only files with this tag
  --hidden                    Export hidden files (default: false)
  --no-git                    Disable git integration (default: false)
  --no-recursive-embeds       Don't process embeds recursively (default: false)
  --preserve-mtime            Preserve the mtime of exported files (default: false)
  --missing-section MISSING-SECTION
                              What to do when an embed points at a missing section (one of: embed-full, skip, fail) (default: skip)
  --comments COMMENTS         What to do with Obsidian %% comments (one of: keep, convert, strip) (default: keep)
  --fail-fast                 Stop on the first failing file instead of continuing and reporting all failures at the end (default: false)
  --progress PROGRESS         Progress output format (one of: none, json). json emits machine-readable JSON Lines events on stdout (default: none)
  --hard-linebreaks           Convert soft line breaks to hard line breaks. This mimics Obsidian's 'Strict line breaks' setting (default: false)
  --render-diagrams RENDER-DIAGRAMS
                              Render diagram code blocks into image assets via local tools, converting Excalidraw drawing files into images (comma-separated subset of: dot,mermaid,wavedrom,tikz,excalidraw)
  --diagram-format DIAGRAM-FORMAT
                              Output format for rendered diagrams (one of: svg, png). Renderers without raster output fall back to svg with a warning (default: svg)
  --diagram-bin DIAGRAM-BINS  Explicit executable path for a diagram tool, overriding PATH lookup (TOOL=PATH, repeatable; TOOL one of: dot,mmdc,wavedrom,latex,dvisvgm,excalidraw-export)`,
  check: `Options for \`obsidian-export check\`: walk the vault and verify every
link without writing any files.

Positional arguments:
  source                     Check all links in this vault (a folder of notes)

Optional arguments:
  -h, --help                 Display program help
  -v, --version              Display version information
  --start-at START-AT        Only check notes under this sub-path
  --ignore-file IGNORE-FILE  Read ignore patterns from files with this name (default: .export-ignore)
  --hidden                   Check hidden files (default: false)
  --no-git                   Disable git integration (default: false)
  --progress PROGRESS        Progress output format (one of: none, json). json emits machine-readable JSON Lines events on stdout (default: none)`,
  update: `Options for \`obsidian-export update\`: check GitHub for a newer release
and optionally download the matching asset.

Optional arguments:
  -h, --help           Display program help
  -v, --version        Display version information
  --download           Download the matching release asset instead of just checking
  --output OUTPUT      Directory to save the downloaded asset into (default: current directory)
  --asset ASSET        Which release asset to select (one of: cli, desktop) (default: cli)
  --proxy PROXY        HTTP proxy for updates, as host:port or http://host:port. Checks go direct first and retry through the proxy on failure; downloads always use it
  --progress PROGRESS  Progress output format (one of: none, json). json emits machine-readable JSON Lines events on stdout (default: none)`,
} as const
