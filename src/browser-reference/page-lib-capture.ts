export const PAGE_LIB_CAPTURE = String.raw`  function capture(spec) {
    var body = pageBody()
    if (!body) return { ok: false, reason: 'no-document' }
    var selection = window.getSelection ? window.getSelection() : null
    var ranges = []
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      for (var i = 0; i < selection.rangeCount; i++) {
        try { ranges.push(selection.getRangeAt(i).cloneRange()) } catch (error) { /* a lost range is skipped */ }
      }
    }
    var tableSelector = spec.tableSelector ? String(spec.tableSelector) : ''
    var targetTable = null
    // An explicit right-click target (§3.2 / §3.3): capture THIS image or THIS
    // table even when the selection collapsed while the native menu was open.
    var target = spec.target && typeof spec.target === 'object' ? spec.target : null
    var targetImage = null
    if (target && String(target.kind) === 'image') {
      var wanted = String(target.srcUrl || '')
      var candidates = body.querySelectorAll ? body.querySelectorAll('img, svg, canvas') : []
      for (var ci = 0; ci < candidates.length && ci < 400; ci++) {
        var candidate = candidates[ci]
        var candidateSrc = String(candidate.currentSrc || candidate.src
          || (candidate.getAttribute && candidate.getAttribute('src')) || '')
        if (wanted && candidateSrc && (candidateSrc === wanted
          || candidateSrc.indexOf(wanted) >= 0 || wanted.indexOf(candidateSrc) >= 0)) {
          targetImage = candidate
          break
        }
      }
      if (!targetImage && target.x !== undefined && target.y !== undefined && document.elementFromPoint) {
        try {
          var hitNode = document.elementFromPoint(Number(target.x), Number(target.y))
          targetImage = hitNode && hitNode.closest ? hitNode.closest('img, svg, canvas') : null
        } catch (error) { targetImage = null }
      }
      if (!targetImage) return { ok: false, reason: 'image-target-not-found' }
    } else if (target && String(target.kind) === 'table' && !tableSelector) {
      if (target.x !== undefined && target.y !== undefined && document.elementFromPoint) {
        try {
          var tableHit = document.elementFromPoint(Number(target.x), Number(target.y))
          targetTable = tableHit && tableHit.closest ? tableHit.closest('table') : null
        } catch (error) { targetTable = null }
      }
      if (!targetTable && ranges.length > 0) {
        var rangeBase = ranges[0].commonAncestorContainer
        var rangeElement = rangeBase && rangeBase.nodeType === 1 ? rangeBase : (rangeBase && rangeBase.parentElement)
        targetTable = rangeElement && rangeElement.closest ? rangeElement.closest('table') : null
      }
      if (!targetTable) return { ok: false, reason: 'table-target-not-found' }
    }
    if (tableSelector) {
      try { targetTable = document.querySelector(tableSelector) } catch (error) { targetTable = null }
      if (!targetTable || String(targetTable.tagName).toUpperCase() !== 'TABLE') return { ok: false, reason: 'table-not-found' }
    }
    // Any explicit target is a whole-object action: the selection is not part of it.
    if (targetTable || targetImage) ranges = []
    var excerpt = null
    if (ranges.length === 0 && !targetTable && !targetImage) {
      if (!spec.excerptText) return { ok: false, reason: 'no-selection' }
    }

    var map = flatTextMap(spec.maxChars, true)
    if (ranges.length === 0 && !targetTable && !targetImage) {
      excerpt = excerptRun(map, String(spec.excerptText))
      if (!excerpt) return { ok: false, reason: 'excerpt-not-found' }
      if (excerpt.ambiguous) return { ok: false, reason: 'excerpt-ambiguous' }
    }

    var textRuns = []
    for (var r = 0; r < ranges.length; r++) {
      var found = []
      for (var n = 0; n < map.nodes.length; n++) {
        var part = selectedPart(ranges[r], map.nodes[n])
        if (part) found.push(part)
      }
      var merged = mergeRanges(found, map.text)
      for (var m = 0; m < merged.length; m++) textRuns.push(merged[m])
    }
    if (excerpt) textRuns = [{ start: excerpt.start, end: excerpt.end, node: nodeForOffset(map, excerpt.start) }]
    textRuns = mergeRanges(textRuns)

    var tables = []
    if (targetTable) tables.push(targetTable)
    else {
      var allTables = body.querySelectorAll ? body.querySelectorAll('table') : []
      for (var t = 0; t < allTables.length && t < 200; t++) {
        if (!dataTable(allTables[t])) continue
        for (var q = 0; q < ranges.length; q++) {
          var hitTable = false
          try { hitTable = ranges[q].intersectsNode(allTables[t]) } catch (error) { hitTable = false }
          if (hitTable) { tables.push(allTables[t]); break }
        }
      }
    }
    var topTables = []
    for (var t2 = 0; t2 < tables.length; t2++) {
      var nested = false
      for (var t3 = 0; t3 < tables.length; t3++) {
        if (t3 !== t2 && isInside(tables[t2], tables[t3])) { nested = true; break }
      }
      if (!nested) topTables.push(tables[t2])
    }
    tables = topTables

    if (!targetTable) {
      var ariaGrids = body.querySelectorAll ? body.querySelectorAll('[role="grid"], [role="table"]') : []
      for (var ag = 0; ag < ariaGrids.length && ag < 50; ag++) {
        var grid = ariaGrids[ag]
        if (String(grid.tagName || '').toUpperCase() === 'TABLE') continue
        var hitGrid = false
        for (var qg = 0; qg < ranges.length; qg++) {
          try { hitGrid = ranges[qg].intersectsNode(grid) } catch (error) { hitGrid = false }
          if (hitGrid) break
        }
        if (!hitGrid) continue
        var insideSelected = false
        for (var ht = 0; ht < tables.length; ht++) {
          if (isInside(grid, tables[ht])) { insideSelected = true; break }
        }
        if (!insideSelected) tables.push(grid)
      }
    }

    var images = []
    if (targetImage) images.push(targetImage)
    else if (!targetTable) {
      var allImages = body.querySelectorAll ? body.querySelectorAll('img, svg, canvas') : []
      for (var g = 0; g < allImages.length && g < 400; g++) {
        var image = allImages[g]
        if (image.closest && image.closest(MATH_SELECTOR)) continue
        var canvasImage = String(image.tagName || '').toUpperCase() === 'CANVAS'
        if (!canvasImage && isSvg(image) && image.parentElement && isSvg(image.parentElement)) continue
        if (!visibleNode(image)) continue
        var hitImage = false
        for (var w = 0; w < ranges.length; w++) {
          try { hitImage = ranges[w].intersectsNode(image) } catch (error) { hitImage = false }
          if (hitImage) break
        }
        if (!hitImage) continue
        var box = geometryOf(image)
        if (box.w < 8 || box.h < 8) continue
        var insideTable = false
        for (var it = 0; it < tables.length; it++) {
          if (isInside(image, tables[it])) { insideTable = true; break }
        }
        if (insideTable) continue
        images.push(image)
      }
    }

    // A selected table's text belongs to the table part. The flat map runs straight through
    // it (cells contribute their text like any other node), so a run that spans a table would
    // carry that text a second time; cut each table's span out and keep the text on both sides.
    var tableSpans = []
    if (typeof Map === 'function' && typeof document.createTreeWalker === 'function') {
      for (var ts = 0; ts < tables.length; ts++) {
        var min = Infinity
        var max = -1
        for (var tn = 0; tn < map.nodes.length; tn++) {
          var offset = map.nodes[tn]
          if (isInside(offset.node, tables[ts])) {
            if (offset.start < min) min = offset.start
            if (offset.end > max) max = offset.end
          }
        }
        if (max > min) tableSpans.push({ start: min, end: max })
      }
    }
    var keptRuns = []
    for (var kr = 0; kr < textRuns.length; kr++) {
      var pieces = subtractSpans(textRuns[kr], tableSpans)
      for (var kp = 0; kp < pieces.length; kp++) {
        var trimmed = trimmedRun(map, pieces[kp].start, pieces[kp].end)
        if (trimmed) keptRuns.push({ start: trimmed.start, end: trimmed.end, node: nodeForOffset(map, trimmed.start) })
      }
    }

    var events = []
    var context = Math.max(0, Math.min(Number(spec.context) || 32, 512))
    for (var tr = 0; tr < keptRuns.length; tr++) {
      var run = keptRuns[tr]
      var start = safeStart(map.text, run.start)
      var end = safeEnd(map.text, run.end)
      var exact = map.text.slice(start, end)
      if (collapse(exact, 0) === '') continue
      events.push({
        node: run.node,
        payload: {
          kind: 'text',
          exact: exact,
          content: selectedContent(map.content, start, end),
          prefix: map.text.slice(safeStart(map.text, Math.max(0, start - context)), start),
          suffix: map.text.slice(end, safeEnd(map.text, Math.min(map.text.length, end + context))),
        },
      })
    }
    for (var im = 0; im < images.length; im++) {
      var element = images[im]
      var elementCanvas = String(element.tagName || '').toUpperCase() === 'CANVAS'
      var canvasData = ''
      if (elementCanvas) {
        try { canvasData = String(element.toDataURL('image/png') || '') } catch (error) { canvasData = '' }
      }
      events.push({
        node: element,
        payload: {
          kind: 'image',
          src: elementCanvas ? canvasData : String(element.currentSrc || element.src || ''),
          currentSrc: elementCanvas ? canvasData : String(element.currentSrc || ''),
          attributeSrc: elementCanvas ? canvasData : element.getAttribute ? String(element.getAttribute('src') || '') : '',
          dataUrl: canvasData,
          alt: collapse(element.getAttribute ? element.getAttribute('alt') : '', 500),
          caption: captionOf(element),
          selector: selectorOf(element),
          path: pathOf(element),
          svg: isSvg(element),
          canvas: elementCanvas,
          width: elementCanvas ? (Number(element.width) || 0) : (Number(element.naturalWidth) || 0),
          height: elementCanvas ? (Number(element.height) || 0) : (Number(element.naturalHeight) || 0),
          geometry: geometryOf(element),
        },
      })
    }
    for (var tb = 0; tb < tables.length; tb++) {
      var gridRole = String(tables[tb].getAttribute && tables[tb].getAttribute('role') || '').toLowerCase()
      var ariaGrid = gridRole === 'grid' || gridRole === 'table'
      var snapshot = ariaGrid ? ariaTableSnapshot(tables[tb], ranges, spec) : tableSnapshot(tables[tb], ranges, spec)
      if (snapshot === null) continue
      events.push({
        node: tables[tb],
        payload: {
          kind: 'table',
          selector: selectorOf(tables[tb]),
          path: pathOf(tables[tb]),
          geometry: geometryOf(tables[tb]),
          table: snapshot,
        },
      })
    }
    events.sort(function (a, b) { return documentOrder(a.node, b.node) })

    return {
      ok: true,
      url: String(location.href),
      frameUrl: String(location.href),
      title: String(document.title || ''),
      multipleRanges: ranges.length > 1,
      truncated: map.truncated,
      ambiguousExcerpt: excerpt ? excerpt.ambiguous : false,
      events: events.map(function (entry) { return entry.payload }),
    }
  }

`
