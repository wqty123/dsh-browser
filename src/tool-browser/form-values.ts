/**
 * Shared form value validation and coercion.
 * @module dsh-browser/tool-browser/form-values
 */

/** True for the JSON scalar values an input control can intentionally receive. */
export function isFillValue(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
}

/** Validate a form value, keeping numeric-looking strings lossless. */
export function parseFillValue(v: unknown): string | number | boolean {
  if (!isFillValue(v)) throw new Error(`value must be a string, number, or boolean (got ${JSON.stringify(v)})`)
  if (v === 'true') return true
  if (v === 'false') return false
  // Deliberately NOT coerced to a number. Callers pass account numbers, postcodes and
  // zero-padded ids through here: "007" became "7" and "1e3" became "1000", which silently
  // rewrote the value they meant to type. A numeric-looking string is a string; pass a real
  // number when the control expects one.
  return v
}
