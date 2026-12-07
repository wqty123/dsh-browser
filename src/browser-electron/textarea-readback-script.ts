/**
 * In-page textarea readback comparison shared by value replacement scripts. Embedded source, not executed in Node.
 * @module dsh-browser/browser-electron/textarea-readback-script
 */
export const TEXTAREA_READBACK_SOURCE = `
      const textareaValueMatches = (actual, expected) => String(actual) === String(expected).replace(/\\r\\n?/g, '\\n')
`
