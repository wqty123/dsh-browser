/**
 * In-page form submission helper shared by value replacement scripts. Embedded source, not executed in Node.
 * @module dsh-browser/browser-electron/form-submit-script
 */
export const REQUEST_SUBMIT_SOURCE = `
      const requestFormSubmit = (form) => {
        let fired = false
        const root = typeof form.getRootNode === 'function' ? form.getRootNode() : document
        const listener = () => { fired = true }
        const canListen = root && typeof root.addEventListener === 'function'
        if (canListen) root.addEventListener('submit', listener, { capture: true, once: true })
        try { form.requestSubmit() } catch { fired = false }
        if (canListen) root.removeEventListener('submit', listener, { capture: true })
        return fired
      }
`
