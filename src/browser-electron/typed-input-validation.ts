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
    // An off-step value is silently rounded by a slider or makes a number field invalid for
    // submission; reject it the same way out-of-range values are rejected. Float arithmetic
    // cannot decide step alignment (the rounding error grows past any fixed tolerance), so a
    // probe element answers with the browser's own decimal step math: assigning the requested
    // string keeps its decimal fidelity, stepMismatch is exact for number fields, and a range
    // probe rounds at assignment, so any change to the held value means the request was off-grid.
    const probe = document.createElement('input')
    probe.setAttribute('type', type)
    for (const name of ['min', 'max', 'step', 'value']) { const v = el.getAttribute(name); if (v !== null) probe.setAttribute(name, v) }
    probe.value = String(value)
    // HTML number syntax is stricter than Number() (no leading plus, no whitespace), so a
    // string Number() accepts can still sanitize to empty, and empty is never a step mismatch;
    // writing it would silently clear the field, which is exactly what validation exists to prevent.
    if (probe.value === '') return type + ' value ' + JSON.stringify(String(value)) + ' is not valid for a ' + type + ' control; choose a value the control can actually hold'
    if (type === 'number') {
      if (probe.validity.stepMismatch === true) return 'number value ' + number + ' is not a multiple of step ' + String(el.step === '' ? '1' : el.step) + '; choose a value the control can actually hold'
    } else if (probe.value !== '' && Number(probe.value) !== number) {
      return 'range value ' + number + ' is not a multiple of step ' + String(el.step === '' ? '1' : el.step) + '; choose a value the control can actually hold'
    }
    return ''
  }
  const spec = patterns[type]
  if (spec === undefined) return ''
  return spec[0].test(String(value)) ? '' : type + ' value must use ' + spec[1] + ' format; got ' + JSON.stringify(String(value))
}
`
