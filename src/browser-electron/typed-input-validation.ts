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
    const min = el.min === '' ? NaN : Number(el.min)
    const number = Number(value)
    if (type === 'range') {
      const max = el.max === '' ? NaN : Number(el.max)
      if ((Number.isFinite(min) && number < min) || (Number.isFinite(max) && number > max)) return 'range value ' + number + ' is outside min/max ' + String(el.min || 0) + '/' + String(el.max || 100) + '; choose a value the control can actually hold'
    }
    // An off-step value is silently rounded by the control, so the accepted value would not be
    // the requested one; reject it the same way out-of-range values are rejected.
    const step = el.step === 'any' ? NaN : Number(el.step === '' ? '1' : el.step)
    if (Number.isFinite(step) && step > 0) {
      // The step base is min when set, else the value content attribute, else zero.
      const attr = el.getAttribute('value')
      const base = Number.isFinite(min) ? min : (attr !== null && attr !== '' && Number.isFinite(Number(attr)) ? Number(attr) : 0)
      // Compare in value space: dividing by a tiny step amplifies the subtraction's rounding
      // error past any fixed ratio tolerance, while the reconstruction error stays within a
      // few ulp of the magnitudes involved.
      const nearest = base + Math.round((number - base) / step) * step
      const tolerance = 8 * 2.220446049250313e-16 * Math.max(Math.abs(nearest), Math.abs(base), 1)
      if (Math.abs(number - nearest) > tolerance) return type + ' value ' + number + ' is not a multiple of step ' + String(el.step === '' ? '1' : el.step) + '; choose a value the control can actually hold'
    }
    return ''
  }
  const spec = patterns[type]
  if (spec === undefined) return ''
  return spec[0].test(String(value)) ? '' : type + ' value must use ' + spec[1] + ' format; got ' + JSON.stringify(String(value))
}
`
