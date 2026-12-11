/**
 * Network observation tool surface, including filtering/formatting helpers and the
 * CDP cross-navigation history projection.
 * @module dsh-browser/tool-browser/tools-network-history
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, agentOf, taskKey, ensureSession, carrierCapabilities, type ToolScope, type ToolDefinition } from './state.ts'
import { regexMatchesBounded } from './safe-regex.ts'
import { installProbe, probe, mutationReceipt, effectProperties, type ProbeRow } from './probe-client.ts'
import { redactBodyText } from '../browser/body-redaction.ts'
import { writeNetworkArtifact } from './network-artifact.ts'

/** Redact query values and credentials from a URL shown as network evidence. */
export function evidenceUrl(value: unknown): string {
  const input = String(value)
  try {
    let url: URL, absolute = true
    try { url = new URL(input) } catch {
      url = new URL(input, 'https://dsh-redacted.invalid')
      absolute = input.replace(/^[\u0000-\u0020]+/u, '').startsWith('//') || url.host !== 'dsh-redacted.invalid' || url.username !== '' || url.password !== ''
    }
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    if (absolute) return url.toString()
    const hashless = input.split('#', 1)[0]
    const queryStart = hashless.indexOf('?')
    const relativePath = queryStart >= 0 ? hashless.slice(0, queryStart) : hashless
    return `${relativePath}${url.search}`
  } catch { return '<redacted-url>' }
}

const STATIC_CDP_TYPES = new Set(['stylesheet', 'script', 'image', 'media', 'font', 'texttrack'])

function projectRow(row: ProbeRow): ProbeRow {
  const projected = { ...row }, hasBodyCapture = projected.requestBody !== undefined || projected.responseBody !== undefined || projected.requestBodySnippet !== undefined || projected.responseBodySnippet !== undefined
  delete projected.requestBody; delete projected.responseBody; if (hasBodyCapture) projected.hasBodyCapture = true
  for (const key of ['requestBodySnippet', 'responseBodySnippet']) if (typeof projected[key] === 'string') projected[key] = redactBodyText(projected[key])
  return projected
}

function redactRow(row: ProbeRow): ProbeRow {
  return {
    ...row,
    ...typeof row.url === 'string' ? { url: evidenceUrl(row.url) } : {},
    ...typeof row.finalUrl === 'string' && row.finalUrl !== '' ? { finalUrl: evidenceUrl(row.finalUrl) } : {},
  }
}

function cdpRows(entries: readonly Record<string, unknown>[]): ProbeRow[] {
  return entries.map(entry => {
    const resourceType = String(entry.resourceType ?? '')
    const status = typeof entry.status === 'number' ? entry.status : 0
    return {
      requestId: String(entry.requestId ?? ''),
      navigationSeq: Number(entry.navigationSeq ?? 0),
      at: Number(entry.timestamp ?? Date.now()),
      method: String(entry.method ?? 'GET'),
      status,
      kind: resourceType.toLowerCase(),
      ms: Number(entry.durationMs ?? 0),
      url: evidenceUrl(entry.url ?? ''),
      type: String(entry.mimeType ?? ''),
      bytes: Number(entry.encodedDataLength ?? 0),
      encodedBytes: Number(entry.encodedDataLength ?? 0),
      failed: entry.failed === true,
      ...typeof entry.errorText === 'string' ? { errorText: entry.errorText } : {},
      ...typeof entry.blockedReason === 'string' ? { blockedReason: entry.blockedReason } : {},
      cdp: true,
    }
  })
}

/** Apply the shared row filters used by both probe and CDP network history. */
export async function filterNetworkRows(rows: ProbeRow[], args: Record<string, unknown>, all: boolean): Promise<ProbeRow[]> {
  let entries = rows
  if (args.source !== undefined) {
    const wanted = String(args.source)
    entries = entries.filter(row => String(row.kind) === wanted || (all && wanted === 'resource' && STATIC_CDP_TYPES.has(String(row.kind))))
  }
  if (args.includeStatic !== true && args.source === undefined) {
    entries = entries.filter(row => String(row.kind) !== 'resource' && !(all && STATIC_CDP_TYPES.has(String(row.kind)) && Number(row.status) > 0 && Number(row.status) < 400 && row.failed !== true))
  }
  if (args.onlyFailures === true || args.onlyFailed === true) {
    entries = entries.filter(row => row.cdp === true
      ? row.failed === true || typeof row.blockedReason === 'string' || Number(row.status) >= 400
      : Number(row.status) === 0 || Number(row.status) >= 400)
  }
  const regexFilter = args.regex === true && typeof args.filter === 'string' && args.filter !== '' ? args.filter : undefined
  if (regexFilter === undefined && typeof args.filter === 'string' && args.filter !== '') {
    const needle = args.filter.toLowerCase()
    entries = entries.filter(row => String(row.url ?? '').toLowerCase().includes(needle))
  }
  if (regexFilter !== undefined) {
    let matches: boolean[]
    try { matches = await regexMatchesBounded(regexFilter, entries.map(row => String(row.url ?? ''))) } catch (error) {
      throw new Error(`dsh_browser_network: invalid_regex: ${error instanceof Error ? error.message : String(error)}`)
    }
    entries = entries.filter((_row, index) => matches[index] === true)
  }
  return entries
}

function rowLine(row: ProbeRow, waterfall: boolean): string {
  const failure = [row.errorText, row.blockedReason].filter(part => typeof part === 'string' && part !== '').join(' ')
  const navigation = Number(row.navigationSeq) > 0 ? ` nav${String(row.navigationSeq)}` : ''
  const base = `${Number(row.sequence) > 0 ? `#${String(row.sequence)} ` : ''}${String(row.method)} ${String(row.status)} ${String(row.kind)} ${String(row.ms)}ms${navigation} ${String(row.url)}${failure !== '' ? ` [${failure}]` : ''}`
  if (!waterfall) return base
  const parts = []
  if (row.type !== undefined && row.type !== '') parts.push(String(row.type))
  const bytes = Number(row.bytes || row.encodedBytes || 0)
  if (bytes > 0) parts.push(`${bytes}B`)
  if (row.protocol !== undefined && row.protocol !== '') parts.push(String(row.protocol))
  if (row.initiator !== undefined && row.initiator !== '') parts.push(`init=${String(row.initiator)}`)
  const timing = row.timing as unknown as Record<string, unknown> | undefined
  for (const key of ['dns', 'connect', 'tls', 'ttfb', 'download']) {
    const value = Number(timing?.[key] ?? 0)
    if (value > 0) parts.push(`${key}=${value}ms`)
  }
  if (row.redirected === true || (row.finalUrl !== undefined && row.finalUrl !== '')) parts.push('redirected')
  return `${base}${parts.length > 0 ? ` [${parts.join(' ')}]` : ''}`
}

/** Render network rows in compact rows or HAR-like JSON. */
export function renderNetworkRows(args: Record<string, unknown>, value: Record<string, unknown>): Array<{ type: 'text'; text: string }> {
  const rows = value.entries as ProbeRow[]
  const artifactNote = typeof value.artifactPath === 'string' ? `full network artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes; read windows with dsh_browser_read_artifact` : ''
  const artifactLine = artifactNote === '' ? '' : `\n(${artifactNote})`
  if (args.format === 'har') {
    const entries = rows.map(row => {
      const finalUrl = typeof row.finalUrl === 'string' && row.finalUrl !== '' ? evidenceUrl(row.finalUrl) : undefined
      const decoded = row.decodedBytes !== undefined ? Number(row.decodedBytes) : Number(row.bytes || 0)
      return {
        startedDateTime: new Date(Number(row.at) || Date.now()).toISOString(),
        time: Number(row.ms) || 0,
        request: { method: String(row.method), url: evidenceUrl(row.url) },
        response: {
          status: Number(row.status) || 0,
          ...finalUrl !== undefined ? { redirectURL: finalUrl } : {},
          content: { size: decoded, mimeType: String(row.type || '') },
          transferSize: row.kind === 'resource' && row.transferSize !== undefined ? Number(row.transferSize) : -1,
          _dsh: {
            kind: String(row.kind || ''), protocol: String(row.protocol || ''), initiator: String(row.initiator || ''),
            redirected: row.redirected === true || finalUrl !== undefined,
            bodyIncluded: row.responseBody !== undefined || row.responseBodySnippet !== undefined,
            ...typeof row.errorText === 'string' ? { errorText: row.errorText } : {},
            ...typeof row.blockedReason === 'string' ? { blockedReason: row.blockedReason } : {},
          },
        },
        timings: row.timing ?? {},
      }
    })
    const log: Record<string, unknown> = { version: '1.2', creator: { name: 'dsh-browser', version: 'probe' }, entries }
    if (artifactNote !== '') log._dshArtifact = artifactNote
    return [{ type: 'text', text: JSON.stringify({ log }) }]
  }
  const degraded = typeof value.degradedReason === 'string' ? `Degraded network history: ${String(value.degradedReason)}\n` : ''
  if (rows.length === 0) return [{ type: 'text', text: `${degraded}No responses recorded yet.${artifactLine}` }]
  return [{ type: 'text', text: degraded + rows.map(row => rowLine(row, args.waterfall === true)).join('\n') + artifactLine }]
}

/** Define dsh_browser_network for one apply scope. */
export function networkTool(scope: ToolScope): ToolDefinition {
  const { ctx, state, timeoutMs } = scope
  return defineTool({
    name: 'dsh_browser_network',
    description: 'List the responses the page has received, newest last: method, status, type and address, for fetch, XHR and resource-timing entries. Use it when a page fills itself from the network and the screen does not say why, or to confirm a submit actually reached the server. onlyFailures keeps status 0 (blocked/aborted) and 4xx/5xx; successful static resources are hidden unless includeStatic=true. Resource-timing rows carry no status (the browser never exposed it to the page) and show status 0. all=true reads bounded cross-navigation CDP metadata where the carrier exposes it, including real failure reasons; those metadata-only rows deliberately carry no dsh_browser_network_request index. Unsupported carriers answer with an explicit degraded result instead of pretending history is complete.',
    parameters: {
      limit: { type: 'number', description: 'How many rows, newest last (default 20, max 100).' },
      filter: { type: 'string', description: 'Only rows whose address matches this text; set regex:true to treat it as a regular expression.' },
      regex: { type: 'boolean', description: 'Treat filter as a regular expression (default false: case-insensitive substring).' },
      source: { type: 'string', enum: ['fetch', 'xhr', 'resource'], description: 'Only this request source kind.' },
      includeStatic: { type: 'boolean', description: 'Include successful resource-timing rows such as scripts/images/styles (default false; fetch/XHR API rows are always shown).' },
      onlyFailures: { type: 'boolean', description: 'Only rows with status 0, or status >= 400.' },
      onlyFailed: { type: 'boolean', description: 'Alias of onlyFailures for CDP history: only failed, blocked, or HTTP-error rows.' },
      all: { type: 'boolean', description: 'Read the bounded cross-navigation CDP network history when available (default false keeps the current-page probe behavior).' },
      clear: { type: 'boolean', description: 'Clear the buffer before reading.' },
      waterfall: { type: 'boolean', description: 'Include safe timing/size/protocol metadata when present. Response bodies require explicit captureBodies before the request happens; use dsh_browser_network_request for one row.' },
      format: { type: 'string', enum: ['rows', 'har'], description: 'rows = compact text; har = HAR-like JSON evidence with timings/sizes and no response bodies.' },
      captureBodies: { type: 'boolean', description: 'Enable bounded/redacted body capture for FUTURE fetch/XHR requests in this page. Existing rows are not backfilled; use dsh_browser_network_request(index) after the request completes.' },
      output: { type: 'string', enum: ['inline', 'artifact'], description: 'inline prints rows; artifact additionally writes every matched row (beyond the inline limit) inside the task workspace and returns its path/hash. Use it for har evidence or large batches.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          degraded: { type: 'boolean' },
          degradedReason: { type: 'string' },
          source: { type: 'string' },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          artifactBytes: { type: 'number' },
          ...effectProperties,
        },
      },
      render: (args, value) => renderNetworkRows(args as Record<string, unknown>, value as Record<string, unknown>),
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_network', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      if (args.all === true && !carrierCapabilities(browser, state, key).cdp) {
        return {
          entries: [],
          degraded: true,
          degradedReason: 'the Web/manual sidebar has no CDP network stream; use a CDP-backed built-in, desktop-sidebar, Chrome, or Edge surface for cross-navigation history',
          source: 'unavailable',
          ...mutationReceipt('read_network', 'network'),
        }
      }
      const session = await ensureSession(browser, state, key, agentOf(exec))
      await installProbe(browser, session, exec.signal)
      if (args.captureBodies !== undefined) await probe(browser, session, 'setNetworkBodyCapture', [args.captureBodies === true], exec.signal)
      const useRegex = args.regex === true
      const substring = useRegex ? '' : typeof args.filter === 'string' ? args.filter : ''
      const limit = Math.max(1, Math.min(Number(args.limit ?? 20), 100))
      const receipt = mutationReceipt(args.captureBodies !== undefined ? 'configure_network_capture' : args.clear === true ? 'clear_network' : 'read_network', 'network')
      const artifactFor = async (projected: ProbeRow[]) => args.output === 'artifact' ? await writeNetworkArtifact(ctx, exec, projected) : {}

      if (args.all === true) {
        if (args.clear === true) {
          await probe(browser, session, 'clear', ['network'], exec.signal)
          await browser.pageOperation(session, { operation: 'getNetworkHistory', reset: true }, exec.signal).catch(() => undefined)
        }
        const history = await browser.pageOperation(session, { operation: 'getNetworkHistory' }, exec.signal)
        const value = history.ok === true && typeof history.value === 'object' && history.value !== null
          ? history.value as { supported?: boolean; entries?: readonly Record<string, unknown>[]; reason?: string }
          : { supported: false, entries: [], reason: history.ok === false ? history.exception : 'the carrier returned no network history' }
        if (value.supported === true) {
          const filtered = await filterNetworkRows(cdpRows(value.entries ?? []), args as Record<string, unknown>, true)
          const projected = filtered.map(projectRow)
          return { entries: projected.slice(Math.max(0, projected.length - limit)), ...await artifactFor(projected), source: 'cdp', ...receipt }
        }
        const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', substring, 300], exec.signal)
        const filtered = await filterNetworkRows(rows, args as Record<string, unknown>, false)
        return {
          entries: filtered.map(row => projectRow(redactRow(row))).slice(Math.max(0, filtered.length - limit)),
          ...await artifactFor(filtered.map(row => projectRow(redactRow(row)))),
          degraded: true,
          degradedReason: `cross-navigation CDP history is unavailable on this carrier (${value.reason ?? 'the carrier did not provide it'}); showing only the current page probe buffer`,
          source: 'probe-degraded',
          ...receipt,
        }
      }

      if (args.clear === true) await probe(browser, session, 'clear', ['network'], exec.signal)
      const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', substring, 300], exec.signal)
      const filtered = await filterNetworkRows(rows, args as Record<string, unknown>, false)
      const projected = filtered.map(projectRow)
      return { entries: projected.slice(Math.max(0, projected.length - limit)), ...await artifactFor(projected), ...receipt }
    },
  })
}
