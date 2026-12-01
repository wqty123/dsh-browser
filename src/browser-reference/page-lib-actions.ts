export const PAGE_LIB_ACTIONS = String.raw`  function nodeForOffset(map, offset) {
    for (var i = 0; i < map.nodes.length; i++) {
      if (offset >= map.nodes[i].start && offset < map.nodes[i].end) return map.nodes[i].node
    }
    return map.nodes.length ? map.nodes[0].node : null
  }

  function highlightRects(rects, spec) {
    clearHighlight()
    var host = document.createElement('div')
    host.id = HIGHLIGHT_ID
    host.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483646'
    var scrollX = window.scrollX || window.pageXOffset || 0
    var scrollY = window.scrollY || window.pageYOffset || 0
    var fill = spec.fill || 'rgba(255,214,0,0.35)'
    var line = spec.line || 'rgba(214,158,0,0.9)'
    for (var i = 0; i < rects.length; i++) {
      var rect = rects[i]
      if (!rect || rect.width <= 0 || rect.height <= 0) continue
      var box = document.createElement('div')
      box.style.cssText = 'position:absolute;pointer-events:none;border-radius:2px'
      box.style.background = fill
      box.style.outline = '1px solid ' + line
      box.style.left = (rect.left + scrollX) + 'px'
      box.style.top = (rect.top + scrollY) + 'px'
      box.style.width = rect.width + 'px'
      box.style.height = rect.height + 'px'
      host.appendChild(box)
    }
    if (!host.firstChild) return 0
    ;(document.body || document.documentElement).appendChild(host)
    var count = host.childNodes.length
    var events = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'resize']
    var dispose = function () {
      for (var i = 0; i < events.length; i++) window.removeEventListener(events[i], clearHighlight, true)
      if (host.parentNode) host.parentNode.removeChild(host)
    }
    window.__dshRefHighlightDispose = dispose
    for (var j = 0; j < events.length; j++) window.addEventListener(events[j], clearHighlight, true)
    return count
  }

  function clearHighlight() {
    var dispose = window.__dshRefHighlightDispose
    delete window.__dshRefHighlightDispose
    if (typeof dispose === 'function') dispose()
    var existing = document.getElementById(HIGHLIGHT_ID)
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
  }

  function visibleRect(rects) {
    for (var i = 0; i < rects.length; i++) {
      var rect = rects[i]
      if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight
        && rect.right > 0 && rect.left < window.innerWidth) return true
    }
    return false
  }

  function scrollRect(rect) {
    if (!rect) return false
    try {
      var height = window.innerHeight || 0
      if (height > 0 && (rect.top < 48 || rect.bottom > height - 48)) {
        var target = (window.scrollY || 0) + rect.top - height / 2 + rect.height / 2
        window.scrollTo({ left: window.scrollX || 0, top: Math.max(0, target), behavior: 'instant' })
        return true
      }
    } catch (error) { /* a page that refuses scrolling still gets the highlight */ }
    return false
  }

  function highlightText(spec) {
    var map = flatTextMap(spec.maxChars, false, spec.legacy)
    var start = Math.max(0, Math.min(Number(spec.start) || 0, map.text.length))
    var end = Math.max(0, Math.min(Number(spec.end) || 0, map.text.length))
    if (end <= start) return { ok: false, reason: 'range-not-found' }
    var startEntry = null
    var endEntry = null
    for (var i = 0; i < map.nodes.length; i++) {
      var entry = map.nodes[i]
      if (start >= entry.start && start < entry.end) startEntry = { node: entry.node, offset: start - entry.start, atomic: entry.atomic }
      if (end > entry.start && end <= entry.end) endEntry = { node: entry.node, offset: end - entry.start, atomic: entry.atomic }
    }
    if (!startEntry || !endEntry) return { ok: false, reason: 'range-not-found' }
    var range = document.createRange()
    if (startEntry.atomic) range.setStartBefore(startEntry.node)
    else range.setStart(startEntry.node, startEntry.offset)
    if (endEntry.atomic) range.setEndAfter(endEntry.node)
    else range.setEnd(endEntry.node, endEntry.offset)
    var parent = startEntry.node.parentElement
    if (parent && parent.scrollIntoView) {
      try { parent.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch (error) {}
    }
    var rects = range.getClientRects ? range.getClientRects() : []
    var first = rects.length ? rects[0] : range.getBoundingClientRect()
    scrollRect(first)
    rects = range.getClientRects ? range.getClientRects() : []
    if (!visibleRect(rects)) return { ok: false, reason: 'range-not-visible', rects: 0, scrolled: false }
    var count = highlightRects(rects, spec)
    if (!count) return { ok: false, reason: 'highlight-not-drawn', rects: 0, scrolled: false }
    var selection = window.getSelection()
    if (selection) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
    return { ok: true, rects: count, scrolled: true }
  }

  function loadImage(url) {
    return new Promise(function (resolve) {
      var image = new Image()
      if (!/^data:image\/svg\+xml/i.test(url)) image.crossOrigin = 'anonymous'
      var done = false
      var timer = setTimeout(function () {
        if (done) return
        done = true
        resolve({ ok: false, reason: 'image-timeout' })
      }, 5000)
      image.onload = function () {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ ok: true, image: image, width: image.naturalWidth || image.width, height: image.naturalHeight || image.height })
      }
      image.onerror = function () {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ ok: false, reason: 'image-load-failed' })
      }
      image.src = url
    })
  }

  function rasterize(spec) {
    var node = spec.path ? nodeAtPath(spec.path) : (spec.selector ? document.querySelector(spec.selector) : null)
    if (!node) return Promise.resolve({ ok: false, reason: 'element-not-found' })
    var url = ''
    var canvasNode = String(node.tagName || '').toUpperCase() === 'CANVAS'
    try {
      if (isSvg(node)) {
        var xml = new XMLSerializer().serializeToString(node)
        url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
      } else if (canvasNode) {
        url = node.toDataURL('image/png')
      } else {
        url = node.currentSrc || node.src || ''
      }
    } catch (error) { return Promise.resolve({ ok: false, reason: 'no-image-source' }) }
    if (!url) return Promise.resolve({ ok: false, reason: 'no-image-source' })
    return loadImage(url).then(function (loaded) {
      if (!loaded.ok) return { ok: false, reason: loaded.reason }
      var width = canvasNode ? Number(node.width) || 0 : Number(node.naturalWidth) || loaded.width || 0
      var height = canvasNode ? Number(node.height) || 0 : Number(node.naturalHeight) || loaded.height || 0
      if (!width || !height) {
        var box = geometryOf(node)
        width = box.w
        height = box.h
      }
      if (!width || !height) return { ok: false, reason: 'no-image-size' }
      if (canvasNode) {
        var capDirect = Math.max(64, Math.min(Number(spec.maxDimension) || 1600, 4096))
        if (Math.max(width, height) <= capDirect) {
          try {
            return { ok: true, dataUrl: node.toDataURL('image/png'), width: width, height: height }
          } catch (error) { return { ok: false, reason: 'canvas-tainted' } }
        }
      }
      var cap = Math.max(64, Math.min(Number(spec.maxDimension) || 1600, 4096))
      var scale = Math.min(1, cap / Math.max(width, height))
      var canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      var context = canvas.getContext ? canvas.getContext('2d') : null
      if (!context) return { ok: false, reason: 'no-canvas' }
      try {
        context.drawImage(loaded.image, 0, 0, canvas.width, canvas.height)
        var dataUrl = canvas.toDataURL('image/png')
        return { ok: true, dataUrl: dataUrl, width: canvas.width, height: canvas.height }
      } catch (error) {
        return { ok: false, reason: 'canvas-tainted' }
      }
    })
  }

  function revealElement(spec) {
    var anchor = spec.anchor || {}
    var kind = spec.kind
    var best = null
    var bestScore = 0
    var ties = 0
    var pool = []
    var wantedTag = kind === 'image' ? 'img' : 'table'
    var imageTags = ['IMG', 'SVG', 'CANVAS']
    if (anchor.selector) {
      try {
        var direct = document.querySelector(anchor.selector)
        var directTag = direct ? String(direct.tagName).toUpperCase() : ''
        if (direct && (kind === 'image' ? imageTags.indexOf(directTag) !== -1 : directTag === wantedTag.toUpperCase())) pool.push(direct)
      } catch (error) { /* an invalid stored selector is only a miss */ }
    }
    var all = pageBody().querySelectorAll ? pageBody().querySelectorAll(kind === 'image' ? 'img, svg, canvas' : 'table, [role="grid"], [role="table"]') : []
    for (var i = 0; i < all.length && i < 400; i++) {
      if (pool.indexOf(all[i]) === -1) pool.push(all[i])
    }
    for (var p = 0; p < pool.length; p++) {
      var candidate = pool[p]
      var score = 0
      if (kind === 'image') {
        var src = String(candidate.currentSrc || candidate.src || '')
        if (anchor.currentSrc && src === anchor.currentSrc) score += 4
        if (anchor.src && (src === anchor.src || String(candidate.getAttribute('src') || '') === anchor.src)) score += 3
        if (anchor.alt && collapse(candidate.getAttribute('alt'), 500) === anchor.alt) score += 2
        if (anchor.selector && selectorOf(candidate) === anchor.selector) score += 1
      } else {
        var caption = collapse(candidate.caption ? candidate.caption.innerText || candidate.caption.textContent : (candidate.getAttribute ? candidate.getAttribute('aria-label') || '' : ''), 500)
        if (anchor.caption && caption === anchor.caption) score += 6
        if (anchor.headers && anchor.headers.length) {
          var headRow = candidate.rows && candidate.rows.length ? candidate.rows[0] : null
          var headText = []
          if (headRow) {
            for (var hc = 0; hc < headRow.cells.length; hc++) headText.push(collapse(headRow.cells[hc].innerText || headRow.cells[hc].textContent, 200))
          } else if (candidate.querySelectorAll) {
            var headCells = candidate.querySelectorAll('[role="columnheader"], [role="rowheader"]')
            for (var hh = 0; hh < headCells.length && hh < 64; hh++) headText.push(collapse(headCells[hh].innerText || headCells[hh].textContent, 200))
          }
          if (headText.length > 0) {
            var matched = 0
            for (var ah = 0; ah < anchor.headers.length; ah++) {
              if (headText.indexOf(anchor.headers[ah]) !== -1) matched += 1
            }
            if (matched === anchor.headers.length) score += 4
            else score += matched * 0.5
          }
        }
        if (anchor.firstCells && anchor.firstCells.length) {
          var firstText = []
          if (candidate.rows && candidate.rows.length) {
            var firstRow = candidate.rows[0]
            for (var fc = 0; fc < firstRow.cells.length; fc++) firstText.push(collapse(firstRow.cells[fc].innerText || firstRow.cells[fc].textContent, 200))
          } else if (candidate.querySelectorAll) {
            var firstCells = candidate.querySelectorAll('[role="gridcell"], [role="cell"]')
            for (var ff = 0; ff < firstCells.length && ff < 64; ff++) firstText.push(collapse(firstCells[ff].innerText || firstCells[ff].textContent, 200))
          }
          var firstMatched = 0
          for (var af = 0; af < anchor.firstCells.length; af++) {
            if (firstText[af] === anchor.firstCells[af]) firstMatched += 1
          }
          if (firstMatched > 0) score += firstMatched * 0.5
        }
        if (anchor.selector && selectorOf(candidate) === anchor.selector) score += 1
      }
      if (score > bestScore) { best = candidate; bestScore = score; ties = 1 }
      else if (score === bestScore && score > 0 && candidate !== best) ties += 1
    }
    if (!best || bestScore <= 0) return { ok: true, status: 'missing', matches: 0, reason: 'no-candidate' }
    if (ties > 1) return { ok: true, status: 'ambiguous', matches: ties, reason: 'several-candidates' }
    var target = best
    var selectedCells = []
    if (kind === 'table' && Array.isArray(spec.cells)) {
      for (var sc = 0; sc < spec.cells.length && sc < 5000; sc++) {
        var selectedCell = cellAt(best, spec.cells[sc].row, spec.cells[sc].column)
        if (selectedCell && selectedCells.indexOf(selectedCell) === -1) selectedCells.push(selectedCell)
      }
      selectedCells.sort(documentOrder)
    }
    if (kind === 'table' && anchor.cell) {
      var at = cellAt(best, anchor.cell.row, anchor.cell.column)
      if (at) target = at
    }
    try { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch (error) {
      try { target.scrollIntoView() } catch (ignored) { /* highlight still lands */ }
    }
    var rects = []
    var targets = selectedCells.length ? selectedCells : [target]
    for (var sr = 0; sr < targets.length; sr++) {
      var selectedRects = targets[sr].getClientRects ? targets[sr].getClientRects() : []
      if (!selectedRects.length) selectedRects = [targets[sr].getBoundingClientRect()]
      for (var cr = 0; cr < selectedRects.length; cr++) rects.push(selectedRects[cr])
    }
    if (!visibleRect(rects)) return { ok: false, status: 'missing', matches: 1, reason: 'element-not-visible' }
    var count = highlightRects(rects, spec)
    if (kind === 'table' && count > 0) {
      var selectionRange = document.createRange()
      selectionRange.selectNodeContents(selectedCells.length ? selectedCells[0] : target)
      if (selectedCells.length) {
        var lastCell = selectedCells[selectedCells.length - 1]
        selectionRange.setEnd(lastCell, lastCell.childNodes.length)
      }
      var selection = window.getSelection()
      if (selection) { selection.removeAllRanges(); selection.addRange(selectionRange) }
    }
    return { ok: count > 0, status: count > 0 ? 'found' : 'missing', matches: 1, described: selectorOf(target), rects: count, scrolled: count > 0 }
  }

  function cellAt(table, row, column) {
    var rows = table.rows || []
    if (rows.length === 0 && table.querySelectorAll) {
      var ariaCells = table.querySelectorAll('[role="gridcell"], [role="cell"], [role="columnheader"], [role="rowheader"]')
      for (var ai = 0; ai < ariaCells.length && ai < 5000; ai++) {
        var ariaRow = Number(ariaCells[ai].getAttribute('aria-rowindex'))
        var ariaColumn = Number(ariaCells[ai].getAttribute('aria-colindex'))
        if (ariaRow === row + 1 && ariaColumn === column + 1) return ariaCells[ai]
      }
      return null
    }
    if (row < 0 || row >= rows.length) return null
    var occupied = []
    for (var r = 0; r <= row; r++) {
      if (r === row && occupied[column] && occupied[column].end > r) return occupied[column].cell
      var cells = rows[r].cells || []
      var at = 0
      for (var i = 0; i < cells.length; i++) {
        while (occupied[at] && occupied[at].end > r) at++
        var span = Math.max(1, Math.min(Number(cells[i].colSpan) || 1, 200))
        if (r === row && at <= column && column < at + span) return cells[i]
        var end = r + Math.max(1, Math.min(Number(cells[i].rowSpan) || 1, 1000))
        for (var c = at; c < at + span; c++) occupied[c] = { end: end, cell: cells[i] }
        at += span
      }
    }
    return null
  }
`
