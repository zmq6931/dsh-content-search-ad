// dsh-content-search-ad — browser half.
//
// Loaded by dsh-client-modules at /plugins/dsh-content-search-ad/client.js and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load).
//
// One right-sidebar tab: a search field over the prose of every conversation.
// Results are one row per conversation with a hit count; picking a row opens a
// detail view that steps through that conversation's matches with prev/next,
// revealing each one in the main column.

window.__ModuleLoader__.load({
  id: 'dsh-content-search-ad',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    //#region contract
    /** Locale namespace owned by this plugin. */
    const NS = 'contentSearch'
    /** Plugin version, shown in the panel so a running build can be identified. */
    const PLUGIN_VERSION = '0.29.2'
    /** Tab-type identity; the body slot registers under the same key. */
    const TAB_ID = 'dsh-content-search-ad/panel'
    /** Page kind opened by the guide card and the strip's add control. */
    const TAB_KIND = 'contentsearch'
    /** Guide card identity (unique within this tab type). */
    const GUIDE_ENTRY_ID = 'search'
    /** Typing pause before a content query is issued. */
    const DEBOUNCE_MS = 300
    /** Storage key for the recent-query list. */
    const RECENT_KEY = 'dsh-content-search:recent'
    /** Storage key for the remembered search scope. */
    const SCOPE_KEY = 'dsh-content-search:scope'
    /** How many recent queries are kept. */
    const RECENT_MAX = 8
    /** Hard cap on rendered conversation rows. */
    const MAX_ROWS = 200
    /** How long a jump waits for the target Session to become the on-screen one. */
    const REOPEN_TIMEOUT_MS = 3000
    /** Empty, referentially stable snapshot for the Session list hook. */
    const EMPTY_SNAPSHOT = Object.freeze({ ids: Object.freeze([]), byId: Object.freeze({}) })
    //#endregion

    //#region copy
    const EN = {
      'tab.title': 'Content search',
      'guide.title': 'Content search',
      'guide.description': 'Search every conversation body and jump straight to it',
      'field.label': 'Search conversation content',
      'field.placeholder': 'Search the content of every conversation…',
      'field.clear': 'Clear search',
      'recent.title': 'Recent searches',
      'questions.title': 'This chat list · {n}',
      'command.open': 'Search conversation content',
      'zoom.out': 'Smaller text',
      'zoom.in': 'Larger text',
      'hint.idle': 'Type a keyword to search every conversation body and title.',
      'hint.shortcut': 'Press {keys} anywhere to open this panel.',
      'hint.idle.count': '{n} conversations are searchable.',
      'hint.loading': 'Searching…',
      'hint.empty': 'No matching content. Try another keyword.',
      'hint.error': 'Search failed: {message}',
      'hint.retry': 'Retry',
      'hint.truncated': 'Results were truncated: more matches exist. Try a narrower keyword.',
      'hint.keyboard': '↑↓ select · Enter open · Esc clear',
      'section.focus': 'Starting conversation',
      'section.others': 'Other conversations',
      'scope.conversation': 'This chat',
      'scope.workspace': 'Workspace',
      'scope.all': 'All',
      'role.you': 'You',
      'role.assistant': 'Assistant',
      'meta.titleOnly': 'Title match',
      'meta.fuzzy': 'Fuzzy match',
      'meta.hits': '{n} hits',
      'detail.back': 'Back to results',
      'detail.prev': 'Previous',
      'detail.next': 'Next',
      'detail.position': '{i} / {n}',
      'detail.open': 'This conversation',
      'detail.none': 'Nothing to mark for this match.',
      'detail.marked': 'Marked {n} · showing {i}',
      'detail.byPosition': 'by position',
      'detail.afterPaging': 'after loading history',
      'detail.missing': 'Not in the loaded transcript yet',
    }

    /** Fill `{name}` placeholders without pulling in a formatter. */
    function format(template, vars) {
      if (vars === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, key) => (
        vars[key] === undefined ? match : String(vars[key])
      ))
    }

    /**
     * Build a translator that prefers the slot's locale seat and falls back to
     * the bundled dictionaries, so a missing namespace never shows a raw key.
     */
    function makeText(seat) {
      const fallback = EN
      return (key, vars) => {
        let value
        if (typeof seat === 'function') {
          try {
            value = seat(key)
          } catch {
            value = undefined
          }
        }
        if (typeof value !== 'string' || value === key) value = fallback[key]
        if (typeof value !== 'string') value = key
        return format(value, vars)
      }
    }
    //#endregion

    //#region text helpers
    function normalize(text) {
      return String(text === undefined || text === null ? '' : text).toLowerCase()
    }

    /** Word-ish boundary used to boost matches that start a token. */
    const BOUNDARY = /[\s\-_/\\.:,;()[\]{}<>"'`~!?+*=&#@|]/

    /**
     * Score `text` against `query` for ranking only: an exact substring beats a
     * scattered subsequence, a match at a boundary beats one mid-word.
     * @returns 0 when the query is not present at all.
     */
    function fuzzyScore(text, query) {
      const haystack = normalize(text)
      const needle = normalize(query).trim()
      if (needle.length === 0 || haystack.length === 0) return 0
      const index = haystack.indexOf(needle)
      if (index >= 0) {
        let score = 1000 - Math.min(index, 200)
        if (index === 0) score += 220
        else if (BOUNDARY.test(haystack[index - 1])) score += 120
        score += Math.min(needle.length, 24) * 2
        return score
      }
      return 0
    }

    /**
     * Split text into plain strings and highlighted matches.
     * @returns React children for the caller's element.
     */
    function highlight(text, query, keyPrefix) {
      const source = String(text === undefined || text === null ? '' : text)
      const needle = normalize(query).trim()
      if (needle.length === 0 || source.length === 0) return source
      const lower = normalize(source)
      const pieces = []
      let from = 0
      let hit = 0
      for (;;) {
        const at = lower.indexOf(needle, from)
        if (at < 0) break
        if (at > from) pieces.push(source.slice(from, at))
        pieces.push(h('mark', { key: keyPrefix + ':hit:' + hit, className: 'dcs-hit' }, source.slice(at, at + needle.length)))
        hit += 1
        from = at + needle.length
      }
      if (pieces.length === 0) return source
      if (from < source.length) pieces.push(source.slice(from))
      return pieces
    }

    /** Collapse whitespace so a multi-line excerpt stays one paragraph. */
    function oneLine(text) {
      return String(text === undefined || text === null ? '' : text).replace(/\s+/gu, ' ').trim()
    }

    /** Positive terms of a query, the same shape the Host parses. */
    function queryTerms(raw) {
      const text = String(raw === undefined || raw === null ? '' : raw)
      const terms = []
      const pattern = /(-?)"([^"]*)"|(-?)(\S+)/gu
      let match = pattern.exec(text)
      while (match !== null) {
        const negative = (match[1] !== undefined ? match[1] : match[3]) === '-'
        const value = String(match[2] !== undefined ? match[2] : match[4]).toLowerCase()
        if (!negative && value.length > 0) terms.push(value)
        match = pattern.exec(text)
      }
      return terms
    }

    /** Whether every positive term of the query appears in the text. */
    function matchesQuery(text, raw) {
      const terms = queryTerms(raw)
      if (terms.length === 0) return false
      const haystack = normalize(text)
      return terms.every((term) => haystack.includes(term))
    }

    /** Drop the ellipsis the Host puts around an excerpt. */
    function trimEllipsis(text) {
      return oneLine(text).replace(/^…+/u, '').replace(/…+$/u, '').trim()
    }
    //#endregion

    //#region formatting
    const MINUTE = 60 * 1000
    const HOUR = 60 * MINUTE
    const DAY = 24 * HOUR

    /** Compact relative stamp for a result row. */
    function relativeTime(ms) {
      const value = typeof ms === 'number' && Number.isFinite(ms) ? ms : 0
      if (value <= 0) return ''
      const age = Date.now() - value
      if (age < 0) return ''
      if (age < MINUTE) return 'just now'
      if (age < HOUR) return Math.floor(age / MINUTE) + 'm ago'
      if (age < DAY) return Math.floor(age / HOUR) + 'h ago'
      if (age < DAY * 7) return Math.floor(age / DAY) + 'd ago'
      const date = new Date(value)
      const pad = (n) => (n < 10 ? '0' + n : String(n))
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    /** Last path segment of a workspace directory. */
    function baseName(directory) {
      const parts = String(directory === undefined || directory === null ? '' : directory)
        .split(/[\\/]+/u)
        .filter((part) => part.length > 0)
      return parts.length === 0 ? '' : parts[parts.length - 1]
    }
    //#endregion

    //#region session data
    /** The plugin's own context, captured by `apply`. */
    let runtime = null

    /** One detached view of the client Session list snapshot. */
    function sessionList() {
      const store = runtime === null ? undefined : runtime.sessions && runtime.sessions.list
      if (store === undefined || store === null || typeof store.getSnapshot !== 'function') return EMPTY_SNAPSHOT
      try {
        return store.getSnapshot() || EMPTY_SNAPSHOT
      } catch {
        return EMPTY_SNAPSHOT
      }
    }

    /** Display title of one Session, or a short id when none is known yet. */
    function titleOf(snapshot, sessionId) {
      const record = snapshot && snapshot.byId ? snapshot.byId[sessionId] : undefined
      const title = record && typeof record.title === 'string' ? record.title.trim() : ''
      if (title.length > 0) return title
      return typeof sessionId === 'string' ? sessionId.slice(0, 8) : ''
    }

    /**
     * Ask this plugin's Host route to scan conversation prose.
     *
     * The build's own `sessions.search` cannot be used here: the content index
     * ships switched off, and its FTS5 tokenizer never matches a substring of a
     * run of CJK text.
     * @returns per-session match groups, each with its own excerpts.
     */
    async function queryContent(query, focusSessionId, scope, signal) {
      const params = new URLSearchParams({ q: query })
      if (typeof focusSessionId === 'string' && focusSessionId.length > 0) params.set('focus', focusSessionId)
      if (scope === 'conversation' || scope === 'workspace') params.set('scope', scope)
      const response = await fetch('/content-search/query?' + params.toString(), {
        signal,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) {
        throw new Error('search service unavailable (HTTP ' + response.status + ')')
      }
      const payload = await response.json()
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
        const message = payload && payload.error && payload.error.message
          ? payload.error.message
          : 'content search failed'
        throw new Error(message)
      }
      const sessions = Array.isArray(payload.sessions) ? payload.sessions : []
      return {
        sessions: sessions.map((entry) => ({
          sessionId: entry.sessionId,
          count: typeof entry.count === 'number' ? entry.count : 0,
          hits: Array.isArray(entry.hits)
            ? entry.hits.map((hit) => ({
              seq: hit.seq,
              time: typeof hit.time === 'number' ? hit.time : 0,
              literal: hit.literal !== false,
              snippet: typeof hit.snippet === 'string' ? oneLine(hit.snippet) : '',
              anchor: typeof hit.anchor === 'string' ? hit.anchor : '',
            }))
            : [],
        })),
        truncated: payload.truncated === true,
      }
    }

    /**
     * Group the Host answer into one row per conversation, keeping every match
     * of that conversation for the detail view.
     * @param query - the raw query as typed.
     * @param sessions - per-session match groups from the Host.
     * @param scope - the selected search scope; title rows obey it too.
     * @param focusSessionId - the conversation the query was typed in.
     */
    function buildRows(query, sessions, scope, focusSessionId) {
      const snapshot = sessionList()
      const byId = snapshot.byId || {}
      const focusRecord = typeof focusSessionId === 'string' ? byId[focusSessionId] : undefined
      const focusCwd = focusRecord !== undefined && focusRecord !== null && typeof focusRecord.cwd === 'string'
        ? focusRecord.cwd
        : undefined
      const rows = []
      const matchedSessions = new Set()
      const hitTime = (hit) => (hit !== null && hit !== undefined && typeof hit.time === 'number' ? hit.time : 0)
      for (const group of sessions) {
        if (group === null || typeof group !== 'object') continue
        const sessionId = group.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) continue
        const hits = Array.isArray(group.hits) ? group.hits : []
        if (hits.length === 0) continue
        const record = byId[sessionId] || {}
        const best = hits[0]
        // Ordering is chronological, not a relevance score: the most recent
        // match first. A score made results look shuffled because near-equal
        // literal hits were separated by tiny numeric bonuses.
        let lastHit = 0
        for (const hit of hits) {
          const at = hitTime(hit)
          if (at > lastHit) lastHit = at
        }
        matchedSessions.add(sessionId)
        rows.push({
          key: sessionId,
          sessionId,
          hits,
          count: typeof group.count === 'number' && group.count > 0 ? group.count : hits.length,
          snippet: best.snippet,
          literal: best.literal,
          at: lastHit > 0 ? lastHit : (typeof record.updatedAt === 'number' ? record.updatedAt : 0),
          updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
          cwd: typeof record.cwd === 'string' ? record.cwd : '',
        })
      }
      // Conversations whose title matches but whose text does not stay visible
      // as one row each, listed after every real content hit.
      const ids = Array.isArray(snapshot.ids) ? snapshot.ids : Object.keys(byId)
      let titleRows = 0
      for (const sessionId of ids) {
        if (titleRows >= 20) break
        if (typeof sessionId !== 'string' || sessionId.length === 0) continue
        if (matchedSessions.has(sessionId)) continue
        const record = byId[sessionId]
        if (record === undefined || record === null || record.blank === true) continue
        // The scope promises which conversations can appear in the results; a
        // title hit from an out-of-scope conversation would break that promise
        // and offer a row the content search never scanned.
        if (scope === 'conversation' && sessionId !== focusSessionId) continue
        if (scope === 'workspace' && (focusCwd === undefined || record.cwd !== focusCwd)) continue
        const titleScore = fuzzyScore(titleOf(snapshot, sessionId), query)
        if (titleScore <= 0) continue
        titleRows += 1
        rows.push({
          key: sessionId + ':title',
          sessionId,
          hits: [],
          titleOnly: true,
          count: 0,
          snippet: '',
          literal: false,
          at: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
          updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
          cwd: typeof record.cwd === 'string' ? record.cwd : '',
        })
      }
      return rows
        .sort((left, right) => {
          if (left.titleOnly !== right.titleOnly) return left.titleOnly ? 1 : -1
          // Relevance first — the conversation that talks about the term most —
          // then the most recent match. Both are visible on the row, so the
          // order never looks arbitrary.
          return right.count - left.count || right.at - left.at || right.updatedAt - left.updatedAt
        })
        .slice(0, MAX_ROWS)
    }
    //#endregion

    //#region navigation
    /**
     * Open the on-screen Session and re-open this tab in its own sidebar, so a
     * jump does not throw the search away: sidebar layouts are per Session.
     */
    function focusTabAfterJump(sessionId) {
      const sidebar = runtime === null ? undefined : runtime.sidebarRight
      if (sidebar === undefined || sidebar === null || typeof sidebar.openTab !== 'function') return
      const mounted = sidebar.mounted
      const deadline = Date.now() + REOPEN_TIMEOUT_MS
      const attempt = () => {
        try {
          if (mounted === undefined || typeof mounted.getSnapshot !== 'function') {
            sidebar.openTab(TAB_KIND, { revealIfOpened: false })
            return true
          }
          if (mounted.getSnapshot() !== sessionId) return false
          sidebar.openTab(TAB_KIND, { revealIfOpened: false })
          return true
        } catch {
          return false
        }
      }
      if (attempt()) return
      const tick = () => {
        if (attempt()) return
        if (Date.now() > deadline) return
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick)
        else setTimeout(tick, 32)
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick)
      else setTimeout(tick, 32)
    }

    /** Switch the main column to `sessionId`, then restore this tab there. */
    function jumpToSession(sessionId) {
      const workspace = runtime === null ? undefined : runtime.uiWorkspace
      if (workspace === undefined || workspace === null || typeof workspace.openSession !== 'function') {
        console.error('[content-search] uiWorkspace.openSession is unavailable')
        return
      }
      try {
        workspace.openSession(sessionId)
      } catch (error) {
        console.error('[content-search] could not open the conversation', error)
        return
      }
      focusTabAfterJump(sessionId)
    }
    //#endregion

    //#region conversation highlight
    /** CSS Custom Highlight name for every occurrence of the query. */
    const HIGHLIGHT_NAME = 'dsh-content-search-hit'
    /** CSS Custom Highlight name for the occurrence being inspected. */
    const ACTIVE_NAME = 'dsh-content-search-active'
    /** Id of the document-level rule that paints both highlights. */
    const HIGHLIGHT_STYLE_ID = 'dsh-content-search-highlight'
    /** Occurrences marked at once. */
    const HIGHLIGHT_MAX_RANGES = 120
    /** Rendered characters indexed per pass; the transcript is capped, not read whole. */
    const HIGHLIGHT_MAX_CHARS = 400000
    /** How long a jump keeps retrying while history pages in. */
    const HIGHLIGHT_WAIT_MS = 12000

    function highlightSupported() {
      return typeof CSS !== 'undefined'
        && CSS.highlights !== undefined
        && typeof CSS.highlights.set === 'function'
        && typeof Highlight === 'function'
        && typeof document !== 'undefined'
    }

    /** Paint matched ranges in the conversation without touching the DOM. */
    function ensureHighlightStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(HIGHLIGHT_STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = HIGHLIGHT_STYLE_ID
      style.textContent = '::highlight(' + HIGHLIGHT_NAME + '){background-color:rgba(255,193,7,.42);color:inherit}'
        + '::highlight(' + ACTIVE_NAME + '){background-color:#ff3b30;color:#fff}'
      document.head.appendChild(style)
    }

    /** Drop every highlight this plugin owns. */
    function clearHighlight() {
      if (!highlightSupported()) return
      try {
        CSS.highlights.delete(HIGHLIGHT_NAME)
        CSS.highlights.delete(ACTIVE_NAME)
      } catch {
        /* nothing to clear */
      }
    }

    /**
    /**
     * Path-like tokens, character for character the set the Host strips before
     * it counts occurrences. Both sides must agree or navigation drifts.
     */
    const PATH_TOKEN = /(?:[A-Za-z]:[\\/][^\s，。；、）)】」'"`]*)|(?:\\\\[^\s]+)|(?:\/(?:usr|home|opt|tmp|var|etc|root|mnt)\/[^\s]*)|(?:dsh-resource:\/\/\S+)/gu

    /** Whether a text node lives inside a fenced code block. */
    function insideCodeBlock(node) {
      let element = node === null || node === undefined ? null : node.parentElement
      let depth = 0
      while (element !== null && element !== undefined && depth < 40) {
        if (element.tagName === 'PRE') return true
        element = element.parentElement
        depth += 1
      }
      return false
    }

    /** `[start, end)` spans of path-like tokens in a block's joined text. */
    function pathSpans(text) {
      const spans = []
      PATH_TOKEN.lastIndex = 0
      let match = PATH_TOKEN.exec(text)
      while (match !== null) {
        if (match[0].length === 0) break
        spans.push({ start: match.index, end: match.index + match[0].length })
        match = PATH_TOKEN.exec(text)
      }
      PATH_TOKEN.lastIndex = 0
      return spans
    }

    /** Whether `[start, end)` overlaps any span. */
    function inSpans(spans, start, end) {
      for (const span of spans) {
        if (start < span.end && end > span.start) return true
      }
      return false
    }

    /**
     * Read the rendered transcript as runs of text, one run per chat node.
     *
     * Fenced code blocks are skipped and path tokens are recorded, so this
     * counts exactly what the Host counted: a query can straddle inline
     * elements (bold, code, links), which is why matching runs on concatenated
     * node text rather than per text node.
     * @returns `{ joined, lower, parts, paths }` per chat node.
     */
    function indexTranscript(includeCode) {
      const blocks = []
      const roots = document.querySelectorAll('[data-chat-node-key]')
      let chars = 0
      for (const root of roots) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null)
        const parts = []
        let joined = ''
        let node = walker.nextNode()
        while (node !== null) {
          const value = node.nodeValue
          const usable = typeof value === 'string' && value.length > 0
            && (includeCode === true || !insideCodeBlock(node))
          if (usable) {
            parts.push({ node, start: joined.length, end: joined.length + value.length })
            joined += value
          }
          node = walker.nextNode()
        }
        if (parts.length > 0) {
          chars += joined.length
          const lower = joined.toLowerCase()
          blocks.push({ joined, lower, parts, paths: pathSpans(lower) })
        }
        if (chars >= HIGHLIGHT_MAX_CHARS) break
      }
      return blocks
    }

    /** Map `[start, end)` of a block's joined text back to a DOM Range. */
    function rangeFor(block, start, end) {
      let startPart
      let endPart
      for (const part of block.parts) {
        if (startPart === undefined && start >= part.start && start < part.end) startPart = part
        if (end > part.start && end <= part.end) endPart = part
      }
      if (startPart === undefined || endPart === undefined) return undefined
      const range = document.createRange()
      range.setStart(startPart.node, start - startPart.start)
      range.setEnd(endPart.node, end - endPart.start)
      return range
    }

    /** Center one element in the transcript. */
    function revealElement(element) {
      if (element === undefined || element === null) return false
      try {
        element.scrollIntoView({ block: 'center', behavior: 'smooth' })
        return true
      } catch {
        return false
      }
    }

    /** Every text range inside one chat node, so a whole message can be marked. */
    function rangesForNode(node) {
      if (node === undefined || node === null || typeof node.querySelectorAll !== 'function') return []
      const ranges = []
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, null)
      let text = walker.nextNode()
      while (text !== null && ranges.length < HIGHLIGHT_MAX_RANGES) {
        const value = text.nodeValue
        if (typeof value === 'string' && value.trim().length > 0) {
          const range = document.createRange()
          range.selectNodeContents(text)
          ranges.push(range)
        }
        text = walker.nextNode()
      }
      return ranges
    }

    /**
     * Find the occurrence an anchor window describes.
     *
     * The Host sends a whitespace-collapsed window around the match; the same
     * words exist in the transcript, only with different line breaks, so the
     * window becomes a whitespace-flexible pattern. This is exact even when the
     * transcript holds extra occurrences (tool cards, code) that an ordinal
     * would count wrongly.
     * @returns the matching range and its element, when found.
     */
    function findAnchor(blocks, anchor) {
      if (typeof anchor !== 'string' || anchor.length < 4) return undefined
      const escaped = anchor
        .replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
        .replace(/ +/gu, '\\s+')
      let pattern
      try {
        pattern = new RegExp(escaped, 'iu')
      } catch {
        return undefined
      }
      for (const block of blocks) {
        const match = pattern.exec(block.joined)
        if (match === null) continue
        const range = rangeFor(block, match.index, match.index + match[0].length)
        if (range !== undefined) {
          return { range, element: range.startContainer.parentElement }
        }
      }
      return undefined
    }

    /**
     * Mark every occurrence and reveal the one this excerpt is about.
     *
     * The Host only knows event seqs, which do not map to transcript DOM nodes,
     * so the excerpt itself is the anchor: the text around each candidate is
     * compared with the text around the excerpt's match, best alignment wins.
     * @returns what happened, so the panel can say so.
    /**
     * Mark every occurrence and reveal the one at `index`.
     *
     * Navigation is ordinal, not textual: the Host now emits one entry per
     * occurrence in conversation order, and the transcript renders those same
     * occurrences in document order, so entry `i` is occurrence `i`. Aligning
     * by excerpt text was unreliable — the Host matches prose with code and
     * paths stripped, so the excerpt rarely appeared verbatim in the DOM.
     * @returns what happened, so the panel can say so.
     */
    function revealMatch(query, index, anchor) {
      clearHighlight()
      const needle = normalize(query).trim()
      if (needle.length === 0) return { ok: false, reason: 'empty' }
      if (!highlightSupported()) return { ok: false, reason: 'unsupported' }
      ensureHighlightStyle()

      const blocks = indexTranscript()
      if (blocks.length === 0) return { ok: false, reason: 'no-transcript' }

      const spots = []
      for (const block of blocks) {
        let from = 0
        for (;;) {
          const at = block.lower.indexOf(needle, from)
          if (at < 0) break
          const end = at + needle.length
          // Same counting rules as the Host: a hit inside a path token is not a
          // hit, so it must not consume an ordinal here either.
          if (!inSpans(block.paths, at, end)) {
            const range = rangeFor(block, at, end)
            if (range !== undefined) {
              spots.push({ range, element: range.startContainer.parentElement })
            }
          }
          from = end
          if (spots.length >= HIGHLIGHT_MAX_RANGES) break
        }
        if (spots.length >= HIGHLIGHT_MAX_RANGES) break
      }
      if (spots.length === 0) return { ok: false, reason: 'no-match' }

      CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(...spots.map((spot) => spot.range)))

      const wanted = typeof index === 'number' && Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
      const clamped = Math.min(wanted, spots.length - 1)
      // The anchor is authoritative; the ordinal is only the fallback when the
      // window does not appear in the rendered transcript. Anchor lookup reads
      // code blocks too: the Host indexes a message's code blocks as text, and
      // the renderer shows them inside <pre>, so counting skips them but
      // pointing at them must not.
      const anchored = findAnchor(anchor === undefined || anchor === '' ? blocks : indexTranscript(true), anchor)
      const active = anchored === undefined ? spots[clamped] : anchored
      CSS.highlights.set(ACTIVE_NAME, new Highlight(active.range))
      revealElement(active.element)
      return {
        ok: true,
        count: spots.length,
        position: clamped + 1,
        clamped: anchored === undefined && wanted > clamped,
        exact: anchored !== undefined,
      }
    }
    /**
     * Page a conversation's history back until the transcript covers `seq`.
     *
     * A transcript only renders a window of the log, so a match from an older
     * turn has no DOM node to mark. `loadThrough` is the client Session face's
     * turn-jump loader: it pages until the window covers the event, after which
     * the node exists and the ordinal lookup works.
     * @returns whether the page landed before the timeout.
     */
    async function pageToHit(sessionId, seq) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false
      if (typeof seq !== 'number' || Number.isFinite(seq) === false) return false
      const sessions = runtime === null ? undefined : runtime.sessions
      if (sessions === undefined || sessions === null || typeof sessions.retain !== 'function') return false
      let reference
      try {
        reference = sessions.retain(sessionId, { source: 'controllerOperation' })
        const deadline = Date.now() + HIGHLIGHT_WAIT_MS
        const binding = await reference.ready
        if (binding === undefined || binding === null) return false
        const session = binding.session
        if (session === undefined || session === null || typeof session.loadThrough !== 'function') return false
        await session.loadThrough(seq)
        return Date.now() <= deadline
      } catch {
        return false
      } finally {
        if (reference !== undefined && reference !== null) {
          try {
            reference.release()
          } catch {
            /* already released */
          }
        }
      }
    }

    /**
     * Reveal now, and if the match is not in the rendered transcript yet, page
     * history to it and try once more.
     */
    function revealNow(sessionId, query, index, seq, anchor, onResult) {
      const result = revealMatch(query, index, anchor)
      if (typeof onResult === 'function') onResult(result)
      if (result.ok) return
      pageToHit(sessionId, seq).then((paged) => {
        if (!paged) return
        const retry = revealMatch(query, index, anchor)
        if (typeof onResult === 'function') onResult(retry, true)
      }).catch(() => {})
    }

    /**
     * Reveal a match once the conversation has rendered, retrying while a jump
     * is still paging history in, and paging to the hit's event when the
     * transcript does not hold it yet.
     * @returns a disposer that stops the retries.
     */
    function revealWhenReady(sessionId, query, index, seq, anchor, onResult) {
      const deadline = Date.now() + HIGHLIGHT_WAIT_MS
      let attempts = 0
      let timer = 0
      let paging = false
      let pagedDone = false
      const step = () => {
        timer = 0
        const result = revealMatch(query, index, anchor)
        if (typeof onResult === 'function') onResult(result, pagedDone)
        if (result.ok) return
        attempts += 1
        if (!paging && attempts >= 2 && result.reason === 'no-match') {
          paging = true
          pageToHit(sessionId, seq).then((ok) => {
            if (ok) pagedDone = true
          }).catch(() => {})
        }
        if (Date.now() > deadline || attempts > 60) return
        timer = setTimeout(step, 250)
      }
      timer = setTimeout(step, 60)
      return () => {
        if (timer !== 0) clearTimeout(timer)
      }
    }
    //#endregion

    //#region styles
    const STYLES = `
.dcs-root{display:flex;flex-direction:column;min-height:0;height:100%;line-height:1.5;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,var(--dsw-font,system-ui))}
.dcs-head{flex:0 0 auto;padding:10px 10px 8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dcs-field{display:flex;align-items:center;gap:8px;height:2.3em;padding:0 0.6em;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2)}
.dcs-field:focus-within{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,rgba(47,111,235,.28))}
.dcs-field input{flex:1 1 auto;min-width:0;height:100%;border:0;outline:0;background:transparent;color:inherit;font:inherit;padding:0}
.dcs-field input::placeholder{color:var(--dsw-alias-label-tertiary)}
.dcs-glyph{flex:0 0 auto;display:flex;color:var(--dsw-alias-label-tertiary)}
.dcs-clear{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:1.3em;height:1.3em;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:.87em;line-height:1;cursor:pointer}
.dcs-clear:hover{background:var(--dsw-alias-interactive-bg-hover-accent);color:var(--dsw-alias-label-primary)}
.dcs-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:6px 6px 10px}
.dcs-note{margin:0;padding:12px 10px;color:var(--dsw-alias-label-tertiary);font-size:.9em;line-height:1.6}
.dcs-retry{margin-left:6px;padding:0 .5em;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:.9em;line-height:1.7em;cursor:pointer}
.dcs-retry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-row{display:flex;flex-direction:column;gap:3px;width:100%;box-sizing:border-box;padding:.6em .66em;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dcs-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dcs-row[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover-accent)}
.dcs-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.dcs-row-head{display:flex;align-items:baseline;gap:8px;min-width:0}
.dcs-row-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:1em;font-weight:600;color:var(--dsw-alias-label-primary)}
.dcs-row-time{flex:0 0 auto;font-size:.8em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}
.dcs-count{flex:0 0 auto;padding:0 .46em;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-bg-layer-3));font-size:.8em;line-height:1.3em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dcs-row-snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:.9em;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dcs-row-meta{font-size:.8em;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcs-chevron{flex:0 0 auto;color:var(--dsw-alias-label-tertiary);font-size:.93em;line-height:1}
.dcs-results{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:6px 6px 10px}
.dcs-chat{flex:0 0 auto;display:flex;flex-direction:column;max-height:42%;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dcs-chat-head{flex:0 0 auto;margin:9px 10px 5px;font-size:.9em;line-height:1.4}
.dcs-chat-note{margin:0 10px 5px;font-size:.85em;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.dcs-chat-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:2px 8px 8px;display:flex;flex-direction:column;gap:6px}
.dcs-question{flex:0 0 auto;min-height:2.4em;width:100%;box-sizing:border-box;padding:.55em .7em;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-secondary);font:inherit;font-size:.95em;line-height:1.55;text-align:left;cursor:pointer;white-space:normal;overflow-wrap:anywhere}
.dcs-question:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-question[data-hit="true"]{background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-bg-layer-3));color:var(--dsw-alias-label-primary);font-weight:600}
.dcs-version{flex:0 0 auto;font-size:.85em;font-variant-numeric:tabular-nums;opacity:.75}
.dcs-zoom{flex:0 0 auto;display:flex;align-items:center;gap:4px}
.dcs-zoom-button{display:flex;align-items:center;justify-content:center;min-width:1.9em;height:1.6em;padding:0 .35em;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:.8em;font-weight:600;line-height:1;cursor:pointer}
.dcs-zoom-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-zoom-button:disabled{opacity:.35;cursor:default}
.dcs-questions{display:flex;flex-direction:column;gap:2px;padding:0 6px 6px}
.dcs-recent{display:flex;flex-wrap:wrap;gap:6px;padding:0 10px 4px}
.dcs-recent-chip{max-width:100%;padding:0 .66em;height:1.75em;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:.87em;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dcs-recent-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-scope{display:flex;gap:2px;margin-top:8px;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}
.dcs-scope-button{flex:1 1 0;min-width:0;padding:0 .46em;height:1.75em;border:0;border-radius:calc(var(--dsw-radius-sm) - 1px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:.87em;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dcs-scope-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dcs-scope-button[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-bg-layer-3));color:var(--dsw-alias-label-primary);font-weight:600}
.dcs-badge{flex:0 0 auto;padding:0 .4em;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-interactive-bg-hover);font-size:.77em;line-height:1.4em;color:var(--dsw-alias-label-tertiary)}
.dcs-hit{padding:0 1px;border-radius:2px;background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-bg-layer-3));color:var(--dsw-alias-label-primary)}
.dcs-section{margin:10px 10px 4px;font-size:.9em;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary)}
.dcs-section:first-child{margin-top:2px}
.dcs-foot{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:7px 12px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary);font-size:.85em;line-height:1.5}
.dcs-foot-left{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dcs-detail{display:flex;flex-direction:column;min-height:0;height:100%;line-height:1.5;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family,var(--dsw-font,system-ui))}
.dcs-detail-head{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:8px 8px 6px}
.dcs-icon{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:1.9em;height:1.9em;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:1em;line-height:1;cursor:pointer}
.dcs-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-icon:disabled{opacity:.4;cursor:default}
.dcs-detail-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:1em;font-weight:600}
.dcs-detail-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px}
.dcs-detail-position{font-size:.85em;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dcs-detail-snippet{margin:0;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);font-size:.97em;line-height:1.65;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;white-space:pre-wrap}
.dcs-detail-status{margin:8px 0 0;font-size:.85em;color:var(--dsw-alias-label-tertiary)}
.dcs-detail-nav{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dcs-nav-button{display:flex;align-items:center;gap:6px;padding:0 .66em;height:2em;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:.9em;cursor:pointer}
.dcs-nav-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dcs-nav-button:disabled{opacity:.4;cursor:default}
`

    const SEARCH_GLYPH = h('svg', {
      width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
    },
    h('circle', { cx: 6.8, cy: 6.8, r: 4.6, stroke: 'currentColor', strokeWidth: 1.5 }),
    h('path', { d: 'M10.2 10.2 13.6 13.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
    //#endregion

    //#region convenience
    /** Input focus listeners for the mounted panel, if any. */
    const focusListeners = new Set()
    /** The mounted panel's input element, for the toggle's focus probe. */
    let activeInput = null

    /**
     * Whether the search page is on screen right now.
     *
     * Two independent signals, because neither one alone is reliable: the
     * shortcut focuses this input, and the sidebar knows which tab is active.
     */
    function panelIsOnScreen() {
      if (activeInput !== null && typeof document !== 'undefined' && document.activeElement === activeInput) return true
      const sidebar = runtime === null ? undefined : runtime.sidebarRight
      if (sidebar === undefined || sidebar === null || typeof sidebar.active !== 'function') return false
      try {
        const active = sidebar.active()
        return active !== undefined && active !== null && active.kind === TAB_KIND
      } catch {
        return false
      }
    }

    /** Put the panel away: close its tab, or collapse the column behind it. */
    function hideSearchPanel() {
      const sidebar = runtime === null ? undefined : runtime.sidebarRight
      if (sidebar === undefined || sidebar === null) return false
      let hidden = false
      try {
        const active = typeof sidebar.active === 'function' ? sidebar.active() : undefined
        const ours = active !== undefined && active !== null && active.kind === TAB_KIND
        // Closing the tab is the one action that works in every presentation:
        // docked, floating, and fullscreen. The column collapses with its last
        // docked tab by itself.
        if (ours && typeof sidebar.close === 'function' && active.id !== undefined) {
          sidebar.close(active.id)
          hidden = true
        } else if (typeof sidebar.isExpanded === 'function' && sidebar.isExpanded()
          && typeof sidebar.toggleExpanded === 'function') {
          sidebar.toggleExpanded()
          hidden = true
        }
      } catch {
        hidden = false
      }
      if (activeInput !== null) {
        try {
          activeInput.blur()
        } catch {
          /* already gone */
        }
      }
      return hidden
    }

    /** Recent queries, newest first. */
    /** Font size of the panel, in px: the zoom buttons move it. */
    const FONT_KEY = 'dsh-content-search:font'
    const FONT_DEFAULT = 16
    const FONT_MIN = 12
    const FONT_MAX = 24

    /** Clamp a font size into the panel's range. */
    function clampFont(value) {
      const number = Math.round(Number(value))
      if (!Number.isFinite(number)) return FONT_DEFAULT
      return Math.min(FONT_MAX, Math.max(FONT_MIN, number))
    }

    /** Remembered font size, falling back to the default. */
    function readFont() {
      try {
        const raw = window.localStorage.getItem(FONT_KEY)
        return raw === null ? FONT_DEFAULT : clampFont(raw)
      } catch {
        return FONT_DEFAULT
      }
    }

    /** Persist the chosen font size. */
    function writeFont(value) {
      try {
        window.localStorage.setItem(FONT_KEY, String(value))
      } catch {
        /* a private-mode browser may refuse storage */
      }
    }

    function readRecent() {
      try {
        const raw = window.localStorage.getItem(RECENT_KEY)
        const parsed = raw === null ? [] : JSON.parse(raw)
        return Array.isArray(parsed)
          ? parsed.filter((item) => typeof item === 'string' && item.length > 0).slice(0, RECENT_MAX)
          : []
      } catch {
        return []
      }
    }

    /** Remember one query, newest first, without duplicates. */
    function pushRecent(query) {
      const trimmed = String(query === undefined || query === null ? '' : query).trim()
      if (trimmed.length === 0) return
      const next = [trimmed, ...readRecent().filter((item) => item !== trimmed)].slice(0, RECENT_MAX)
      try {
        window.localStorage.setItem(RECENT_KEY, JSON.stringify(next))
      } catch {
        /* storage disabled: recents simply do not persist */
      }
    }

    /** Remembered scope, defaulting to everything. */
    function readScope() {
      try {
        const value = window.localStorage.getItem(SCOPE_KEY)
        return value === 'conversation' || value === 'workspace' ? value : 'all'
      } catch {
        return 'all'
      }
    }

    function writeScope(scope) {
      try {
        window.localStorage.setItem(SCOPE_KEY, scope)
      } catch {
        /* storage disabled */
      }
    }

    /** Ask the mounted panel to focus its field. */
    function requestPanelFocus() {
      for (const listener of focusListeners) {
        try {
          listener()
        } catch {
          /* one bad listener must not break the rest */
        }
      }
    }

    /** Open (or focus) the search tab and put the caret in the field. */
    function openSearchPanel() {
      const sidebar = runtime === null ? undefined : runtime.sidebarRight
      if (sidebar === undefined || sidebar === null || typeof sidebar.openTab !== 'function') return false
      try {
        sidebar.openTab(TAB_KIND, { revealIfOpened: false })
        setTimeout(requestPanelFocus, 60)
        return true
      } catch {
        return false
      }
    }

    /** Whether this browser runs on macOS, for shortcut labels. */
    function isMacPlatform() {
      const platform = typeof navigator === 'undefined' ? '' : String(navigator.platform || navigator.userAgent || '')
      return /mac/iu.test(platform)
    }

    /** Human label of the panel's open shortcut. */
    function openShortcutLabel() {
      return isMacPlatform() ? '\u2325F' : 'Alt+F'
    }

    /**
     * Which keys open the panel. Alt+F is the primary; Ctrl+Alt+K is kept as a
     * spare for layouts where Alt+F is swallowed by a native menu mnemonic.
     */
    function isOpenShortcut(event) {
      if (event.code === 'KeyF') {
        return event.altKey === true
          && event.ctrlKey !== true
          && event.metaKey !== true
          && event.shiftKey !== true
      }
      if (event.code === 'KeyK') {
        return event.altKey === true && (event.ctrlKey === true || event.metaKey === true)
      }
      return false
    }

    /**
     * The shortcut is owned by a plain window listener, not only by the
     * shortcut service: a late registration does not always reach the Desktop
     * native keyboard bridge, and a shortcut that silently does nothing is
     * worse than one that is not listed in Settings.
     */
    /**
     * The shortcut is a toggle: open the page when it is not on screen, put it
     * away when it is.
     *
     * "On screen" is read from the sidebar itself (`active()`), not from a
     * component hook: the panel may be collapsed, floated or shown fullscreen,
     * and the tab record is the same fact in every case.
     */
    function toggleSearchPanel() {
      if (panelIsOnScreen()) return hideSearchPanel()
      return openSearchPanel()
    }

    function onGlobalKeyDown(event) {
      if (event.defaultPrevented || event.isComposing) return
      if (!isOpenShortcut(event)) return
      if (toggleSearchPanel()) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    //#endregion

    /**
     * The user's own messages in this conversation, for the "what did I ask"
     * list. The Host reads the log; the browser only renders the answer.
     */
    async function fetchQuestions(sessionId, signal) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return { questions: [], count: 0 }
      const response = await fetch('/content-search/questions?focus=' + encodeURIComponent(sessionId), {
        signal,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error('questions unavailable (HTTP ' + response.status + ')')
      const payload = await response.json()
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) throw new Error('questions failed')
      const questions = Array.isArray(payload.questions) ? payload.questions : []
      return {
        count: typeof payload.count === 'number' ? payload.count : questions.length,
        questions: questions.map((question) => ({
          seq: question.seq,
          time: typeof question.time === 'number' ? question.time : 0,
          text: typeof question.text === 'string' ? question.text : '',
          anchor: typeof question.anchor === 'string' ? question.anchor : '',
        })),
      }
    }

    /**
     * Center one question in the transcript, paging history to it when the
     * message is older than the loaded window.
     * @returns whether it was found immediately.
     */
    /** Try several anchor windows, best first, and return the first transcript hit. */
    function findAnchorAny(blocks, needles) {
      for (const needle of needles) {
        if (typeof needle !== 'string') continue
        const trimmed = needle.trim()
        if (trimmed.length < 6) continue
        const hit = findAnchor(blocks, trimmed)
        if (hit !== undefined) return hit
      }
      return undefined
    }

    /** Anchor windows worth trying for one question message. */
    function anchorCandidates(anchor, text) {
      const whole = typeof text === 'string' ? text : ''
      const tail = whole.length > 20 ? whole.slice(-80) : ''
      const middle = whole.length > 80 ? whole.slice(20, 100) : ''
      return [anchor, tail, whole.slice(0, 60), middle, whole.slice(0, 30), anchor.slice(0, 24)]
    }

    /**
    /** The user message bubbles the transcript has rendered, in document order. */
    function userBubbles() {
      if (typeof document === 'undefined') return []
      return Array.from(document.querySelectorAll('[data-message-bubble]'))
    }

    /**
     * The bubble for one question, by its ordinal in the conversation.
     *
     * The transcript renders a window ending at the newest message, so bubble `i`
     * is question `total - bubbles + i`. Returns `undefined` when that message is
     * not rendered yet, which is the signal to page history first.
     */
    function bubbleForQuestion(index, total) {
      const bubbles = userBubbles()
      const offset = Math.max(0, total - bubbles.length)
      const target = index - offset
      if (target < 0 || target >= bubbles.length) return undefined
      return bubbles[target]
    }

    /** Mark one whole node and bring it into view. */
    function paintNode(node) {
      if (node === undefined || node === null) return false
      const ranges = rangesForNode(node)
      if (ranges.length === 0) return false
      CSS.highlights.set(ACTIVE_NAME, new Highlight(...ranges))
      revealElement(node)
      return true
    }

    /**
     * Center one question in the transcript, paging history to it when needed.
     *
     * Order matters: two prompts can read almost identically (`……代码…你觉得呢`),
     * so the ordinal among the conversation's questions decides first, and text
     * anchors are only the fallback for when the bubble list disagrees.
     * Resolves to whether the message was found.
     */
    async function revealText(sessionId, anchor, seq, text, index, total) {
      ensureHighlightStyle()
      if (!highlightSupported()) return false
      const ordinal = typeof index === 'number' && Number.isFinite(index)
        && typeof total === 'number' && Number.isFinite(total)
      const needles = anchorCandidates(anchor, text)

      for (let round = 0; round < 2; round += 1) {
        if (ordinal) {
          const node = bubbleForQuestion(index, total)
          if (node !== undefined && paintNode(node)) return true
        }
        const found = findAnchorAny(indexTranscript(true), needles)
        if (found !== undefined) {
          const host = found.element !== null && typeof found.element.closest === 'function'
            ? found.element.closest('[data-message-bubble]') || found.element.closest('[data-chat-node-key]')
            : null
          if (paintNode(host !== null ? host : found.element)) return true
        }
        if (round === 0) {
          let paged = false
          try {
            paged = await pageToHit(sessionId, seq)
          } catch {
            paged = false
          }
          if (!paged) break
        }
      }
      return false
    }
    //#region component
    /**
     * Everything the panel needs to survive a tab remount: the sidebar is
     * per-conversation, so a jump destroys this component and mounts it again
     * in the target conversation.
     */
    const memory = {
      query: '',
      rows: [],
      scope: 'all',
      at: 0,
      hasMore: false,
      anchorSessionId: undefined,
      view: 'list',
      detailSessionId: undefined,
      detailIndex: 0,
    }

    /** The match a detail view is currently on. */
    function currentHit(row, index) {
      if (row === undefined || !Array.isArray(row.hits) || row.hits.length === 0) return undefined
      const bounded = Math.min(Math.max(index, 0), row.hits.length - 1)
      return row.hits[bounded]
    }

    /** Normalize a reveal result for the panel's status line. */
    function fromResult(result, paged) {
      if (result === undefined || result === null) return { kind: 'idle' }
      if (result.ok !== true) return { kind: 'missing' }
      return {
        kind: result.clamped === true ? 'missing' : 'ok',
        count: result.count,
        position: result.position,
        exact: result.exact === true,
        paged: paged === true,
      }
    }

    /** Find the row a detail view belongs to, in the current result list. */
    function detailRow(rows, sessionId) {
      return rows.find((row) => row.sessionId === sessionId && Array.isArray(row.hits) && row.hits.length > 0)
    }

    function SearchPanel(props) {
      const t = makeText(props === undefined ? undefined : props.t)
      /** The conversation this sidebar belongs to. */
      const focusSessionId = props === undefined ? undefined : props.sessionId
      /**
       * The conversation the query was typed in. A jump re-opens this panel in
       * the target conversation, but the result list must not regroup itself.
       */
      const anchorSessionId = typeof memory.anchorSessionId === 'string' && memory.anchorSessionId.length > 0
        ? memory.anchorSessionId
        : focusSessionId
      const inputRef = React.useRef(null)
      const chatListRef = React.useRef(null)
      const chatStickRef = React.useRef(true)
      const [query, setQuery] = React.useState(memory.query)
      const [phase, setPhase] = React.useState(memory.query.trim().length > 0 ? 'loading' : 'idle')
      const [rows, setRows] = React.useState(memory.rows)
      const [hasMore, setHasMore] = React.useState(memory.hasMore)
      const [error, setError] = React.useState('')
      const [active, setActive] = React.useState(0)
      const [attempt, setAttempt] = React.useState(0)
      const [view, setView] = React.useState(memory.view)
      const [detailSessionId, setDetailSessionId] = React.useState(memory.detailSessionId)
      const [detailIndex, setDetailIndex] = React.useState(memory.detailIndex)
      const [reveal, setReveal] = React.useState({ kind: 'idle' })
      const [scope, setScopeState] = React.useState(readScope)
      const setScope = React.useCallback((value) => {
        // memory.scope names the scope the cached rows were fetched for. Do not
        // overwrite it here: the effect below compares it with the requested
        // scope and would reuse the previous scope's rows for up to 15 seconds.
        writeScope(value)
        setScopeState(value)
      }, [])
      const [fontPx, setFontPx] = React.useState(readFont)
      const [locateNote, setLocateNote] = React.useState('')
      const [recent, setRecent] = React.useState(readRecent)
      const [questions, setQuestions] = React.useState([])
      const [questionCount, setQuestionCount] = React.useState(0)

      const subscribeList = React.useCallback((notify) => {
        const store = runtime === null ? undefined : runtime.sessions && runtime.sessions.list
        if (store === undefined || store === null || typeof store.subscribe !== 'function') return () => {}
        return store.subscribe(notify)
      }, [])
      const [snapshot, setSnapshot] = React.useState(sessionList)
      React.useEffect(() => {
        const store = runtime === null ? undefined : runtime.sessions && runtime.sessions.list
        if (store === undefined || store === null || typeof store.getSnapshot !== 'function') return undefined
        const sync = () => setSnapshot(store.getSnapshot() || EMPTY_SNAPSHOT)
        sync()
        return subscribeList(sync)
      }, [subscribeList])
      const total = Array.isArray(snapshot.ids) ? snapshot.ids.length : 0

      /** The starting conversation's rows first, then everything else. */
      const ordered = React.useMemo(() => {
        const focus = rows.filter((row) => row.sessionId === anchorSessionId)
        const others = rows.filter((row) => row.sessionId !== anchorSessionId)
        return focus.concat(others)
      }, [rows, anchorSessionId])
      const focusCount = ordered.length - ordered.filter((row) => row.sessionId !== anchorSessionId).length

      React.useEffect(() => {
        if (inputRef.current !== null) inputRef.current.focus()
      }, [])

      // The shortcut asks whichever panel is mounted to take focus.
      React.useEffect(() => {
        activeInput = inputRef.current
        const focus = () => {
          if (inputRef.current !== null) inputRef.current.focus()
        }
        focusListeners.add(focus)
        return () => {
          focusListeners.delete(focus)
          if (activeInput === inputRef.current) activeInput = null
        }
      }, [])
      // The "what did I ask" list belongs to the conversation this panel is on.
      React.useEffect(() => {
        if (typeof focusSessionId !== 'string' || focusSessionId.length === 0) return undefined
        const controller = new AbortController()
        fetchQuestions(focusSessionId, controller.signal).then((outcome) => {
          if (controller.signal.aborted) return
          setQuestions(outcome.questions)
          setQuestionCount(outcome.count)
        }).catch(() => {})
        return () => controller.abort()
      }, [focusSessionId])

      // The question list is live: a new prompt the user sends shows up without
      // reopening the panel. Cheap enough — the Host reads the in-memory log.
      React.useEffect(() => {
        if (typeof focusSessionId !== 'string' || focusSessionId.length === 0) return undefined
        const timer = setInterval(() => {
          const controller = new AbortController()
          fetchQuestions(focusSessionId, controller.signal).then((outcome) => {
            if (controller.signal.aborted) return
            setQuestions((current) => (current.length === outcome.questions.length ? current : outcome.questions))
            setQuestionCount(outcome.count)
          }).catch(() => {})
        }, 20000)
        return () => clearInterval(timer)
      }, [focusSessionId])

      // The list is a log: keep the newest question in view, unless the user has
      // scrolled up on purpose to read older ones.
      React.useEffect(() => {
        const node = chatListRef.current
        if (node === null) return
        if (!chatStickRef.current) return
        node.scrollTop = node.scrollHeight
      }, [questions])


      // A prompt is appended to the transcript the moment it is sent: watch for
      // new chat nodes so the list updates then, not on the next poll.
      React.useEffect(() => {
        if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return undefined
        if (typeof focusSessionId !== 'string' || focusSessionId.length === 0) return undefined
        let timer = 0
        const refresh = () => {
          if (timer !== 0) return
          timer = setTimeout(() => {
            timer = 0
            const controller = new AbortController()
            fetchQuestions(focusSessionId, controller.signal).then((outcome) => {
              if (controller.signal.aborted) return
              setQuestions((current) => (current.length === outcome.questions.length ? current : outcome.questions))
              setQuestionCount(outcome.count)
            }).catch(() => {})
          }, 600)
        }
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            const added = record.addedNodes
            for (let index = 0; index < added.length; index += 1) {
              const node = added[index]
              if (node === null || node.nodeType !== 1) continue
              if (typeof node.matches === 'function' && node.matches('[data-chat-node-key]')) {
                refresh()
                return
              }
              if (typeof node.querySelector === 'function' && node.querySelector('[data-chat-node-key]') !== null) {
                refresh()
                return
              }
            }
          }
        })
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          observer.disconnect()
          if (timer !== 0) clearTimeout(timer)
        }
      }, [focusSessionId])
      // The zoom buttons move this; the choice is remembered per browser.
      const stepFont = React.useCallback((delta) => {
        setFontPx((value) => {
          const next = clampFont(value + delta)
          writeFont(next)
          return next
        })
      }, [])
      const zoomBar = () => h('span', { key: 'zoom', className: 'dcs-zoom' },
        h('button', {
          type: 'button',
          className: 'dcs-zoom-button',
          title: t('zoom.out'),
          'aria-label': t('zoom.out'),
          disabled: fontPx <= FONT_MIN,
          onClick: () => stepFont(-1),
        }, 'A\u2212'),
        h('button', {
          type: 'button',
          className: 'dcs-zoom-button',
          title: t('zoom.in'),
          'aria-label': t('zoom.in'),
          disabled: fontPx >= FONT_MAX,
          onClick: () => stepFont(1),
        }, 'A+'))


      const trimmed = query.trim()

      React.useEffect(() => {
        // A new query invalidates the marks left by the previous one.
        clearHighlight()
        if (trimmed.length === 0) {
          memory.query = ''
          memory.rows = []
          memory.hasMore = false
          memory.view = 'list'
          memory.detailSessionId = undefined
          setPhase('idle')
          setRows([])
          setHasMore(false)
          setError('')
          setActive(0)
          setView('list')
          return undefined
        }
        // Same query, fresh answer: reuse it. A jump remounts this panel, and
        // refetching there made every jump feel slow.
        if (memory.query === trimmed && memory.scope === scope && memory.rows.length > 0 && Date.now() - memory.at < 15000) {
          setRows(memory.rows)
          setHasMore(memory.hasMore)
          setPhase('ready')
          return undefined
        }
        const controller = new AbortController()
        setPhase('loading')
        setError('')
        const timer = setTimeout(() => {
          queryContent(trimmed, anchorSessionId, scope, controller.signal).then((outcome) => {
            if (controller.signal.aborted) return
            const ranked = buildRows(trimmed, outcome.sessions, scope, anchorSessionId)
            memory.query = trimmed
            memory.scope = scope
            memory.rows = ranked
            memory.hasMore = outcome.truncated
            memory.at = Date.now()
            setRows(ranked)
            setHasMore(outcome.truncated)
            setActive(0)
            setPhase('ready')
            pushRecent(trimmed)
            setRecent(readRecent())
            // A detail view whose row survived keeps working across a search.
            if (memory.view === 'detail' && detailRow(ranked, memory.detailSessionId) === undefined) {
              memory.view = 'list'
              memory.detailSessionId = undefined
              setView('list')
            }
          }).catch((reason) => {
            if (controller.signal.aborted) return
            const message = reason instanceof Error ? reason.message : String(reason)
            setError(message)
            setPhase('error')
          })
        }, DEBOUNCE_MS)
        return () => {
          controller.abort()
          clearTimeout(timer)
        }
      }, [trimmed, attempt, anchorSessionId, scope])

      /** Open one conversation's matches, switching conversations if needed. */
      const openDetail = React.useCallback((row) => {
        if (!Array.isArray(row.hits) || row.hits.length === 0) {
          // A title-only match has no prose hit to step through: the
          // conversation itself is the destination.
          if (row.sessionId !== focusSessionId) jumpToSession(row.sessionId)
          return
        }
        memory.query = trimmed
        memory.view = 'detail'
        memory.detailSessionId = row.sessionId
        memory.detailIndex = 0
        setView('detail')
        setDetailSessionId(row.sessionId)
        setDetailIndex(0)
        if (row.sessionId !== focusSessionId) jumpToSession(row.sessionId)
        else revealNow(focusSessionId, trimmed, 0, row.hits[0].seq, row.hits[0].anchor, (result, paged) => setReveal(fromResult(result, paged)))
      }, [trimmed, focusSessionId])

      const backToList = React.useCallback(() => {
        memory.view = 'list'
        memory.detailSessionId = undefined
        setView('list')
        setReveal({ kind: 'idle' })
        clearHighlight()
        if (inputRef.current !== null) inputRef.current.focus()
      }, [])

      /** Step the detail view through the conversation's matches. */
      const stepDetail = React.useCallback((delta) => {
        const row = detailRow(rows, detailSessionId)
        if (row === undefined) return
        const next = Math.min(Math.max(detailIndex + delta, 0), row.hits.length - 1)
        if (next === detailIndex) return
        memory.detailIndex = next
        setDetailIndex(next)
        revealNow(focusSessionId, trimmed, next, row.hits[next].seq, row.hits[next].anchor, (result, paged) => setReveal(fromResult(result, paged)))
      }, [rows, detailSessionId, detailIndex, trimmed])

      // Re-opening the panel after a jump lands in the target conversation; the
      // detail view has to reveal its match there.
      React.useEffect(() => {
        if (memory.view !== 'detail') return undefined
        const row = detailRow(memory.rows, memory.detailSessionId)
        if (row === undefined) return undefined
        const hit = currentHit(row, memory.detailIndex)
        if (hit === undefined) return undefined
        return revealWhenReady(focusSessionId, memory.query, memory.detailIndex, hit.seq, hit.anchor, (result, paged) => setReveal(fromResult(result, paged)))
      }, [])

      React.useEffect(() => () => clearHighlight(), [])

      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          if (view === 'detail') {
            event.preventDefault()
            backToList()
            return
          }
          if (query.length > 0) {
            event.preventDefault()
            memory.anchorSessionId = undefined
            memory.view = 'list'
            setQuery('')
            clearHighlight()
          }
          return
        }
        if (view === 'detail') {
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            stepDetail(-1)
            return
          }
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            stepDetail(1)
          }
          return
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (ordered.length > 0) setActive((index) => (index + 1) % ordered.length)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (ordered.length > 0) setActive((index) => (index - 1 + ordered.length) % ordered.length)
          return
        }
        if (event.key === 'Enter') {
          const row = ordered[active]
          if (row !== undefined) {
            event.preventDefault()
            openDetail(row)
          }
        }
      }

      const backButton = h('button', {
        type: 'button',
        className: 'dcs-icon',
        title: t('detail.back'),
        'aria-label': t('detail.back'),
        onClick: backToList,
      }, '←')

      if (view === 'detail') {
        const row = detailRow(rows, detailSessionId)
        const hits = row === undefined ? [] : row.hits
        const index = hits.length === 0 ? 0 : Math.min(detailIndex, hits.length - 1)
        const hit = hits[index]
        const title = row === undefined
          ? (typeof detailSessionId === 'string' ? detailSessionId.slice(0, 8) : '')
          : titleOf(snapshot, row.sessionId)
        return h('div', { className: 'dcs-detail', style: { fontSize: fontPx + 'px' } },
          h('style', null, STYLES),
          h('div', { className: 'dcs-detail-head' },
            backButton,
            h('span', { className: 'dcs-detail-title', title }, title),
            h('span', { className: 'dcs-count' }, t('meta.hits', { n: row === undefined ? 0 : row.count })),
          ),
          h('div', { className: 'dcs-detail-nav' },
            h('button', {
              type: 'button',
              className: 'dcs-nav-button',
              disabled: index <= 0,
              title: t('detail.prev'),
              'aria-label': t('detail.prev'),
              onClick: () => stepDetail(-1),
            }, '\u2039 ' + t('detail.prev')),
            h('span', { className: 'dcs-detail-position' }, t('detail.position', { i: index + 1, n: hits.length })),
            h('button', {
              type: 'button',
              className: 'dcs-nav-button',
              disabled: hits.length === 0 || index >= hits.length - 1,
              title: t('detail.next'),
              'aria-label': t('detail.next'),
              onClick: () => stepDetail(1),
            }, t('detail.next') + ' \u203a'),
          ),
          h('div', { className: 'dcs-detail-body' },
            hit === undefined
              ? h('p', { className: 'dcs-note' }, t('detail.none'))
              : h('p', { className: 'dcs-detail-snippet' }, highlight(hit.snippet, query, 'detail')),
            h('p', { className: 'dcs-row-meta', style: { marginTop: '10px' } },
              baseName(row === undefined ? '' : row.cwd),
              hit !== undefined && !hit.literal ? ' \u00b7 ' + t('meta.fuzzy') : ''),
            reveal.kind === 'ok'
              ? h('p', { className: 'dcs-detail-status' },
                t('detail.marked', { n: reveal.count, i: reveal.position }),
                reveal.exact === false ? ' \u00b7 ' + t('detail.byPosition') : '',
                reveal.paged === true ? ' \u00b7 ' + t('detail.afterPaging') : '')
              : reveal.kind === 'missing'
                ? h('p', { className: 'dcs-detail-status' }, t('detail.missing'))
                : null,
          ),
          h('div', { className: 'dcs-foot' },
            h('span', { key: 'spacer', className: 'dcs-foot-left' }, ''),
            zoomBar(),
            h('span', { key: 'version', className: 'dcs-version' }, 'v' + PLUGIN_VERSION)),
        )
      }

      const body = []
      if (phase === 'error') {
        body.push(h('p', { key: 'error', className: 'dcs-note' },
          t('hint.error', { message: error }),
          h('button', {
            key: 'retry', type: 'button', className: 'dcs-retry',
            onClick: () => setAttempt((value) => value + 1),
          }, t('hint.retry')),
        ))
      } else if (phase === 'loading' && ordered.length === 0) {
        body.push(h('p', { key: 'loading', className: 'dcs-note' }, t('hint.loading')))
      } else if (trimmed.length === 0) {
        body.push(h('p', { key: 'idle', className: 'dcs-note' }, t('hint.idle')))
        body.push(h('p', { key: 'shortcut', className: 'dcs-note' }, t('hint.shortcut', { keys: openShortcutLabel() })))
        if (total > 0) {
          body.push(h('p', { key: 'idle-count', className: 'dcs-note' }, t('hint.idle.count', { n: total })))
        }
        if (recent.length > 0) {
          body.push(h('p', { key: 'recent-title', className: 'dcs-section' }, t('recent.title')))
          body.push(h('div', { key: 'recent', className: 'dcs-recent' }, recent.map((value) => h('button', {
            key: value,
            type: 'button',
            className: 'dcs-recent-chip',
            onClick: () => {
              memory.anchorSessionId = focusSessionId
              setQuery(value)
            },
          }, value))))
        }
      } else if (phase === 'ready' && ordered.length === 0) {
        body.push(h('p', { key: 'empty', className: 'dcs-note' }, t('hint.empty')))
      } else {
        ordered.forEach((row, index) => {
          if (index === 0 && focusCount > 0) {
            body.push(h('p', { key: 'section-focus', className: 'dcs-section' }, t('section.focus')))
          }
          if (index === focusCount && focusCount > 0 && ordered.length > focusCount) {
            body.push(h('p', { key: 'section-others', className: 'dcs-section' }, t('section.others')))
          }
          const title = titleOf(snapshot, row.sessionId)
          const workspace = baseName(row.cwd)
          const stamp = relativeTime(row.updatedAt)
          body.push(h('button', {
            key: row.key,
            type: 'button',
            role: 'option',
            'aria-selected': index === active,
            className: 'dcs-row',
            'data-active': index === active ? 'true' : 'false',
            title,
            onClick: () => openDetail(row),
            onMouseEnter: () => setActive(index),
          },
          h('span', { className: 'dcs-row-head' },
            h('span', { className: 'dcs-row-title' }, highlight(title, query, row.key)),
            row.titleOnly
              ? h('span', { className: 'dcs-badge' }, t('meta.titleOnly'))
              : h('span', { className: 'dcs-count' }, t('meta.hits', { n: row.count })),
            stamp.length > 0 ? h('span', { className: 'dcs-row-time' }, stamp) : null,
          ),
          row.snippet.length > 0
            ? h('span', { className: 'dcs-row-snippet' }, highlight(row.snippet, query, row.key + ':s'))
            : null,
          workspace.length > 0
            ? h('span', { className: 'dcs-row-meta' },
              workspace,
              row.titleOnly ? '' : (row.literal ? '' : ' \u00b7 ' + t('meta.fuzzy')))
            : null,
          ))
        })
      }

      const footer = []
      if (trimmed.length > 0 && phase === 'ready' && ordered.length > 0) {
        footer.push(h('span', { key: 'count' }, t('hint.keyboard')))
        if (hasMore) footer.push(h('span', { key: 'more' }, t('hint.truncated')))
      }

      return h('div', { className: 'dcs-root', style: { fontSize: fontPx + 'px' } },
        h('style', null, STYLES),
        h('div', { className: 'dcs-head' },
          h('div', { className: 'dcs-field' },
            h('span', { className: 'dcs-glyph' }, SEARCH_GLYPH),
            h('input', {
              ref: inputRef,
              type: 'text',
              value: query,
              'aria-label': t('field.label'),
              placeholder: t('field.placeholder'),
              spellCheck: false,
              autoComplete: 'off',
              onChange: (event) => {
                const value = event.target.value
                // Clearing the field starts a fresh search, anchored to whatever
                // conversation the panel is in then; refining keeps the anchor.
                if (value.trim().length === 0) {
                  memory.anchorSessionId = undefined
                  memory.view = 'list'
                  setView('list')
                }
                setQuery(value)
              },
              onKeyDown,
            }),
            query.length > 0
              ? h('button', {
                type: 'button',
                className: 'dcs-clear',
                'aria-label': t('field.clear'),
                onClick: () => {
                  memory.anchorSessionId = undefined
                  memory.view = 'list'
                  setView('list')
                  setQuery('')
                  clearHighlight()
                  if (inputRef.current !== null) inputRef.current.focus()
                },
              }, '×')
              : null,
          ),
          h('div', { className: 'dcs-scope' },
            ['conversation', 'workspace', 'all'].map((value) => h('button', {
              key: value,
              type: 'button',
              className: 'dcs-scope-button',
              'data-active': scope === value ? 'true' : 'false',
              title: t('scope.' + value),
              onClick: () => setScope(value),
            }, t('scope.' + value)))),
        ),
        h('div', { className: 'dcs-results', role: 'listbox', 'aria-label': t('field.label') }, body),
        questions.length > 0
          ? h('div', { className: 'dcs-chat' },
            h('p', { className: 'dcs-section dcs-chat-head' }, t('questions.title', { n: questionCount })),
            locateNote.length > 0 ? h('p', { key: 'note', className: 'dcs-chat-note' }, locateNote) : null,
            h('div', { className: 'dcs-chat-list', ref: chatListRef, onScroll: (event) => {
              const node = event.currentTarget
              chatStickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
            } }, questions.map((question, index) => {
              const hit = trimmed.length > 0 && matchesQuery(question.text, query)
              return h('button', {
                key: String(question.seq) + ':' + index,
                type: 'button',
                className: 'dcs-question',
                'data-hit': hit ? 'true' : 'false',
                title: question.text,
                onClick: () => {
                  setLocateNote('')
                  revealText(focusSessionId, question.anchor, question.seq, question.text, index, questions.length)
                    .then((ok) => {
                      if (!ok) setLocateNote(t('detail.missing'))
                    })
                    .catch(() => setLocateNote(t('detail.missing')))
                },
              }, hit ? highlight(question.text, query, 'q' + index) : question.text)
            })))
          : null,
        h('div', { className: 'dcs-foot' },
          h('span', { key: 'hint', className: 'dcs-foot-left' }, footer),
          zoomBar(),
          h('span', { key: 'version', className: 'dcs-version' }, 'v' + PLUGIN_VERSION)),
      )
    }
    //#endregion

    //#region plugin
    /** Storage key remembering that the panel introduced itself once. */
    const INTRO_KEY = 'dsh-content-search:intro'
    /** How long `apply` waits for a conversation to be on screen. */
    const INTRO_TIMEOUT_MS = 20000

    const inject = ['slots', 'sessions', 'locale', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace']

    /**
     * Open the panel by itself the first time this build runs in a browser, so
     * the tab is discoverable without hunting the guide.
     * @returns the timer disposer.
     */
    function introduce(ctx) {
      let seen = false
      try {
        seen = window.localStorage.getItem(INTRO_KEY) === '1'
      } catch {
        seen = false
      }
      const sidebar = ctx.sidebarRight
      if (seen || sidebar === undefined || sidebar === null || typeof sidebar.openTab !== 'function') {
        return () => {}
      }
      const deadline = Date.now() + INTRO_TIMEOUT_MS
      const timer = setInterval(() => {
        try {
          const sessionId = sidebar.mounted && typeof sidebar.mounted.getSnapshot === 'function'
            ? sidebar.mounted.getSnapshot()
            : undefined
          if (typeof sessionId === 'string' && sessionId.length > 0) {
            sidebar.openTab(TAB_KIND, { revealIfOpened: false })
            try {
              window.localStorage.setItem(INTRO_KEY, '1')
            } catch {
              /* storage disabled: the panel simply opens again next load */
            }
            clearInterval(timer)
            return
          }
        } catch {
          /* retry until the deadline */
        }
        if (Date.now() > deadline) clearInterval(timer)
      }, 250)
      return () => clearInterval(timer)
    }

    function apply(ctx) {
      runtime = ctx

      // The panel's open shortcut runs from a window listener: it works no
      // matter how the keyboard reaches the page or how late this plugin loads.
      ctx.effect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
        window.addEventListener('keydown', onGlobalKeyDown, true)
        return () => window.removeEventListener('keydown', onGlobalKeyDown, true)
      }, 'dsh-content-search-ad: open shortcut')

      ctx.effect(
        () => ctx.locale.register(NS, { en: EN, zh: EN }),
        'dsh-content-search-ad: dictionaries',
      )

      const bound = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : undefined
      const t = makeText(bound)

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        priority: 'extension',
        keepMounted: true,
        title: () => t('tab.title'),
        guide: [{
          id: GUIDE_ENTRY_ID,
          title: () => t('guide.title'),
          description: () => t('guide.description'),
        }],
      }), 'dsh-content-search-ad: tab type')

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        locale: NS,
      }, SearchPanel)), 'dsh-content-search-ad: tab body')

      ctx.effect(() => introduce(ctx), 'dsh-content-search-ad: first-run introduction')

      // Settings entry for the shortcut. The behaviour itself is the window
      // listener above: a late registration does not always reach the Desktop
      // native keyboard bridge, so the panel must not depend on it.
      if (typeof ctx.inject === 'function') ctx.inject(['shortcuts'], (scope) => {
        scope.effect(() => {
          try {
            return scope.shortcuts.register({
              id: 'content-search.open',
              label: () => t('command.open'),
              aliases: ['content search', 'search conversations'],
              defaults: {
                'desktop:macos': { code: 'KeyF', modifiers: ['alt'] },
                'desktop:windows': { code: 'KeyF', modifiers: ['alt'] },
                'desktop:linux': { code: 'KeyF', modifiers: ['alt'] },
              },
              regions: ['page', 'editable', 'terminal'],
              modals: [],
              resolve: () => {
                // This is the path Desktop actually takes: the native keyboard
                // bridge dispatches the registered command, so the DOM listener
                // never sees the key. It must toggle, not just open.
                if (!toggleSearchPanel()) return { status: 'blocked', reason: t('command.open') }
                return { status: 'handled', run: () => {} }
              },
            })
          } catch (error) {
            console.warn('[content-search] shortcut entry unavailable:', error && error.message ? error.message : error)
            return () => {}
          }
        }, 'dsh-content-search-ad: shortcut')
      })
    }

    return {
      name: 'dsh-content-search-ad',
      inject,
      apply,
      // Exported for shell-console debugging.
      fuzzyScore,
      buildRows,
      highlight,
      queryContent,
      revealMatch,
      __memory: memory,
    }
    //#endregion
  },
})
