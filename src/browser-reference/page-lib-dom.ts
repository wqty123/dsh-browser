export const PAGE_LIB_DOM = String.raw`
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1 }
  var HIGHLIGHT_ID = '__dsh-ref-highlight'
  var visibilityCache = typeof WeakMap === 'function' ? new WeakMap() : null

  function pageBody() { return document.body || document.documentElement }

  function collapse(value, limit) {
    var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
    return limit && text.length > limit ? text.slice(0, limit) : text
  }

  function elementHidden(el) {
    if (!el || el.nodeType !== 1) return false
    try {
      if (el.hidden === true) return true
      var style = window.getComputedStyle ? window.getComputedStyle(el) : null
      if (!style) return false
      if (style.display === 'none') return true
      if (style.opacity === '0' && el.getClientRects && el.getClientRects().length === 0) return true
      if (style.display !== 'contents' && el.getBoundingClientRect) {
        var box = el.getBoundingClientRect()
        if (box.width === 0 && box.height === 0 && style.position !== 'fixed') return true
      }
    } catch (error) { return false }
    return false
  }

  function visibleNode(node) {
    var el = node.nodeType === 1 ? node : node.parentElement
    var seen = []
    var verdict = true
    while (el && el !== document.documentElement) {
      if (visibilityCache) {
        var cached = visibilityCache.get(el)
        if (cached === false) { verdict = false; break }
        if (cached === true) break
      }
      if (elementHidden(el)) {
        if (visibilityCache) visibilityCache.set(el, false)
        verdict = false
        break
      }
      seen.push(el)
      el = el.parentElement
    }
    if (verdict && visibilityCache) {
      for (var i = 0; i < seen.length; i++) visibilityCache.set(seen[i], true)
    }
    return verdict
  }

  function textVisible(node) {
    var parent = node.parentElement
    if (!parent) return false
    try {
      var style = window.getComputedStyle ? window.getComputedStyle(parent) : null
      if (style && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false
    } catch (error) { /* no style engine: fall through to the ancestor walk */ }
    return visibleNode(parent)
  }

  function skippedText(node) {
    var el = node.parentElement
    var depth = 0
    while (el && depth < 64) {
      if (SKIP_TAGS[el.tagName] || el.id === HIGHLIGHT_ID) return true
      el = el.parentElement
      depth += 1
    }
    return false
  }

  var MATH_SELECTOR = '.katex-display, .katex, .MathJax, .MathJax_Display, .MathJax_SVG, .MathJax_SVG_Display, .MathJax_CHTML, .MathJax_CHTML_Display, mjx-container, math'

  function mathMLText(node, depth) {
    if ((depth || 0) > 64) return '[math truncated]'
    if (node.nodeType === 3) return node.nodeValue || ''
    var tag = String(node.localName || '').toLowerCase()
    if (tag === 'annotation' || tag === 'annotation-xml') return ''
    var children = Array.prototype.filter.call(node.childNodes || [], function (child) {
      return child.nodeType === 1 || /^(mi|mn|mo|mtext|ms)$/.test(tag)
    }).map(function (child) { return mathMLText(child, (depth || 0) + 1) })
    if (tag === 'mfrac') return '\\frac{' + (children[0] || '') + '}{' + (children[1] || '') + '}'
    if (tag === 'msup' || tag === 'msub' || tag === 'mover' || tag === 'munder') return (children[0] || '') + (tag === 'msup' || tag === 'mover' ? '^{' : '_{') + (children[1] || '') + '}'
    if (tag === 'msubsup' || tag === 'munderover') return (children[0] || '') + '_{' + (children[1] || '') + '}^{' + (children[2] || '') + '}'
    if (tag === 'msqrt') return '\\sqrt{' + children.join('') + '}'
    if (tag === 'mroot') return '\\sqrt[' + (children[1] || '') + ']{' + (children[0] || '') + '}'
    return children.join('')
  }

  function mathSource(node) {
    var tag = String(node.tagName || '').toUpperCase()
    var matches = function (selector) { return node.matches && node.matches(selector) }
    var script = tag === 'SCRIPT' && /^math\/tex/i.test(node.getAttribute('type') || '')
    if (script && node.previousElementSibling && node.previousElementSibling.matches(MATH_SELECTOR)) return null
    if (!script && !matches(MATH_SELECTOR)) return null
    var annotations = node.querySelectorAll('annotation')
    var annotation = ''
    for (var a = 0; a < annotations.length; a++) {
      if (/^(application\/(x-tex|x-latex)|text\/(x-tex|tex))$/i.test(String(annotations[a].getAttribute('encoding') || '').split(';')[0].trim())) {
        annotation = String(annotations[a].textContent || '').trim()
        if (annotation) break
      }
    }
    var data = node.getAttribute('data-latex') || (node.querySelector('[data-latex]') || {}).getAttribute?.('data-latex')
    var next = node.nextElementSibling
    var sourceScript = next && /^math\/tex/i.test(next.getAttribute('type') || '') ? next : null
    var math = tag === 'MATH' ? node : node.querySelector('math')
    var sourceTex = script ? String(node.textContent || '').trim() : annotation || String(data || '').trim() || String(sourceScript ? sourceScript.textContent || '' : '').trim()
    var latex = sourceTex || (math ? mathMLText(math) : '[math source unavailable]')
    return { latex: String(latex || '[math source unavailable]').trim() || '[math source unavailable]',
      mathml: math && !sourceTex && String(math.outerHTML || '').length <= 64000 ? String(math.outerHTML) : undefined,
      display: matches('.katex-display, .MathJax_Display, .MathJax_SVG_Display, .MathJax_CHTML_Display') || node.getAttribute('display') === 'block' || node.getAttribute('display') === 'true' || /mode\s*=\s*display/i.test((script ? node : sourceScript)?.getAttribute('type') || '') }
  }

  function flatTextMap(maxChars, structured, legacy, root) {
    var body = root || pageBody()
    var out = { text: '', nodes: [], content: [], truncated: false }
    if (!body || typeof document.createTreeWalker !== 'function') return out
    var limit = maxChars && maxChars > 0 ? maxChars : 2000000
    function append(value) {
      var room = Math.max(0, limit - out.text.length)
      if (value.length > room) out.truncated = true
      out.text += value.slice(0, room)
    }
    function boundary(value) {
      if (legacy || !out.text) return []
      var overlap = 0
      for (var i = 1; i <= value.length; i++) if (out.text.endsWith(value.slice(0, i))) overlap = i
      var start = out.text.length
      append(value.slice(overlap))
      var end = out.text.length
      return structured && end > start ? [{ type: 'text', text: out.text.slice(start, end), start: start, end: end }] : []
    }
    function visit(node, depth) {
      if (out.truncated) return []
      if (depth > 64) { out.truncated = true; return [] }
      if (node.nodeType === 3) {
        var value = node.nodeValue || ''
        if (!value || skippedText(node) || !textVisible(node)) return []
        var start = out.text.length
        append(value)
        var end = out.text.length
        if (end === start) return []
        out.nodes.push({ node: node, start: start, end: end })
        return structured ? [{ type: 'text', text: out.text.slice(start, end), start: start, end: end }] : []
      }
      if (node.nodeType !== 1 || node.id === HIGHLIGHT_ID) return []
      var formula = !legacy && mathSource(node)
      if (formula) {
        if (node.tagName !== 'SCRIPT' && !visibleNode(node)) return []
        if (formula.latex.length > limit - out.text.length) { out.truncated = true; return [] }
        var at = out.text.length
        append(formula.latex)
        out.nodes.push({ node: node, start: at, end: out.text.length, atomic: true })
        return structured ? [Object.assign({ type: 'math', latex: formula.latex, display: Boolean(formula.display), start: at, end: out.text.length }, formula.mathml === undefined ? {} : { mathml: formula.mathml })] : []
      }
      if (SKIP_TAGS[node.tagName] || !visibleNode(node)) return []
      var tag = node.tagName
      if (!legacy && tag === 'RP') return []
      if (tag === 'HR' && !legacy) {
        var at = out.text.length
        append('\n---\n')
        out.nodes.push({ node: node, start: at, end: out.text.length, atomic: true })
        return structured ? [{ type: 'rule', start: at, end: out.text.length }] : []
      }
      if (tag === 'BR') {
        if (legacy) return []
        var at = out.text.length
        append('\n')
        return structured ? [{ type: 'break', start: at, end: out.text.length }] : []
      }
      var block = /^(P|DIV|MAIN|ASIDE|NAV|SECTION|ARTICLE|HEADER|FOOTER|FIGURE|FIGCAPTION|DL|DT|DD|H[1-6]|UL|OL|PRE|BLOCKQUOTE|TABLE)$/.test(tag)
      if (block) boundary('\n\n')
      if (tag === 'LI') boundary('\n')
      var prefix = tag === 'TR' ? boundary('\n') : []
      if ((tag === 'TD' || tag === 'TH') && !out.text.endsWith('\n')) prefix = boundary('\t')
      var start = out.text.length
      var children = []
      for (var child = node.firstChild; child; child = child.nextSibling) {
        var added = visit(child, depth + 1)
        for (var a = 0; a < added.length; a++) children.push(added[a])
      }
      var end = out.text.length
      if (block) boundary('\n\n')
      if (tag === 'LI') boundary('\n')
      var suffix = tag === 'TR' ? boundary('\n') : []
      if (!children.length) return prefix.concat(suffix)
      var types = { P: 'paragraph', DIV: 'paragraph', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', STRONG: 'strong', B: 'strong', EM: 'emphasis', I: 'emphasis', CODE: 'code', PRE: 'pre', BLOCKQUOTE: 'blockquote', LI: 'list-item', UL: 'list', OL: 'list', DL: 'definition-list', DT: 'term', DD: 'definition', SUP: 'sup', SUB: 'sub', RUBY: 'ruby', RT: 'ruby-text' }
      var type = types[tag] || (block ? 'block' : undefined)
      if (tag === 'DIV') type = 'block'
      var result = { type: type, children: children, start: start, end: end }
      if (type === 'heading') result.level = Number(tag.slice(1))
      if (type === 'pre') {
        var code = node.querySelector('code') || node
        var language = /(?:^|\s)(?:language-|lang-)([\w+-]{1,64})(?=\s|$)/.exec(code.className || node.className || '')
        if (language) result.language = language[1]
      }
      if (type === 'list-item' && node.hasAttribute('value')) {
        var value = Number(node.getAttribute('value'))
        if (Number.isSafeInteger(value) && Math.abs(value) <= 1000000) result.value = value
      }
      if (tag === 'A' && /^https?:\/\//i.test(node.href || '')) { result.type = 'link'; result.href = String(node.href).slice(0, 4000) }
      if (type === 'list') {
        result.ordered = tag === 'OL'
        var first = Number(node.getAttribute('start') || 1)
        result.listStart = Number.isSafeInteger(first) && Math.abs(first) <= 1000000 ? first : 1
        result.children = children.filter(function (child) { return child.type === 'list-item' })
      }
      return prefix.concat(result.type ? [result] : children, suffix)
    }
    for (var child = body.firstChild; child && !out.truncated; child = child.nextSibling) {
      var added = visit(child, 0)
      for (var a = 0; a < added.length; a++) out.content.push(added[a])
    }
    return out
  }

  function selectedContent(nodes, start, end, preserveWhitespace) {
    var result = []
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (node.end <= start || node.start >= end) continue
      if (node.type === 'text') {
        result.push({ type: 'text', text: node.text.slice(Math.max(0, start - node.start), Math.min(node.text.length, end - node.start)) })
      } else if (node.type === 'break' || node.type === 'rule') result.push({ type: node.type })
      else if (node.type === 'math') result.push(Object.assign({ type: 'math', latex: node.latex, display: node.display }, node.mathml === undefined ? {} : { mathml: node.mathml }))
      else {
        var children = selectedContent(node.children, start, end, preserveWhitespace || node.type === 'pre' || node.type === 'code')
        if (!children.length) continue
        var part = { type: node.type, children: children }
        if (node.level !== undefined) part.level = node.level
        if (node.language !== undefined) part.language = node.language
        if (node.value !== undefined) part.value = node.value
        if (node.type === 'link') part.href = node.href
        if (node.type === 'list') {
          part.ordered = node.ordered
          part.start = node.listStart
          for (var li = 0; li < node.children.length && node.children[li].end <= start; li++) {
            if (node.children[li].value !== undefined) part.start = node.children[li].value
            part.start += 1
          }
        }
        result.push(part)
      }
    }
    if (preserveWhitespace) return result
    function block(node) {
      return node && /^(block|paragraph|heading|list|list-item|definition-list|term|definition|pre|blockquote|rule)$/.test(node.type)
    }
    return result.filter(function (node, index) {
      return node.type !== 'text' || !/^\s*$/.test(node.text)
        || (!block(result[index - 1]) && !block(result[index + 1]))
    })
  }

  function safeStart(text, index) {
    if (index > 0 && index < text.length) {
      var code = text.charCodeAt(index)
      if (code >= 0xdc00 && code <= 0xdfff) return index - 1
    }
    return index
  }

  function safeEnd(text, index) {
    if (index > 0 && index < text.length) {
      var code = text.charCodeAt(index)
      if (code >= 0xdc00 && code <= 0xdfff) return index + 1
    }
    return index
  }

  function rangeContainsNode(range, node) {
    try {
      if (!range.intersectsNode(node)) return false
      var box = document.createRange()
      box.selectNode(node)
      return range.compareBoundaryPoints(0, box) <= 0 && range.compareBoundaryPoints(3, box) >= 0
    } catch (error) { return false }
  }

  function selectedPart(range, entry) {
    var node = entry.node
    if (entry.atomic) {
      try { return range.intersectsNode(node) ? { start: entry.start, end: entry.end, node: node } : null } catch (error) { return null }
    }
    var value = node.nodeValue || ''
    var length = Math.min(value.length, entry.end === undefined ? value.length : entry.end - entry.start)
    var start = 0
    var end = length
    try {
      if (range.startContainer === node) start = Math.max(0, Math.min(range.startOffset, length))
      else if (range.comparePoint(node, 0) === 1) return null
      if (range.endContainer === node) end = Math.max(0, Math.min(range.endOffset, length))
      else if (range.comparePoint(node, length) === -1) return null
    } catch (error) { return null }
    if (end <= start) return null
    return { start: entry.start + start, end: entry.start + end, node: node }
  }

  function mergeRanges(ranges, text) {
    ranges.sort(function (a, b) { return a.start - b.start })
    var out = []
    for (var i = 0; i < ranges.length; i++) {
      var run = ranges[i]
      var last = out.length ? out[out.length - 1] : null
      if (last && (run.start <= last.end || (text !== undefined && /^\s*$/.test(text.slice(last.end, run.start))))) last.end = Math.max(last.end, run.end)
      else out.push({ start: run.start, end: run.end, node: run.node })
    }
    return out
  }

  function pathOf(node) {
    var body = pageBody()
    var path = []
    var current = node
    while (current && current !== body) {
      var parent = current.parentNode
      if (!parent) return null
      var index = 0
      var child = parent.firstChild
      while (child && child !== current) { child = child.nextSibling; index += 1 }
      if (!child) return null
      path.unshift(index)
      current = parent
    }
    return current === body ? path : null
  }

  function nodeAtPath(path) {
    var node = pageBody()
    if (!node || !path || !path.length) return node
    for (var i = 0; i < path.length; i++) {
      if (!node || !node.childNodes || path[i] < 0 || path[i] >= node.childNodes.length) return null
      node = node.childNodes[path[i]]
    }
    return node
  }

  function selectorOf(el) {
    if (!el || el.nodeType !== 1) return ''
    try {
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) return '#' + el.id
      var parts = []
      var node = el
      var depth = 0
      while (node && node.nodeType === 1 && depth < 6) {
        var tag = node.tagName.toLowerCase()
        var index = 1
        var sibling = node.previousElementSibling
        while (sibling) { if (sibling.tagName === node.tagName) index += 1; sibling = sibling.previousElementSibling }
        if (node.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(node.id)) { parts.unshift('#' + node.id); break }
        parts.unshift(tag + (index > 1 ? ':nth-of-type(' + index + ')' : ''))
        node = node.parentElement
        depth += 1
      }
      return parts.join(' > ')
    } catch (error) { return '' }
  }

  function documentOrder(a, b) {
    if (a === b) return 0
    try {
      var position = a.compareDocumentPosition(b)
      if (position & 4) return -1
      if (position & 2) return 1
    } catch (error) { /* fall through */ }
    return 0
  }

  function geometryOf(el) {
    try {
      var box = el.getBoundingClientRect()
      return { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) }
    } catch (error) { return { x: 0, y: 0, w: 0, h: 0 } }
  }

  function isInside(node, ancestor) {
    var el = node.parentElement
    while (el) {
      if (el === ancestor) return true
      el = el.parentElement
    }
    return false
  }

  function captionOf(el) {
    var node = el.parentElement
    var depth = 0
    while (node && depth < 8) {
      if (node.tagName === 'FIGURE') {
        var caption = node.querySelector ? node.querySelector('figcaption') : null
        return caption ? collapse(caption.innerText || caption.textContent, 500) : ''
      }
      node = node.parentElement
      depth += 1
    }
    return ''
  }

  function isSvg(el) {
    return String(el.tagName).toLowerCase() === 'svg'
  }

  function cellImageRuns(cell) {
    var runs = []
    if (!cell || typeof document.createTreeWalker !== 'function') return runs
    var walker = document.createTreeWalker(cell, 5, null, false)
    var node = walker.nextNode()
    while (node) {
      if (node.nodeType === 3) {
        var text = collapse(node.nodeValue, 2000)
        if (text !== '') {
          var last = runs.length ? runs[runs.length - 1] : null
          if (last && last.type === 'text') last.text = collapse(last.text + ' ' + text, 2000)
          else runs.push({ type: 'text', text: text })
        }
      } else if (String(node.tagName).toUpperCase() === 'IMG') {
        runs.push({
          type: 'image',
          src: String(node.currentSrc || node.src || ''),
          currentSrc: String(node.currentSrc || ''),
          alt: collapse(node.getAttribute('alt'), 500),
        })
      }
      node = walker.nextNode()
    }
    return runs
  }

  function cellFacts(cell, ranges) {
    var selected = false
    var contained = false
    for (var i = 0; i < ranges.length; i++) {
      var range = ranges[i]
      try {
        if (!range.intersectsNode(cell)) continue
      } catch (error) { continue }
      selected = true
      if (rangeContainsNode(range, cell)) contained = true
    }
    if (!selected) return { selected: false, partial: false }
    if (contained) return { selected: true, partial: false }
    var full = ''
    var picked = ''
    if (typeof document.createTreeWalker === 'function') {
      var walker = document.createTreeWalker(cell, 4, null, false)
      var node = walker.nextNode()
      while (node) {
        var value = node.nodeValue || ''
        full += value
        for (var r = 0; r < ranges.length; r++) {
          var part = selectedPart(ranges[r], { node: node, start: 0, end: value.length })
          if (part) picked += value.slice(part.start, part.end)
        }
        node = walker.nextNode()
      }
    }
    return { selected: true, partial: collapse(picked, 0) !== collapse(full, 0) }
  }

  function dataTable(table) {
    var role = String(table.getAttribute && table.getAttribute('role') || '').toLowerCase()
    if (role === 'presentation' || role === 'none') return false
    if (role === 'table' || role === 'grid' || table.caption) return true
    var rows = table.rows || []
    for (var r = 0; r < rows.length; r++) {
      var cells = rows[r].cells || []
      for (var c = 0; c < cells.length; c++) {
        if (String(cells[c].tagName).toUpperCase() === 'TH') return true
      }
    }
    if (rows.length < 2) return false
    var columns = 0
    for (var r = 0; r < rows.length; r++) {
      var cells = rows[r].cells || []
      if (cells.length < 2) return false
      var width = 0
      for (var c = 0; c < cells.length; c++) {
        if (cells[c].querySelector && cells[c].querySelector('h1,h2,h3,h4,h5,h6,ul,ol,nav,main,article,section,aside,form,table')) return false
        width += Math.max(1, Number(cells[c].colSpan) || 1)
      }
      if (r === 0) columns = width
      else if (width !== columns) return false
    }
    return true
  }

  function tableSnapshot(table, ranges, spec) {
    // An explicit right-click table target is a whole-table action too: the
    // selection was cleared on purpose, so judging cells by "selected" would
    // return null and silently drop the very object the user right-clicked.
    var wholeTable = Boolean(spec.tableSelector)
      || Boolean(spec.target && typeof spec.target === 'object' && String(spec.target.kind) === 'table')
    var scope = wholeTable ? 'table' : 'selection'
    var rows = []
    try { rows = table.rows ? Array.prototype.slice.call(table.rows) : [] } catch (error) { rows = [] }
    var grid = []
    var cells = []
    var selectedAny = false
    var maxColumns = 0
    var maxRow = 0
    var truncated = false
    var maxCells = Math.max(1, Math.min(Number(spec.maxCells) || 2000, 5000))
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r]
      var rowCells = row && row.cells ? row.cells : []
      var column = 0
      for (var c = 0; c < rowCells.length; c++) {
        var cell = rowCells[c]
        var rowSpan = Math.max(1, Math.min(Number(cell.rowSpan) || 1, 1000))
        var columnSpan = Math.max(1, Math.min(Number(cell.colSpan) || 1, 200))
        if (!grid[r]) grid[r] = []
        while (grid[r][column]) column += 1
        for (var dr = 0; dr < rowSpan; dr++) {
          if (!grid[r + dr]) grid[r + dr] = []
          for (var dc = 0; dc < columnSpan; dc++) grid[r + dr][column + dc] = true
        }
        column += columnSpan
        if (column > maxColumns) maxColumns = column
        if (r + rowSpan > maxRow) maxRow = r + rowSpan
        var rowIsHead = cell.parentElement && cell.parentElement.parentElement && String(cell.parentElement.parentElement.tagName).toUpperCase() === 'THEAD'
        var role = String(cell.tagName).toUpperCase() === 'TH' || rowIsHead ? 'header' : 'data'
        var facts = cellFacts(cell, ranges)
        if (facts.selected) selectedAny = true
        if (scope === 'selection' && !facts.selected && role !== 'header') continue
        if (cells.length >= maxCells) { truncated = true; continue }
        var cellMap = flatTextMap(2000, true, false, cell)
        cells.push({
          row: r,
          column: column - columnSpan,
          rowSpan: rowSpan,
          columnSpan: columnSpan,
          role: role,
          text: collapse(cellMap.text, 2000),
          content: selectedContent(cellMap.content, 0, cellMap.text.length),
          includedAs: facts.selected || scope === 'table' ? 'selection' : 'header-context',
          partialText: facts.selected ? facts.partial : false,
          inlineContent: cellImageRuns(cell),
        })
      }
    }
    if (scope === 'selection' && !selectedAny) return null
    var declaredRows = Number(table.getAttribute && table.getAttribute('aria-rowcount')) || 0
    var completeness = scope === 'table'
      ? declaredRows > rows.length ? 'visible-rows' : 'dom-table'
      : 'selected-cells'
    return {
      rowCount: truncated ? maxRow : Math.max(maxRow, rows.length),
      columnCount: maxColumns,
      caption: collapse(table.caption ? table.caption.innerText || table.caption.textContent : '', 500),
      completeness: completeness,
      truncated: truncated,
      cells: cells,
    }
  }

  function ownedByGrid(element, grid) {
    var node = element.parentElement
    while (node && node !== grid) {
      var role = String(node.getAttribute && node.getAttribute('role') || '')
      if (role === 'grid' || role === 'table') return false
      node = node.parentElement
    }
    return node === grid
  }

  function closestRoleRow(element, grid) {
    var node = element
    while (node && node !== grid) {
      if (String(node.getAttribute && node.getAttribute('role') || '') === 'row') return node
      node = node.parentElement
    }
    return null
  }

  // ARIA grids are not HTML tables: rows and cells are role-named elements.
  // The snapshot keeps the declared row/column indices so a virtualised grid
  // can still be located after re-render.
  function ariaTableSnapshot(grid, ranges, spec) {
    var rows = []
    try { rows = grid.querySelectorAll ? Array.prototype.slice.call(grid.querySelectorAll('[role="row"]')) : [] } catch (error) { rows = [] }
    var cells = []
    var selectedAny = false
    var maxCells = Math.max(1, Math.min(Number(spec.maxCells) || 2000, 5000))
    var truncated = false
    var maxColumns = 0
    var declaredRows = Number(grid.getAttribute && grid.getAttribute('aria-rowcount')) || 0
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r]
      if (!ownedByGrid(row, grid)) continue
      var all = row.querySelectorAll ? row.querySelectorAll('[role="gridcell"], [role="cell"], [role="columnheader"], [role="rowheader"]') : []
      var column = 0
      for (var c = 0; c < all.length; c++) {
        var cell = all[c]
        if (closestRoleRow(cell, grid) !== row) continue
        var rowSpan = Math.max(1, Math.min(Number(cell.getAttribute('aria-rowspan')) || 1, 1000))
        var columnSpan = Math.max(1, Math.min(Number(cell.getAttribute('aria-colspan')) || 1, 200))
        var declaredColumn = Number(cell.getAttribute('aria-colindex'))
        if (declaredColumn > 0) column = declaredColumn - 1
        var declaredRow = Number(cell.getAttribute('aria-rowindex'))
        var rowIndex = declaredRow > 0 ? declaredRow - 1 : r
        var roleName = String(cell.getAttribute('role') || '')
        var role = roleName === 'columnheader' || roleName === 'rowheader' ? 'header' : 'data'
        var facts = cellFacts(cell, ranges)
        if (facts.selected) selectedAny = true
        if (!facts.selected && role !== 'header') { column += columnSpan; continue }
        if (cells.length >= maxCells) { truncated = true; column += columnSpan; continue }
        cells.push({
          row: rowIndex,
          column: column,
          rowSpan: rowSpan,
          columnSpan: columnSpan,
          role: role,
          text: collapse(cell.innerText || cell.textContent, 2000),
          includedAs: facts.selected ? 'selection' : 'header-context',
          partialText: facts.selected ? facts.partial : false,
          inlineContent: cellImageRuns(cell),
        })
        if (column + columnSpan > maxColumns) maxColumns = column + columnSpan
        column += columnSpan
      }
    }
    if (!selectedAny) return null
    var rowCount = declaredRows > 0 ? declaredRows : rows.length
    return {
      rowCount: Math.max(rowCount, rows.length),
      columnCount: maxColumns,
      caption: collapse(grid.getAttribute && grid.getAttribute('aria-label') || '', 500),
      completeness: declaredRows > rows.length ? 'visible-rows' : 'aria-grid',
      truncated: truncated,
      cells: cells,
    }
  }

  function trimmedRun(map, start, end) {
    function preformatted(offset) {
      for (var i = 0; i < map.nodes.length; i++) {
        var entry = map.nodes[i]
        if (offset >= entry.start && offset < entry.end) {
          var parent = entry.node.parentElement
          return parent && parent.closest && parent.closest('pre, code')
        }
      }
      return false
    }
    while (start < end && /\s/.test(map.text.charAt(start)) && !preformatted(start)) start += 1
    while (end > start && /\s/.test(map.text.charAt(end - 1)) && !preformatted(end - 1)) end -= 1
    return end > start ? { start: start, end: end } : null
  }

  function subtractSpans(run, spans) {
    var pieces = [{ start: run.start, end: run.end }]
    for (var i = 0; i < spans.length; i++) {
      var next = []
      for (var p = 0; p < pieces.length; p++) {
        var piece = pieces[p]
        if (spans[i].end <= piece.start || spans[i].start >= piece.end) { next.push(piece); continue }
        if (spans[i].start > piece.start) next.push({ start: piece.start, end: spans[i].start })
        if (spans[i].end < piece.end) next.push({ start: spans[i].end, end: piece.end })
      }
      pieces = next
    }
    return pieces
  }

  function excerptRun(map, needle) {
    if (!needle) return null
    var first = map.text.indexOf(needle)
    if (first === -1) return null
    var second = map.text.indexOf(needle, first + 1)
    if (second !== -1) return { ambiguous: true, start: first, end: first + needle.length }
    return { ambiguous: false, start: first, end: first + needle.length }
  }

`
