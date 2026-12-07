/** User-facing engine options. CLI formatting and dispatch live in the entry point. */
export interface WalkOptions {
  ignoreFile: string
  hidden: boolean
  noGit: boolean
}

export type DiagramRenderer = 'dot' | 'mermaid' | 'wavedrom' | 'tikz' | 'excalidraw'
export type DiagramFormat = 'svg' | 'png'
export type ToolName = 'dot' | 'mmdc' | 'wavedrom' | 'latex' | 'dvisvgm' | 'excalidraw-export'

export interface ExportOptions extends WalkOptions {
  source: string
  destination: string
  startAt?: string
  frontmatter: 'always' | 'never' | 'auto'
  skipTags: readonly string[]
  onlyTags: readonly string[]
  noRecursiveEmbeds: boolean
  preserveMtime: boolean
  missingSection: 'embed-full' | 'skip' | 'fail'
  comments: 'keep' | 'convert' | 'strip'
  failFast: boolean
  hardLinebreaks: boolean
  renderers: readonly DiagramRenderer[]
  diagramFormat: DiagramFormat
  diagramBins: ReadonlyMap<ToolName, string>
}

export type ExportEvent =
  | { type: 'start'; total: number }
  | { type: 'file-done' | 'file-skipped'; path: string }
  | { type: 'file-failed'; path: string; message: string }
  | { type: 'warning'; path: string | null; message: string }
  | { type: 'diagram-render'; language: string; index: number; total: number }
  | { type: 'end'; failed: string[] }

export type WikiTargetResolution =
  | { type: 'found'; path: string }
  | { type: 'missing' | 'ambiguous' }

export type WikiTargetResolver =
  (source: string, file: string) => WikiTargetResolution | Promise<WikiTargetResolution>

export interface ExportRuntime {
  emit?(event: ExportEvent): void
  stderr?(line: string): void
  signal?: AbortSignal
  /** Overrides the default Obsidian matching for wiki links and embeds.
   * The resolver receives the exporting note's path and a parsed file part.
   * A found path must be one of the exact paths in the filtered vault list. */
  createWikiTargetResolver?(files: readonly string[]): WikiTargetResolver
  /** Supplies the render session for this export. Return undefined to use the configured CLI renderers. */
  createDiagramSession?(context: DiagramSessionContext): DiagramSession | undefined | Promise<DiagramSession | undefined>
}

export interface CheckOptions extends WalkOptions {
  source: string
  startAt?: string
}

export type LinkCheckStatus =
  | { type: 'ok' | 'unknown' }
  | { type: 'missing-file' | 'out-of-bounds'; target: string }
  | { type: 'missing-section'; target: string; section: string }
  | { type: 'missing-block'; target: string; block: string }
  | { type: 'file-unreadable'; message: string }
  | { type: 'external-skipped'; url: string }

export interface LinkCheckReport {
  source: string
  line: number
  raw: string
  kind: 'wiki-link' | 'wiki-embed' | 'markdown-link' | 'markdown-image' | 'unknown'
  status: LinkCheckStatus
}

export interface CheckSummary {
  filesChecked: number
  reports: LinkCheckReport[]
  totalLinks: number
  broken: number
  skipped: number
}

export interface NoteAnalysis {
  wikirefs: readonly { text: string; embed: boolean; offset: number }[]
  markdownLinks: readonly { destination: string; image: boolean; offset: number }[]
  headings: readonly string[]
  markdownHeadings: readonly string[]
  blocks: ReadonlySet<string>
}

export interface DiagramFence {
  info: string
  source: string
}

export interface DiagramSessionContext {
  /** The filtered vault file list, including targets outside startAt. */
  readonly files: readonly string[]
  readonly startAt: string
  readonly destination: string
  readonly format: DiagramFormat
  readonly singleFile: boolean
  emit?(event: ExportEvent): void
  warn(path: string | null, message: string): void
  readonly signal?: AbortSignal
  scanFences(sourcePath: string, text: string): readonly DiagramFence[]
  isExcalidrawPath(path: string): boolean
  markdownHasExcalidrawFrontmatter(text: string): boolean
  assetFilename(stem: string, renderer: string, language: string, source: string, format: DiagramFormat): string
  imageUrl(assetPath: string, noteDestination: string): string
}

export interface DiagramOptions {
  files: readonly string[]
  startAt: string
  destination: string
  renderers: readonly DiagramRenderer[]
  format: DiagramFormat
  bins: ReadonlyMap<ToolName, string>
  scanFences(sourcePath: string, text: string): readonly DiagramFence[]
  emit?(event: ExportEvent): void
  warn(path: string | null, message: string): void
  signal?: AbortSignal
}

/** Converted asset paths use the source vault layout when exports rewrite relative links. */
export type ExportDrawingStatus =
  | { kind: 'converted'; assetPath: string }
  | { kind: 'failed' | 'out-of-scope' }
  /** Defaults to the original target. An assetPath in the source vault layout is linked relative to the exported note. */
  | { kind: 'degraded-link'; assetPath?: string; warning?: string }
  /** Keeps the display text without linking to the drawing. */
  | { kind: 'degraded-text'; warning?: string }

export interface DiagramSession {
  renderFence(fence: DiagramFence, paths: { source: string; destination: string }):
    Promise<{ url: string; alt: string } | undefined>
  covers(path: string): boolean
  assetPath(path: string): string | undefined
  drawing(path: string): ExportDrawingStatus | undefined
  /** Called for an unclassified embed. Source is the current note; origin is the outermost exported note. */
  resolveEmbeddedFile?(target: { path: string; source: string; origin: string }):
    ExportDrawingStatus | undefined | Promise<ExportDrawingStatus | undefined>
  close(): Promise<void>
}
