/** Wrap a text/JSON navigation document so the guest runtime can identify it and report readiness. */
export function plainNavigationDocument(bytes: Uint8Array, contentType: string, pathname: string): string {
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/iu.exec(contentType)
  let text: string
  try { text = new TextDecoder(match?.[1] ?? match?.[2] ?? match?.[3] ?? 'utf-8').decode(bytes) }
  catch { text = new TextDecoder().decode(bytes) }
  const escape = (value: string): string => value.replace(/[&<>]/gu, c => c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;')
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + escape(pathname) + '</title></head><body><pre>' + escape(text) + '</pre></body></html>'
}
