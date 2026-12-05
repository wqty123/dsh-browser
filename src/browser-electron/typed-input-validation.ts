/**
 * Shared in-page validation for typed input values used by setValue and batch fill.
 * It is embedded source, not executed in Node.
 * @module dsh-browser/browser-electron/typed-input-validation
 */
export const TYPED_INPUT_VALIDATION_SOURCE = `
const typedValueError = (el, type, value) => {
  const patterns = {
    date: [/^\\d{4}-\\d{2}-\\d{2}$/, 'YYYY-MM-DD'],
    month: [/^\\d{4}-\\d{2}$/, 'YYYY-MM'],
    week: [/^\\d{4}-W\\d{2}$/, 'YYYY-Www'],
    time: [/^\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,3})?)?$/, 'HH:MM or HH:MM:SS'],
    'datetime-local': [/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,3})?)?$/, 'YYYY-MM-DDTHH:MM'],
  }
  if (type === 'number' || type === 'range') {
    if (String(value).trim() === '' || !Number.isFinite(Number(value))) return type + ' value must be numeric; got ' + JSON.stringify(String(value))
    if (type === 'range') {
      const min = el.min === '' ? NaN : Number(el.min)
      const max = el.max === '' ? NaN : Number(el.max)
      const number = Number(value)
      if ((Number.isFinite(min) && number < min) || (Number.isFinite(max) && number > max)) return 'range value ' + number + ' is outside min/max ' + String(el.min || 0) + '/' + String(el.max || 100) + '; choose a value the control can actually hold'
    }
    return ''
  }
  const spec = patterns[type]
  if (spec === undefined) return ''
  return spec[0].test(String(value)) ? '' : type + ' value must use ' + spec[1] + ' format; got ' + JSON.stringify(String(value))
}
`
