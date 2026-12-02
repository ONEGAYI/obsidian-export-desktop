import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os, { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { exportVault, type DiagramSession, type ExportEvent, type ExportOptions } from '../src/index.ts'
import { mockTools } from './diagram-fixture.ts'

async function fixture(t: TestContext, files: Record<string, string>, directory = tmpdir()): Promise<ExportOptions> {
  const root = await mkdtemp(join(directory, 'obsidian-host-diagrams-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'vault')
  const destination = join(root, 'out')
  await mkdir(destination)
  for (const [name, content] of Object.entries(files)) {
    const path = join(source, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  return {
    source, destination, ignoreFile: '.export-ignore', hidden: false, noGit: true,
    frontmatter: 'auto', skipTags: [], onlyTags: [], noRecursiveEmbeds: false, preserveMtime: false,
    missingSection: 'fail', comments: 'keep', failFast: false, hardLinebreaks: false,
    renderers: [], diagramFormat: 'svg', diagramBins: new Map(),
  }
}

function session(methods: Partial<DiagramSession>): DiagramSession {
  return {
    drawing: () => undefined,
    assetPath: () => undefined,
    covers: () => false,
    renderFence: async () => undefined,
    close: async () => {},
    ...methods,
  }
}

function paragraphDestinations(markdown: string): string[] {
  return fromMarkdown(markdown).children
    .filter(node => node.type === 'paragraph')
    .flatMap(node => node.children)
    .flatMap(node => node.type === 'link' || node.type === 'image' ? [node.url] : [])
}

function plainParagraphLinks(markdown: string) {
  return fromMarkdown(markdown).children.map(paragraph => {
    assert.equal(paragraph.type, 'paragraph')
    return paragraph.children.flatMap(node => {
      if (node.type === 'text' && node.value === ' ') return []
      assert.equal(node.type, 'link')
      assert.equal(node.children.length, 1)
      const [label] = node.children
      assert.equal(label?.type, 'text')
      return [{ url: node.url, label: label.value }]
    })
  })
}

const scene = '## Drawing\n\n```json\n{"elements":[]}\n```\n'
const drawingNote = '---\nexcalidraw-plugin: parsed\n---\n\n' + scene

test('native Markdown images degrade to clean links in a single-note export', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '![架构图](Board.excalidraw.md)', '![系统图][board]',
      '![*组合* ![图标](logo.svg)](Board.excalidraw.md "说明") 后文',
      '![](Sketch.md)', '[board]: Board.excalidraw.md',
    ].join('\n\n'),
    'Board.excalidraw.md': scene,
    'Sketch.md': drawingNote,
    'logo.svg': '<svg/>',
  })
  const drawing = join(options.source, 'Board.excalidraw.md')
  const sketch = join(options.source, 'Sketch.md')
  const events: ExportEvent[] = []

  await exportVault({ ...options, startAt: join(options.source, 'Note.md') }, {
    emit: event => events.push(event),
    createDiagramSession: () => session({
      drawing(path) {
        if (path === drawing) return { kind: 'degraded-link', warning: 'drawing preview unavailable' }
        if (path === sketch) return { kind: 'degraded-link' }
      },
    }),
  })

  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), [
    '[架构图](Board.excalidraw.md)', '[系统图](Board.excalidraw.md)',
    '[*组合* ![图标](logo.svg)](Board.excalidraw.md "说明") 后文', '[Sketch.md](Sketch.md)',
  ].join('\n\n') + '\n')
  assert.deepEqual(events.filter(event => event.type === 'warning'), Array.from({ length: 3 }, () => ({
    type: 'warning', path: drawing, message: 'drawing preview unavailable',
  })))
})

test('linked drawing embeds defer fallbacks past the outer link and keep converted previews inside it', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '前文 [![架构图](Board.excalidraw.md)](https://example.com) 后文',
      '[![[Board.excalidraw.md|架构图]]](https://example.com)',
      '[![架构图][board] 和 ![[Board.excalidraw.md|示意图]]][outer]',
      '[![范围外](Outside.excalidraw.md)](https://example.com)',
      '[![[Failed.excalidraw.md|失败图]]](https://example.com)',
      '[![架构图](Ready.excalidraw.md)](https://example.com)',
      '[![[Ready.excalidraw.md|成品图]]][outer]',
      '[board]: Board.excalidraw.md "图稿"', '[outer]: https://example.com "外层"',
    ].join('\n\n'),
    'Board.excalidraw.md': scene, 'Outside.excalidraw.md': scene,
    'Failed.excalidraw.md': scene, 'Ready.excalidraw.md': scene,
  })
  const board = join(options.source, 'Board.excalidraw.md')
  const outside = join(options.source, 'Outside.excalidraw.md')
  const failed = join(options.source, 'Failed.excalidraw.md')
  const ready = join(options.source, 'Ready.excalidraw.md')
  const events: ExportEvent[] = []

  await exportVault({ ...options, startAt: join(options.source, 'Note.md') }, {
    emit: event => events.push(event),
    createDiagramSession: () => session({
      drawing(path) {
        if (path === board) return { kind: 'degraded-link', warning: 'drawing preview unavailable' }
        if (path === outside) return { kind: 'out-of-scope' }
        if (path === failed) return { kind: 'failed' }
        if (path === ready) return { kind: 'converted', assetPath: join(options.source, 'Ready.excalidraw.svg') }
      },
    }),
  })

  const hint = '\n*Excalidraw drawing not rendered; the link points at the original vault file*'
  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), [
    '前文 [架构图](https://example.com) [架构图](Board.excalidraw.md) 后文',
    '[架构图](https://example.com) [架构图](Board.excalidraw.md)',
    '[架构图 和 示意图][outer] [架构图](Board.excalidraw.md "图稿") [示意图](Board.excalidraw.md)',
    '[范围外](https://example.com) [范围外](Outside.excalidraw.md)' + hint,
    '[失败图](https://example.com) [失败图](Failed.excalidraw.md)' + hint,
    '[![架构图](Ready.excalidraw.svg)](https://example.com)',
    '[![成品图](Ready.excalidraw.svg)][outer]', '[outer]: https://example.com "外层"',
  ].join('\n\n') + '\n')
  assert.deepEqual(events.filter(event => event.type === 'warning'), [
    ...Array.from({ length: 4 }, () => ({ type: 'warning', path: board, message: 'drawing preview unavailable' })),
    { type: 'warning', path: outside, message: `Excalidraw drawing '${outside}' is outside the export scope; the embed degrades to a plain link\n` },
  ])
})

for (const outerKind of ['degraded-text', 'degraded-link'] as const) {
  for (const innerKind of ['degraded-link', 'degraded-text'] as const) {
    test(`nested drawing fallbacks stay in linked image alt (${outerKind} outer, ${innerKind} inner)`, async t => {
      const options = await fixture(t, {
        'Note.md': [
          '[![outer ![inner](Inner.excalidraw.md)](Board.excalidraw.md)](https://example.com)',
          '[![outer ![[Inner]]](Board.excalidraw.md)](https://example.com)',
          '[![Drawing](Board.excalidraw.md)](https://example.com)',
        ].join('\n\n'),
        'Board.excalidraw.md': scene, 'Inner.excalidraw.md': scene, 'Inner.md': drawingNote,
      })
      const board = join(options.source, 'Board.excalidraw.md')
      const inner = join(options.source, 'Inner.excalidraw.md')
      const wikiInner = join(options.source, 'Inner.md')

      await exportVault({ ...options, startAt: join(options.source, 'Note.md') }, {
        createDiagramSession: () => session({
          drawing(path) {
            if (path === board) return { kind: outerKind }
            if (path === inner || path === wikiInner) return { kind: innerKind }
          },
        }),
      })

      const output = await readFile(join(options.destination, 'Note.md'), 'utf8')
      assert.deepEqual(plainParagraphLinks(output), ['outer inner', 'outer Inner', 'Drawing'].map(label => [
        { url: 'https://example.com', label },
        ...(outerKind === 'degraded-link' ? [{ url: 'Board.excalidraw.md', label }] : []),
      ]))
    })
  }
}

for (const [outer, asset] of [['Outer.png', 'Outer.png'], ['Ready.excalidraw.md', 'Ready.svg']] as const) {
  test(`native Markdown images defer nested drawing links past the outer link (${outer})`, async t => {
    const innerCases = [
      ['![inner](Inner.excalidraw.md)', 'Inner.excalidraw.md', 'inner'],
      ['![[Inner]]', 'Inner.md', 'Inner'],
    ] as const
    const options = await fixture(t, {
      'Note.md': innerCases.map(([embed]) => `[![outer ${embed}](${outer})](https://example.com)`).join('\n\n'),
      [outer]: outer === 'Outer.png' ? 'ordinary image' : scene,
      'Inner.excalidraw.md': scene, 'Inner.md': drawingNote,
    })
    const outerPath = join(options.source, outer)
    const innerPaths = innerCases.map(([, path]) => join(options.source, path))

    await exportVault({ ...options, startAt: join(options.source, 'Note.md') }, {
      createDiagramSession: () => session({
        drawing(path) {
          if (path === outerPath && outer !== asset) return { kind: 'converted', assetPath: join(options.source, asset) }
          if (innerPaths.includes(path)) return { kind: 'degraded-link' }
        },
      }),
    })

    const { children: paragraphs } = fromMarkdown(await readFile(join(options.destination, 'Note.md'), 'utf8'))
    assert.equal(paragraphs.length, innerCases.length)
    for (const [index, paragraph] of paragraphs.entries()) {
      const [, target, label] = innerCases[index]
      assert.equal(paragraph.type, 'paragraph')
      assert.equal(paragraph.children.length, 3)
      const [link, , fallback] = paragraph.children
      assert.equal(link.type, 'link')
      assert.equal(link.url, 'https://example.com')
      assert.equal(link.children.length, 1)
      const [image] = link.children
      assert.equal(image.type, 'image')
      assert.equal(image.url, asset)
      assert.equal(image.alt, `outer ${label}`)
      assert.equal(fallback.type, 'link')
      assert.equal(fallback.url, target)
    }
  })
}

const boardReferences = [
  '![[Board.excalidraw|Alias]]', '![Inline](Board.excalidraw.md)', '![](Board.excalidraw.md)',
  '[![Wrapped](Board.excalidraw.md)](https://example.com)', '[[Board.excalidraw|Open]]',
  '[[Board.excalidraw#Drawing|Open section]]',
  '![Open [scene](Board.excalidraw.md) *now* `code`](Board.excalidraw.md)',
  '[![*Styled* ![icon](logo.svg)](Board.excalidraw.md)](https://example.com)',
]

test('explicit host fallbacks override a stale asset path for wiki links', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '[[Board.excalidraw|Open]]', '[[Sketch.excalidraw|Sketch]]', '[[Original.excalidraw#Section|Keep label]]',
    ].join('\n\n'),
    'Board.excalidraw.md': scene, 'Sketch.excalidraw.md': scene, 'preview.svg': '<svg/>',
    'Original.excalidraw.md': '## Section\n\n' + scene,
  })
  const board = join(options.source, 'Board.excalidraw.md')
  const sketch = join(options.source, 'Sketch.excalidraw.md')
  const original = join(options.source, 'Original.excalidraw.md')
  const stale = join(options.source, 'stale.svg')
  const preview = join(options.source, 'preview.svg')
  const events: ExportEvent[] = []

  await exportVault(options, {
    emit: event => events.push(event),
    createDiagramSession: () => session({
      covers: path => path === board || path === sketch,
      assetPath: path => path === board || path === sketch || path === original ? stale : undefined,
      drawing(path) {
        if (path === board) return { kind: 'degraded-link', assetPath: preview, warning: 'using the retained preview' }
        if (path === sketch) return { kind: 'degraded-text', warning: 'no retained target' }
        if (path === original) return { kind: 'degraded-link', warning: 'using the original drawing' }
      },
    }),
  })

  const output = await readFile(join(options.destination, 'Note.md'), 'utf8')
  assert.deepEqual(paragraphDestinations(output), ['preview.svg', 'Original.excalidraw.md#section'])
  assert.equal(output, '[Open](preview.svg)\n\nSketch\n\n[Keep label](Original.excalidraw.md#section)\n')
  await access(join(options.destination, 'preview.svg'))
  assert.deepEqual(events.filter(event => event.type === 'warning'), [
    { type: 'warning', path: board, message: 'using the retained preview' },
    { type: 'warning', path: sketch, message: 'no retained target' },
    { type: 'warning', path: original, message: 'using the original drawing' },
  ])
})

test('directory drawing references degrade to links to the retained companion image', async t => {
  const asset = 'previews/Board.excalidraw.svg'
  const options = await fixture(t, {
    'notes/Note.md': boardReferences.join('\n\n'),
    'notes/Board.excalidraw.md': scene,
    [`notes/${asset}`]: '<svg/>',
  })
  const drawing = join(options.source, 'notes', 'Board.excalidraw.md')
  const assetPath = join(options.source, 'notes', asset)
  const warning = 'drawing preview unavailable; linking to the retained image'
  const events: ExportEvent[] = []

  await exportVault(options, {
    emit: event => events.push(event),
    createDiagramSession: () => session({
      covers: path => path === drawing,
      drawing: path => path === drawing ? { kind: 'degraded-link', assetPath, warning } : undefined,
    }),
  })

  const output = await readFile(join(options.destination, 'notes', 'Note.md'), 'utf8')
  assert.deepEqual(paragraphDestinations(output), [
    asset, asset, asset, 'https://example.com', asset, asset, asset, asset, 'https://example.com', asset,
  ])
  assert.equal(output, [
    `[Alias](${asset})`, `[Inline](${asset})`, `[Board.excalidraw.md](${asset})`,
    `[Wrapped](https://example.com) [Wrapped](${asset})`, `[Open](${asset})`, `[Open section](${asset})`,
    `[Open scene *now* \`code\`](${asset})`,
    `[*Styled* icon](https://example.com) [*Styled* icon](${asset})`,
  ].join('\n\n') + '\n')
  assert.equal(await readFile(join(options.destination, 'notes', asset), 'utf8'), '<svg/>')
  await assert.rejects(access(join(options.destination, 'notes', 'Board.excalidraw.md')), { code: 'ENOENT' })
  assert.deepEqual(events.filter(event => event.type === 'warning'), boardReferences.map(() => ({
    type: 'warning', path: drawing, message: warning,
  })))
})

test('a wiki link to a drawing section keeps its display text when the preview has no anchor', async t => {
  const options = await fixture(t, {
    'Note.md': '[[Board.excalidraw#Heading]]', 'Board.excalidraw.md': scene, 'preview.svg': '<svg/>',
  })
  const drawing = join(options.source, 'Board.excalidraw.md')
  const assetPath = join(options.source, 'preview.svg')

  await exportVault(options, {
    createDiagramSession: () => session({
      covers: path => path === drawing,
      drawing: path => path === drawing ? { kind: 'degraded-link', assetPath } : undefined,
    }),
  })

  const output = await readFile(join(options.destination, 'Note.md'), 'utf8')
  assert.deepEqual(plainParagraphLinks(output), [[{ url: 'preview.svg', label: 'Board.excalidraw > Heading' }]])
})

test('a wiki link to a drawing section keeps its anchor for a relative path to the same note', async t => {
  // Keep the fixture on the current drive so relative() cannot return an absolute path on Windows.
  const options = await fixture(t, {
    'Note.md': '[[Board.excalidraw#Drawing]]', 'Board.excalidraw.md': scene,
  }, process.cwd())
  const drawing = join(options.source, 'Board.excalidraw.md')
  const assetPath = relative(process.cwd(), drawing)

  await exportVault(options, {
    createDiagramSession: () => session({
      drawing: path => path === drawing ? { kind: 'degraded-link', assetPath } : undefined,
    }),
  })

  const output = await readFile(join(options.destination, 'Note.md'), 'utf8')
  assert.deepEqual(plainParagraphLinks(output), [[{ url: 'Board.excalidraw.md#drawing', label: 'Board.excalidraw > Drawing' }]])
})

test('directory drawing references degrade to text when no target is retained', async t => {
  const options = await fixture(t, { 'Note.md': boardReferences.join('\n\n'), 'Board.excalidraw.md': scene })
  const drawing = join(options.source, 'Board.excalidraw.md')
  const warning = 'drawing preview unavailable; no retained target'
  const events: ExportEvent[] = []

  await exportVault(options, {
    emit: event => events.push(event),
    createDiagramSession: () => session({
      covers: path => path === drawing,
      drawing: path => path === drawing ? { kind: 'degraded-text', warning } : undefined,
    }),
  })

  const output = await readFile(join(options.destination, 'Note.md'), 'utf8')
  assert.deepEqual(paragraphDestinations(output), ['https://example.com', 'https://example.com'])
  assert.equal(output, [
    'Alias', 'Inline', 'Board.excalidraw.md', '[Wrapped](https://example.com)', 'Open', 'Open section',
    'Open scene *now* `code`', '[*Styled* icon](https://example.com)',
  ].join('\n\n') + '\n')
  await assert.rejects(access(join(options.destination, 'Board.excalidraw.md')), { code: 'ENOENT' })
  assert.deepEqual(events.filter(event => event.type === 'warning'), boardReferences.map(() => ({
    type: 'warning', path: drawing, message: warning,
  })))
})

test('native Markdown images point to the converted asset when the drawing source is omitted', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '![架构图](Board.excalidraw.md)', '![系统图][board]',
      '![**细节**](Board%2Eexcalidraw.md?raw=1#Details "预览")', '![](Board.excalidraw.md)',
      '[board]: Board.excalidraw.md "系统预览"',
    ].join('\n\n'),
    'Board.excalidraw.md': scene,
  })
  const drawing = join(options.source, 'Board.excalidraw.md')
  const asset = 'Board.excalidraw.svg'
  const events: ExportEvent[] = []

  await exportVault(options, {
    emit: event => events.push(event),
    async createDiagramSession() {
      await writeFile(join(options.destination, asset), '<svg/>')
      return session({
        covers: path => path === drawing,
        drawing: path => path === drawing ? { kind: 'converted', assetPath: join(options.source, asset) } : undefined,
      })
    },
  })

  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), [
    '![架构图](Board.excalidraw.svg)', '![系统图](Board.excalidraw.svg "系统预览")',
    '![**细节**](Board.excalidraw.svg "预览")', '![](Board.excalidraw.svg)',
  ].join('\n\n') + '\n')
  await access(join(options.destination, asset))
  await assert.rejects(access(join(options.destination, 'Board.excalidraw.md')), { code: 'ENOENT' })
  assert.deepEqual(events.filter(event => event.type === 'warning'), [{
    type: 'warning', path: drawing,
    message: `Section reference on Excalidraw drawing '${drawing}' has no image equivalent; embedding the whole drawing\n`,
  }])
})

test('a host session renders classified SVGs and resolves unclassified image paths', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '![图](chart.svg)', '![引用图][chart]', '![[logo.svg]]', '![照片][photo]', '![[Nested]]',
      '[chart]: chart.svg', '[photo]: photo.png "照片预览"',
    ].join('\n\n'),
    'chart.svg': '<svg/>', 'logo.svg': '<svg/>', 'photo.png': 'original photo',
    'sub/Nested.md': '![标志](logo.svg)\n\n![照片][photo]\n\n[photo]: photo.png "嵌入预览"',
    'sub/logo.svg': '<svg/>', 'sub/photo.png': 'nested photo',
  })
  const drawing = join(options.source, 'chart.svg')
  const logoPath = join(options.source, 'logo.svg')
  const asset = join(options.destination, 'chart.png')
  let logoDrawingCalls = 0

  await exportVault(options, {
    async createDiagramSession() {
      await writeFile(asset, 'rendered chart')
      return session({
        covers: path => path === drawing,
        assetPath: path => path === logoPath ? join(options.source, 'sub', 'logo.svg') : undefined,
        drawing(path) {
          if (path === logoPath) logoDrawingCalls++
          if (path === drawing) return { kind: 'converted', assetPath: join(options.source, 'chart.png') }
        },
      })
    },
  })

  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), [
    '![图](chart.png)', '![引用图](chart.png)', '![logo.svg](sub/logo.svg)', '![照片][photo]',
    '![标志](sub/logo.svg)', '![照片](sub/photo.png "嵌入预览")', '[photo]: photo.png "照片预览"',
  ].join('\n\n') + '\n')
  assert.equal(logoDrawingCalls, 1)
  await access(asset)
  await assert.rejects(access(join(options.destination, 'chart.svg')), { code: 'ENOENT' })
})

test('a native image in an embedded note resolves locally but links from the exported note', async t => {
  const options = await fixture(t, {
    'notes/A.md': '![[B]]',
    'library/B.md': '![图](sub/Board.excalidraw.md)\n\n![普通][logo]\n\n[logo]: logo.svg "标志"',
    'library/sub/Board.excalidraw.md': scene,
    'archive/sub/Board.excalidraw.md': scene,
    'library/logo.svg': '<svg/>',
  })
  const startAt = join(options.source, 'notes')
  const origin = join(startAt, 'A.md')
  const source = join(options.source, 'library', 'B.md')
  const drawing = join(dirname(source), 'sub', 'Board.excalidraw.md')
  const logo = join(dirname(source), 'logo.svg')

  await exportVault({ ...options, startAt }, {
    createDiagramSession: () => session({
      async resolveEmbeddedFile(target) {
        if (target.path === source || target.path === logo) return undefined
        assert.deepEqual(target, { path: drawing, source, origin })
        await writeFile(join(options.destination, 'Board preview.svg'), '<svg/>')
        return { kind: 'converted', assetPath: join(startAt, 'Board preview.svg') }
      },
    }),
  })

  assert.equal(await readFile(join(options.destination, 'A.md'), 'utf8'),
    '![图](Board%20preview.svg)\n\n![普通](../library/logo.svg "标志")\n')
  await access(join(options.destination, 'Board preview.svg'))
})

test('native images keep their original destinations unless the session classifies them as drawings', async t => {
  const markdown = [
    '![logo](logo.svg)', '![remote](https://example.com/a.excalidraw.md)',
    '![data](data:image/png;base64,AQ==)', '![absolute](/Board.excalidraw.md)',
    '![anchor](#Board.excalidraw.md)', '![query](?Board.excalidraw.md)', '![empty]()',
    '![missing](sub/Board.excalidraw.md)', '![malformed](Bad%zz.excalidraw.md)',
    '![directory](Board.excalidraw.md/)', '![current-dir](Board.excalidraw.md/.)',
    '![ignored](Ignored.excalidraw.md)', '![unclassified][note]', '[note]: Plain.md "普通笔记"',
  ].join('\n\n') + '\n'
  const options = await fixture(t, {
    '.export-ignore': 'Ignored.excalidraw.md\n',
    'notes/Note.md': markdown,
    'notes/logo.svg': '<svg/>',
    'notes/Board.excalidraw.md': scene,
    'notes/Ignored.excalidraw.md': scene,
    'notes/Plain.md': 'Ordinary Markdown.',
    'archive/sub/Board.excalidraw.md': scene,
  })

  const offered: string[] = []
  await exportVault({ ...options, startAt: join(options.source, 'notes', 'Note.md') }, {
    createDiagramSession: () => session({
      drawing(path) { offered.push(path) },
    }),
  })

  assert.deepEqual(offered, ['logo.svg', 'Plain.md'].map(file => join(options.source, 'notes', file)))
  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), markdown)
})

test('a single note can link to drawing sources without exposing the scene or failure prose', async t => {
  const options = await fixture(t, {
    'Note.md': [
      '![[Drawing.excalidraw.md|架构图]]', '![[Drawing.excalidraw.md]]',
      '![[Drawing.excalidraw.md#Missing|280]]', '![[Sketch#Missing|草图]]', '![[Legacy.excalidraw]]',
      '[[Drawing.excalidraw.md#Drawing|查看标题]]', '[[Sketch#Drawing|草图标题]]',
    ].join('\n\n'),
    'Drawing.excalidraw.md': scene,
    'Sketch.md': drawingNote,
    'Legacy.excalidraw': '{"elements":[]}',
  })
  const startAt = join(options.source, 'Note.md')
  const drawing = join(options.source, 'Drawing.excalidraw.md')
  const sketch = join(options.source, 'Sketch.md')
  const legacy = join(options.source, 'Legacy.excalidraw')
  const events: ExportEvent[] = []
  let closed = 0

  await exportVault({ ...options, startAt }, {
    emit: event => events.push(event),
    async createDiagramSession(context) {
      assert.equal(context.singleFile, true)
      assert.equal(context.startAt, startAt)
      assert.equal(context.destination, options.destination)
      assert.equal(context.format, 'svg')
      assert.deepEqual([...context.files].sort(), [startAt, drawing, sketch, legacy].sort())
      assert.equal(context.isExcalidrawPath(drawing), true)
      assert.equal(context.isExcalidrawPath(legacy), true)
      assert.equal(context.isExcalidrawPath(sketch), false)
      assert.equal(context.markdownHasExcalidrawFrontmatter(await readFile(sketch, 'utf8')), true)
      assert.equal(context.markdownHasExcalidrawFrontmatter(scene + '\nexcalidraw-plugin: parsed'), false)
      return session({
        drawing(path) {
          if (context.isExcalidrawPath(path)) return { kind: 'degraded-link', warning: 'drawing preview unavailable' }
          if (path === sketch) return { kind: 'degraded-link', assetPath: sketch, warning: '' }
        },
        async close() { closed++ },
      })
    },
  })

  assert.equal(await readFile(join(options.destination, 'Note.md'), 'utf8'), [
    '[架构图](Drawing.excalidraw.md)', '[Drawing.excalidraw.md](Drawing.excalidraw.md)',
    '[Drawing.excalidraw.md](Drawing.excalidraw.md)', '[草图](Sketch.md)', '[Legacy.excalidraw](Legacy.excalidraw)',
    '[查看标题](Drawing.excalidraw.md#drawing)', '[草图标题](Sketch.md#drawing)',
  ].join('\n\n') + '\n')
  assert.deepEqual(events.filter(event => event.type === 'warning'), [drawing, drawing, drawing, legacy, drawing].map(path => ({
    type: 'warning', path, message: 'drawing preview unavailable',
  })))
  assert.equal(closed, 1)
})

test('a directory session renders fences and resolves nested embeds against their source and origin', async t => {
  const markdown = [
    '![[Drawing.excalidraw.md#Missing|预转换图]]', '[[Drawing.excalidraw.md|查看源图]]', '![[Nested]]',
    '%%\n\n```mermaid\nhidden\n```\n\n%%', '```mermaid title=kept\ngraph TD; A-->B\n```',
  ].join('\n\n')
  const options = await fixture(t, {
    'notes/Main.md': markdown,
    'notes/drawings/Drawing.excalidraw.md': scene,
    'library/Nested.md': '![[Custom|按需转换图]]\n\n![[Unavailable#Missing|说明]]\n\n![[Regular]]',
    'library/Custom.md': 'Custom drawing payload',
    'library/Unavailable.md': 'Unavailable drawing payload',
    'library/Regular.md': 'Ordinary Markdown expands.',
    '.hidden.md': 'Excluded by the vault walk',
  })
  const startAt = join(options.source, 'notes')
  const origin = join(startAt, 'Main.md')
  const drawing = join(startAt, 'drawings', 'Drawing.excalidraw.md')
  const drawingAsset = join(startAt, 'drawings', 'Drawing.excalidraw.svg')
  const nested = join(options.source, 'library', 'Nested.md')
  const custom = join(options.source, 'library', 'Custom.md')
  const unavailable = join(options.source, 'library', 'Unavailable.md')
  const regular = join(options.source, 'library', 'Regular.md')
  const noteDestination = join(options.destination, 'Main.md')
  const assets = join(options.destination, 'assets')
  const drawingDestination = join(options.destination, 'drawings', 'Drawing.excalidraw.svg')
  const mermaid = { info: 'mermaid title=kept', source: 'graph TD; A-->B\n' }
  const events: ExportEvent[] = []
  const targets: { path: string; source: string; origin: string }[] = []

  await exportVault({
    ...options, startAt, comments: 'convert', renderers: ['mermaid'],
    diagramBins: new Map([['mmdc', join(options.source, 'missing-mmdc')]]),
  }, {
    emit: event => events.push(event),
    async createDiagramSession(context) {
      assert.equal(context.singleFile, false)
      assert.equal(context.startAt, startAt)
      assert.deepEqual([...context.files].sort(), [origin, drawing, nested, custom, unavailable, regular].sort())
      assert.deepEqual(context.scanFences(origin, markdown), [mermaid])
      assert.equal(context.assetFilename('note', 'mermaid', 'mermaid', 'graph TD; A-->B', 'svg'),
        'note-1f555c3f4c133669.svg')
      assert.equal(context.imageUrl(join(assets, 'plot (draft)#.svg'), noteDestination),
        'assets/plot%20%28draft%29%23.svg')
      await mkdir(assets)
      await mkdir(dirname(drawingDestination))
      await writeFile(drawingDestination, '<svg><!-- preconverted --></svg>')
      context.emit?.({ type: 'diagram-render', language: 'excalidraw', index: 1, total: 2 })
      return session({
        covers: path => path === drawing,
        assetPath: path => path === drawing ? drawingAsset : undefined,
        drawing: path => path === drawing ? { kind: 'converted', assetPath: drawingAsset } : undefined,
        async resolveEmbeddedFile(target) {
          targets.push(target)
          if (target.path === custom) {
            await writeFile(join(assets, 'Custom.svg'), '<svg><!-- on demand --></svg>')
            return { kind: 'converted', assetPath: join(startAt, 'assets', 'Custom.svg') }
          }
          if (target.path === unavailable) return { kind: 'degraded-link', warning: 'host declined to render' }
        },
        async renderFence(fence, paths) {
          assert.deepEqual(fence, mermaid)
          assert.deepEqual(paths, { source: origin, destination: noteDestination })
          const asset = join(assets, context.assetFilename('Main', 'mermaid', 'mermaid', fence.source, context.format))
          await writeFile(asset, '<svg><!-- mermaid --></svg>')
          context.emit?.({ type: 'diagram-render', language: 'mermaid', index: 2, total: 2 })
          return { url: context.imageUrl(asset, paths.destination), alt: 'mermaid diagram' }
        },
      })
    },
  })

  const output = await readFile(noteDestination, 'utf8')
  for (const expected of [
    '![预转换图](drawings/Drawing.excalidraw.svg)', '[查看源图](drawings/Drawing.excalidraw.svg)',
    '![按需转换图](assets/Custom.svg)', '[说明](../library/Unavailable.md)', 'Ordinary Markdown expands.',
  ]) assert.ok(output.includes(expected), `Expected ${expected} in:\n${output}`)
  assert.doesNotMatch(output, /drawing payload|"elements"|graph TD|not rendered/)
  const fenceAsset = output.match(/!\[mermaid diagram\]\(assets\/(Main-[0-9a-f]{16}\.svg)\)/)?.[1]
  assert.ok(fenceAsset)
  assert.equal(await readFile(join(assets, fenceAsset), 'utf8'), '<svg><!-- mermaid --></svg>')
  assert.equal(await readFile(drawingDestination, 'utf8'), '<svg><!-- preconverted --></svg>')
  assert.equal(await readFile(join(assets, 'Custom.svg'), 'utf8'), '<svg><!-- on demand --></svg>')
  await assert.rejects(access(join(options.destination, 'drawings', 'Drawing.excalidraw.md')), { code: 'ENOENT' })
  assert.deepEqual(targets, [
    { path: nested, source: origin, origin },
    ...[custom, unavailable, regular].map(path => ({ path, source: nested, origin })),
  ])
  assert.deepEqual(events.filter(event => event.type === 'file-skipped'), [{ type: 'file-skipped', path: drawing }])
  assert.deepEqual(events.filter(event => event.type === 'warning'), [
    { type: 'warning', path: drawing, message: `Section reference on Excalidraw drawing '${drawing}' has no image equivalent; embedding the whole drawing\n` },
    { type: 'warning', path: unavailable, message: 'host declined to render' },
  ])
  assert.deepEqual(events.filter(event => event.type === 'diagram-render'), [
    { type: 'diagram-render', language: 'excalidraw', index: 1, total: 2 },
    { type: 'diagram-render', language: 'mermaid', index: 2, total: 2 },
  ])
})

test('an undefined host session leaves the configured CLI renderer behavior intact', async t => {
  const outsideImage = '![*Setup* ![Logo](logo.svg)](../Outside.excalidraw.md)'
  const options = await fixture(t, {
    'notes/Note.md': [
      '![[Broken.excalidraw|坏图]]', '![[Outside.excalidraw.md|外部图]]',
      '![原生坏图](Broken.excalidraw)', outsideImage,
    ].join('\n\n'),
    'notes/Broken.excalidraw': '{"elements":[],"note":"FAIL"}',
    'notes/logo.svg': '<svg/>',
    'Outside.excalidraw.md': 'Outside drawing contents.',
  })
  const startAt = join(options.source, 'notes')
  const broken = join(startAt, 'Broken.excalidraw')
  const outside = join(options.source, 'Outside.excalidraw.md')
  const output = join(options.destination, 'Note.md')
  const events: ExportEvent[] = []
  let factoryCalls = 0
  const runtime = {
    emit: (event: ExportEvent) => events.push(event),
    async createDiagramSession() { factoryCalls++; return undefined },
  }

  await exportVault({ ...options, startAt: join(startAt, 'Note.md') }, runtime)
  assert.equal(await readFile(output, 'utf8'), [
    '[坏图](Broken.excalidraw)', 'Outside drawing contents.',
    '![原生坏图](Broken.excalidraw)', outsideImage,
  ].join('\n\n') + '\n')
  assert.deepEqual(events.filter(event => event.type === 'warning'), [])

  const tools = await mockTools(t)
  events.length = 0
  await exportVault({ ...options, startAt, renderers: ['excalidraw'], diagramBins: tools.paths }, runtime)
  const failure = '*Excalidraw drawing not rendered; the link points at the original vault file*'
  const rendered = await readFile(output, 'utf8')
  assert.equal(rendered, [
    '[坏图](Broken.excalidraw)', '[外部图](../Outside.excalidraw.md)',
    '[原生坏图](Broken.excalidraw)', '[*Setup* ![Logo](logo.svg)](../Outside.excalidraw.md)',
  ].map(link => link + '\n' + failure).join('\n\n') + '\n')
  const paragraph = fromMarkdown(rendered).children.at(-1)
  assert.equal(paragraph?.type, 'paragraph')
  const [link] = paragraph.children
  assert.equal(link?.type, 'link')
  assert.equal(link.url, '../Outside.excalidraw.md')
  const [setup, , logo] = link.children
  assert.equal(setup?.type, 'emphasis')
  const [label] = setup.children
  assert.equal(label?.type, 'text')
  assert.equal(label.value, 'Setup')
  assert.equal(logo?.type, 'image')
  assert.equal(logo.url, 'logo.svg')
  assert.equal(logo.alt, 'Logo')
  assert.ok(events.some(event => event.type === 'warning' && event.path === broken &&
    event.message.includes('renderer failed intentionally')))
  assert.deepEqual(events.filter(event => event.type === 'warning' && event.path === outside), [outside, outside].map(path => ({
    type: 'warning', path,
    message: `Excalidraw drawing '${outside}' is outside the export scope; the embed degrades to a plain link\n`,
  })))
  assert.deepEqual(events.filter(event => event.type === 'file-skipped'), [{ type: 'file-skipped', path: broken }])
  assert.equal(factoryCalls, 2)
})

for (const eventType of ['file-done', 'file-failed'] as const) {
  test(`a throwing ${eventType} listener drains active jobs before closing the session`, async t => {
    const cpu = { model: 'test CPU', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }
    const cpus = t.mock.method(os, 'cpus', () => [cpu, cpu])
    syncBuiltinESMExports()
    t.after(() => {
      cpus.mock.restore()
      syncBuiltinESMExports()
    })

    const note = '```mermaid\ngraph TD\n```\n'
    const options = await fixture(t, { 'A.md': note, 'B.md': note, 'C.md': 'Must stay queued.' })
    const [failing, blocked, queued] = ['A.md', 'B.md', 'C.md'].map(name => join(options.source, name))
    const blockedStarted = Promise.withResolvers<void>()
    const releaseBlocked = Promise.withResolvers<void>()
    const blockedFinished = Promise.withResolvers<void>()
    const listenerCalled = Promise.withResolvers<void>()
    const listenerError = new Error('event listener failed')
    const lifecycle: string[] = []

    const result = exportVault(options, {
      emit(event) {
        if (event.type === eventType && event.path === failing) {
          listenerCalled.resolve()
          throw listenerError
        }
        if (event.type === 'file-done' && event.path === blocked) {
          lifecycle.push('in-flight file done')
          blockedFinished.resolve()
        }
      },
      createDiagramSession: () => session({
        covers(path) {
          if (path !== queued) return false
          lifecycle.push('queued job started')
          return true
        },
        async renderFence(_fence, { source }) {
          if (source === blocked) {
            blockedStarted.resolve()
            await releaseBlocked.promise
          } else if (source === failing) {
            await blockedStarted.promise
            if (eventType === 'file-failed') throw new Error('rendering failed')
          }
        },
        async close() { lifecycle.push('close') },
      }),
    }).catch((error: unknown) => {
      lifecycle.push('export rejected')
      return error
    })

    await Promise.race([listenerCalled.promise, result])
    // Let a premature close/rejection run while the sibling is still blocked.
    await new Promise<void>(resolve => setImmediate(resolve))
    releaseBlocked.resolve()
    assert.equal(await result, listenerError)
    await blockedFinished.promise
    assert.deepEqual(lifecycle, ['in-flight file done', 'close', 'export rejected'])
    await access(join(options.destination, 'B.md'))
  })
}

test('cancellation during async session creation closes an empty export without start or end events', async t => {
  const options = await fixture(t, { 'Outside.md': 'Not exported.' })
  const startAt = join(options.source, 'empty')
  await mkdir(startAt)
  const controller = new AbortController()
  const reason = new Error('export cancelled during session creation')
  const events: ExportEvent[] = []
  let closed = 0

  await assert.rejects(exportVault({ ...options, startAt }, {
    signal: controller.signal,
    emit: event => events.push(event),
    async createDiagramSession() {
      await Promise.resolve()
      controller.abort(reason)
      return session({ async close() { closed++ } })
    },
  }), error => error === reason)

  assert.equal(closed, 1)
  assert.deepEqual(events, [])
})

for (const outcome of ['error', 'abort'] as const) {
  test(`export awaits host session cleanup after ${outcome}`, async t => {
    const options = await fixture(t, { 'Note.md': '![[Sketch]]', 'Sketch.md': drawingNote })
    const startAt = join(options.source, 'Note.md')
    const controller = new AbortController()
    const reason = new Error(outcome === 'abort' ? 'export cancelled' : 'host rendering failed')
    let closed = 0

    await assert.rejects(exportVault({ ...options, startAt }, {
      signal: controller.signal,
      createDiagramSession(context) {
        assert.equal(context.signal, controller.signal)
        return session({
          async resolveEmbeddedFile() {
            if (outcome === 'abort') {
              controller.abort(reason)
              context.signal?.throwIfAborted()
            }
            throw reason
          },
          async close() {
            await new Promise<void>(resolve => setImmediate(resolve))
            closed++
          },
        })
      },
    }), error => outcome === 'abort' ? error === reason : error instanceof Error && error.cause === reason)

    assert.equal(closed, 1)
    await assert.rejects(access(join(options.destination, 'Note.md')), { code: 'ENOENT' })
  })
}

for (const outcome of ['success', 'error', 'abort'] as const) {
  test(`a host session close failure preserves the expected rejection after ${outcome}`, async t => {
    const options = await fixture(t, { 'Note.md': 'Test note.' })
    const controller = new AbortController()
    const reason = new Error('primary export failure')
    const closeError = new Error('host session cleanup failed')
    let closed = 0

    await assert.rejects(exportVault(options, {
      signal: controller.signal,
      emit(event) {
        if (event.type !== 'start') return
        if (outcome === 'error') throw reason
        if (outcome === 'abort') controller.abort(reason)
      },
      createDiagramSession: () => session({
        async close() { closed++; throw closeError },
      }),
    }), error => error === (outcome === 'success' ? closeError : reason))

    assert.equal(closed, 1)
  })
}
