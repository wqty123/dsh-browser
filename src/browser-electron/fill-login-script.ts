/** Fixed saved-login fill script. The secret exists only inside the provider-owned fill operation. */
export function fillLoginScript(username: string, password: string, expectedOrigin: string): string {
  return `(() => {
    const spec = { username: ${JSON.stringify(username)}, password: ${JSON.stringify(password)} };
    if (new URL(location.href).origin !== ${JSON.stringify(expectedOrigin)}) return { filled: 0, reason: 'origin-changed' };
    const visible = input => input.getClientRects().length > 0;
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(input => !input.disabled && !input.readOnly && visible(input));
    if (passwords.length === 0) return { filled: 0, reason: 'password-field-not-found' };
    if (new Set(passwords.map(input => input.form || input)).size > 1) return { filled: 0, reason: 'multiple-password-forms' };
    const passwordInput = passwords[0];
    const form = passwordInput.form || document;
    if (passwordInput.form && new URL(passwordInput.form.action, location.href).origin !== location.origin) return { filled: 0, reason: 'cross-origin-form-action' };
    if (passwordInput.form && [...passwordInput.form.querySelectorAll('button,input[type="submit"],input[type="button"],input[type="image"]')].some(control => control.formAction && new URL(control.formAction, location.href).origin !== location.origin)) return { filled: 0, reason: 'cross-origin-form-action' };
    const usable = input => !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(String(input.type || 'text').toLowerCase());
    const hint = input => [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' ').toLowerCase();
    const inputs = [...form.querySelectorAll('input')].filter(usable);
    const userInput = inputs.find(input => /user|email|account|login/.test(hint(input))) || inputs[0];
    const set = (input, value) => {
      if (!input) return false;
      const proto = Object.getPrototypeOf(input);
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      descriptor.set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    let filled = 0;
    if (set(userInput, spec.username)) filled += 1;
    if (set(passwordInput, spec.password)) filled += 1;
    spec.password = '';
    return { filled, username: userInput !== undefined, password: true, submitted: false };
  })()`
}
