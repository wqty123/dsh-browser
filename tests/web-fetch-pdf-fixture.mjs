import { webFetchTools } from '../lib/tool-browser/tools-web-fetch.js'

export function pdfFixture(pages) {
  const escapePdf = value => value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kids = []
  pages.forEach((lines, index) => {
    const pageObject = 4 + index * 2
    const contentObject = pageObject + 1
    kids.push(`${pageObject} 0 R`)
    const operations = lines.map(line => `0 -24 Td (${escapePdf(line)}) Tj`).join('\n')
    const content = `BT /F1 16 Tf 72 744 Td\n${operations}\nET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`)
    objects.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`)
  })
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`
  const infoObject = objects.length + 1
  objects.push('<< /Title (Readable PDF fixture) >>')
  let output = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, body] of objects.entries()) {
    offsets.push(output.length)
    output += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  const xref = output.length
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) output += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoObject} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(output, 'latin1')
}

export function webFetchToolset() {
  return new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
}
