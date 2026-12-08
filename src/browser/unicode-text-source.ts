/** Page-side Unicode-safe text truncation shared by probe captures. */
export const UNICODE_TEXT_SOURCE = `
const truncateText = (value, limit, suffix) => {
  const text = String(value == null ? '' : value)
  let end = 0
  let count = 0
  while (end < text.length && count < limit) {
    const code = text.charCodeAt(end)
    const next = end + 1 < text.length ? text.charCodeAt(end + 1) : 0
    end += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1
    count += 1
  }
  return end >= text.length ? text : text.slice(0, end) + (suffix || '')
}
const short = (value, limit) => truncateText(value, limit, '…')
`
