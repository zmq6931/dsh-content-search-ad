/**
 * Host half of the content-search bundle.
 *
 * Why this exists: this build ships the session-content index with
 * `openAt: never`, and even when enabled its FTS5 `unicode61` tokenizer cannot
 * match a substring inside a run of CJK text (`插件` never matches
 * `需要一个插件`). So the browser half cannot use `session.search` for Chinese
 * conversations at all.
 *
 * Instead this module serves one loopback route that scans the semantic text of
 * every session with a literal, case-insensitive, whitespace-flexible substring
 * match through `ctx.sessionQuery`, which is provider-independent and therefore
 * works with the index switched off. Extracted documents are cached per session
 * so the second query is a pure in-memory scan.
 */

/** Route prefix owned by this plugin. */
const PREFIX = '/content-search'
/** Sessions scanned per query, newest first. */
const MAX_SESSIONS = 240
/** Sessions returned with matches. */
const MAX_RESULT_SESSIONS = 200
/** Match excerpts returned per session. */
const MAX_HITS_PER_SESSION = 120
/** Match rows returned by one query, across all sessions. */
const MAX_TOTAL_HITS = 1200
/** Concurrency for reads. */
const CONCURRENCY = 8
/** Wall-clock budget for one query. */
const TIME_BUDGET_MS = 20000
/** Reuse window for a session whose log is still attached to a live Agent. */
const LIVE_TTL_MS = 180000
/** Reuse window for the conversation the user is looking at. */
const FOCUS_TTL_MS = 4000
/** Reuse window for a session that is only persisted. */
const QUIET_TTL_MS = 600000
/** Upper bound on cached document text. */
const CACHE_MAX_BYTES = 64 * 1024 * 1024
/** Longest excerpt, in characters. */
const SNIPPET_CHARS = 180
/** Longest accepted query, in characters. */
const QUERY_MAX_CHARS = 200

/**
 * Conversation text worth matching: what the two sides actually said.
 * Tool calls, tool results, command output and context injections are skipped,
 * so a hit is chat, not a file path.
 */
const CHAT_EVENT_TYPES = new Set(['user/message', 'assistant/message'])

/** Fenced code blocks and inline fences: code, not conversation prose. */
const CODE_FENCE = /```[\s\S]*?```|~~~[\s\S]*?~~~/gu
/**
 * Markdown's other code form: a run of at least two lines indented by four
 * spaces or a tab. One indented line can be a nested list item, so a run is
 * required before it is treated as code.
 */
const INDENTED_CODE = /(?:^|\n)(?:(?: {4}|\t)[^\n]*(?:\n|$)){2,}/gu
/** Drive paths, UNC paths, POSIX home paths, and resource addresses. */
const FILE_PATH = /(?:[A-Za-z]:[\\/][^\s，。；、）)】」'"`]*)|(?:\\\\[^\s]+)|(?:\/(?:usr|home|opt|tmp|var|etc|root|mnt)\/[^\s]*)|(?:dsh-resource:\/\/\S+)/gu

/** Longest query, in code points, still worth a fuzzy pass. */
const FUZZY_MAX_CHARS = 12
/** Shortest query, in code points, still worth a fuzzy pass. */
const FUZZY_MIN_CHARS = 4

const VERSION = '0.27.0'

//#region http helpers
function writeJson(res, status, value) {
  let body
  try {
    body = JSON.stringify(value)
  } catch {
    body = '{"ok":false,"error":{"code":"internal","message":"internal error"}}'
    status = 500
  }
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function fail(res, status, code, message) {
  writeJson(res, status, { ok: false, error: { code, message } })
}

function parseAuthority(authority) {
  if (typeof authority !== 'string' || authority === '' || /[\s\\/@?#]/u.test(authority)) return undefined
  try {
    return new URL('http://' + authority)
  } catch {
    return undefined
  }
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
}

/**
 * Conversation text is private: the route answers only the local page.
 * @returns whether the request may run.
 */
function isTrustedRequest(req) {
  const rawHost = req.headers.host
  if (typeof rawHost !== 'string') return false
  const hostUrl = parseAuthority(rawHost)
  if (hostUrl === undefined || !isLoopbackHostname(hostUrl.hostname)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}
//#endregion

//#region document cache
/** sessionId -> { docs, bytes, at } */
const cache = new Map()
let cacheBytes = 0

function estimateBytes(entries) {
  let total = 0
  for (const entry of entries) {
    if (typeof entry.text === 'string') total += entry.text.length * 2 + 64
  }
  return total
}

function evict() {
  while (cacheBytes > CACHE_MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next()
    if (oldest.done === true) return
    const entry = cache.get(oldest.value)
    cache.delete(oldest.value)
    if (entry !== undefined) cacheBytes -= entry.bytes
  }
}

/**
 * Extracted semantic documents for one session.
 *
 * A live session is re-read on every query because its log is still growing; a
 * quiet session is reused for `CACHE_TTL_MS`.
 */
async function documentsFor(query, record, now, stats, focusId) {
  const id = record.header === undefined ? undefined : record.header.id
  if (typeof id !== 'string' || id.length === 0) return []
  const entry = cache.get(id)
  if (entry !== undefined) {
    const ttl = id === focusId ? FOCUS_TTL_MS : record.live === true ? LIVE_TTL_MS : QUIET_TTL_MS
    if (now - entry.at < ttl) {
      entry.at = now
      if (stats !== undefined) stats.reused += 1
      return entry.docs
    }
  }
  const entries = await chatEntries(query, id)
  if (stats !== undefined) stats.reread += 1
  if (entry !== undefined) {
    cache.delete(id)
    cacheBytes -= entry.bytes
  }
  const bytes = estimateBytes(entries)
  cache.set(id, { docs: entries, bytes, at: now })
  cacheBytes += bytes
  evict()
  return entries
}

/**
 * Chat prose of one session: only the `text` content blocks of user and
 * assistant messages.
 *
 * This is the fix for code showing up in results: an assistant message also
 * carries `tool-call` blocks, whose payload is file contents, patches and JSON
 * arguments — machine data, not something anyone said. Reading the surface
 * ourselves lets those blocks be dropped by type instead of guessing from the
 * flattened text.
 * @returns `{ seq, type, time, text, lower }` per message that holds prose.
 */
async function chatEntries(query, id) {
  if (typeof query.readSurface !== 'function') {
    // Older build: fall back to the flattened semantic text.
    const docs = await query.filterEvents(id, [])
    const fallback = []
    for (const doc of docs) {
      if (!CHAT_EVENT_TYPES.has(doc.type)) continue
      const text = proseOf(doc.text)
      if (text.length === 0) continue
      fallback.push({
        seq: doc.seq,
        type: doc.type,
        time: typeof doc.time === 'number' ? doc.time : 0,
        text,
        lower: text.toLowerCase(),
      })
    }
    return fallback
  }

  const surface = await query.readSurface(id)
  const events = surface !== null && surface !== undefined && Array.isArray(surface.events) ? surface.events : []
  const entries = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (!CHAT_EVENT_TYPES.has(event.type)) continue
    const data = event.data === null || event.data === undefined ? {} : event.data
    const content = event.type === 'user/message'
      ? data.content
      : data.message === undefined || data.message === null ? undefined : data.message.content
    if (!Array.isArray(content)) continue
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      // `reasoning` and `tool-call` blocks stay out: the first is not shown as
      // chat, the second is code and JSON arguments.
      if (block.type !== 'text') continue
      if (typeof block.text !== 'string' || block.text.length === 0) continue
      parts.push(block.text)
    }
    const text = proseOf(parts.join('\n'))
    if (text.length === 0) continue
    entries.push({
      seq: event.seq,
      type: event.type,
      time: typeof event.time === 'number' ? event.time : 0,
      text,
      lower: text.toLowerCase(),
    })
  }
  return entries
}
//#endregion

//#region matching
/**
 * Markdown markers are layout, not text: the renderer turns `**bold**` into an
 * element and `[label](url)` into its label, so a window that still contains
 * them can never be found in the rendered transcript.
 */
function plainOf(text) {
  return text
    // Images disappear; links keep their label.
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    // Only paired emphasis markers are layout. A lone `*`, `_` or `#` is part
    // of the text: `E_FAIL`, `C#`, `*.py` must stay searchable.
    .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
    .replace(/\*([^*\n]+)\*/gu, '$1')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$)/gu, '$1$2')
    .replace(/`+/gu, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gmu, '')
    .replace(/\|/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Prose of one chat message: code fences, indented code and file paths removed,
 * markdown markers dropped, whitespace collapsed. A hit should be a sentence
 * someone wrote, and its anchor must exist verbatim in the rendered transcript.
 */
function proseOf(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const stripped = text
    .replace(CODE_FENCE, ' ')
    .replace(INDENTED_CODE, ' ')
    .replace(FILE_PATH, ' ')
  return plainOf(stripped)
}

/** Prepared needle: lowercased parts that must appear in order. */
/**
 * Parse a query into required and forbidden terms.
 *
 * `"two words"` is one required phrase, `-word` is forbidden, and bare words
 * are required terms that may appear in any order. The longest required term
 * drives occurrence counting and the excerpt.
 * @returns parsed query, or `undefined` when nothing required remains.
 */
function parseQuery(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim()
  if (text.length === 0) return undefined
  const must = []
  const mustNot = []
  const pattern = /(-?)"([^"]*)"|(-?)(\S+)/gu
  let match = pattern.exec(text)
  while (match !== null) {
    const negative = (match[1] !== undefined ? match[1] : match[3]) === '-'
    const raw = match[2] !== undefined ? match[2] : match[4]
    const value = String(raw === undefined ? '' : raw).trim().toLowerCase()
    if (value.length > 0) {
      if (negative) mustNot.push(value)
      else if (!must.includes(value)) must.push(value)
    }
    match = pattern.exec(text)
  }
  if (must.length === 0) return undefined
  const counter = must.reduce((longest, term) => (term.length > longest.length ? term : longest), must[0])
  return { must, mustNot, counter }
}

/**
 * Every occurrence of one term in an already lowercased haystack.
 * A term containing spaces matches with any whitespace between the words.
 * @returns spans in ascending order, capped so one message cannot flood.
 */
function spansOf(haystack, term, cap) {
  const spans = []
  if (term.indexOf(' ') < 0) {
    let from = 0
    for (;;) {
      const at = haystack.indexOf(term, from)
      if (at < 0) break
      spans.push({ index: at, length: term.length })
      from = at + term.length
      if (spans.length >= cap) break
    }
    return spans
  }
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/ +/gu, '\\s+')
  let pattern
  try {
    pattern = new RegExp(escaped, 'gu')
  } catch {
    return spans
  }
  let match = pattern.exec(haystack)
  while (match !== null) {
    if (match[0].length === 0) break
    spans.push({ index: match.index, length: match[0].length })
    if (spans.length >= cap) break
    match = pattern.exec(haystack)
  }
  return spans
}

/** Plain-text excerpt around one match, collapsed to a single line. */
function snippetAround(text, span) {
  const start = Math.max(0, span.index - 50)
  const end = Math.min(text.length, span.index + span.length + 90)
  let excerpt = text.slice(start, end).replace(/\s+/gu, ' ').trim()
  if (start > 0) excerpt = '…' + excerpt
  if (end < text.length) excerpt = excerpt + '…'
  return excerpt.slice(0, SNIPPET_CHARS)
}

/**
 * Whitespace-collapsed window around one match, sent so the browser can find
 * this exact occurrence instead of trusting an ordinal that tool cards in the
 * transcript would shift.
 */
function anchorAround(text, span) {
  const start = Math.max(0, span.index - 24)
  const end = Math.min(text.length, span.index + span.length + 24)
  return text.slice(start, end).replace(/\s+/gu, ' ').trim()
}

/**
 * One-deletion and one-transposition spellings of a query, so a typo still
 * finds the real sentence (`noiton` → `notion`, `rveit` → `revit`).
 * @returns lowercased variants, deduplicated, never including the query.
 */
function typoVariants(part) {
  const out = new Set()
  // Dropping a character from a short query leaves a fragment that matches
  // unrelated words (`revti` → `revi` → `review`), so deletions need length.
  if (part.length >= 7) {
    for (let index = 0; index < part.length; index += 1) {
      out.add(part.slice(0, index) + part.slice(index + 1))
    }
  }
  for (let index = 0; index < part.length - 1; index += 1) {
    out.add(part.slice(0, index) + part[index + 1] + part[index] + part.slice(index + 2))
  }
  out.delete(part)
  out.delete('')
  return Array.from(out)
}

/**
 * Every match in one session, one entry per occurrence.
 *
 * The client aligns its detail navigation with these entries by ordinal, so a
 * message containing the query twice contributes two hits.
 * @returns per-session match group, or `undefined` when nothing matched.
 */
function matchSession(sessionId, entries, parsed, variants, allowLoose) {
  const counter = parsed.counter
  const loose = allowLoose && counter.indexOf(' ') < 0
    && counter.length >= FUZZY_MIN_CHARS && counter.length <= FUZZY_MAX_CHARS
  const must = parsed.must
  const mustNot = parsed.mustNot
  let count = 0
  let literalCount = 0
  const hits = []
  for (const entry of entries) {
    const lower = entry.lower
    if (typeof lower !== 'string' || lower.length === 0) continue
    // Every required term must appear, any forbidden term drops the message.
    if (!must.every((term) => lower.indexOf(term) >= 0)) continue
    if (mustNot.length > 0 && mustNot.some((term) => lower.indexOf(term) >= 0)) continue
    let spans = spansOf(lower, counter, MAX_HITS_PER_SESSION).map((span) => ({ ...span, literal: true }))
    if (spans.length === 0 && loose) {
      const span = findVariant(lower, variants)
      if (span !== undefined) spans = [{ index: span.index, length: span.length, literal: false }]
    }
    for (const span of spans) {
      count += 1
      if (span.literal) literalCount += 1
      if (hits.length < MAX_HITS_PER_SESSION) {
        hits.push({
          seq: entry.seq,
          type: entry.type,
          time: entry.time,
          literal: span.literal,
          snippet: snippetAround(entry.text, span),
          anchor: anchorAround(entry.text, span),
        })
      }
    }
  }
  if (count === 0) return undefined
  return { sessionId, count, literalCount, hits }
}

/**
 * Find the first occurrence of any typo spelling.
 * @returns the span of the shortest variant that matched.
 */
function findVariant(lower, variants) {
  let best
  for (const variant of variants) {
    const index = lower.indexOf(variant)
    if (index < 0) continue
    if (best === undefined || variant.length < best.length) best = { index, length: variant.length }
  }
  return best
}
//#endregion

//#region query
/**
 * Scan the whole visible corpus for one literal needle.
 * @returns sessions with matches, newest first.
 */
async function scanCorpus(ctx, parsed, focusId, scope) {
  const allowLoose = parsed.counter.indexOf(' ') < 0
  const variants = allowLoose ? typoVariants(parsed.counter) : []
  const started = Date.now()
  const deadline = started + TIME_BUDGET_MS
  const query = ctx.sessionQuery
  const records = await query.listSessions()
  // Scope narrows the corpus before any work: one conversation, one workspace
  // (the focus conversation's directory), or everything.
  const focusRecord = typeof focusId === 'string' && focusId.length > 0
    ? records.find((record) => record.header !== undefined && record.header.id === focusId)
    : undefined
  const focusCwd = focusRecord === undefined || focusRecord.header === undefined ? undefined : focusRecord.header.cwd
  const scoped = records.filter((record) => {
    if (scope === 'conversation') return record.header !== undefined && record.header.id === focusId
    if (scope === 'workspace') return focusCwd !== undefined && record.header !== undefined && record.header.cwd === focusCwd
    return true
  })
  const limited = scoped.slice(0, MAX_SESSIONS)
  // The conversation on screen is what the user meant by "search"; scan it
  // first so a long corpus or a tight budget never drops it.
  if (typeof focusId === 'string' && focusId.length > 0) {
    const at = limited.findIndex((record) => record.header !== undefined && record.header.id === focusId)
    if (at > 0) limited.unshift(limited.splice(at, 1)[0])
    else if (at < 0 && focusRecord !== undefined) limited.unshift(focusRecord)
  }
  const state = {
    truncated: records.length > limited.length,
    failed: 0,
    searched: 0,
    reused: 0,
    reread: 0,
    readMs: 0,
    scanMs: 0,
  }
  const found = []
  let cursor = 0

  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= limited.length) return
      if (Date.now() > deadline) {
        state.truncated = true
        return
      }
      const record = limited[index]
      try {
        const readStarted = performance.now()
        const docs = await documentsFor(query, record, Date.now(), state, focusId)
        state.readMs += performance.now() - readStarted
        state.searched += 1
        const scanStarted = performance.now()
        const match = matchSession(record.header.id, docs, parsed, variants, allowLoose)
        state.scanMs += performance.now() - scanStarted
        if (match !== undefined) found.push(match)
      } catch {
        state.failed += 1
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, limited.length || 1) }, worker))

  found.sort((left, right) => {
    const leftTime = left.hits[0] === undefined ? 0 : (left.hits[0].time ?? 0)
    const rightTime = right.hits[0] === undefined ? 0 : (right.hits[0].time ?? 0)
    return rightTime - leftTime
  })

  // The on-screen conversation leads the list even when it is not the newest.
  if (typeof focusId === 'string' && focusId.length > 0) {
    const at = found.findIndex((entry) => entry.sessionId === focusId)
    if (at > 0) found.unshift(found.splice(at, 1)[0])
  }

  const sessions = found.slice(0, MAX_RESULT_SESSIONS)
  if (found.length > sessions.length) state.truncated = true

  // Rows are per match now, so the payload needs a global budget.
  let budget = MAX_TOTAL_HITS
  let totalHits = 0
  const bounded = []
  for (const entry of sessions) {
    totalHits += entry.count
    if (budget <= 0) {
      state.truncated = true
      continue
    }
    if (entry.hits.length > budget) {
      entry.hits = entry.hits.slice(0, budget)
      state.truncated = true
    }
    budget -= entry.hits.length
    bounded.push(entry)
  }

  return {
    sessions: bounded,
    hits: bounded.reduce((sum, entry) => sum + entry.hits.length, 0),
    matched: found.length,
    totalHits,
    searched: state.searched,
    failed: state.failed,
    reused: state.reused,
    reread: state.reread,
    readMs: Math.round(state.readMs),
    scanMs: Math.round(state.scanMs),
    truncated: state.truncated,
    ms: Date.now() - started,
  }
}
//#endregion

//#region questions
/** How many user messages the panel lists for one conversation. */
const QUESTIONS_MAX = 500
/** Longest question text sent for display. */
const QUESTION_TEXT_CHARS = 4000
/** Longest anchor sent for locating the question in the transcript. */
const QUESTION_ANCHOR_CHARS = 80
/** How long a complete question list is served before the log is re-read. */
const QUESTIONS_CACHE_MS = 600000
/** Bound on cached conversations. */
const QUESTIONS_CACHE_MAX = 8

/** Extracted question lists per conversation, so the poll stays cheap. */
const questionCache = new Map()

/** Pull the human prompts out of a list of session events. */
function extractQuestions(events) {
  const questions = []
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'user/message') continue
    const data = event.data === null || event.data === undefined ? {} : event.data
    // Injected context also arrives as a user message; only the human `user`
    // source counts as something the person actually asked.
    const source = data.source === null || data.source === undefined ? {} : data.source
    if (source.kind !== 'user') continue
    const content = data.content
    if (!Array.isArray(content)) continue
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type !== 'text') continue
      if (typeof block.text !== 'string' || block.text.length === 0) continue
      parts.push(block.text)
    }
    if (parts.length === 0) continue
    const raw = parts.join('\n').replace(/\s+/gu, ' ').trim()
    if (raw.length === 0) continue
    const plain = plainOf(parts.join('\n'))
    questions.push({
      seq: event.seq,
      time: typeof event.time === 'number' ? event.time : 0,
      text: raw.slice(0, QUESTION_TEXT_CHARS),
      anchor: plain.slice(0, QUESTION_ANCHOR_CHARS),
    })
  }
  return questions
}

/** Merge new questions into a cached list, keyed by event seq. */
function mergeQuestions(current, extra) {
  if (extra.length === 0) return current
  const bySeq = new Map()
  for (const question of current) bySeq.set(question.seq, question)
  let added = false
  for (const question of extra) {
    if (bySeq.has(question.seq)) continue
    bySeq.set(question.seq, question)
    added = true
  }
  if (!added) return current
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/**
 * The user's own messages in one conversation, oldest first.
 *
 * This is the "what did I ask" list. `readSurface` folds the *current model
 * surface*, so a compacted conversation hides its older prompts; the complete
 * list therefore comes from the raw log, read once and then topped up from the
 * cheap surface read, which always contains the newest prompts.
 * @returns `{ questions, count }` for the panel.
 */
async function questionsFor(ctx, sessionId) {
  const query = ctx.sessionQuery
  const cached = questionCache.get(sessionId)
  const fresh = cached !== undefined && Date.now() - cached.at < QUESTIONS_CACHE_MS
  let questions = []

  let surfaceEvents = []
  try {
    const surface = await query.readSurface(sessionId)
    surfaceEvents = surface !== null && surface !== undefined && Array.isArray(surface.events) ? surface.events : []
  } catch {
    surfaceEvents = []
  }

  if (fresh) {
    questions = mergeQuestions(cached.questions, extractQuestions(surfaceEvents))
    questionCache.set(sessionId, { at: cached.at, questions })
  } else {
    let events = []
    try {
      const log = await query.readSession(sessionId)
      if (Array.isArray(log)) events = log
      else if (log !== null && log !== undefined && Array.isArray(log.events)) events = log.events
    } catch {
      events = []
    }
    questions = events.length > 0 ? extractQuestions(events) : extractQuestions(surfaceEvents)
    questionCache.set(sessionId, { at: Date.now(), questions })
    while (questionCache.size > QUESTIONS_CACHE_MAX) {
      const oldest = questionCache.keys().next()
      if (oldest.done === true) break
      questionCache.delete(oldest.value)
    }
  }

  const tail = questions.length > QUESTIONS_MAX ? questions.slice(-QUESTIONS_MAX) : questions
  return { questions: tail, count: questions.length }
}
//#endregion
//#endregion

//#region handler
async function handleApi(req, res, ctx) {
  if (!isTrustedRequest(req)) {
    fail(res, 403, 'forbidden', 'this route answers the local page only')
    return
  }
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    fail(res, 400, 'bad-request', 'malformed request url')
    return
  }
  const route = url.pathname.slice(PREFIX.length)

  if (route === '/status' && req.method === 'GET') {
    writeJson(res, 200, {
      ok: true,
      version: VERSION,
      prefix: PREFIX,
      sessions: ctx.sessionQuery === undefined ? 0 : 'available',
      cacheEntries: cache.size,
      cacheBytes,
      limits: {
        maxSessions: MAX_SESSIONS,
        maxResultSessions: MAX_RESULT_SESSIONS,
        timeBudgetMs: TIME_BUDGET_MS,
      },
    })
    return
  }

  if (route === '/query' && req.method === 'GET') {
    const rawQuery = url.searchParams.get('q')
    const parsed = parseQuery(rawQuery)
    if (parsed === undefined) {
      fail(res, 400, 'empty-query', 'the q parameter needs at least one term to look for')
      return
    }
    if (String(rawQuery).length > QUERY_MAX_CHARS) {
      fail(res, 400, 'query-too-long', 'the q parameter is limited to ' + QUERY_MAX_CHARS + ' characters')
      return
    }
    const scopeParam = url.searchParams.get('scope')
    const scope = scopeParam === 'conversation' || scopeParam === 'workspace' ? scopeParam : 'all'
    const outcome = await scanCorpus(ctx, parsed, url.searchParams.get('focus') ?? undefined, scope)
    writeJson(res, 200, { ok: true, query: String(rawQuery).trim(), scope, ...outcome })
    return
  }

  if (route === '/questions' && req.method === 'GET') {
    const focusId = url.searchParams.get('focus')
    if (typeof focusId !== 'string' || focusId.length === 0) {
      fail(res, 400, 'focus-required', 'the focus parameter is required')
      return
    }
    const outcome = await questionsFor(ctx, focusId)
    writeJson(res, 200, { ok: true, sessionId: focusId, ...outcome })
    return
  }

  fail(res, 404, 'not-found', 'unknown route')
}

/** Host loader entry: mount the loopback route and warm the document cache. */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      try {
        await handleApi(req, res, ctx)
      } catch (error) {
        console.error('[dsh-content-search-ad] request failed:', error && error.stack ? error.stack : error)
        if (!res.headersSent) fail(res, 500, 'internal', 'internal error')
        else res.end()
      }
    },
  }), 'dsh-content-search-ad: routes')

  // Reading 58 sessions takes seconds; do it once in the background so the
  // first real query is not the one paying for it.
  const timer = setTimeout(() => {
    if (cache.size > 0) return
    scanCorpus(ctx, parseQuery('__content_search_warmup__'), undefined, 'all').then(
      (outcome) => console.info('[content-search] warmed', outcome.searched, 'sessions in', outcome.ms, 'ms'),
      (error) => console.warn('[content-search] warm-up skipped:', error && error.message ? error.message : error),
    )
  }, 2500)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => clearTimeout(timer), 'dsh-content-search-ad: warm-up timer')
}
//#endregion

/** Required Host services. */
export const inject = ['webServer', 'sessionQuery']
