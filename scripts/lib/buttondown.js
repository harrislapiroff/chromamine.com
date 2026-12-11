// Turn a blog post into a Buttondown draft.
//
// Two halves: converting a post's source into the plain markdown Buttondown
// understands (no network, fully testable), and a deliberately narrow API
// client that can create and edit drafts and upload images -- and nothing else.
// It cannot send, schedule or delete an email. See `createClient` for how
// that is enforced.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath, pathToFileURL } from 'url'
import { Liquid, Tokenizer, evalToken } from 'liquidjs'
import markdownIt from 'markdown-it'

import { ROOT_DIR, toDateParts } from './content.js'

export const SITE_URL = 'https://chromamine.com'
export const SRC_DIR = path.join(ROOT_DIR, 'src')
export const CACHE_DIR = path.join(ROOT_DIR, '.cache', 'buttondown')

// The post's public URL, mirroring the permalink in src/posts/posts.11tydata.js
// (YYYY/MM/slug/). UTC parts, so a post dated the 1st isn't filed under the
// previous month when this runs west of UTC.
export function postUrl(slug, date, siteUrl = SITE_URL) {
  const parts = toDateParts(date)
  if (!parts) throw new Error(`Post "${slug}" has no usable date`)
  const month = String(parts.month).padStart(2, '0')
  return `${siteUrl}/${parts.year}/${month}/${slug}/`
}

// The subject line: the title with its inline markdown dropped and smart quotes
// applied, the same as titleText in config/filters.js (not imported, because
// that module drags in Shiki and a network fetch).
const titleMd = markdownIt({ typographer: true, html: false })
  .disable(['link', 'image', 'autolink'])
export function subjectFromTitle(title) {
  return titleMd.parseInline(String(title ?? ''), {})
    .flatMap((token) => token.children)
    .map((token) => (token.type === 'softbreak' ? ' ' : token.content))
    .join('')
}

/* Liquid rendering
 * ------------------------------------------------------------------------- */

// Eleventy's markdown files are preprocessed with Liquid. Rendering them with
// the same engine, rather than pattern-matching the tags, is what lets
// `{% for image in images %}{% image image %}{% endfor %}` work.
//
// Each shortcode in config/shortcodes/ gets an email-friendly stand-in here.
// A tag that isn't registered makes Liquid throw, so a new shortcode fails
// loudly instead of leaking `{% foo %}` into a newsletter.

// Read a shortcode's arguments the way Eleventy does: Liquid values separated
// by spaces or commas.
function parseArgs(argString) {
  const tokenizer = new Tokenizer(argString)
  const tokens = []
  for (;;) {
    tokenizer.skipBlank()
    if (tokenizer.peek() === ',') {
      tokenizer.advance()
      continue
    }
    if (tokenizer.end()) break
    tokens.push(tokenizer.readValueOrThrow())
  }
  return tokens
}

function* evalArgs(tokens, ctx) {
  const values = []
  for (const token of tokens) values.push(yield evalToken(token, ctx))
  return values
}

function singleTag(liquid, name, fn) {
  liquid.registerTag(name, {
    parse(tagToken) {
      this.argTokens = parseArgs(tagToken.args)
    },
    * render(ctx) {
      const args = yield* evalArgs(this.argTokens, ctx)
      return fn(ctx, ...args)
    }
  })
}

function pairedTag(liquid, name, fn) {
  liquid.registerTag(name, {
    parse(tagToken, remainTokens) {
      this.argTokens = parseArgs(tagToken.args)
      this.templates = []
      let closed = false
      const stream = this.liquid.parser.parseStream(remainTokens)
        .on(`tag:end${name}`, () => {
          closed = true
          stream.stop()
        })
        .on('template', (tpl) => this.templates.push(tpl))
        .on('end', () => {
          if (!closed) throw new Error(`{% ${name} %} is never closed with {% end${name} %}`)
        })
      stream.start()
    },
    * render(ctx) {
      const args = yield* evalArgs(this.argTokens, ctx)
      const content = yield this.liquid.renderer.renderTemplates(this.templates, ctx)
      return fn(ctx, content, ...args)
    }
  })
}

// A markdown link destination can't contain a space; a file name can.
const linkTarget = (url) => String(url).replace(/ /g, '%20')

// Markdown blocks need blank lines around them, wherever the tag sat.
const block = (text) => `\n\n${text.trim()}\n\n`

export function renderImage(slug, img) {
  if (!img || !img.src) throw new Error('{% image %} was given no image (check the frontmatter key)')
  const alt = String(img.alt ?? '').replace(/[[\]]/g, '\\$&')
  const lines = [`![${alt}](${linkTarget(`/media/${slug}/${img.src}`)})`]
  if (img.caption) lines.push('', `_${String(img.caption).trim()}_`)
  return block(lines.join('\n'))
}

// Email has no grid; stack the images, one paragraph each.
export function renderImageGrid(content) {
  const items = content.split('\n').map((line) => line.trim()).filter(Boolean)
  return block(items.join('\n\n'))
}

export function renderButton(label, link) {
  return block(`**[${label}](${linkTarget(link)})**`)
}

// The 3D viewer needs JavaScript, which email doesn't have.
export function renderStl(url) {
  return block(`_[View the interactive 3D model on the blog ↗](${url})_`)
}

// Hard line break: two trailing spaces, the most widely supported form.
const BR = '  '

export function renderDanceCard(dances, title) {
  const dance = (dances || []).find((d) => d.title === title)
  if (!dance) throw new Error(`{% dancecard %}: no dance titled "${title}" in the frontmatter`)
  const byline = [dance.author, dance.formation].filter(Boolean).join(' · ')
  const lines = [`**${dance.title}**${BR}`, byline, '']
  const sections = Object.entries(dance.choreo || {})
  sections.forEach(([part, moves], i) => {
    const last = i === sections.length - 1
    moves.forEach((move, j) => {
      const label = j === 0 ? `**${part.toUpperCase()}**` : '&emsp;'
      const end = last && j === moves.length - 1 ? '' : BR
      lines.push(`${label} ${move}${end}`)
    })
  })
  for (const [label, note] of Object.entries(dance.notes || {})) {
    lines.push('')
    const text = String(note).trim()
    lines.push(label === 'general' ? text : `**${label}:** ${text}`)
  }
  return block(lines.map((line) => (line ? `> ${line}` : '>')).join('\n'))
}

export function createLiquid({ slug, postUrl: url, warn = () => {} }) {
  const liquid = new Liquid({ strictFilters: true })
  singleTag(liquid, 'image', (ctx, img) => renderImage(slug, img))
  singleTag(liquid, 'button', (ctx, label, link) => renderButton(label, link))
  singleTag(liquid, 'stl', () => renderStl(url))
  singleTag(liquid, 'dancecard', (ctx, dances, title) => renderDanceCard(dances, title))
  pairedTag(liquid, 'imagegrid', (ctx, content) => renderImageGrid(content))
  // Arbitrary WebC (e.g. the signup form) has no email equivalent.
  pairedTag(liquid, 'renderTemplate', () => {
    warn('Dropped a {% renderTemplate %} block: WebC components cannot be rendered in email')
    return '\n'
  })
  return liquid
}

export async function renderLiquid(content, data, options) {
  const liquid = createLiquid(options)
  const page = { fileSlug: options.slug, url: options.postUrl }
  return liquid.parseAndRender(content, { ...data, page })
}

/* Markdown extensions
 * ------------------------------------------------------------------------- */

const FENCE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/
const CONTAINER_OPEN = /^\s*:::\s*(\w+)\s*$/
const CONTAINER_CLOSE = /^\s*:::\s*$/
const ABBR_DEF = /^\*\[[^\]]+\]:/
const HEADING = /^(#{1,5})(\s)/
const CONTAINER_LABELS = { note: 'Note', update: 'Update' }

// Rewrite the markdown-it extensions in config/markdown.js into plain markdown.
// Works line by line so that nothing inside a fenced code block is touched.
export function convertExtensions(markdown, { warn = () => {} } = {}) {
  const out = []
  let fence = null // the opening marker while inside a code block
  let container = null // { label, first } while inside a ::: container
  let abbrDropped = 0

  for (const line of markdown.split('\n')) {
    const prefix = container ? '> ' : ''
    const fenceMatch = line.match(FENCE)

    if (fence) {
      if (fenceMatch && fenceMatch[2][0] === fence[0] && fenceMatch[2].length >= fence.length && !fenceMatch[3].trim()) {
        fence = null
      }
      out.push(prefix + line)
      continue
    }

    if (fenceMatch) {
      // ```js title="x.js" scroll=8 -> the title as a caption, then ```js.
      // Buttondown wouldn't know what to do with the extra options.
      fence = fenceMatch[2]
      const info = fenceMatch[3].trim()
      const [lang = ''] = info.split(/\s+/)
      const title = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)')/.exec(info)
      if (title) out.push(prefix + `\`${(title[1] ?? title[2]).trim()}\``, prefix.trimEnd())
      out.push(prefix + fenceMatch[1] + fence + lang)
      continue
    }

    const open = line.match(CONTAINER_OPEN)
    if (!container && open) {
      const label = CONTAINER_LABELS[open[1]]
      if (!label) warn(`Unknown ::: ${open[1]} container; converting it to a plain blockquote`)
      container = { label, first: true }
      continue
    }
    if (container && CONTAINER_CLOSE.test(line)) {
      container = null
      continue
    }

    // Abbreviation definitions are invisible on the site (they only add a
    // tooltip), and have no markdown equivalent: drop them.
    if (ABBR_DEF.test(line)) {
      abbrDropped++
      continue
    }

    let text = line
    // On the site # renders as a section heading under the post's title; keep
    // that relationship in the email, where the subject is the title.
    text = text.replace(HEADING, '#$1$2')
    if (container && container.first && text.trim()) {
      container.first = false
      if (container.label) {
        // A heading, list, image, quote or HTML must start its own line.
        if (/^\s*(#|[-*+]\s|\d+[.)]\s|!\[|>|<)/.test(text)) {
          out.push(`> **${container.label}:**`, '>')
        } else {
          text = `**${container.label}:** ${text}`
        }
      }
    }
    out.push(container ? (text ? `> ${text}` : '>') : text)
  }

  if (fence) warn('A code block is never closed')
  if (container) warn('A ::: container is never closed')
  if (abbrDropped) warn(`Dropped ${abbrDropped} abbreviation definition(s); email has no tooltips`)
  return out.join('\n')
}

// Warn about raw HTML that email clients strip or can't run.
const EMAIL_UNSAFE = ['script', 'iframe', 'video', 'audio', 'svg', 'canvas', 'form', 'style']
export function unsafeHtmlWarnings(markdown) {
  const found = new Set()
  for (const match of stripCode(markdown).matchAll(/<([a-z][a-z0-9-]*)\b/gi)) {
    const tag = match[1].toLowerCase()
    if (EMAIL_UNSAFE.includes(tag)) found.add(tag)
  }
  return [...found].map((tag) => `Contains <${tag}>, which most email clients strip; check the draft by hand`)
}

/* Links and images
 * ------------------------------------------------------------------------- */

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.avif'])

// Replace code (fenced and inline) with same-length filler, so regexes that run
// over the markdown can't match inside it while indexes still line up.
function stripCode(markdown) {
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  return markdown
    .replace(/^(\s{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1?\2[^\n]*$/gm, blank)
    // A code span can't cross a blank line, so a stray backtick in prose
    // masks no more than its own paragraph.
    .replace(/(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])+?\1(?!`)/g, blank)
}

// Every place a URL appears that might point at the site:
//   ![alt](url)  [text](url)  [ref]: url  src="url"  href="url"
const URL_PATTERNS = [
  /(\]\(\s*)([^<)\s][^)\s]*)/g,
  // ](<url with spaces>)
  /(\]\(\s*<)([^>\n]+)(?=>)/g,
  // (not footnote definitions, [^1]: which are prose)
  /^(\s{0,3}\[(?!\^)[^\]]+\]:\s*<?)(\S+?)(?=>?(?:\s|$))/gm,
  /(\b(?:src|href)\s*=\s*["'])([^"']+)/gi
]

const isExternal = (url) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)

// Where a site URL lives on disk, for any link a reader on the site could
// follow: /media/x.jpg is src/media/x.jpg, and ../media/x.jpg is resolved from
// the post's own directory, as eleventy-img does.
export function sourcePathFor(url, postDir) {
  if (url.startsWith('file://')) return fileURLToPath(url)
  if (isExternal(url) || url.startsWith('#')) return null
  let clean
  try {
    clean = decodeURI(url.split(/[?#]/)[0])
  } catch {
    return null // a stray % (e.g. /deals/50%off/): not a path we can resolve
  }
  const file = clean.startsWith('/') ? path.join(SRC_DIR, clean) : path.resolve(postDir, clean)
  return file.startsWith(SRC_DIR + path.sep) ? file : null
}

export function isLocalImage(url, postDir) {
  const file = sourcePathFor(url, postDir)
  return Boolean(file) && IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())
}

// Call fn(url) for every URL outside code, replacing it with the return value.
export function mapUrls(markdown, fn) {
  const masked = stripCode(markdown)
  const edits = []
  for (const pattern of URL_PATTERNS) {
    for (const match of masked.matchAll(pattern)) {
      const start = match.index + match[1].length
      const url = markdown.slice(start, start + match[2].length)
      const replacement = fn(url)
      if (replacement !== undefined && replacement !== url) {
        edits.push({ start, end: start + url.length, replacement })
      }
    }
  }
  edits.sort((a, b) => b.start - a.start)
  let result = markdown
  for (const { start, end, replacement } of edits) {
    result = result.slice(0, start) + replacement + result.slice(end)
  }
  return result
}

// The local images a post references, as absolute file paths.
export function collectLocalImages(markdown, postDir) {
  const files = new Set()
  mapUrls(markdown, (url) => {
    if (isLocalImage(url, postDir)) files.add(sourcePathFor(url, postDir))
  })
  return [...files]
}

// Point local images at their uploaded copies and every other site-relative
// link at the live site. Anchors point into the post on the site.
export function rewriteUrls(markdown, { postDir, postUrl: url, siteUrl = SITE_URL, imageUrls = new Map() }) {
  return mapUrls(markdown, (link) => {
    if (link.startsWith('file://')) return imageUrls.get(fileURLToPath(link)) ?? link
    if (isExternal(link)) return link
    if (link.startsWith('#')) return url + link
    const file = sourcePathFor(link, postDir)
    if (file && imageUrls.has(file)) return imageUrls.get(file)
    if (link.startsWith('/')) return siteUrl + link
    // A relative link to a file in src/ (../media/x.pdf) is served from the
    // matching path; any other relative link is relative to the post's page.
    if (file && fs.existsSync(file)) {
      const suffix = link.match(/[?#].*$/)?.[0] ?? ''
      return siteUrl + '/' + path.relative(SRC_DIR, file).split(path.sep).join('/') + suffix
    }
    return new URL(link, url).href
  })
}

/* Inline SVG
 * ------------------------------------------------------------------------- */

// --color-base in light mode (src/static/styles/_variables.sass)
const SVG_TEXT_COLOR = '#404040'

// Email clients strip inline <svg>, so a diagram written straight into a post
// would vanish. Write each one to a file and embed it as an image instead; it
// is rasterized and uploaded with the rest.
export function extractInlineSvgs(markdown, dir = path.join(CACHE_DIR, 'svg')) {
  const masked = stripCode(markdown)
  const found = [...masked.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)]
  let result = markdown
  for (const match of found.reverse()) {
    let svg = markdown.slice(match.index, match.index + match[0].length)
    // HTML parsers forgive what an SVG renderer won't: attribute case and a
    // missing namespace.
    svg = svg.replace(/\bviewbox=/gi, 'viewBox=')
    // The site's CSS variables mean nothing outside the page; without a value
    // a stroke or fill disappears. Use the fallback, or the body text colour.
    svg = svg.replace(/var\(\s*--[\w-]+\s*(?:,\s*([^()]+?))?\s*\)/g, (_, fallback) => fallback ?? SVG_TEXT_COLOR)
    if (!/\sxmlns=/.test(svg)) svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
    const file = path.join(dir, crypto.createHash('sha256').update(svg).digest('hex').slice(0, 16) + '.svg')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, svg)
    result = result.slice(0, match.index) + `![](${pathToFileURL(file).href})` + result.slice(match.index + match[0].length)
  }
  return result
}

/* The whole conversion
 * ------------------------------------------------------------------------- */

// Buttondown treats the body as markdown by default, but auto-detects HTML;
// this comment pins it to markdown even when a post has inline HTML.
export const MARKDOWN_MODE = '<!-- buttondown-editor-mode: plaintext -->'

// Convert a post to { subject, markdown, images }. The markdown still points at
// local image paths; `finalizeBody` swaps in uploaded URLs once they exist.
export async function convertPost({ slug, filepath, data, content, warn = () => {} }) {
  const url = postUrl(slug, data.date)
  const rendered = await renderLiquid(content, data, { slug, postUrl: url, warn })
  const markdown = extractInlineSvgs(convertExtensions(rendered, { warn }))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  unsafeHtmlWarnings(markdown).forEach((message) => warn(message))
  const postDir = path.dirname(filepath)
  return {
    subject: subjectFromTitle(data.title),
    url,
    postDir,
    markdown,
    images: collectLocalImages(markdown, postDir)
  }
}

export function finalizeBody({ markdown, postDir, url, imageUrls }) {
  return `${MARKDOWN_MODE}\n\n${rewriteUrls(markdown, { postDir, postUrl: url, imageUrls })}\n`
}

/* Image preparation
 * ------------------------------------------------------------------------- */

// Wide enough for a 2x display in a ~600px email column, without shipping a
// 24-megapixel original to every subscriber.
export const EMAIL_IMAGE_WIDTH = 1400
const PREP_VERSION = 2 // bump when the processing below changes

// Resize for email. sharp drops all metadata unless asked to keep it, so GPS
// never leaves the machine; .rotate() bakes the EXIF orientation in first.
// GIFs pass through untouched to keep any animation.
export async function prepareImage(file) {
  const ext = path.extname(file).toLowerCase()
  const name = path.basename(file, path.extname(file))
  if (ext === '.gif') {
    return { buffer: fs.readFileSync(file), filename: `${name}.gif`, type: 'image/gif' }
  }
  const { default: sharp } = await import('sharp')
  // SVGs are drawn at 4x so a small viewBox isn't upscaled blurry, and on
  // white so dark lines stay visible in a dark-mode mail client.
  const image = ext === '.svg'
    ? sharp(file, { density: 288 }).flatten({ background: '#fff' })
    : sharp(file).rotate()
  image.resize({ width: EMAIL_IMAGE_WIDTH, withoutEnlargement: true })
  if (ext === '.svg') {
    const buffer = await image.png().toBuffer()
    // An all-white render means the drawing depended on page styles.
    const { channels } = await sharp(buffer).stats()
    const blank = channels.every((c) => c.min === c.max)
    return { buffer, filename: `${name}.png`, type: 'image/png', blank }
  }
  // Keep PNG as PNG, and anything with transparency (WebP, AVIF) too: JPEG
  // would flatten it onto black.
  if (ext === '.png' || (await sharp(file).metadata()).hasAlpha) {
    return { buffer: await image.png().toBuffer(), filename: `${name}.png`, type: 'image/png' }
  }
  return { buffer: await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer(), filename: `${name}.jpg`, type: 'image/jpeg' }
}

export function imageCacheKey(file) {
  return crypto.createHash('sha256')
    .update(`v${PREP_VERSION}:${EMAIL_IMAGE_WIDTH}:`)
    .update(fs.readFileSync(file))
    .digest('hex')
}

/* State between runs
 * ------------------------------------------------------------------------- */

// Which images are already uploaded, so a second push re-uses them. (Which
// email belongs to which post is deliberately NOT kept here: Buttondown is the
// record of that, so losing this file can't cause a duplicate. See findPostEmail.)
export function loadState(dir = CACHE_DIR) {
  try {
    return { images: {}, ...JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf-8')) }
  } catch (err) {
    if (err.code === 'ENOENT') return { images: {} }
    throw err
  }
}

export function saveState(state, dir = CACHE_DIR) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
}

/* One email per post
 * ------------------------------------------------------------------------- */

// Stored on every draft this script makes, so the email can be found again
// from Buttondown alone.
export const METADATA_KEY = 'chromamine_slug'

// Whether an email is this post's: tagged with its slug, pointing at it as
// canonical, or (for emails made by hand, before this script) sharing its
// subject. Erring towards a match is the safe side: a false match makes the
// script stop, a missed one makes a duplicate.
export function isPostEmail(email, { slug, url, subject }) {
  if (!email || email.status === 'deleted') return false
  // Tagged as another post's: never this one's, whatever else matches.
  const tagged = email.metadata?.[METADATA_KEY]
  if (tagged) return tagged === slug
  return (Boolean(url) && email.canonical_url === url) ||
    (Boolean(subject) && email.subject === subject)
}

export class DuplicateError extends Error {}

// Decide what to do given every email that belongs to the post:
// nothing yet -> create; one draft -> update it; anything else -> stop.
export function planPush(matches, slug) {
  const describe = (emails) => emails.map((e) => `${e.id} (${e.status}, "${e.subject}")`).join(', ')
  const others = matches.filter((email) => email.status !== 'draft')
  if (others.length) {
    throw new DuplicateError(`"${slug}" already has an email that isn't a draft: ${describe(others)}. Not creating another.`)
  }
  if (matches.length > 1) {
    throw new DuplicateError(`"${slug}" has ${matches.length} drafts: ${describe(matches)}. Delete the extras in Buttondown, then push again.`)
  }
  return matches.length ? { action: 'update', id: matches[0].id } : { action: 'create' }
}

// The fields this script sets on an email.
export function emailFields({ subject, body, canonicalUrl, slug }, existingMetadata = {}) {
  const json = { subject, body, metadata: { ...existingMetadata, [METADATA_KEY]: slug } }
  if (canonicalUrl) json.canonical_url = canonicalUrl
  return json
}

// Whether the draft already says exactly this, so an update would be a no-op.
// Trailing whitespace is ignored in case Buttondown trims the body on save.
export function draftMatches(current, fields) {
  const trim = (value) => String(value ?? '').trimEnd()
  return trim(current.subject) === trim(fields.subject) &&
    trim(current.body) === trim(fields.body) &&
    (fields.canonical_url === undefined || current.canonical_url === fields.canonical_url) &&
    current.metadata?.[METADATA_KEY] === fields.metadata[METADATA_KEY]
}

/* The API client
 * ------------------------------------------------------------------------- */

export const API_BASE = 'https://api.buttondown.com/v1'
// Pinned so a future API change can't alter what these requests mean.
export const API_VERSION = '2026-11-10'

// The only requests this module can make. Anything else -- including any
// send, schedule or delete endpoint -- is refused before it leaves the process.
const ALLOWED = [
  ['GET', /^\/emails\/[\w-]+$/],
  ['GET', /^\/emails(\?.*)?$/],
  ['POST', /^\/emails$/],
  ['PATCH', /^\/emails\/[\w-]+$/],
  ['POST', /^\/images$/]
]
// The only fields an email request may carry.
const EMAIL_FIELDS = new Set(['subject', 'body', 'canonical_url', 'metadata', 'status'])

export class SendGuardError extends Error {}

// Throws unless a request is one of the few this script is allowed to make,
// carrying nothing that could make Buttondown send an email.
export function assertSafeRequest(method, endpoint, json) {
  if (!ALLOWED.some(([m, pattern]) => m === method && pattern.test(endpoint))) {
    throw new SendGuardError(`Refusing ${method} ${endpoint}: not an endpoint this script may call`)
  }
  if (endpoint === '/emails' && method === 'POST') {
    // Never rely on the API's default status: always say "draft" out loud.
    // This is load-bearing: Buttondown's OpenAPI spec gives EmailInput a
    // default status of "about_to_send", so a create without it would send.
    if (json?.status !== 'draft') {
      throw new SendGuardError(`Refusing to create an email with status "${json?.status}"; only "draft" is allowed`)
    }
  }
  if (method === 'PATCH' && json && 'status' in json) {
    throw new SendGuardError('Refusing to change an email\'s status')
  }
  if ((method === 'POST' || method === 'PATCH') && endpoint.startsWith('/emails')) {
    for (const key of Object.keys(json || {})) {
      if (!EMAIL_FIELDS.has(key)) throw new SendGuardError(`Refusing to set email field "${key}"`)
    }
  }
}

export function createClient({ apiKey, fetch: fetchFn = globalThis.fetch, base = API_BASE }) {
  if (!apiKey) throw new Error('BUTTONDOWN_API_KEY is not set')

  async function request(method, endpoint, { json, form } = {}) {
    assertSafeRequest(method, endpoint, json)
    const headers = { Authorization: `Token ${apiKey}`, 'X-API-Version': API_VERSION }
    let body
    if (json) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(json)
    } else if (form) {
      body = form
    }
    const response = await fetchFn(base + endpoint, { method, headers, body })
    const text = await response.text()
    let data
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (!response.ok) {
      const detail = typeof data === 'string' ? data : JSON.stringify(data)
      throw new Error(`Buttondown ${method} ${endpoint} failed (${response.status}): ${detail}`)
    }
    return data
  }

  const getEmail = (id) => request('GET', `/emails/${encodeURIComponent(id)}`)

  return {
    getEmail,

    // Every email in the newsletter (all statuses, bodies left out), page by
    // page. Any failure throws: guessing "none" would make a duplicate.
    async listEmails({ maxPages = 200 } = {}) {
      const emails = []
      for (let page = 1; page <= maxPages; page++) {
        const data = await request('GET', `/emails?excluded_fields=body&page=${page}`)
        if (!Array.isArray(data?.results)) {
          throw new Error(`Unexpected response listing emails: ${JSON.stringify(data).slice(0, 200)}`)
        }
        emails.push(...data.results)
        if (!data.next) return emails
      }
      throw new Error(`Gave up listing emails after ${maxPages} pages`)
    },

    // Every email that belongs to the post, in any status.
    async findPostEmails(post) {
      return (await this.listEmails()).filter((email) => isPostEmail(email, post))
    },

    // canonicalUrl marks the post on chromamine.com as the original, so
    // Buttondown's archive page points search engines there.
    async createDraft(post) {
      const email = await request('POST', '/emails', { json: { ...emailFields(post), status: 'draft' } })
      if (email?.status !== 'draft') {
        throw new SendGuardError(`Buttondown created email ${email?.id} with status "${email?.status}", not "draft". Check it in Buttondown NOW.`)
      }
      return email
    },

    // Only ever edits an email that Buttondown itself says is still a draft,
    // so a sent or scheduled email is never touched. Skips the request when
    // the draft already matches. Returns { email, changed }.
    async updateDraft(id, post) {
      const current = await getEmail(id)
      if (current?.status !== 'draft') {
        throw new SendGuardError(`Email ${id} has status "${current?.status}", not "draft"; leaving it alone`)
      }
      const json = emailFields(post, current.metadata ?? {})
      if (draftMatches(current, json)) return { email: current, changed: false }
      const email = await request('PATCH', `/emails/${encodeURIComponent(id)}`, { json })
      return { email, changed: true }
    },

    async uploadImage({ buffer, filename, type }) {
      const form = new FormData()
      form.append('image', new Blob([buffer], { type }), filename)
      const data = await request('POST', '/images', { form })
      const url = data?.image ?? data?.url
      if (!url) throw new Error(`Image upload for ${filename} returned no URL: ${JSON.stringify(data)}`)
      return url
    }
  }
}
