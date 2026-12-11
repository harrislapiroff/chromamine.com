import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'path'
import os from 'os'
import fs from 'fs'
import sharp from 'sharp'

import {
  DuplicateError,
  METADATA_KEY,
  MARKDOWN_MODE,
  SRC_DIR,
  SendGuardError,
  assertSafeRequest,
  collectLocalImages,
  convertExtensions,
  createClient,
  draftMatches,
  emailFields,
  finalizeBody,
  isPostEmail,
  planPush,
  extractInlineSvgs,
  postUrl,
  prepareImage,
  renderDanceCard,
  renderLiquid,
  rewriteUrls,
  subjectFromTitle
} from '../scripts/lib/buttondown.js'

const POST_DIR = path.join(SRC_DIR, 'posts')
const URL = 'https://chromamine.com/2025/12/my-post/'
const render = (content, data = {}) =>
  renderLiquid(content, data, { slug: 'my-post', postUrl: URL })

/* The send guard ------------------------------------------------------------ */

// A fetch that records every request and answers with canned responses.
function fakeFetch(responses = {}) {
  const calls = []
  const fn = async (url, init) => {
    const endpoint = url.replace('https://api.buttondown.com/v1', '')
    calls.push({ method: init.method, endpoint, json: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null, headers: init.headers })
    const canned = responses[`${init.method} ${endpoint.split('?')[0]}`] ?? {}
    const body = typeof canned === 'function' ? canned(endpoint, init) : canned
    return new Response(JSON.stringify(body), { status: 200 })
  }
  fn.calls = calls
  return fn
}

test('only draft-related endpoints may be called', () => {
  assert.doesNotThrow(() => assertSafeRequest('POST', '/emails', { subject: 's', body: 'b', status: 'draft' }))
  assert.doesNotThrow(() => assertSafeRequest('PATCH', '/emails/em_123', { subject: 's', body: 'b', canonical_url: URL }))
  assert.doesNotThrow(() => assertSafeRequest('GET', '/emails/em_123'))
  assert.doesNotThrow(() => assertSafeRequest('POST', '/images'))
  for (const [method, endpoint] of [
    ['POST', '/emails/em_123/send-draft'],
    ['POST', '/emails/em_123/send'],
    ['DELETE', '/emails/em_123'],
    ['PUT', '/emails/em_123'],
    ['POST', '/subscribers'],
    ['PATCH', '/emails/em_123/../../x']
  ]) {
    assert.throws(() => assertSafeRequest(method, endpoint, {}), SendGuardError, `${method} ${endpoint}`)
  }
})

test('creating an email requires an explicit draft status', () => {
  for (const status of [undefined, 'about_to_send', 'scheduled', 'sent', 'Draft']) {
    assert.throws(() => assertSafeRequest('POST', '/emails', { subject: 's', body: 'b', status }), SendGuardError)
  }
})

test('an update may not touch status or any field outside subject and body', () => {
  assert.throws(() => assertSafeRequest('PATCH', '/emails/em_1', { status: 'draft' }), SendGuardError)
  assert.throws(() => assertSafeRequest('PATCH', '/emails/em_1', { status: 'about_to_send' }), SendGuardError)
  assert.throws(() => assertSafeRequest('PATCH', '/emails/em_1', { publish_date: '2026-01-01' }), SendGuardError)
  assert.throws(() => assertSafeRequest('POST', '/emails', { status: 'draft', email_type: 'public' }), SendGuardError)
})

test('createDraft posts status "draft", with auth and a pinned API version', async () => {
  const fetch = fakeFetch({ 'POST /emails': { id: 'em_1', status: 'draft' } })
  const client = createClient({ apiKey: 'k', fetch })
  await client.createDraft({ subject: 'S', body: 'B', canonicalUrl: URL, slug: 'my-post' })
  assert.equal(fetch.calls.length, 1)
  assert.deepEqual(fetch.calls[0].json, {
    subject: 'S', body: 'B', status: 'draft', canonical_url: URL, metadata: { [METADATA_KEY]: 'my-post' }
  })
  assert.equal(fetch.calls[0].headers.Authorization, 'Token k')
  assert.match(fetch.calls[0].headers['X-API-Version'], /^\d{4}-\d{2}-\d{2}$/)
})

test('createDraft raises the alarm if Buttondown reports anything but a draft', async () => {
  const fetch = fakeFetch({ 'POST /emails': { id: 'em_1', status: 'about_to_send' } })
  const client = createClient({ apiKey: 'k', fetch })
  await assert.rejects(client.createDraft({ subject: 'S', body: 'B' }), SendGuardError)
})

const POST = { subject: 'S', body: 'B', canonicalUrl: URL, slug: 'my-post' }

test('updateDraft edits a draft without sending a status, keeping other metadata', async () => {
  const fetch = fakeFetch({
    'GET /emails/em_1': { id: 'em_1', status: 'draft', subject: 'Old', body: 'Old', metadata: { other: 1 } },
    'PATCH /emails/em_1': { id: 'em_1', status: 'draft' }
  })
  const { changed } = await createClient({ apiKey: 'k', fetch }).updateDraft('em_1', POST)
  assert.equal(changed, true)
  assert.deepEqual(fetch.calls.map((c) => c.method), ['GET', 'PATCH'])
  assert.deepEqual(fetch.calls[1].json, {
    subject: 'S', body: 'B', canonical_url: URL, metadata: { other: 1, [METADATA_KEY]: 'my-post' }
  })
})

test('updateDraft makes no request when the draft already matches', async () => {
  const fetch = fakeFetch({
    'GET /emails/em_1': { id: 'em_1', status: 'draft', subject: 'S', body: 'B\n', canonical_url: URL, metadata: { [METADATA_KEY]: 'my-post' } }
  })
  const { changed } = await createClient({ apiKey: 'k', fetch }).updateDraft('em_1', POST)
  assert.equal(changed, false)
  assert.deepEqual(fetch.calls.map((c) => c.method), ['GET'])
})

test('updateDraft leaves a sent or scheduled email alone', async () => {
  for (const status of ['sent', 'scheduled', 'about_to_send', 'in_flight']) {
    const fetch = fakeFetch({ 'GET /emails/em_1': { id: 'em_1', status } })
    const client = createClient({ apiKey: 'k', fetch })
    await assert.rejects(client.updateDraft('em_1', POST), SendGuardError)
    assert.deepEqual(fetch.calls.map((c) => c.method), ['GET'], status)
  }
})

/* One email per post ------------------------------------------------------- */

const ID = { slug: 'my-post', url: URL, subject: 'My Post' }

test('an email belongs to a post by metadata, canonical URL or exact subject', () => {
  assert.ok(isPostEmail({ status: 'draft', subject: 'Renamed', metadata: { [METADATA_KEY]: 'my-post' } }, ID))
  assert.ok(isPostEmail({ status: 'sent', subject: 'Renamed', canonical_url: URL }, ID))
  assert.ok(isPostEmail({ status: 'sent', subject: 'My Post' }, ID))
  assert.ok(!isPostEmail({ status: 'draft', subject: 'My Post 2', metadata: { [METADATA_KEY]: 'other' } }, ID))
  assert.ok(!isPostEmail({ status: 'deleted', subject: 'My Post' }, ID))
})

test('planPush creates when there is nothing, updates a single draft', () => {
  assert.deepEqual(planPush([], 'my-post'), { action: 'create' })
  assert.deepEqual(planPush([{ id: 'em_1', status: 'draft' }], 'my-post'), { action: 'update', id: 'em_1' })
})

test('planPush refuses when the post was already sent, scheduled or has several drafts', () => {
  for (const status of ['sent', 'scheduled', 'about_to_send', 'in_flight', 'imported', 'paused']) {
    assert.throws(() => planPush([{ id: 'em_1', status }], 'my-post'), DuplicateError, status)
    assert.throws(() => planPush([{ id: 'em_1', status: 'draft' }, { id: 'em_2', status }], 'my-post'), DuplicateError, status)
  }
  assert.throws(
    () => planPush([{ id: 'em_1', status: 'draft' }, { id: 'em_2', status: 'draft' }], 'my-post'),
    /em_1.*em_2/
  )
})

test('draftMatches notices any change to what this script sets', () => {
  const fields = emailFields(POST)
  const current = { subject: 'S', body: 'B', canonical_url: URL, metadata: { [METADATA_KEY]: 'my-post' } }
  assert.ok(draftMatches(current, fields))
  assert.ok(!draftMatches({ ...current, body: 'B2' }, fields))
  assert.ok(!draftMatches({ ...current, subject: 'S2' }, fields))
  assert.ok(!draftMatches({ ...current, canonical_url: '' }, fields))
  assert.ok(!draftMatches({ ...current, metadata: {} }, fields))
})

test('findPostEmails reads every page and leaves bodies out', async () => {
  const pages = {
    1: { results: [{ id: 'em_a', status: 'sent', subject: 'Other' }], next: 'p2' },
    2: { results: [{ id: 'em_b', status: 'draft', subject: 'x', metadata: { [METADATA_KEY]: 'my-post' } }], next: null }
  }
  const fetch = fakeFetch({ 'GET /emails': (endpoint) => pages[new URLSearchParams(endpoint.split('?')[1]).get('page')] })
  const found = await createClient({ apiKey: 'k', fetch }).findPostEmails(ID)
  assert.deepEqual(found.map((e) => e.id), ['em_b'])
  assert.equal(fetch.calls.length, 2)
  assert.ok(fetch.calls.every((c) => c.endpoint.includes('excluded_fields=body')))
})

test('a failed or malformed listing throws instead of reporting no emails', async () => {
  const bad = createClient({ apiKey: 'k', fetch: fakeFetch({ 'GET /emails': { detail: 'nope' } }) })
  await assert.rejects(bad.findPostEmails(ID), /Unexpected response/)
  const failing = createClient({ apiKey: 'k', fetch: async () => new Response('err', { status: 500 }) })
  await assert.rejects(failing.findPostEmails(ID), /500/)
})

test('a missing API key fails before any request', () => {
  assert.throws(() => createClient({ apiKey: '' }), /BUTTONDOWN_API_KEY/)
})

/* Shortcodes ---------------------------------------------------------------- */

test('{% image %} becomes a markdown image with an italic caption', async () => {
  const out = await render('{% image images.a %}', {
    images: { a: { src: 'a.jpg', alt: 'An [odd] alt', caption: 'Has *emphasis*' } }
  })
  assert.equal(out.trim(), '![An \\[odd\\] alt](/media/my-post/a.jpg)\n\n_Has *emphasis*_')
})

test('{% image %} works inside a Liquid for loop', async () => {
  const out = await render('{% for i in images %}{% image i %}{% endfor %}', {
    images: [{ src: '1.jpg', alt: 'one' }, { src: '2.jpg', alt: 'two' }]
  })
  assert.match(out, /!\[one\]\(\/media\/my-post\/1\.jpg\)\s+!\[two\]\(\/media\/my-post\/2\.jpg\)/)
})

test('{% image %} with a missing frontmatter key fails loudly', async () => {
  await assert.rejects(render('{% image images.nope %}', { images: {} }), /no image/)
})

test('{% imagegrid %} stacks its images as separate paragraphs', async () => {
  const out = await render('{% imagegrid %}\n![a](/x/a.jpg)\n  ![b](/x/b.jpg)\n{% endimagegrid %}')
  assert.equal(out.trim(), '![a](/x/a.jpg)\n\n![b](/x/b.jpg)')
})

test('{% button %} and {% stl %} become links', async () => {
  assert.equal((await render('{% button "Get it ↗" "https://x.test" %}')).trim(), '**[Get it ↗](https://x.test)**')
  assert.match(await render('{% stl \'/media/my-post/m.stl\' %}'), new RegExp(`\\(${URL}\\)`))
})

test('{% renderTemplate %} is dropped with a warning', async () => {
  const warnings = []
  const out = await renderLiquid('a\n{% renderTemplate "webc" %}<x-form></x-form>{% endrenderTemplate %}\nb', {}, {
    slug: 'my-post', postUrl: URL, warn: (msg) => warnings.push(msg)
  })
  assert.doesNotMatch(out, /x-form/)
  assert.equal(warnings.length, 1)
})

test('an unknown tag is an error, not silently passed through', async () => {
  await assert.rejects(render('{% mystery %}'))
})

test('{% dancecard %} renders the dance as a blockquote', () => {
  const out = renderDanceCard([{
    title: 'Dance', author: 'Someone', formation: 'Improper',
    choreo: { a1: ['One', 'Two'], b1: ['Three'] },
    notes: { general: 'A note.' }
  }], 'Dance')
  assert.equal(out.trim(), [
    '> **Dance**  ',
    '> Someone · Improper',
    '>',
    '> **A1** One  ',
    '> &emsp; Two  ',
    '> **B1** Three',
    '>',
    '> A note.'
  ].join('\n'))
})

/* Markdown extensions -------------------------------------------------------- */

test('::: containers become labelled blockquotes', () => {
  const md = 'Before\n\n:::update\n**Date:** first\n\nsecond\n:::\n\nAfter'
  assert.equal(convertExtensions(md), 'Before\n\n> **Update:** **Date:** first\n>\n> second\n\nAfter')
  assert.equal(convertExtensions('::: note\nhi\n:::'), '> **Note:** hi')
})

test('fence options are reduced to the language, with the title as a caption', () => {
  const md = '```js title="eleventy.config.js" scroll=10\nconst a = 1\n```'
  assert.equal(convertExtensions(md), '`eleventy.config.js`\n\n```js\nconst a = 1\n```')
})

test('headings are shifted down one level, but not inside code', () => {
  const md = '# Section\n\n```sh\n# a comment\n```\n\n##### Deep\n\n###### Deepest\n\n#hashtag'
  assert.equal(convertExtensions(md), '## Section\n\n```sh\n# a comment\n```\n\n###### Deep\n\n###### Deepest\n\n#hashtag')
})

test('::: and abbreviation lines inside code are left alone', () => {
  const md = '```md\n:::note\n*[HTML]: x\n:::\n```\n*[CAD]: computer-aided design'
  assert.equal(convertExtensions(md), '```md\n:::note\n*[HTML]: x\n:::\n```')
})

/* Links and images ----------------------------------------------------------- */

test('site-relative links become absolute; external ones and code are untouched', () => {
  const md = [
    '[a](/2024/03/post/) [b](https://x.test) [c](#notes) [d](mailto:me@x.test)',
    '[ref]: /2024/03/other/',
    '[^1]: Still in progress.',
    '<a href="/tags/x/">x</a>',
    '`[e](/not/a/link)`'
  ].join('\n')
  assert.equal(rewriteUrls(md, { postDir: POST_DIR, postUrl: URL }), [
    '[a](https://chromamine.com/2024/03/post/) [b](https://x.test) [c](https://chromamine.com/2025/12/my-post/#notes) [d](mailto:me@x.test)',
    '[ref]: https://chromamine.com/2024/03/other/',
    '[^1]: Still in progress.',
    '<a href="https://chromamine.com/tags/x/">x</a>',
    '`[e](/not/a/link)`'
  ].join('\n'))
})

test('local images, absolute or relative, are collected and swapped for uploads', () => {
  const md = '![a](/media/p/a.jpg)\n\n[full size](../media/p/b.PNG)\n\n![c](https://x.test/c.jpg)\n\n```\n![d](/media/p/d.jpg)\n```'
  const a = path.join(SRC_DIR, 'media/p/a.jpg')
  const b = path.join(SRC_DIR, 'media/p/b.PNG')
  assert.deepEqual(collectLocalImages(md, POST_DIR), [a, b])
  const imageUrls = new Map([[a, 'https://cdn.test/a.jpg'], [b, 'https://cdn.test/b.png']])
  const out = rewriteUrls(md, { postDir: POST_DIR, postUrl: URL, imageUrls })
  assert.match(out, /!\[a\]\(https:\/\/cdn\.test\/a\.jpg\)/)
  assert.match(out, /\[full size\]\(https:\/\/cdn\.test\/b\.png\)/)
  assert.match(out, /!\[d\]\(\/media\/p\/d\.jpg\)/)
})

test('paths outside src/ are never treated as local files', () => {
  assert.deepEqual(collectLocalImages('![x](../../../../etc/x.png)', POST_DIR), [])
})

test('the body is pinned to markdown mode and has no frontmatter', () => {
  const body = finalizeBody({ markdown: 'Hello', postDir: POST_DIR, url: URL, imageUrls: new Map() })
  assert.ok(body.startsWith(MARKDOWN_MODE))
  assert.doesNotMatch(body, /^---/)
})

/* Metadata ------------------------------------------------------------------- */

test('postUrl matches the site permalink, in UTC', () => {
  assert.equal(postUrl('x', new Date('2025-12-01T00:00:00Z')), 'https://chromamine.com/2025/12/x/')
  assert.equal(postUrl('x', '2024-03-05'), 'https://chromamine.com/2024/03/x/')
})

test('the subject drops markdown and curls quotes', () => {
  assert.equal(subjectFromTitle('The *Big* "Walk"'), 'The Big “Walk”')
})

/* Review fixes --------------------------------------------------------------- */

test('URLs with spaces stay whole links and still resolve to local files', async () => {
  const out = await render('{% button "Get" "/media/my-post/Clean Copy.shortcut" %}')
  assert.equal(out.trim(), '**[Get](/media/my-post/Clean%20Copy.shortcut)**')
  assert.equal(
    rewriteUrls('[a](<../media/p/two words.pdf>)', { postDir: POST_DIR, postUrl: URL }),
    '[a](<https://chromamine.com/2025/12/media/p/two%20words.pdf>)'
  )
})

test('an email tagged as another post\'s never matches, even by subject', () => {
  const other = { status: 'draft', subject: 'My Post', canonical_url: URL, metadata: { [METADATA_KEY]: 'other-post' } }
  assert.ok(!isPostEmail(other, ID))
})

test('a stray backtick masks no more than its own paragraph', () => {
  const md = 'Press the ` key.\n\n![photo](/media/p/a.jpg)\n\nUse `x`'
  assert.deepEqual(collectLocalImages(md, POST_DIR), [path.join(SRC_DIR, 'media/p/a.jpg')])
})

test('a malformed percent escape is not a crash', () => {
  assert.equal(rewriteUrls('[sale](/deals/50%off/)', { postDir: POST_DIR, postUrl: URL }), '[sale](https://chromamine.com/deals/50%off/)')
})

test('a container label goes on its own line before a block', () => {
  assert.equal(convertExtensions(':::update\n## Later\ntext\n:::'), '> **Update:**\n>\n> ### Later\n> text')
  assert.equal(convertExtensions(':::note\n- item\n:::'), '> **Note:**\n>\n> - item')
})

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bd-test-'))

test('inline SVGs styled with CSS variables still draw', async () => {
  const dir = tmp()
  const md = extractInlineSvgs('<svg viewBox="0 0 10 10"><path d="M0 0L10 10" style="fill:none; stroke: var(--color-base); stroke-width: 2"/></svg>', dir)
  const file = path.join(dir, fs.readdirSync(dir)[0])
  assert.match(md, /^!\[\]\(file:/)
  assert.doesNotMatch(fs.readFileSync(file, 'utf-8'), /var\(/)
  assert.equal((await prepareImage(file)).blank, false)
})

test('an SVG that renders as nothing is flagged blank', async () => {
  const dir = tmp()
  extractInlineSvgs('<svg viewBox="0 0 10 10"><path d="M0 0L10 10" style="stroke: white"/></svg>', dir)
  assert.equal((await prepareImage(path.join(dir, fs.readdirSync(dir)[0]))).blank, true)
})

test('transparent WebP stays PNG rather than going black as JPEG', async () => {
  const file = path.join(tmp(), 'logo.webp')
  await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).webp().toFile(file)
  assert.equal((await prepareImage(file)).type, 'image/png')
})
