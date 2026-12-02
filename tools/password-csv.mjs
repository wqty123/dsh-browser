/** Parse Chromium/Firefox-shaped password CSV exports without ever logging secret values. */

export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 1 }
        else quoted = false
      } else field += char
      continue
    }
    if (char === '"' && field === '') quoted = true
    else if (char === ',') { row.push(field); field = '' }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      row.push(field)
      if (row.some(value => value !== '')) rows.push(row)
      row = []
      field = ''
    } else field += char
  }
  if (quoted) throw new Error('password CSV ends inside a quoted field')
  row.push(field)
  if (row.some(value => value !== '')) rows.push(row)
  return rows
}

function normalizeOrigin(value) {
  const url = new URL(String(value ?? '').trim())
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('only http/https origins can be imported')
  return url.origin
}

/** Return importable entries and per-row errors. Passwords stay inside the returned objects only. */
export function parsePasswordCsv(text) {
  const rows = parseCsv(text)
  if (rows.length === 0) throw new Error('password CSV is empty')
  const header = rows[0].map(value => value.trim().toLowerCase())
  const column = names => names.map(name => header.indexOf(name)).find(index => index >= 0) ?? -1
  const columns = {
    url: column(['url', 'origin', 'website', 'login_uri']),
    username: column(['username', 'login_username']),
    password: column(['password', 'login_password']),
    note: column(['note', 'name', 'title']),
  }
  if (columns.url < 0 || columns.username < 0 || columns.password < 0) {
    throw new Error('password CSV must contain url, username, and password columns')
  }
  const entries = []
  const errors = []
  for (const [index, row] of rows.slice(1).entries()) {
    const line = index + 2
    try {
      const origin = normalizeOrigin(row[columns.url])
      const username = String(row[columns.username] ?? '').trim()
      const password = String(row[columns.password] ?? '')
      if (username === '') throw new Error('missing username')
      if (password === '') throw new Error('missing password')
      const note = columns.note >= 0 ? String(row[columns.note] ?? '').trim() : ''
      entries.push({ line, origin, username, password, ...(note === '' ? {} : { note }) })
    } catch (error) {
      errors.push({ line, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { entries, errors }
}
