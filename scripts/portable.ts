import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'
import { selectedPreview, type Replay } from '../sdk/explorer.ts'
import { LAUNCH_ARGS } from './render.ts'

declare global {
  interface Window { __agenticReplay(input: Replay): Promise<true | string> | true | string }
}

interface Tile extends Replay {
  site: string
  route: string
  label: string
  explorer?: string
  state?: boolean
  restore?: boolean
  catalog?: {id:string; path:string}[]
  width: number
  height: number
  contentWidth?: number
  theme: 'light' | 'dark' | 'system'
}
export interface Input {
  format: 'png' | 'pdf' | 'html' | 'inspect'
  tiles: Tile[]
  output: string
}
export interface PortableHooks {
  acquireBlank?: (
    width: number,
    height: number,
    theme: 'light' | 'dark' | undefined,
    touch: boolean,
  ) => Promise<{
    context: BrowserContext
    page: Page
    cdp: CDPSession
    frameId?: string
    readyBinding?: boolean
    readyHarnessId?: string
    slot?: unknown
  } | undefined>
  deferClose?: (ctx: BrowserContext, slot?: unknown) => void
  register?: (ctx: BrowserContext, slot?: unknown, pixels?: number) => void
  unregister?: (ctx: BrowserContext, slot?: unknown) => void
}
type Capture = { data: string; png: Buffer; width: number; height: number }

const BOARD_HTML = `<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box} @page{margin:0}
  body{margin:0;background:#f1f3f6;color:#172131;font:600 19px/1.35 system-ui,sans-serif}
  main{display:flex;align-items:flex-start;gap:24px;padding:24px;width:max-content}
  article{border:1px solid #d5d9de;background:white;overflow-wrap:anywhere}
  header{padding:14px 16px} small{display:block;color:#4b5461;font:14px/1.6 system-ui,sans-serif}
  img{display:block;border-top:1px solid #d5d9de;box-sizing:content-box}
</style>`

// Each render gets an empty browser context and a single static site. No
// service token, other preview origins, checkout or live network is available.
const origin = 'http://prototype.localhost'
const originPrefix = origin + '/'
const bridge = fileURLToPath(new URL('../adapters/explorers/bridge.js',import.meta.url))
let cachedBridgeBody: Buffer | undefined
let cachedBridgeBase64: string | undefined
const bridgeBody = () => (cachedBridgeBody ??= readFileSync(bridge))
const bridgeBodyBase64 = () => (cachedBridgeBase64 ??= bridgeBody().toString('base64'))
const histoire = (url:URL) => ['/__sandbox.html', '/__design-controls.html'].includes(url.pathname)

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
}

type CdpHeaders = [{ name: 'content-type'; value: string }]
const HEADER_CACHE = new Map<string, CdpHeaders>()
function contentTypeHeaders(contentType: string): CdpHeaders {
  let headers = HEADER_CACHE.get(contentType)
  if (!headers) {
    headers = [{ name: 'content-type', value: contentType }]
    HEADER_CACHE.set(contentType, headers)
  }
  return headers
}
const JS_HEADERS = contentTypeHeaders('text/javascript; charset=utf-8')
const HTML_HEADERS = contentTypeHeaders('text/html; charset=utf-8')
const PLAIN_404_HEADERS = contentTypeHeaders('text/plain')

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

type CachedAsset = { path: string; body: Buffer; base64: string; headers: CdpHeaders }
type AssetCache = Map<string, CachedAsset | Promise<CachedAsset>>
const GLOBAL_ASSET_MAX_FILE = 2 * 1024 * 1024
const GLOBAL_ASSET_MAX_TOTAL = 32 * 1024 * 1024
const GLOBAL_ASSET_MAX_ENTRIES = 256
const globalAssetCache = new Map<string, { body: Buffer; base64: string; size: number }>()
const globalAssetInFlight = new Map<string, Promise<{ body: Buffer; base64: string; size: number }>>()
let globalAssetCacheBytes = 0

function parsePngRgb(png: Buffer): { width: number; height: number; idat: Buffer } | undefined {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) return undefined
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  // Fast zero-copy PDF embedding requires 8-bit non-interlaced Truecolor RGB (no alpha/tRNS).
  if (png[24] !== 8 || png[25] !== 2 || png[26] !== 0 || png[27] !== 0 || png[28] !== 0) return undefined
  const idats: Buffer[] = []
  let off = 8
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off)
    const type = png.toString('ascii', off + 4, off + 8)
    if (off + 12 + len > png.length) return undefined
    if (type === 'tRNS') return undefined
    if (type === 'IDAT') idats.push(png.subarray(off + 8, off + 8 + len))
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (!idats.length) return undefined
  return { width, height, idat: idats.length === 1 ? idats[0] : Buffer.concat(idats) }
}

function encodeWinAnsiPdfString(text: string): Buffer | undefined {
  const out: number[] = [0x28] // '('
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      if (code === 0x28 || code === 0x29 || code === 0x5c) out.push(0x5c)
      out.push(code)
    } else {
      return undefined
    }
  }
  out.push(0x29) // ')'
  return Buffer.from(out)
}

type ParsedPdfImg = { width: number; height: number; idat: Buffer }

function buildFastPdf(
  items: Array<{
    r: number
    panelWidth: number
    innerWidth: number
    capW: number
    capH: number
    label: string
    dimensions: string
    data: string
    png?: Buffer
    parsedPdf?: ParsedPdfImg
  }>,
  rowCount: number,
): Buffer | undefined {
  const parsed: Array<{
    item: (typeof items)[number]
    img: ParsedPdfImg
    labelPdf: Buffer
    dimsPdf: Buffer
  }> = []
  for (const item of items) {
    // Fall back to Chromium printToPDF if headers may wrap onto multiple lines or use non-WinAnsi glyphs.
    const textBudget = item.innerWidth - 32
    if (
      item.label.length * 12.5 > textBudget ||
      item.dimensions.length * 9 > textBudget
    ) {
      return undefined
    }
    const labelPdf = encodeWinAnsiPdfString(item.label)
    const dimsPdf = encodeWinAnsiPdfString(item.dimensions)
    if (!labelPdf || !dimsPdf) return undefined
    const img = item.parsedPdf ?? parsePngRgb(item.png ?? Buffer.from(item.data, 'base64'))
    if (!img) return undefined
    parsed.push({ item, img, labelPdf, dimsPdf })
  }

  // Match BOARD_HTML CSS metrics (96 CSS px = 72 PDF pt):
  // padding: 24px, gap: 24px, border: 1px, header: 14+26+23+14 = 77px.
  const ptScale = 72 / 96
  const hdrH = 77
  const rowWidths = new Array<number>(rowCount).fill(48)
  const rowCounts = new Array<number>(rowCount).fill(0)
  const rowMaxH = new Array<number>(rowCount).fill(0)
  for (const { item } of parsed) {
    if (rowCounts[item.r] > 0) rowWidths[item.r] += 24
    rowWidths[item.r] += item.panelWidth
    rowCounts[item.r]++
    const artH = 1 + hdrH + 1 + item.capH + 1
    if (artH > rowMaxH[item.r]) rowMaxH[item.r] = artH
  }
  const pageW = (Math.max(...rowWidths) + 2) * ptScale
  const pageH = (Math.max(...rowMaxH) + 48 + 2) * ptScale

  const objects: Buffer[] = []
  const addObj = (body: Buffer | string) => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body)
    return objects.length
  }
  addObj('') // 1: Catalog placeholder
  addObj('') // 2: Pages placeholder
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
  const fontRegId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')

  const imgObjIds: number[] = []
  for (const { img } of parsed) {
    const dict =
      `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode ` +
      `/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${img.width} >> ` +
      `/Length ${img.idat.length} >>\nstream\n`
    imgObjIds.push(addObj(Buffer.concat([
      Buffer.from(dict, 'latin1'),
      img.idat,
      Buffer.from('\nendstream', 'latin1'),
    ])))
  }

  const pageObjIds: number[] = []
  const f = (n: number) => n.toFixed(2)
  for (let r = 0; r < rowCount; r++) {
    const cmds: Buffer[] = []
    const pushStr = (s: string) => cmds.push(Buffer.from(s, 'latin1'))
    pushStr(`0.945 0.953 0.965 rg 0 0 ${f(pageW)} ${f(pageH)} re f\n`)
    let ax = 24
    const ay = 24
    const xObjRefs: string[] = []
    for (let idx = 0; idx < parsed.length; idx++) {
      const { item, labelPdf, dimsPdf } = parsed[idx]
      if (item.r !== r) continue
      const artH = 1 + hdrH + 1 + item.capH + 1
      pushStr(
        `0.835 0.851 0.871 rg ${f(ax * ptScale)} ${f(pageH - (ay + artH) * ptScale)} ` +
        `${f(item.panelWidth * ptScale)} ${f(artH * ptScale)} re f\n`,
      )
      pushStr(
        `1 1 1 rg ${f((ax + 1) * ptScale)} ${f(pageH - (ay + artH - 1) * ptScale)} ` +
        `${f(item.innerWidth * ptScale)} ${f((artH - 2) * ptScale)} re f\n`,
      )
      pushStr(
        `0.090 0.129 0.192 rg BT /F1 ${f(19 * ptScale)} Tf ` +
        `${f((ax + 17) * ptScale)} ${f(pageH - (ay + 35) * ptScale)} Td `,
      )
      cmds.push(labelPdf)
      pushStr(' Tj ET\n')
      pushStr(
        `0.294 0.329 0.380 rg BT /F2 ${f(14 * ptScale)} Tf ` +
        `${f((ax + 17) * ptScale)} ${f(pageH - (ay + 59) * ptScale)} Td `,
      )
      cmds.push(dimsPdf)
      pushStr(' Tj ET\n')
      pushStr(
        `0.835 0.851 0.871 rg ${f((ax + 1) * ptScale)} ${f(pageH - (ay + 1 + hdrH + 1) * ptScale)} ` +
        `${f(item.capW * ptScale)} ${f(ptScale)} re f\n`,
      )
      const imName = `/Im${idx}`
      xObjRefs.push(`${imName} ${imgObjIds[idx]} 0 R`)
      const imgX = (ax + 1) * ptScale
      const imgY = pageH - (ay + 1 + hdrH + 1 + item.capH) * ptScale
      pushStr(`q ${f(item.capW * ptScale)} 0 0 ${f(item.capH * ptScale)} ${f(imgX)} ${f(imgY)} cm ${imName} Do Q\n`)
      ax += item.panelWidth + 24
    }
    const contentBuf = Buffer.concat(cmds)
    const contentId = addObj(Buffer.concat([
      Buffer.from(`<< /Length ${contentBuf.length} >>\nstream\n`, 'latin1'),
      contentBuf,
      Buffer.from('\nendstream', 'latin1'),
    ]))
    pageObjIds.push(addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(pageW)} ${f(pageH)}] ` +
      `/Resources << /Font << /F1 ${fontBoldId} 0 R /F2 ${fontRegId} 0 R >> /XObject << ${xObjRefs.join(' ')} >> >> ` +
      `/Contents ${contentId} 0 R >>`,
    ))
  }

  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1')
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`,
    'latin1',
  )

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'latin1')]
  const offsets: number[] = [0]
  let cursor = parts[0].length
  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor)
    const hdr = Buffer.from(`${i + 1} 0 obj\n`, 'latin1')
    const ftr = Buffer.from('\nendobj\n', 'latin1')
    parts.push(hdr, objects[i], ftr)
    cursor += hdr.length + objects[i].length + ftr.length
  }
  const xrefOff = cursor
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`
  parts.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(parts)
}

type BitmapGlyph = { rows: readonly number[]; width: number; shift: number; dy: number }

function compileFont(
  raw: Record<string, readonly number[]>,
  bits: number,
  descenders: Record<string, number>,
): Map<number, BitmapGlyph> {
  const map = new Map<number, BitmapGlyph>()
  for (const [ch, rows] of Object.entries(raw)) {
    const code = ch.charCodeAt(0)
    let minBit = bits
    let maxBit = -1
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]
      if (!v) continue
      for (let b = 0; b < bits; b++) {
        if ((v & (1 << (bits - 1 - b))) !== 0) {
          if (b < minBit) minBit = b
          if (b > maxBit) maxBit = b
        }
      }
    }
    if (maxBit < minBit) {
      map.set(code, { rows, width: 0, shift: 0, dy: 0 })
    } else {
      map.set(code, {
        rows,
        width: maxBit - minBit + 1,
        shift: minBit,
        dy: descenders[ch] ?? 0,
      })
    }
  }
  return map
}

// Crisp proportional 5x7 sans-serif bitmap font (rendered at 2x = 14px cap height,
// 2px semibold strokes for card titles matching CSS `600 19px`).
const TITLE_FONT = compileFont(
  {
    ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
    '"': [0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
    '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
    '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
    '%': [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
    '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
    "'": [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
    '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
    ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
    '*': [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
    '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
    ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
    '-': [0x00, 0x00, 0x00, 0x0e, 0x00, 0x00, 0x00],
    '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x04],
    '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
    '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
    '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
    '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
    '3': [0x0e, 0x11, 0x01, 0x0e, 0x01, 0x11, 0x0e],
    '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
    '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
    '6': [0x0e, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x0e],
    '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
    '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
    '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
    ':': [0x00, 0x04, 0x00, 0x00, 0x00, 0x04, 0x00],
    ';': [0x00, 0x04, 0x00, 0x00, 0x04, 0x04, 0x08],
    '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
    '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
    '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
    '?': [0x0e, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
    '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
    'A': [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    'B': [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
    'C': [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
    'D': [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
    'E': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
    'F': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
    'G': [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
    'H': [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    'I': [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
    'J': [0x01, 0x01, 0x01, 0x01, 0x11, 0x11, 0x0e],
    'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
    'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
    'M': [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
    'N': [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
    'O': [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    'P': [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
    'Q': [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
    'R': [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
    'S': [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
    'T': [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
    'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
    'X': [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
    'Y': [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
    'Z': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
    '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
    '\\': [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01],
    ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
    '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
    '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
    '`': [0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
    'a': [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
    'b': [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x1e],
    'c': [0x00, 0x00, 0x0e, 0x10, 0x10, 0x10, 0x0e],
    'd': [0x01, 0x01, 0x0f, 0x11, 0x11, 0x11, 0x0f],
    'e': [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
    'f': [0x06, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x08],
    'g': [0x0f, 0x11, 0x11, 0x11, 0x0f, 0x01, 0x0e],
    'h': [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x11],
    'i': [0x04, 0x00, 0x04, 0x04, 0x04, 0x04, 0x04],
    'j': [0x02, 0x00, 0x02, 0x02, 0x02, 0x12, 0x0c],
    'k': [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
    'l': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    'm': [0x00, 0x00, 0x1a, 0x15, 0x15, 0x15, 0x11],
    'n': [0x00, 0x00, 0x1e, 0x11, 0x11, 0x11, 0x11],
    'o': [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
    'p': [0x1e, 0x11, 0x11, 0x11, 0x1e, 0x10, 0x10],
    'q': [0x0f, 0x11, 0x11, 0x11, 0x0f, 0x01, 0x01],
    'r': [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
    's': [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
    't': [0x08, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x06],
    'u': [0x00, 0x00, 0x11, 0x11, 0x11, 0x11, 0x0f],
    'v': [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
    'w': [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
    'x': [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
    'y': [0x11, 0x11, 0x11, 0x11, 0x0f, 0x01, 0x0e],
    'z': [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
    '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
    '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
    '~': [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
    '\u00d7': [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11], // ×
    '\u00b7': [0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00], // ·
    '\u2013': [0x00, 0x00, 0x00, 0x0e, 0x00, 0x00, 0x00], // –
    '\u2014': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00], // —
  },
  5,
  { g: 2, j: 1, p: 2, q: 2, y: 2, ',': 1, ';': 1 },
)

// Crisp proportional 6x9 sans-serif bitmap font (rendered at 1x = 9px cap height,
// 1px regular strokes for card metadata matching CSS `14px`).
const SUBTITLE_FONT = compileFont(
  {
    ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    '0': [0x1e, 0x21, 0x21, 0x23, 0x25, 0x29, 0x21, 0x21, 0x1e],
    '1': [0x08, 0x18, 0x28, 0x08, 0x08, 0x08, 0x08, 0x08, 0x3e],
    '2': [0x1e, 0x21, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x3f],
    '3': [0x1e, 0x21, 0x01, 0x02, 0x0e, 0x01, 0x01, 0x21, 0x1e],
    '4': [0x04, 0x0c, 0x14, 0x24, 0x24, 0x3f, 0x04, 0x04, 0x04],
    '5': [0x3f, 0x20, 0x20, 0x3e, 0x01, 0x01, 0x01, 0x21, 0x1e],
    '6': [0x1e, 0x20, 0x20, 0x3e, 0x21, 0x21, 0x21, 0x21, 0x1e],
    '7': [0x3f, 0x01, 0x02, 0x04, 0x04, 0x08, 0x08, 0x10, 0x10],
    '8': [0x1e, 0x21, 0x21, 0x21, 0x1e, 0x21, 0x21, 0x21, 0x1e],
    '9': [0x1e, 0x21, 0x21, 0x21, 0x1f, 0x01, 0x01, 0x02, 0x1c],
    'a': [0x00, 0x00, 0x00, 0x1e, 0x01, 0x1f, 0x21, 0x21, 0x1f],
    'b': [0x20, 0x20, 0x20, 0x3e, 0x21, 0x21, 0x21, 0x21, 0x3e],
    'c': [0x00, 0x00, 0x00, 0x1e, 0x21, 0x20, 0x20, 0x21, 0x1e],
    'd': [0x01, 0x01, 0x01, 0x1f, 0x21, 0x21, 0x21, 0x21, 0x1f],
    'e': [0x00, 0x00, 0x00, 0x1e, 0x21, 0x3f, 0x20, 0x21, 0x1e],
    'f': [0x0e, 0x10, 0x10, 0x3c, 0x10, 0x10, 0x10, 0x10, 0x10],
    'g': [0x00, 0x1f, 0x21, 0x21, 0x21, 0x21, 0x1f, 0x01, 0x1e],
    'h': [0x20, 0x20, 0x20, 0x3e, 0x21, 0x21, 0x21, 0x21, 0x21],
    'i': [0x08, 0x00, 0x00, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08],
    'j': [0x04, 0x00, 0x00, 0x04, 0x04, 0x04, 0x04, 0x24, 0x18],
    'k': [0x20, 0x20, 0x20, 0x22, 0x24, 0x38, 0x24, 0x22, 0x21],
    'l': [0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08],
    'm': [0x00, 0x00, 0x00, 0x36, 0x29, 0x29, 0x29, 0x29, 0x21],
    'n': [0x00, 0x00, 0x00, 0x3e, 0x21, 0x21, 0x21, 0x21, 0x21],
    'o': [0x00, 0x00, 0x00, 0x1e, 0x21, 0x21, 0x21, 0x21, 0x1e],
    'p': [0x00, 0x3e, 0x21, 0x21, 0x21, 0x21, 0x3e, 0x20, 0x20],
    'q': [0x00, 0x1f, 0x21, 0x21, 0x21, 0x21, 0x1f, 0x01, 0x01],
    'r': [0x00, 0x00, 0x00, 0x2e, 0x31, 0x20, 0x20, 0x20, 0x20],
    's': [0x00, 0x00, 0x00, 0x1f, 0x20, 0x1e, 0x01, 0x21, 0x1e],
    't': [0x10, 0x10, 0x10, 0x3c, 0x10, 0x10, 0x10, 0x10, 0x0e],
    'u': [0x00, 0x00, 0x00, 0x21, 0x21, 0x21, 0x21, 0x21, 0x1f],
    'v': [0x00, 0x00, 0x00, 0x21, 0x21, 0x12, 0x12, 0x0c, 0x0c],
    'w': [0x00, 0x00, 0x00, 0x21, 0x21, 0x29, 0x29, 0x29, 0x16],
    'x': [0x00, 0x00, 0x00, 0x21, 0x12, 0x0c, 0x0c, 0x12, 0x21],
    'y': [0x00, 0x21, 0x21, 0x21, 0x21, 0x21, 0x1f, 0x01, 0x1e],
    'z': [0x00, 0x00, 0x00, 0x3f, 0x02, 0x04, 0x08, 0x10, 0x3f],
    '-': [0x00, 0x00, 0x00, 0x00, 0x00, 0x1e, 0x00, 0x00, 0x00],
    '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, 0x08],
    '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10, 0x20, 0x20],
    ':': [0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x08, 0x00],
    '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x3f],
    '\u00d7': [0x00, 0x00, 0x00, 0x21, 0x12, 0x0c, 0x12, 0x21, 0x00], // ×
    '\u00b7': [0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c, 0x00, 0x00, 0x00], // ·
    '\u2013': [0x00, 0x00, 0x00, 0x00, 0x00, 0x1e, 0x00, 0x00, 0x00], // –
    '\u2014': [0x00, 0x00, 0x00, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00], // —
  },
  6,
  { g: 2, j: 2, p: 2, q: 2, y: 2 },
)

function measureBitmapText(text: string, isSubtitle: boolean): number | undefined {
  let w = 0
  const scale = isSubtitle ? 1 : 2
  const gap = isSubtitle ? 1 : 2
  const spaceW = isSubtitle ? 4 : 6
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x20) {
      w += spaceW
      continue
    }
    const g = (isSubtitle ? SUBTITLE_FONT.get(code) : undefined) ?? TITLE_FONT.get(code)
    if (!g) return undefined
    if (i > 0 && text.charCodeAt(i - 1) !== 0x20) w += gap
    w += g.width * scale
  }
  return w
}

function canRenderFastPngHeader(label: string, dimensions: string, innerWidth: number): boolean {
  const budget = innerWidth - 32
  if (budget <= 16) return false
  // Conservative Chromium wrapping check plus exact bitmap font width check.
  if (label.length * 12.5 > budget || dimensions.length * 9 > budget) return false
  const labelW = measureBitmapText(label, false)
  if (labelW === undefined || labelW > budget) return false
  const dimsW = measureBitmapText(dimensions, true)
  if (dimsW === undefined || dimsW > budget) return false
  return true
}

function drawBitmapText(
  canvas: Buffer,
  stride: number,
  boardW: number,
  boardH: number,
  text: string,
  x0: number,
  y0: number,
  r: number,
  gCol: number,
  b: number,
  isSubtitle: boolean,
): void {
  let cx = x0
  const scale = isSubtitle ? 1 : 2
  const gap = isSubtitle ? 1 : 2
  const spaceW = isSubtitle ? 4 : 6
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x20) {
      cx += spaceW
      continue
    }
    const subGlyph = isSubtitle ? SUBTITLE_FONT.get(code) : undefined
    const glyph = subGlyph ?? TITLE_FONT.get(code)
    if (!glyph) continue
    const bits = subGlyph ? 6 : 5
    const extraY = isSubtitle && !subGlyph ? 2 : 0
    if (i > 0 && text.charCodeAt(i - 1) !== 0x20) cx += gap
    const gy0 = y0 + (glyph.dy + extraY) * scale
    for (let row = 0; row < glyph.rows.length; row++) {
      const mask = glyph.rows[row]
      if (!mask) continue
      for (let col = 0; col < glyph.width; col++) {
        if ((mask & (1 << (bits - 1 - (glyph.shift + col)))) === 0) continue
        for (let sy = 0; sy < scale; sy++) {
          const py = gy0 + row * scale + sy
          if (py < 0 || py >= boardH) continue
          const rowOff = py * stride + 1
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + col * scale + sx
            if (px < 0 || px >= boardW) continue
            const off = rowOff + px * 3
            canvas[off] = r
            canvas[off + 1] = gCol
            canvas[off + 2] = b
          }
        }
      }
    }
    cx += glyph.width * scale
  }
}

type ParsedPngTile = {
  width: number
  height: number
  bpp: 3 | 4
  idat: Buffer
  inflated?: Buffer
  unfiltered?: boolean
}

function unfilterPngTileInPlace(parsed: ParsedPngTile, inflated: Buffer): ParsedPngTile {
  const { width, height, bpp } = parsed
  if (bpp !== 3) return { ...parsed, inflated }
  const rowBytes = width * 3
  const srcStride = 1 + rowBytes
  if (inflated.length !== height * srcStride) return { ...parsed, inflated }
  const src = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
  const end4 = rowBytes - 3
  for (let y = 0; y < height; y++) {
    const rowOff = y * srcStride
    const filter = src[rowOff]
    if (filter === 0) continue
    const s = rowOff + 1
    const p = s - srcStride
    if (filter === 1) {
      for (let x = 3; x < rowBytes; x++) {
        src[s + x] = src[s + x] + src[s + x - 3]
      }
    } else if (filter === 2) {
      if (y > 0) {
        let allZero = true
        let k = 0
        for (; k < end4; k += 4) {
          if ((src[s + k] | src[s + k + 1] | src[s + k + 2] | src[s + k + 3]) !== 0) {
            allZero = false
            break
          }
        }
        if (allZero) {
          for (; k < rowBytes; k++) {
            if (src[s + k] !== 0) {
              allZero = false
              break
            }
          }
        }
        if (allZero) {
          inflated.copy(inflated, s, p, p + rowBytes)
        } else {
          let x = 0
          for (; x < end4; x += 4) {
            src[s + x] = src[s + x] + src[p + x]
            src[s + x + 1] = src[s + x + 1] + src[p + x + 1]
            src[s + x + 2] = src[s + x + 2] + src[p + x + 2]
            src[s + x + 3] = src[s + x + 3] + src[p + x + 3]
          }
          for (; x < rowBytes; x++) {
            src[s + x] = src[s + x] + src[p + x]
          }
        }
      }
    } else if (filter === 3) {
      if (y === 0) {
        for (let x = 3; x < rowBytes; x++) {
          src[s + x] = src[s + x] + (src[s + x - 3] >>> 1)
        }
      } else {
        src[s] = src[s] + (src[p] >>> 1)
        src[s + 1] = src[s + 1] + (src[p + 1] >>> 1)
        src[s + 2] = src[s + 2] + (src[p + 2] >>> 1)
        for (let x = 3; x < rowBytes; x++) {
          src[s + x] = src[s + x] + ((src[s + x - 3] + src[p + x]) >>> 1)
        }
      }
    } else if (filter === 4) {
      if (y === 0) {
        for (let x = 3; x < rowBytes; x++) {
          src[s + x] = src[s + x] + src[s + x - 3]
        }
      } else {
        src[s] = src[s] + src[p]
        src[s + 1] = src[s + 1] + src[p + 1]
        src[s + 2] = src[s + 2] + src[p + 2]
        for (let x = 3; x < rowBytes; x++) {
          const a = src[s + x - 3]
          const b = src[p + x]
          const c = src[p + x - 3]
          const pr = a + b - c
          const pa = pr >= a ? pr - a : a - pr
          const pb = pr >= b ? pr - b : b - pr
          const pc = pr >= c ? pr - c : c - pr
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
          src[s + x] = src[s + x] + pred
        }
      }
    } else {
      return { ...parsed, inflated }
    }
    src[rowOff] = 0
  }
  return { ...parsed, inflated, unfiltered: true }
}

function parsePngForFastComposite(png: Buffer): ParsedPngTile | undefined {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) return undefined
  if (png.readUInt32BE(8) !== 13 || png.readUInt32BE(12) !== 0x49484452) return undefined
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const bitDepth = png[24]
  const colorType = png[25]
  // Require 8-bit non-interlaced Truecolor RGB (2) or RGBA (6), standard deflate/filter.
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || png[26] !== 0 || png[27] !== 0 || png[28] !== 0) {
    return undefined
  }
  const bpp: 3 | 4 = colorType === 2 ? 3 : 4
  const idats: Buffer[] = []
  let off = 8
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off)
    const type = png.toString('ascii', off + 4, off + 8)
    if (off + 12 + len > png.length) return undefined
    if (type === 'tRNS') return undefined
    if (type === 'IDAT') idats.push(png.subarray(off + 8, off + 8 + len))
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (!idats.length) return undefined
  return { width, height, bpp, idat: idats.length === 1 ? idats[0] : Buffer.concat(idats) }
}

function compositePngTile(
  canvas: Buffer,
  canvasStride: number,
  tileX: number,
  tileY: number,
  parsed: ParsedPngTile,
): boolean {
  let inflated = parsed.inflated
  if (!inflated) {
    try {
      inflated = inflateSync(parsed.idat)
    } catch {
      return false
    }
  }
  const { width, height, bpp } = parsed
  const rowBytes = width * bpp
  const srcStride = 1 + rowBytes
  if (inflated.length !== height * srcStride) return false

  const src = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
  const dst = new Uint8Array(canvas.buffer, canvas.byteOffset, canvas.byteLength)

  if (bpp === 3) {
    if (parsed.unfiltered) {
      const dstBase = tileY * canvasStride + 1 + tileX * 3
      for (let y = 0, s = 1, d = dstBase; y < height; y++, s += srcStride, d += canvasStride) {
        inflated.copy(canvas, d, s, s + rowBytes)
      }
      return true
    }
    // Zero-copy 5-type PNG scanline unfiltering directly into the output board buffer.
    const end4 = rowBytes - 3
    for (let y = 0; y < height; y++) {
      const srcOff = y * srcStride
      const filter = src[srcOff]
      const s = srcOff + 1
      const d = (tileY + y) * canvasStride + 1 + tileX * 3
      const p = d - canvasStride
      if (filter === 0) {
        inflated.copy(canvas, d, s, s + rowBytes)
      } else if (filter === 1) {
        dst[d] = src[s]
        dst[d + 1] = src[s + 1]
        dst[d + 2] = src[s + 2]
        for (let x = 3; x < rowBytes; x++) {
          dst[d + x] = src[s + x] + dst[d + x - 3]
        }
      } else if (filter === 2) {
        if (y === 0) {
          inflated.copy(canvas, d, s, s + rowBytes)
        } else {
          // Fast path for identical adjacent UI scanlines (all-zero Up deltas).
          let allZero = true
          let k = 0
          for (; k < end4; k += 4) {
            if ((src[s + k] | src[s + k + 1] | src[s + k + 2] | src[s + k + 3]) !== 0) {
              allZero = false
              break
            }
          }
          if (allZero) {
            for (; k < rowBytes; k++) {
              if (src[s + k] !== 0) {
                allZero = false
                break
              }
            }
          }
          if (allZero) {
            canvas.copy(canvas, d, p, p + rowBytes)
          } else {
            let x = 0
            for (; x < end4; x += 4) {
              dst[d + x] = src[s + x] + dst[p + x]
              dst[d + x + 1] = src[s + x + 1] + dst[p + x + 1]
              dst[d + x + 2] = src[s + x + 2] + dst[p + x + 2]
              dst[d + x + 3] = src[s + x + 3] + dst[p + x + 3]
            }
            for (; x < rowBytes; x++) {
              dst[d + x] = src[s + x] + dst[p + x]
            }
          }
        }
      } else if (filter === 3) {
        if (y === 0) {
          dst[d] = src[s]
          dst[d + 1] = src[s + 1]
          dst[d + 2] = src[s + 2]
          for (let x = 3; x < rowBytes; x++) {
            dst[d + x] = src[s + x] + (dst[d + x - 3] >>> 1)
          }
        } else {
          dst[d] = src[s] + (dst[p] >>> 1)
          dst[d + 1] = src[s + 1] + (dst[p + 1] >>> 1)
          dst[d + 2] = src[s + 2] + (dst[p + 2] >>> 1)
          for (let x = 3; x < rowBytes; x++) {
            dst[d + x] = src[s + x] + ((dst[d + x - 3] + dst[p + x]) >>> 1)
          }
        }
      } else if (filter === 4) {
        if (y === 0) {
          dst[d] = src[s]
          dst[d + 1] = src[s + 1]
          dst[d + 2] = src[s + 2]
          for (let x = 3; x < rowBytes; x++) {
            dst[d + x] = src[s + x] + dst[d + x - 3]
          }
        } else {
          dst[d] = src[s] + dst[p]
          dst[d + 1] = src[s + 1] + dst[p + 1]
          dst[d + 2] = src[s + 2] + dst[p + 2]
          for (let x = 3; x < rowBytes; x++) {
            const a = dst[d + x - 3]
            const b = dst[p + x]
            const c = dst[p + x - 3]
            const pr = a + b - c
            const pa = pr >= a ? pr - a : a - pr
            const pb = pr >= b ? pr - b : b - pr
            const pc = pr >= c ? pr - c : c - pr
            const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
            dst[d + x] = src[s + x] + pred
          }
        }
      } else {
        return false
      }
    }
    return true
  }

  // RGBA (bpp === 4): unfilter into 2-row ping-pong buffers and alpha-composite over white.
  let cur = new Uint8Array(rowBytes)
  let prev = new Uint8Array(rowBytes)
  for (let y = 0; y < height; y++) {
    const srcOff = y * srcStride
    const filter = src[srcOff]
    const s = srcOff + 1
    if (filter === 0) {
      cur.set(src.subarray(s, s + rowBytes))
    } else if (filter === 1) {
      for (let x = 0; x < 4; x++) cur[x] = src[s + x]
      for (let x = 4; x < rowBytes; x++) cur[x] = src[s + x] + cur[x - 4]
    } else if (filter === 2) {
      if (y === 0) cur.set(src.subarray(s, s + rowBytes))
      else for (let x = 0; x < rowBytes; x++) cur[x] = src[s + x] + prev[x]
    } else if (filter === 3) {
      if (y === 0) {
        for (let x = 0; x < 4; x++) cur[x] = src[s + x]
        for (let x = 4; x < rowBytes; x++) cur[x] = src[s + x] + (cur[x - 4] >>> 1)
      } else {
        for (let x = 0; x < 4; x++) cur[x] = src[s + x] + (prev[x] >>> 1)
        for (let x = 4; x < rowBytes; x++) cur[x] = src[s + x] + ((cur[x - 4] + prev[x]) >>> 1)
      }
    } else if (filter === 4) {
      if (y === 0) {
        for (let x = 0; x < 4; x++) cur[x] = src[s + x]
        for (let x = 4; x < rowBytes; x++) cur[x] = src[s + x] + cur[x - 4]
      } else {
        for (let x = 0; x < 4; x++) cur[x] = src[s + x] + prev[x]
        for (let x = 4; x < rowBytes; x++) {
          const a = cur[x - 4]
          const b = prev[x]
          const c = prev[x - 4]
          const pr = a + b - c
          const pa = pr >= a ? pr - a : a - pr
          const pb = pr >= b ? pr - b : b - pr
          const pc = pr >= c ? pr - c : c - pr
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
          cur[x] = src[s + x] + pred
        }
      }
    } else {
      return false
    }
    const d = (tileY + y) * canvasStride + 1 + tileX * 3
    for (let px = 0, s4 = 0, d3 = d; px < width; px++, s4 += 4, d3 += 3) {
      const a = cur[s4 + 3]
      if (a === 255) {
        dst[d3] = cur[s4]
        dst[d3 + 1] = cur[s4 + 1]
        dst[d3 + 2] = cur[s4 + 2]
      } else if (a === 0) {
        dst[d3] = 255
        dst[d3 + 1] = 255
        dst[d3 + 2] = 255
      } else {
        const inv = 255 - a
        dst[d3] = ((cur[s4] * a + 255 * inv + 127) / 255) | 0
        dst[d3 + 1] = ((cur[s4 + 1] * a + 255 * inv + 127) / 255) | 0
        dst[d3 + 2] = ((cur[s4 + 2] * a + 255 * inv + 127) / 255) | 0
      }
    }
    const tmp = prev
    prev = cur
    cur = tmp
  }
  return true
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IEND_CHUNK = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])

function fillHorizontalRun(buf: Buffer, off: number, pixels: number, r: number, g: number, b: number): void {
  if (r === g && g === b) {
    buf.fill(r, off, off + pixels * 3)
    return
  }
  const end = off + pixels * 3
  for (let i = off; i < end; i += 3) {
    buf[i] = r
    buf[i + 1] = g
    buf[i + 2] = b
  }
}

function buildFastPng(
  items: Array<{
    r: number
    panelWidth: number
    innerWidth: number
    capW: number
    capH: number
    label: string
    dimensions: string
    data: string
    png?: Buffer
    parsedPng?: ParsedPngTile
  }>,
  rowCount: number,
): { data?: Buffer; tooLarge?: boolean } | undefined {
  const parsed: Array<{
    item: (typeof items)[number]
    img: ParsedPngTile
  }> = []
  for (const item of items) {
    if (!canRenderFastPngHeader(item.label, item.dimensions, item.innerWidth)) {
      return undefined
    }
    const img = item.parsedPng ?? parsePngForFastComposite(item.png ?? Buffer.from(item.data, 'base64'))
    if (!img || img.width !== item.capW || img.height !== item.capH) {
      return undefined
    }
    parsed.push({ item, img })
  }

  // Exact match to BOARD_CANVAS_FN geometry:
  // padding: 24px, gap: 24px, border: 1px, header: 14 + 26 + 22 + 14 = 76px.
  const hdrH = 76
  const rowWidths = new Array<number>(rowCount).fill(48)
  const rowMaxH = new Array<number>(rowCount).fill(0)
  const rowCounts = new Array<number>(rowCount).fill(0)
  for (const { item } of parsed) {
    if (rowCounts[item.r] > 0) rowWidths[item.r] += 24
    rowWidths[item.r] += item.panelWidth
    rowCounts[item.r]++
    const artH = 1 + hdrH + 1 + item.capH + 1
    if (artH > rowMaxH[item.r]) rowMaxH[item.r] = artH
  }
  const boardW = Math.max(...rowWidths)
  const boardH = rowMaxH.reduce((sum, h) => sum + h + 48, 0)
  if (boardW * boardH > 80_000_000 || Math.max(boardW, boardH) > 30_000) {
    return { tooLarge: true }
  }

  const stride = 1 + boardW * 3
  const raw = Buffer.allocUnsafe(stride * boardH)
  // Fill row 0 with filter=0 and #f1f3f6, then duplicate exponentially across all rows.
  raw[0] = 0
  fillHorizontalRun(raw, 1, boardW, 241, 243, 246)
  for (let filled = 1; filled < boardH; ) {
    const count = Math.min(filled, boardH - filled)
    raw.copy(raw, filled * stride, 0, count * stride)
    filled += count
  }

  const rowY = new Array<number>(rowCount).fill(0)
  for (let r = 1; r < rowCount; r++) rowY[r] = rowY[r - 1] + rowMaxH[r - 1] + 48
  const rowX = new Array<number>(rowCount).fill(24)

  // Reusable border & white-card scanline templates (sized to widest panel).
  const maxPanelW = parsed.reduce((m, p) => Math.max(m, p.item.panelWidth), 0)
  const borderRow = Buffer.allocUnsafe(maxPanelW * 3)
  fillHorizontalRun(borderRow, 0, maxPanelW, 213, 217, 222) // #d5d9de

  for (const { item, img } of parsed) {
    const ax = rowX[item.r]
    const ay = rowY[item.r] + 24
    const ah = 1 + hdrH + 1 + item.capH + 1
    const panelBytes = item.panelWidth * 3
    const innerBytes = item.innerWidth * 3

    // Top and bottom 1px #d5d9de card border.
    borderRow.copy(raw, ay * stride + 1 + ax * 3, 0, panelBytes)
    borderRow.copy(raw, (ay + ah - 1) * stride + 1 + ax * 3, 0, panelBytes)

    // Left/right 1px borders and white interior for header + any right-side card padding.
    const leftOff = 1 + ax * 3
    const rightOff = 1 + (ax + item.panelWidth - 1) * 3
    for (let dy = 1; dy < ah - 1; dy++) {
      const rowStart = (ay + dy) * stride
      raw[rowStart + leftOff] = 213
      raw[rowStart + leftOff + 1] = 217
      raw[rowStart + leftOff + 2] = 222
      raw[rowStart + rightOff] = 213
      raw[rowStart + rightOff + 1] = 217
      raw[rowStart + rightOff + 2] = 222
      if (dy <= hdrH) {
        raw.fill(255, rowStart + leftOff + 3, rowStart + leftOff + 3 + innerBytes)
      } else if (dy > hdrH + 1 && item.capW < item.innerWidth) {
        raw.fill(255, rowStart + leftOff + 3 + item.capW * 3, rowStart + leftOff + 3 + innerBytes)
      }
    }

    // 1px #d5d9de separator above tile image (matches img{border-top:1px solid #d5d9de}).
    const sepRowStart = (ay + 1 + hdrH) * stride + leftOff + 3
    borderRow.copy(raw, sepRowStart, 0, item.capW * 3)
    if (item.capW < item.innerWidth) {
      raw.fill(255, sepRowStart + item.capW * 3, sepRowStart + innerBytes)
    }

    // Crisp card header text: title (#172131) + subtitle/dimensions (#4b5461).
    drawBitmapText(raw, stride, boardW, boardH, item.label, ax + 17, ay + 1 + 17, 23, 33, 49, false)
    drawBitmapText(raw, stride, boardW, boardH, item.dimensions, ax + 17, ay + 1 + 46, 75, 84, 97, true)

    // Unfilter and composite tile PNG directly into canvas buffer.
    if (!compositePngTile(raw, stride, ax + 1, ay + 1 + hdrH + 1, img)) {
      return undefined
    }

    rowX[item.r] += item.panelWidth + 24
  }

  const idat = deflateSync(raw, { level: 1 })
  // Single-allocation PNG assembly: 8B sig + 25B IHDR + (12 + idat.length)B IDAT + 12B IEND.
  const out = Buffer.allocUnsafe(57 + idat.length)
  PNG_SIGNATURE.copy(out, 0)
  out.writeUInt32BE(13, 8)
  out.write('IHDR', 12, 4, 'ascii')
  out.writeUInt32BE(boardW, 16)
  out.writeUInt32BE(boardH, 20)
  out[24] = 8  // bit depth
  out[25] = 2  // color type: Truecolor RGB
  out[26] = 0  // compression: deflate
  out[27] = 0  // filter: adaptive
  out[28] = 0  // interlace: none
  out.writeUInt32BE(crc32(out.subarray(12, 29)) >>> 0, 29)
  out.writeUInt32BE(idat.length, 33)
  out.write('IDAT', 37, 4, 'ascii')
  idat.copy(out, 41)
  out.writeUInt32BE(crc32(out.subarray(37, 41 + idat.length)) >>> 0, 41 + idat.length)
  PNG_IEND_CHUNK.copy(out, 45 + idat.length)
  return { data: out }
}

function wsInitScript(wsKey: string, theme: Tile['theme']): string {
  const ws =
    `(()=>{const W=globalThis.WebSocket;if(!W)return;const q=globalThis[${JSON.stringify(wsKey)}]=[];` +
    `globalThis.WebSocket=new Proxy(W,{construct(t,a,n){try{q.push(new URL(String(a[0]),location.href).origin)}catch{}return Reflect.construct(t,a,n)}})})();`
  const th = themeScript(theme)
  return th ? ws + th : ws
}

function entry(tile: Tile) {
  const url = new URL(tile.route, origin)
  if (tile.selection) {
    const resolved = selectedPreview(url.href, tile.catalog ?? [], tile.selection)
    if (!resolved.url || resolved.warning) throw new Error(resolved.warning ?? 'No matching example')
    url.href = resolved.url
  }
  if (url.origin !== origin || url.username || url.password) throw new Error('Expected a local preview route')
  if (tile.theme !== 'system') url.searchParams.set('designTheme', tile.theme)
  if (tile.theme !== 'system' && url.pathname.endsWith('/iframe.html')) {
    const globals = (url.searchParams.get('globals') ?? '').split(';')
      .filter(value => value && !value.startsWith('theme:'))
    url.searchParams.set('globals', [...globals, 'theme:' + tile.theme].join(';'))
  }
  return url
}

// Keep theme selection without distributing the inspector or its message port.
function themeScript(theme: Tile['theme']) {
  if (theme === 'system') return ''
  return "document.addEventListener('DOMContentLoaded',()=>{const el=document.documentElement;" +
    "el.style.colorScheme=el.dataset.theme='" + theme + "';" +
    "if(['/__sandbox.html','/__design-story.html'].includes(location.pathname))el.classList.toggle('htw-dark'," + (theme === 'dark') + ')})'
}

async function navigateCdp(context: BrowserContext, cdp: CDPSession, href: string, timeoutMs = 10_000): Promise<void> {
  let onDcl: (() => void) | undefined
  let onClose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const dcl = new Promise<void>((resolve, reject) => {
      onDcl = () => resolve()
      onClose = () => reject(new Error('Export canceled'))
      timer = setTimeout(() => reject(new Error('Timed out waiting for navigation')), timeoutMs)
      cdp.on('Page.domContentEventFired', onDcl)
      context.on('close', onClose)
    })
    dcl.catch(() => {})
    const nav = await cdp.send('Page.navigate', { url: href })
    if (nav.errorText) throw new Error('Cannot open ' + new URL(href).pathname)
    await dcl
  } finally {
    if (timer) clearTimeout(timer)
    if (onDcl) cdp.off('Page.domContentEventFired', onDcl)
    if (onClose) context.off('close', onClose)
  }
}

async function evalCdp<T>(cdp: CDPSession, expression: string): Promise<T> {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (res.exceptionDetails) {
    const raw = res.exceptionDetails.exception?.description
      ?? res.exceptionDetails.text
      ?? 'Evaluation failed'
    throw new Error(raw.split('\n')[0].replace(/^Error:\s*/, ''))
  }
  return res.result.value as T
}

const PORTABLE_CHECK_FN = `async function(opts) {
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  const isVisible = (el, win = window) => {
    if (!el) return false;
    const style = win.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitUntil = (pred, message, poll = false, target = document.documentElement, obsOpts = { childList: true, subtree: true, characterData: true, attributes: true }) => {
    if (pred()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        done = true;
        clearTimeout(timer);
        if (interval !== undefined) clearInterval(interval);
        obs.disconnect();
      };
      const tick = () => { if (!done && pred()) { cleanup(); resolve(); } };
      const timer = setTimeout(() => { if (!done) { cleanup(); reject(new Error(message)); } }, remaining());
      const obs = new MutationObserver(tick);
      obs.observe(target || document.documentElement, obsOpts);
      const interval = poll ? setInterval(tick, 4) : undefined;
      tick();
    });
  };
  if (opts.checkExplorer) {
    if (opts.isStorybook && document.querySelector('#storybook-root')) {
      const sbRoot = document.getElementById('storybook-root');
      if (sbRoot) {
        await waitUntil(() => sbRoot.childElementCount > 0, 'Timed out waiting for Storybook root', false, sbRoot, { childList: true });
      } else {
        await waitUntil(() => !!document.querySelector('#storybook-root > *'), 'Timed out waiting for Storybook root');
      }
      if (opts.wantPicker) {
        await waitUntil(() => isVisible(document.querySelector('[data-model-trigger][aria-expanded=true]')), 'Timed out waiting for picker', true);
      }
      if (document.body?.classList.contains('sb-show-errordisplay')) {
        throw new Error('Storybook failed to render this example');
      }
    } else if (opts.isHistoire) {
      await waitUntil(
        () => isVisible(document.querySelector('.histoire-generic-render-story')),
        'Timed out waiting for Histoire story',
        true,
        document.body || document.documentElement,
        { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] },
      );
      if (opts.hasDesignArgs) {
        if (document.body?.getAttribute('data-design-controls') !== 'applied') {
          const st = document.querySelector('[role=status]');
          throw new Error(st?.innerText || 'Histoire controls were not applied');
        }
        await waitUntil(() => {
          const frame = document.querySelector('[data-design-histoire]');
          const doc = frame?.contentDocument;
          const win = frame?.contentWindow;
          return Boolean(doc && win && isVisible(doc.querySelector('.histoire-generic-render-story'), win));
        }, 'Timed out waiting for Histoire iframe story', true);
      }
    }
    if (opts.preReplayOnly) {
      return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0 };
    }
  }
  if (opts.replay) {
    const result = await window.__agenticReplay(opts.replay);
    if (result !== true) {
      return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0, replayError: String(result) };
    }
  }
  if (opts.waitLoad && document.readyState !== 'complete') {
    await Promise.race([
      new Promise(resolve => window.addEventListener('load', () => resolve(), { once: true })),
      new Promise(resolve => setTimeout(resolve, remaining())),
    ]);
  }
  if (opts.format === 'png' || opts.format === 'pdf') {
    const hasBody = () => !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe') ||
      (!!document.body?.textContent?.trim() && !!document.body.innerText.trim());
    if (!hasBody()) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(t); obs.disconnect(); resolve(); } };
        const t = setTimeout(finish, remaining());
        const obs = new MutationObserver(() => { if (hasBody()) finish(); });
        obs.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
        if (hasBody()) finish();
      });
    }
  }
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), remaining())),
    ]);
  }
  if (document.images.length) {
    const nonLazy = Array.from(document.images).filter(img => img.loading !== 'lazy');
    const pending = nonLazy.filter(img => !img.complete);
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(img => new Promise(resolve => {
          if (img.complete) return resolve();
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), remaining())),
      ]);
    }
    if (nonLazy.length && opts.format !== 'html') {
      await Promise.all(nonLazy.map(img => img.decode().catch(() => undefined)));
    }
  }
  const wsOrigins = [];
  if (opts.wsKey) {
    const grab = win => {
      try {
        const list = win?.[opts.wsKey];
        if (Array.isArray(list)) for (const o of list) wsOrigins.push(o);
      } catch {}
    };
    grab(window);
    for (const f of document.querySelectorAll('iframe')) grab(f.contentWindow);
  }
  if (opts.format === 'inspect') {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const visible = !!document.body.innerText.trim() || Array.from(document.body.querySelectorAll('*')).some(el => {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) return false;
      const style = getComputedStyle(el);
      return style.visibility === 'visible' && style.opacity !== '0' && (
        el.matches('img,svg,video,canvas,iframe,input,button') || style.backgroundImage !== 'none'
        || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.borderTopWidth !== '0px');
    });
    const needsBabel = !!document.querySelector('script[type="text/babel"],script[type="text/jsx"]') && !('Babel' in window);
    const links = Array.from(document.querySelectorAll('a[href]'), a => a.href);
    return { visible, width: document.documentElement.scrollWidth, needsBabel, links, w: 0, h: 0, wsOrigins };
  }
  if (opts.format === 'png' || opts.format === 'pdf') {
    const css = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}';
    const injectFreeze = doc => {
      if (!doc) return;
      const anims = typeof doc.getAnimations === 'function' ? doc.getAnimations() : [];
      const activeEl = doc.activeElement;
      const focused = activeEl && activeEl !== doc.body && activeEl !== doc.documentElement;
      if (!anims.length && !focused) return;
      const style = doc.createElement('style');
      style.textContent = css;
      (doc.head || doc.documentElement)?.appendChild(style);
    };
    injectFreeze(document);
    injectFreeze(document.querySelector('iframe[data-design-histoire]')?.contentDocument);
    return {
      visible: true,
      width: 0,
      needsBabel: false,
      links: [],
      w: document.documentElement.scrollWidth,
      h: document.documentElement.scrollHeight,
      wsOrigins,
    };
  }
  return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0, wsOrigins };
}`

const BOARD_CANVAS_FN = `async function(opts) {
  const { items, rowCount } = opts;
  const cached = window.__bt || {};
  const imgPromises = items.map((it, idx) => {
    if (it.streamed && cached[idx]) return cached[idx];
    const img = new Image();
    img.src = 'data:image/png;base64,' + it.data;
    return img.decode().then(() => img);
  });
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = 1;
  measureCanvas.height = 1;
  const mctx = measureCanvas.getContext('2d');
  if (!mctx) return { fallback: true };
  const TITLE_FONT = '600 19px system-ui,sans-serif';
  const DIMS_FONT = '14px system-ui,sans-serif';
  const TITLE_LH = 26;
  const DIMS_LH = 22;
  const wrapLines = (font, text, maxW) => {
    mctx.font = font;
    if (!text) return [''];
    if (mctx.measureText(text).width <= maxW) return [text];
    const lines = [];
    for (const para of String(text).split('\\n')) {
      const words = para.split(/(\\s+)/);
      let line = '';
      for (const word of words) {
        if (!word) continue;
        const candidate = line ? line + word : word;
        if (mctx.measureText(candidate).width <= maxW) {
          line = candidate;
        } else {
          if (line.trim()) { lines.push(line.trimEnd()); line = ''; }
          const trimmed = word.trimStart();
          if (!trimmed) continue;
          if (mctx.measureText(trimmed).width <= maxW) {
            line = trimmed;
          } else {
            let chunk = '';
            for (const ch of trimmed) {
              if (chunk && mctx.measureText(chunk + ch).width > maxW) {
                lines.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            line = chunk;
          }
        }
      }
      if (line || !lines.length) lines.push(line.trimEnd());
    }
    return lines;
  };
  const headers = items.map(it => {
    const maxW = Math.max(16, it.innerWidth - 32);
    const labelLines = wrapLines(TITLE_FONT, it.label, maxW);
    const dimsLines = wrapLines(DIMS_FONT, it.dimensions, maxW);
    const h = 14 + labelLines.length * TITLE_LH + dimsLines.length * DIMS_LH + 14;
    return { labelLines, dimsLines, h };
  });
  const rowWidths = new Array(rowCount).fill(48);
  const rowMaxH = new Array(rowCount).fill(0);
  const rowCounts = new Array(rowCount).fill(0);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (rowCounts[it.r] > 0) rowWidths[it.r] += 24;
    rowWidths[it.r] += it.panelWidth;
    rowCounts[it.r]++;
    const artH = 1 + headers[i].h + 1 + it.capH + 1;
    if (artH > rowMaxH[it.r]) rowMaxH[it.r] = artH;
  }
  const boardW = Math.max(...rowWidths);
  const boardH = rowMaxH.reduce((sum, h) => sum + h + 48, 0);
  if (boardW * boardH > 80_000_000 || Math.max(boardW, boardH) > 30_000) {
    return { tooLarge: true };
  }
  if (boardW > 16384 || boardH > 16384) {
    return { fallback: true };
  }
  let imgs;
  try {
    imgs = await Promise.all(imgPromises);
  } catch {
    return { fallback: true };
  }
  const canvas = document.createElement('canvas');
  canvas.width = boardW;
  canvas.height = boardH;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return { fallback: true };
  ctx.fillStyle = '#f1f3f6';
  ctx.fillRect(0, 0, boardW, boardH);
  ctx.textBaseline = 'top';
  const rowY = new Array(rowCount).fill(0);
  for (let r = 1; r < rowCount; r++) rowY[r] = rowY[r - 1] + rowMaxH[r - 1] + 48;
  const rowX = new Array(rowCount).fill(24);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const hdr = headers[i];
    const ax = rowX[it.r];
    const ay = rowY[it.r] + 24;
    const ah = 1 + hdr.h + 1 + it.capH + 1;
    ctx.fillStyle = '#d5d9de';
    ctx.fillRect(ax, ay, it.panelWidth, ah);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ax + 1, ay + 1, it.innerWidth, ah - 2);
    let ty = ay + 1 + 14;
    ctx.fillStyle = '#172131';
    ctx.font = TITLE_FONT;
    for (const line of hdr.labelLines) {
      ctx.fillText(line, ax + 17, ty);
      ty += TITLE_LH;
    }
    ctx.fillStyle = '#4b5461';
    ctx.font = DIMS_FONT;
    for (const line of hdr.dimsLines) {
      ctx.fillText(line, ax + 17, ty);
      ty += DIMS_LH;
    }
    ctx.fillStyle = '#d5d9de';
    ctx.fillRect(ax + 1, ay + 1 + hdr.h, it.capW, 1);
    ctx.drawImage(imgs[i], ax + 1, ay + 1 + hdr.h + 1);
    rowX[it.r] += it.panelWidth + 24;
  }
  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl.startsWith('data:image/png;base64,')) return { fallback: true };
  return { data: dataUrl.slice(22) };
}`

const PORTABLE_HTML_CHECK_FN = `async function(opts) {
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  if (document.readyState !== 'complete') {
    await Promise.race([
      new Promise(resolve => window.addEventListener('load', () => resolve(), { once: true })),
      new Promise(resolve => setTimeout(resolve, remaining())),
    ]);
  }
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), remaining())),
    ]);
  }
  if (document.images.length) {
    const pending = Array.from(document.images).filter(img => img.loading !== 'lazy' && !img.complete);
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(img => new Promise(resolve => {
          if (img.complete) return resolve();
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), remaining())),
      ]);
    }
  }
  const wsOrigins = [];
  if (opts.wsKey) {
    const grab = win => {
      try {
        const list = win?.[opts.wsKey];
        if (Array.isArray(list)) for (const o of list) wsOrigins.push(o);
      } catch {}
    };
    grab(window);
    for (const f of document.querySelectorAll('iframe')) grab(f.contentWindow);
  }
  return { visible: true, width: 0, needsBabel: false, links: [], w: 0, h: 0, wsOrigins };
}`

const PORTABLE_VISUAL_CHECK_FN = `async function(opts) {
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  const hasBody = () => !!document.querySelector('img,svg,video,canvas,input,textarea,select,iframe') ||
    (!!document.body?.textContent?.trim() && !!document.body.innerText.trim());
  if (!hasBody()) {
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t); obs.disconnect(); resolve(); } };
      const t = setTimeout(finish, remaining());
      const obs = new MutationObserver(() => { if (hasBody()) finish(); });
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      if (hasBody()) finish();
    });
  }
  if (document.fonts.status !== 'loaded') {
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for fonts')), remaining())),
    ]);
  }
  if (document.images.length) {
    const nonLazy = Array.from(document.images).filter(img => img.loading !== 'lazy');
    const pending = nonLazy.filter(img => !img.complete);
    if (pending.length) {
      await Promise.race([
        Promise.all(pending.map(img => new Promise(resolve => {
          if (img.complete) return resolve();
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for images')), remaining())),
      ]);
    }
    if (nonLazy.length) {
      await Promise.all(nonLazy.map(img => img.decode().catch(() => undefined)));
    }
  }
  const wsOrigins = [];
  if (opts.wsKey) {
    const grab = win => {
      try {
        const list = win?.[opts.wsKey];
        if (Array.isArray(list)) for (const o of list) wsOrigins.push(o);
      } catch {}
    };
    grab(window);
    for (const f of document.querySelectorAll('iframe')) grab(f.contentWindow);
  }
  const anims = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
  const activeEl = document.activeElement;
  const focused = activeEl && activeEl !== document.body && activeEl !== document.documentElement;
  if (anims.length || focused) {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}';
    (document.head || document.documentElement)?.appendChild(style);
  }
  return {
    visible: true,
    width: 0,
    needsBabel: false,
    links: [],
    w: document.documentElement.scrollWidth,
    h: document.documentElement.scrollHeight,
    wsOrigins,
  };
}`

function portableReadyInitScript(wsKey: string, theme: Tile['theme'], opts: Record<string, unknown>, id: number): string {
  const base = wsInitScript(wsKey, theme)
  const simpleHtml = opts.format === 'html' && !opts.checkExplorer
  const simpleVisual = (opts.format === 'png' || opts.format === 'pdf') && !opts.checkExplorer
  const checkFn = simpleHtml ? PORTABLE_HTML_CHECK_FN : simpleVisual ? PORTABLE_VISUAL_CHECK_FN : PORTABLE_CHECK_FN
  const waitEvent = simpleHtml
    ? `if(document.readyState==='complete')kick();else window.addEventListener('load',kick,{once:true})`
    : `if(document.readyState==='loading')window.addEventListener('DOMContentLoaded',kick,{once:true});else kick()`
  const trigger =
    `(()=>{if(window!==window.top)return;` +
    `const MC=globalThis.MessageChannel,stringify=JSON.stringify;` +
    `const opts=${JSON.stringify({ ...opts, id })};` +
    `const emit=p=>{const fn=globalThis.__designReady;if(typeof fn==='function')fn(stringify(p))};` +
    `const run=()=>{` +
    `const nav=performance.getEntriesByType('navigation')[0];` +
    `const st=nav&&typeof nav.responseStatus==='number'?nav.responseStatus:200;` +
    `if(st>=400){emit({id:opts.id,ok:true,status:st});return}` +
    `const check=${checkFn};` +
    `Promise.resolve(check(opts)).then(` +
    `value=>emit({id:opts.id,ok:true,value}),` +
    `err=>emit({id:opts.id,ok:false,error:err instanceof Error?err.message:String(err)}))};` +
    `const kick=()=>{if(typeof MC==='function'){const ch=new MC();ch.port1.onmessage=run;ch.port2.postMessage(0)}else setTimeout(run,0)};` +
    `${waitEvent}})();`
  return base + ';' + trigger
}

let nextPortableReadyId = 1

async function navigateAndCheckPortable<T>(
  context: BrowserContext,
  cdp: CDPSession,
  href: string,
  pathname: string,
  id: number,
  setupOps: Promise<unknown>[],
  warn: (msg: string) => void,
  timeoutMs = 10_000,
): Promise<{ status?: number; value?: T }> {
  let onBinding: ((ev: { name: string; payload: string }) => void) | undefined
  let onException: ((ev: { exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } } }) => void) | undefined
  let onDcl: (() => void) | undefined
  let onClose: (() => void) | undefined
  let navTimer: ReturnType<typeof setTimeout> | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = new Promise<{ status?: number; value?: T }>((resolve, reject) => {
      onException = ev => {
        const raw = ev.exceptionDetails?.exception?.description
          ?? (ev.exceptionDetails?.exception?.value !== undefined ? String(ev.exceptionDetails.exception.value) : undefined)
          ?? ev.exceptionDetails?.text
          ?? 'Script error'
        warn('Script error — ' + raw.split('\n')[0].replace(/^Error:\s*/, ''))
      }
      onBinding = ev => {
        if (ev.name !== '__designReady') return
        try {
          const msg = JSON.parse(ev.payload)
          if (msg && msg.id === id) {
            if (msg.ok) resolve({ status: msg.status, value: msg.value as T | undefined })
            else reject(new Error(String(msg.error ?? 'Evaluation failed')))
          }
        } catch {}
      }
      onDcl = () => {
        if (navTimer) { clearTimeout(navTimer); navTimer = undefined }
        if (!readyTimer) {
          readyTimer = setTimeout(() => reject(new Error('Timed out waiting for preview')), timeoutMs + 5000)
        }
      }
      onClose = () => reject(new Error('Export canceled'))
      navTimer = setTimeout(() => reject(new Error('Timed out waiting for navigation')), timeoutMs)
      cdp.on('Runtime.exceptionThrown', onException)
      cdp.on('Runtime.bindingCalled', onBinding)
      cdp.on('Page.domContentEventFired', onDcl)
      context.on('close', onClose)
    })
    ready.catch(() => {})
    const results = await Promise.all([
      ...setupOps,
      cdp.send('Page.navigate', { url: href }),
    ])
    const nav = results[results.length - 1] as { errorText?: string }
    if (nav.errorText) throw new Error('Cannot open ' + pathname)
    return await ready
  } finally {
    if (navTimer) clearTimeout(navTimer)
    if (readyTimer) clearTimeout(readyTimer)
    if (onBinding) cdp.off('Runtime.bindingCalled', onBinding)
    if (onException) cdp.off('Runtime.exceptionThrown', onException)
    if (onDcl) cdp.off('Page.domContentEventFired', onDcl)
    if (onClose) context.off('close', onClose)
  }
}

function localFileSync(site: string, pathname: string): string {
  const path = decodeURIComponent(pathname)
  const file = realpathSync(resolve(site, '.' + path + (path.endsWith('/') ? 'index.html' : '')))
  const rel = relative(site, file)
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('Outside the preview')
  return file
}

async function render(
  browser: Browser,
  tile: Tile,
  format: Input['format'],
  warnings: Set<string>,
  closingContexts?: Promise<void>[],
  assetCache?: AssetCache,
  hooks?: PortableHooks,
  preResolvedSite?: string,
): Promise<Capture | undefined> {
  const {width, height, theme, label} = tile
  const url = entry(tile)
  const site = preResolvedSite ?? realpathSync(tile.site)
  const blank = await hooks?.acquireBlank?.(width, height, theme === 'system' ? undefined : theme, false)
  const slot = blank?.slot
  const context = blank?.context ?? await browser.newContext({
    serviceWorkers: 'block', acceptDownloads: false, offline: true, viewport: {width, height},
    colorScheme: theme === 'system' ? null : theme, reducedMotion: 'reduce',
  })
  hooks?.register?.(context, slot, width * height)
  const warn = (message: string) => {
    if (warnings.size < 50) warnings.add(label + ' — ' + message.slice(0, 300))
  }
  const replay:Replay = {steps:tile.steps, selection:tile.restore ? tile.selection : undefined, checkSelection:tile.checkSelection}
  const simulated = url.searchParams.get('designSimulation') === 'settings'
  const visual = format === 'png' || format === 'pdf'
  const interactive = !!(replay.steps?.length || replay.selection)
  const inject = visual && (interactive || simulated)
  if (format === 'html') {
    if (replay.steps?.length || replay.selection?.actions?.length || replay.selection?.observed?.length)
      warn('The prototype opens at the selected fixture. Repeat subsequent interactions manually.')
    if (simulated) warn('Only the component is included. The simulated settings page requires the workspace.')
  }
  let replaying = false
  let mainDocStatus = 200
  let mainFrameId = blank?.frameId ?? ''
  const wsKey = '__dws_' + randomBytes(8).toString('hex')
  const loadAsset = (pathname: string): CachedAsset | Promise<CachedAsset> => {
    const key = assetCache ? site + '\0' + pathname : ''
    if (assetCache) {
      const hit = assetCache.get(key)
      if (hit) return hit
    }
    const path = localFileSync(site, pathname)
    const st = statSync(path, { bigint: true })
    const statKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    const headers = contentTypeHeaders(contentTypeFor(path))
    const globalHit = globalAssetCache.get(statKey)
    if (globalHit) {
      // Refresh LRU order synchronously — zero libuv threadpool round-trip.
      globalAssetCache.delete(statKey)
      globalAssetCache.set(statKey, globalHit)
      const asset: CachedAsset = { path, body: globalHit.body, base64: globalHit.base64, headers }
      if (assetCache && assetCache.size < 256) assetCache.set(key, asset)
      return asset
    }
    let inflight = globalAssetInFlight.get(statKey)
    if (!inflight) {
      inflight = readFile(path).then(body => {
        const base64 = body.toString('base64')
        const entry = { body, base64, size: body.length + base64.length }
        if (body.length <= GLOBAL_ASSET_MAX_FILE) {
          while (
            globalAssetCache.size >= GLOBAL_ASSET_MAX_ENTRIES ||
            (globalAssetCacheBytes + entry.size > GLOBAL_ASSET_MAX_TOTAL && globalAssetCache.size > 0)
          ) {
            const oldestKey = globalAssetCache.keys().next().value
            if (oldestKey === undefined) break
            const evicted = globalAssetCache.get(oldestKey)
            globalAssetCache.delete(oldestKey)
            if (evicted) globalAssetCacheBytes -= evicted.size
          }
          globalAssetCache.set(statKey, entry)
          globalAssetCacheBytes += entry.size
        }
        return entry
      }).finally(() => {
        globalAssetInFlight.delete(statKey)
      })
      globalAssetInFlight.set(statKey, inflight)
    }
    const p = inflight.then(entry => {
      const asset: CachedAsset = { path, body: entry.body, base64: entry.base64, headers }
      if (assetCache && assetCache.size < 256) assetCache.set(key, asset)
      return asset
    })
    if (assetCache && assetCache.size < 256) {
      assetCache.set(key, p)
      p.catch(() => { assetCache.delete(key) })
    }
    return p
  }
  let cdp: CDPSession | undefined
  let onPaused: ((event: {
    requestId: string
    request: { url: string; method: string }
    frameId?: string
    resourceType?: string
  }) => void) | undefined
  try {
    let page: Page
    if (blank) {
      page = blank.page
      cdp = blank.cdp
      if (!mainFrameId) {
        const { frameTree } = await cdp.send('Page.getFrameTree')
        mainFrameId = frameTree.frame.id
      }
    } else {
      page = await context.newPage()
      cdp = await context.newCDPSession(page)
      const [, { frameTree }] = await Promise.all([
        cdp.send('Page.enable'),
        cdp.send('Page.getFrameTree'),
      ])
      mainFrameId = frameTree.frame.id
    }
    const activeCdp = cdp
    const fulfillAsset = (requestId: string, isHead: boolean, isNav: boolean, asset: CachedAsset) => {
      // Use the same preview bridge in this offline page and its native
      // Histoire child. Nothing is written to the site or HTML download.
      if (inject && isNav && /\.html?$/i.test(asset.path)) {
        const html = asset.body.toString('utf8') + '<script src="/__design-bridge.js" defer></script>'
        void activeCdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: HTML_HEADERS,
          body: isHead ? '' : Buffer.from(html, 'utf8').toString('base64'),
        }).catch(() => {})
        return
      }
      void activeCdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: asset.headers,
        body: isHead ? '' : asset.base64,
      }).catch(() => {})
    }
    const handleMissing = (requestId: string, isNav: boolean, frameId: string | undefined, pathname: string) => {
      if (isNav && frameId === mainFrameId) mainDocStatus = 404
      warn('Missing local resource ' + pathname)
      void activeCdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 404,
        responseHeaders: PLAIN_404_HEADERS,
        body: '',
      }).catch(() => {})
    }
    onPaused = ({ requestId, request, frameId, resourceType }) => {
      try {
        const rawUrl = request.url
        if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
          void activeCdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
          return
        }
        const isNav = resourceType === 'Document'
        if (replaying && isNav) {
          void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
          return
        }
        let pathname: string
        if (rawUrl.startsWith(originPrefix) && !rawUrl.includes('..') && !rawUrl.includes('\\')) {
          const pathStart = origin.length
          const q = rawUrl.indexOf('?', pathStart)
          const h = rawUrl.indexOf('#', pathStart)
          const end = q === -1 ? h : (h === -1 ? q : (q < h ? q : h))
          pathname = end === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, end)
        } else {
          const reqUrl = new URL(rawUrl)
          if (reqUrl.protocol === 'data:' || reqUrl.protocol === 'blob:') {
            void activeCdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
            return
          }
          if (reqUrl.origin !== origin) {
            warn('External ' + (resourceType || 'other').toLowerCase() + ' blocked offline at ' + reqUrl.origin)
            void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
            return
          }
          pathname = reqUrl.pathname
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          warn('Requires a server for ' + request.method + ' ' + pathname)
          void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
          return
        }
        const isHead = request.method === 'HEAD'
        if (inject && pathname === '/__design-bridge.js') {
          void activeCdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: JS_HEADERS,
            body: isHead ? '' : bridgeBodyBase64(),
          }).catch(() => {})
          return
        }
        try {
          const loaded = loadAsset(pathname)
          if (loaded instanceof Promise) {
            void loaded.then(
              asset => fulfillAsset(requestId, isHead, isNav, asset),
              () => handleMissing(requestId, isNav, frameId, pathname),
            )
          } else {
            fulfillAsset(requestId, isHead, isNav, loaded)
          }
        } catch {
          handleMissing(requestId, isNav, frameId, pathname)
        }
      } catch {
        void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
      }
    }
    activeCdp.on('Fetch.requestPaused', onPaused)
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => warn('Script error — ' + error.message))
    const setupOps: Promise<unknown>[] = []
    if (blank) {
      // Remove render.ts's pre-installed READY_HARNESS_SCRIPT so portable tiles
      // and their iframes do not parse/execute two readiness init scripts.
      if (blank.readyHarnessId) {
        setupOps.push(activeCdp.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: blank.readyHarnessId,
        }))
      }
      if (width !== 390 || height !== 640) {
        setupOps.push(activeCdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        }))
      }
      // Blank spares already default to prefers-color-scheme: light and reduced-motion: reduce.
      if (theme === 'dark') {
        setupOps.push(activeCdp.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: 'dark' },
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        }))
      }
      // Enforce offline mode + Fetch interception + WebSocket/theme init script
      // on the same CDP session in strict FIFO order ahead of Page.navigate.
      setupOps.push(activeCdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }))
    }
    setupOps.push(activeCdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }))
    const isStorybook = url.pathname === '/iframe.html'
    const isHistoire = histoire(url)
    const wantPicker = isStorybook && url.searchParams.get('designOpen') === 'picker'
    const hasDesignArgs = url.searchParams.has('designArgs')
    type PortableCheckResult = {
      visible: boolean
      width: number
      needsBabel: boolean
      links: string[]
      w: number
      h: number
      replayError?: string
      wsOrigins?: string[]
    }
    let state: PortableCheckResult
    if (blank?.readyBinding && !(visual && interactive)) {
      const readyId = nextPortableReadyId++
      const checkOpts = {
        format,
        waitLoad: format === 'inspect' || format === 'html',
        checkExplorer: isStorybook || isHistoire,
        isStorybook,
        isHistoire,
        wantPicker,
        hasDesignArgs,
        wsKey,
      }
      setupOps.push(activeCdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: portableReadyInitScript(wsKey, theme, checkOpts, readyId),
      }))
      const readyRes = await navigateAndCheckPortable<PortableCheckResult>(
        context,
        activeCdp,
        url.href,
        url.pathname,
        readyId,
        setupOps,
        warn,
      )
      if (mainDocStatus >= 400 || (readyRes.status !== undefined && readyRes.status >= 400)) {
        throw new Error('Cannot open ' + url.pathname)
      }
      if (!readyRes.value) throw new Error('Cannot open ' + url.pathname)
      state = readyRes.value
    } else {
      setupOps.push(activeCdp.send('Page.addScriptToEvaluateOnNewDocument', { source: wsInitScript(wsKey, theme) }))
      await Promise.all([...setupOps, navigateCdp(context, activeCdp, url.href)])
      if (mainDocStatus >= 400) throw new Error('Cannot open ' + url.pathname)
      const runCheck = (opts: Record<string, unknown>) =>
        evalCdp<PortableCheckResult>(activeCdp, `(${PORTABLE_CHECK_FN})(${JSON.stringify(opts)})`)
      if (visual && interactive) {
        if (isStorybook || isHistoire) {
          await runCheck({
            format,
            waitLoad: false,
            checkExplorer: true,
            preReplayOnly: true,
            isStorybook,
            isHistoire,
            wantPicker,
            hasDesignArgs,
          })
        }
        replaying = true
      }
      state = await runCheck({
        format,
        waitLoad: format === 'inspect' || format === 'html',
        checkExplorer: !(visual && interactive) && (isStorybook || isHistoire),
        isStorybook,
        isHistoire,
        wantPicker,
        hasDesignArgs,
        wsKey,
        replay: visual && interactive ? replay : undefined,
      })
    }
    if (state.wsOrigins) {
      for (const wsOrigin of state.wsOrigins) warn('Requires a WebSocket connection to ' + wsOrigin)
    }
    if (state.replayError !== undefined) throw new Error(label + ' · Could not replay preview · ' + state.replayError)
    if (format === 'inspect') {
      tile.contentWidth = Math.min(4096, state.width)
      if (state.needsBabel) warn('JSX requires a script compiler')
      if (!state.visible) warn('No visible content detected on initial load')
      for (const link of state.links) {
        const target = new URL(link, url)
        if (target.origin === origin) {
          try { localFileSync(site, target.pathname) } catch { warn('Missing linked page ' + target.pathname) }
        } else if (['http:', 'https:'].includes(target.protocol)) {
          warn('External link requires ' + target.origin)
        }
      }
    }
    if (visual) {
      const { w, h } = state
      if (w * h > 32_000_000 || Math.max(w, h) > 15_000)
        throw new Error('Page too large to capture. Choose a smaller viewport.')
      const fullW = Math.max(width, w)
      const fullH = Math.max(height, h)
      const { data } = await activeCdp.send('Page.captureScreenshot', fullW <= width && fullH <= height
        ? { format: 'png', optimizeForSpeed: true }
        : {
            format: 'png',
            optimizeForSpeed: true,
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: fullW, height: fullH, scale: 1 },
          })
      const png = Buffer.from(data, 'base64')
      return { data, png, width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
    }
  } finally {
    if (onPaused && cdp) cdp.off('Fetch.requestPaused', onPaused)
    hooks?.unregister?.(context, slot)
    if (hooks?.deferClose) {
      hooks.deferClose(context, slot)
    } else {
      const closePromise = context.close().catch(() => {})
      if (closingContexts) closingContexts.push(closePromise)
      else await closePromise
    }
  }
}

async function visual(browsers: Browser[], input: Input, warnings: Set<string>, hooks?: PortableHooks) {
  let boardContext: BrowserContext | undefined
  let boardSlot: unknown
  let boardPromise: Promise<{ cdp: CDPSession; frameId: string }> | undefined
  const streamOps: Promise<unknown>[] = []
  const closingContexts: Promise<void>[] = []
  const assetCache: AssetCache = new Map()
  try {
    const boardBrowser = browsers[browsers.length - 1]
    const acquireBoard = (): Promise<{ cdp: CDPSession; frameId: string }> => {
      if (!boardPromise) {
        boardPromise = (async () => {
          const blank = await hooks?.acquireBlank?.(390, 640, undefined, false)
          let cdp: CDPSession
          let frameId = blank?.frameId
          if (blank) {
            boardContext = blank.context
            boardSlot = blank.slot
            hooks?.register?.(blank.context, blank.slot)
            cdp = blank.cdp
          } else {
            const ctx = await boardBrowser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce' })
            boardContext = ctx
            hooks?.register?.(ctx, undefined)
            const board = await ctx.newPage()
            cdp = await ctx.newCDPSession(board)
          }
          if (!frameId) {
            const { frameTree } = await cdp.send('Page.getFrameTree')
            frameId = frameTree.frame.id
          }
          return { cdp, frameId }
        })()
        boardPromise.catch(() => {})
      }
      return boardPromise
    }

    // Skip acquiring a 5th Chromium boardContext entirely whenever all tile headers
    // qualify for the pure-Node zero-copy PNG compositor (`buildFastPng`).
    const canTryFastPng = input.format === 'png' && input.tiles.every(tile => {
      const innerW = Math.max(tile.width, 200)
      const dims = tile.width + ' × ' + tile.height + ' · ' + tile.theme
      return canRenderFastPngHeader(tile.label, dims, innerW)
    })
    const canStreamPng = input.format === 'png' && !canTryFastPng && input.tiles.length > 1 && input.tiles.length <= 32
    // Without warm spares (standalone CLI), overlap cold board context creation
    // with tile rendering only when the Chromium board path will be used.
    if (input.format === 'png' && !canTryFastPng && !hooks?.acquireBlank) {
      void acquireBoard()
    }
    const streamedTiles = new Set<number>()
    let streamedPixels = 0
    let finishedTiles = 0

    const tileWarnings = input.tiles.map(() => new Set<string>())
    const captures = new Array<Capture | undefined>(input.tiles.length)
    const preParsedPng = new Array<ParsedPngTile | undefined>(input.tiles.length)
    const preParsedPdf = new Array<ParsedPdfImg | undefined>(input.tiles.length)
    const tileErrors = new Array<unknown>(input.tiles.length)
    let next = 0
    let failed = false
    const concurrency = Math.min(8, input.tiles.length)
    const renderTiles = Promise.all(Array.from({ length: concurrency }, async () => {
      while (!failed && next < input.tiles.length) {
        const idx = next++
        try {
          const cap = await render(
            browsers[idx % browsers.length],
            input.tiles[idx],
            input.format,
            tileWarnings[idx],
            closingContexts,
            assetCache,
            hooks,
          )
          captures[idx] = cap
          finishedTiles++
          // Inflate & unfilter finished PNG tiles synchronously on the idle main
          // thread while slower tiles are still rendering in Chromium (avoids
          // libuv worker-thread wakeup latency under multi-browser CPU load).
          if (canTryFastPng && cap && !failed) {
            const tileParsed = parsePngForFastComposite(cap.png)
            if (tileParsed) {
              try {
                const inflated = inflateSync(tileParsed.idat)
                preParsedPng[idx] = finishedTiles < input.tiles.length
                  ? unfilterPngTileInPlace(tileParsed, inflated)
                  : { ...tileParsed, inflated }
              } catch {}
            }
          } else if (input.format === 'pdf' && cap && !failed) {
            preParsedPdf[idx] = parsePngRgb(cap.png)
          }
          // Overlap PNG tile image transfer & decoding onto the board context while
          // remaining slower tiles are still finishing.
          if (canStreamPng && cap && !failed && finishedTiles < input.tiles.length) {
            streamedPixels += cap.width * cap.height
            if (streamedPixels <= 64_000_000) {
              const b = acquireBoard()
              streamOps.push(
                b.then(({ cdp }) => {
                  streamedTiles.add(idx)
                  return cdp.send('Runtime.evaluate', {
                    expression:
                      `(window.__bt ??= {})[${idx}] = (() => { const i = new Image(); ` +
                      `i.src = 'data:image/png;base64,${cap.data}'; ` +
                      `const p = i.decode().then(() => i); p.catch(() => {}); return p; })()`,
                    awaitPromise: false,
                    returnByValue: false,
                  })
                }).catch(() => { streamedTiles.delete(idx) }),
              )
            }
          }
        } catch (error) {
          tileErrors[idx] = error
          failed = true
        }
      }
    }))
    await renderTiles
    for (const error of tileErrors) {
      if (error !== undefined) throw error
    }
    for (const set of tileWarnings) {
      for (const w of set) {
        if (warnings.size >= 50) break
        warnings.add(w)
      }
    }
    let pixels = 0
    type BoardItem = {
      r: number
      panelWidth: number
      innerWidth: number
      capW: number
      capH: number
      label: string
      dimensions: string
      data: string
      png: Buffer
      parsedPng?: ParsedPngTile
      parsedPdf?: ParsedPdfImg
    }
    const items: BoardItem[] = []
    let rowIdx = 0
    let currentRowLen = 0
    let currentRowWidth = 48 // main horizontal padding (24px * 2)
    for (let idx = 0; idx < input.tiles.length; idx++) {
      const tile = input.tiles[idx]
      const cap = captures[idx]
      if (!cap) throw new Error('Missing capture')
      pixels += cap.width * cap.height
      if (pixels > 64_000_000) throw new Error('Export fewer tiles at once')
      const panelWidth = Math.max(cap.width, 200) + 2
      if (
        currentRowLen > 0 &&
        ((tile.state && currentRowLen >= 3) || currentRowWidth + cap.width > 10_000)
      ) {
        rowIdx++
        currentRowLen = 0
        currentRowWidth = 48
      }
      if (currentRowLen > 0) currentRowWidth += 24
      currentRowWidth += panelWidth
      currentRowLen++
      items.push({
        r: rowIdx,
        panelWidth,
        innerWidth: panelWidth - 2,
        capW: cap.width,
        capH: cap.height,
        label: tile.label,
        dimensions: tile.width + ' × ' + tile.height + ' · ' + tile.theme,
        data: cap.data,
        png: cap.png,
        parsedPng: preParsedPng[idx],
        parsedPdf: preParsedPdf[idx],
      })
    }
    const rowCount = rowIdx + 1
    if (input.format === 'pdf') {
      const fastPdf = buildFastPdf(items, rowCount)
      if (fastPdf) {
        if (fastPdf.length <= 1024 * 1024) writeFileSync(input.output, fastPdf)
        else await writeFile(input.output, fastPdf)
        return
      }
    }
    if (input.format === 'png') {
      const fastPng = buildFastPng(items, rowCount)
      if (fastPng) {
        if (fastPng.tooLarge) {
          throw new Error('Board too large for one PNG. Export fewer tiles or use PDF.')
        }
        if (fastPng.data) {
          if (fastPng.data.length <= 1024 * 1024) writeFileSync(input.output, fastPng.data)
          else await writeFile(input.output, fastPng.data)
          return
        }
      }
    }
    const { cdp: boardCdp, frameId } = await acquireBoard()
    if (streamOps.length) await Promise.all(streamOps)
    if (input.format === 'png') {
      const canvasRes = await evalCdp<{ data?: string; tooLarge?: boolean; fallback?: boolean }>(
        boardCdp,
        `(${BOARD_CANVAS_FN})(${JSON.stringify({
          rowCount,
          items: items.map((it, idx) => ({
            r: it.r,
            panelWidth: it.panelWidth,
            innerWidth: it.innerWidth,
            capW: it.capW,
            capH: it.capH,
            label: it.label,
            dimensions: it.dimensions,
            streamed: streamedTiles.has(idx),
            data: streamedTiles.has(idx) ? '' : it.data,
          })),
        })})`,
      )
      if (canvasRes.tooLarge) {
        throw new Error('Board too large for one PNG. Export fewer tiles or use PDF.')
      }
      if (canvasRes.data) {
        await writeFile(input.output, Buffer.from(canvasRes.data, 'base64'))
        return
      }
    }
    const rowHtmls: string[] = Array.from({ length: rowCount }, () => '')
    for (const it of items) {
      rowHtmls[it.r] +=
        `<article style="width:${it.panelWidth}px"><header>${escapeHtml(it.label)}<small>${escapeHtml(it.dimensions)}</small></header>` +
        `<img src="data:image/png;base64,${it.data}" width="${it.capW}" height="${it.capH}"></article>`
    }
    const pdfStyle = input.format === 'pdf' ? '<style>main{break-inside:avoid;break-after:page}</style>' : ''
    const fullHtml = BOARD_HTML + pdfStyle + '<body>' + rowHtmls.map(row => '<main>' + row + '</main>').join('') + '</body>'
    // Pipeline setDocumentContent + layout/decode evaluation on the same CDP session (FIFO).
    const [, size] = await Promise.all([
      boardCdp.send('Page.setDocumentContent', { frameId, html: fullHtml }),
      evalCdp<{ width: number; height: number; tallest: number }>(
        boardCdp,
        `(async () => {
          if (document.fonts.status !== 'loaded') await document.fonts.ready;
          const imgs = Array.from(document.images);
          if (imgs.length) {
            await Promise.all(imgs.map(img =>
              (img.complete
                ? Promise.resolve()
                : new Promise(resolve => {
                    img.addEventListener('load', () => resolve(), { once: true });
                    img.addEventListener('error', () => resolve(), { once: true });
                  })
              ).then(() => img.decode().catch(() => undefined))
            ));
          }
          const rows = Array.from(document.querySelectorAll('main'));
          return {
            width: Math.max(...rows.map(row => row.offsetWidth)),
            height: rows.reduce((sum, row) => sum + row.offsetHeight, 0),
            tallest: Math.max(...rows.map(row => row.offsetHeight)),
          };
        })()`,
      ),
    ])
    if (input.format === 'pdf') {
      // Print the original screen pixels. Each comparison row gets a page, with
      // space for the tallest row, so no tile or heading is split by pagination.
      const { data } = await boardCdp.send('Page.printToPDF', {
        transferMode: 'ReturnAsBase64',
        printBackground: true,
        displayHeaderFooter: false,
        scale: 1,
        paperWidth: (size.width + 2) / 96,
        paperHeight: (size.tallest + 2) / 96,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
        preferCSSPageSize: false,
        generateTaggedPDF: false,
        generateDocumentOutline: false,
      })
      await writeFile(input.output, Buffer.from(data, 'base64'))
    } else {
      if (size.width * size.height > 80_000_000 || Math.max(size.width, size.height) > 30_000)
        throw new Error('Board too large for one PNG. Export fewer tiles or use PDF.')
      const { data } = await boardCdp.send('Page.captureScreenshot', {
        format: 'png',
        optimizeForSpeed: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
      })
      await writeFile(input.output, Buffer.from(data, 'base64'))
    }
  } finally {
    if (boardPromise) {
      await boardPromise.catch(() => {})
    }
    if (streamOps.length) {
      await Promise.allSettled(streamOps)
    }
    if (boardContext) {
      hooks?.unregister?.(boardContext, boardSlot)
      if (hooks?.deferClose) hooks.deferClose(boardContext, boardSlot)
      else closingContexts.push(boardContext.close().catch(() => {}))
    }
    if (closingContexts.length) await Promise.all(closingContexts)
  }
}

async function prototype(browser: Browser, tile: Tile, warnings: Set<string>, hooks?: PortableHooks) {
  const url = entry(tile)
  const site = tile.site
  // The explorer adapter puts a separately built application here. Only
  // distribute the selected build, keeping its existing public asset root.
  if (['storybook','histoire','temporary'].includes(tile.explorer ?? '')) {
    const app = url.pathname.startsWith('/__app/')
    const entries = await readdir(site)
    await Promise.all(
      entries
        .filter(name => (name === '__app') !== app)
        .map(name => rm(join(site, name), { recursive: true })),
    )
  }
  const files = await readdir(site, {recursive:true, withFileTypes:true})
  if (files.some(f => f.isSymbolicLink())) throw new Error('Static exports cannot include links')
  const story = url.searchParams.get('id')
  const catalogOps: Promise<unknown>[] = []
  if (url.pathname === '/iframe.html' && story) {
    for (const name of ['index.json','stories.json']) {
      const file = join(site, name)
      catalogOps.push((async () => {
        const index = await readFile(file, 'utf8').catch(() => undefined)
        if (!index) return
        const catalog = JSON.parse(index)
        for (const key of ['entries','stories']) {
          if (catalog[key]?.[story]) catalog[key] = {[story]:catalog[key][story]}
        }
        await writeFile(file, JSON.stringify(catalog))
      })())
    }
  } else if (histoire(url)) {
    const file = join(site, 'histoire.json')
    catalogOps.push((async () => {
      const catalog = JSON.parse(await readFile(file, 'utf8'))
      catalog.stories = catalog.stories.filter((s: {id:string}) => s.id === url.searchParams.get('storyId'))
      for (const s of catalog.stories)
        s.variants = s.variants.filter((v: {id:string}) => v.id === url.searchParams.get('variantId'))
      await writeFile(file, JSON.stringify(catalog))
    })())
  }
  const theme = themeScript(tile.theme)
  // Keep the site at its original root so absolute imports and dynamic chunks
  // still resolve when an ordinary local HTTP server serves the unpacked ZIP.
  const target = url.pathname + url.search + url.hash
  const index = join(site, 'index.html')
  const route = JSON.stringify(target).replaceAll('<', '\\u003c')
  const root = ['/', '/index.html'].includes(url.pathname)
  const explorer = url.pathname === '/iframe.html' || histoire(url) || url.pathname.startsWith('/__app/')
  const hasIndex = files.some(f => f.isFile() && join(f.parentPath, f.name) === index)
  const replaceIndex = !root && (explorer || !hasIndex)
  const prependRedirect = !replaceIndex && (!root || Boolean(url.search) || Boolean(url.hash))
  const redirectScript = prependRedirect
    ? '<script>if(!document.referrer&&!location.search&&!location.hash)location.replace(' + route + ')</script>'
    : ''
  const realSite = realpathSync(site)
  const htmlCache: AssetCache = new Map()
  const cacheHtml = (filePath: string, content: string) => {
    const rel = relative(site, filePath).split(sep).join('/')
    const pathname = '/' + rel.split('/').map(encodeURIComponent).join('/')
    const body = Buffer.from(content, 'utf8')
    const cached: CachedAsset = {
      path: join(realSite, rel),
      body,
      base64: body.toString('base64'),
      headers: contentTypeHeaders(contentTypeFor(filePath)),
    }
    htmlCache.set(realSite + '\0' + pathname, cached)
    if (pathname.endsWith('/index.html')) {
      htmlCache.set(realSite + '\0' + pathname.slice(0, -10), cached)
    }
  }
  const fileOps: Promise<unknown>[] = [...catalogOps]
  if (replaceIndex) {
    const redirectDoc = '<!doctype html><meta charset="utf-8"><script>location.replace(' + route + ')</script>'
    cacheHtml(index, redirectDoc)
    fileOps.push(writeFile(index, redirectDoc))
  }
  for (const file of files) {
    if (!file.isFile()) continue
    const path = join(file.parentPath, file.name)
    if (file.name.endsWith('.map') || file.name === '__design-bridge.js') {
      fileOps.push(rm(path))
    } else if (/\.html?$/i.test(file.name)) {
      if (replaceIndex && path === index) continue
      const isIndex = path === index
      fileOps.push((async () => {
        const html = await readFile(path, 'utf8')
        const clean = html.replace(/<script\b[^>]*\bsrc=["'][^"']*__design-bridge\.js["'][^>]*>\s*<\/script>/gi, '')
        const themed = theme ? clean.replace(/^(\s*<!doctype[^>]*>)?/i, match => match + '<script>' + theme + '</script>') : clean
        const page = isIndex && redirectScript
          ? themed.replace(/^(\s*<!doctype[^>]*>)?/i, match => match + redirectScript)
          : themed
        cacheHtml(path, page)
        if (page !== html) await writeFile(path, page)
      })())
    }
  }
  if (fileOps.length) await Promise.all(fileOps)
  await render(browser, tile, 'html', warnings, undefined, htmlCache, hooks, realSite)
  if (story || histoire(url))
    warnings.add('Shared compiled assets may contain code for other examples.')
  warnings.add('Serve the extracted folder over local HTTP. Live APIs and sign-in still require their original services.')
  writeFileSync(join(site, 'RUN.txt'), [
    'From the extracted folder run python3 -m http.server 8000 --bind 127.0.0.1',
    'Open http://127.0.0.1:8000/ in a browser.',
    'Selected page ' + target, ...warnings,
  ].join('\n') + '\n')
}

// Claude Design's support.js consults this map before requesting its
// dependencies. Some ZIPs have a file:// launcher that is inactive over HTTP,
// others only contain the project. Serve the exact versions locally in both.
async function prepareDesignPages(site: string, paths: string[]) {
  const dependencies = [
    ['react@18.3.1/umd/react.production.min.js','react/umd/react.production.min.js','react'],
    ['react-dom@18.3.1/umd/react-dom.production.min.js','react-dom/umd/react-dom.production.min.js','react-dom'],
    ['@babel/standalone@7.29.0/babel.min.js','@babel/standalone/babel.min.js','@babel/standalone'],
    ['lucide@0.454.0/dist/umd/lucide.min.js','lucide/dist/umd/lucide.min.js','lucide'],
  ]
  const resources: Record<string,string> = {}
  let bootstrap = ''
  for (const path of paths) {
    if (!/\.dc\.html?$/i.test(path)) continue
    const file = join(site,path)
    const html = await readFile(file,'utf8')
    if (!/<x-dc[\s>]/i.test(html) || !/<script\b[^>]*\bsrc=["'][^"']*support\.js["']/i.test(html)) continue
    if (!bootstrap) {
      const dir = await mkdtemp(join(site,'design-runtime-'))
      const installed = (p:string) => fileURLToPath(new URL('../node_modules/'+p,import.meta.url))
      await Promise.all(dependencies.map(async ([cdn,source,pkg]) => {
        const name = source.split('/').at(-1)!
        resources['https://unpkg.com/'+cdn] = '/'+relative(site,dir)+'/'+name
        await Promise.all([
          copyFile(installed(source),join(dir,name)),
          copyFile(installed(pkg+'/LICENSE'),join(dir,name+'.LICENSE')),
        ])
      }))
      bootstrap = '<script>window.__resources=Object.assign('+JSON.stringify(resources)+',window.__resources)</script>'
    }
    const mapped = html.replace(/(<script\b[^>]*\bsrc=["'])(https:\/\/unpkg\.com\/[^"']+)(["'])/gi,
      (original,open,url,close) => resources[url] ? open+resources[url]+close : original)
    await writeFile(file,mapped.replace(/<head\b[^>]*>/i,head=>head+bootstrap))
  }
}

async function inspect(browsers: Browser[], site: string, hooks?: PortableHooks) {
  const pages: Array<{ path: string; route?: string; contentWidth?: number; gaps: string[] }> = []
  const files = await readdir(site, {recursive:true, withFileTypes:true})
  await prepareDesignPages(site,files.filter(f=>f.isFile()).map(f=>relative(site,join(f.parentPath,f.name))))
  let count = 0
  const htmlJobs: Array<{ path: string; route: string }> = []
  for (const file of files) {
    if (!file.isFile()) continue
    const path = relative(site, join(file.parentPath, file.name))
    if (/\.(jsx|tsx|vue|svelte|mdx?|pdf|fig|sketch|php|unsupported)$/i.test(path)) {
      pages.push({path, gaps:['Unsupported page format. Original preserved.']})
    } else if (/\.html?$/i.test(path)) {
      // Bound the amount of JavaScript we run and the number of entries
      // created for per-page origins. All pages stay in the original ZIP.
      if (++count > 200 || count * files.length > 200_000) {
        pages.push({path, gaps:['Page preview limit reached. Original preserved.']})
        continue
      }
      const route = '/' + path.split('/').map(encodeURIComponent).join('/')
      htmlJobs.push({ path, route })
    }
  }
  const htmlResults = new Array<{ path: string; route: string; contentWidth?: number; gaps: string[] }>(htmlJobs.length)
  let next = 0
  const concurrency = Math.min(4, htmlJobs.length)
  const assetCache: AssetCache = new Map()
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < htmlJobs.length) {
      const idx = next++
      const { path, route } = htmlJobs[idx]
      const gaps = new Set<string>()
      const tile: Tile = { site, route, width: 1024, height: 768, label: path, theme: 'system' }
      try {
        await render(browsers[idx % browsers.length], tile, 'inspect', gaps, undefined, assetCache, hooks)
      } catch (error) {
        gaps.add(path + ' — ' + String(error).split('\n')[0])
      }
      htmlResults[idx] = { path, route, contentWidth: tile.contentWidth, gaps: [...gaps] }
    }
  }))
  pages.push(...htmlResults)
  return pages.sort((a,b) => Number(b.path === 'index.html') - Number(a.path === 'index.html') || a.path.localeCompare(b.path))
}

export async function runPortable(browsers: Browser[], request: Input, hooks?: PortableHooks): Promise<unknown> {
  if (!browsers.length) throw new Error('No browser available')
  if (request.format === 'inspect') return await inspect(browsers, request.output, hooks)
  const warnings = new Set<string>()
  if (request.format === 'html') await prototype(browsers[0], request.tiles[0], warnings, hooks)
  else await visual(browsers, request, warnings, hooks)
  return [...warnings]
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isMain) {
  (async () => {
    const request: Input = JSON.parse(await readFile(process.argv[2], 'utf8'))
    const browser = await chromium.launch({ args: LAUNCH_ARGS })
    try {
      console.log(JSON.stringify(await runPortable([browser], request)))
    } finally {
      await browser.close()
    }
  })().catch(error => {
    console.error(error)
    process.exit(1)
  })
}
