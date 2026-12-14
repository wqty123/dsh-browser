/**
 * In-page autofill dropdown script shared by the Sidebar guest proxy, native sidebar
 * guests, and the built-in Electron browser. Embedded source, not executed in Node.
 *
 * Security invariant: the dropdown only ever receives non-secret metadata
 * (`id`, `username`, `origin`, `matchKind`). Plaintext passwords are sent into the
 * page exactly once, after the user explicitly picks an account, inside the one-shot
 * fill reply. TOTP codes are display-only one-time codes the user reads anyway.
 *
 * The embedded source must not use template literals: it lives inside a TypeScript
 * template literal, so backticks and '${' sequences would terminate or interpolate
 * the outer literal.
 * @module dsh-browser/browser/autofill-inpage-script
 */

export interface AutofillInpageOptions {
  /** How the page talks to its host: embedder postMessage (proxied sidebar) or a CDP binding. */
  readonly transport: 'postmessage' | 'binding'
  /** Protocol token the host echoes; messages without it are ignored both ways. */
  readonly token: string
  /** Capture pipeline: 'none' (no capture), 'partial' (two-step pairing halves only), 'full' (Electron). */
  readonly capture?: 'none' | 'partial' | 'full'
  /**
   * JS expression evaluated in-page producing an object merged into every outgoing
   * message (e.g. document identity for the proxied guest). Inside the guest runtime
   * closure `{ loadId, documentId }` resolves lexically.
   */
  readonly extras?: string
  /** Guest proxy route; when the page is proxied, the real origin hides in its `u` parameter. */
  readonly proxyRoute?: string
}

function embeddedSource(options: AutofillInpageOptions): string {
  const token = JSON.stringify(options.token).replace(/</gu, '\\u003c')
  const capture = JSON.stringify(options.capture ?? 'none')
  const extras = options.extras ?? 'undefined'
  const proxyRoute = JSON.stringify(options.proxyRoute ?? '').replace(/</gu, '\\u003c')
  const postmessage = options.transport === 'postmessage'
  return `(() => {
  // Proxied sidebar guests are the chrome's direct iframe child (parent === top, but
  // window !== top); native guests and Electron views are their own top-level document.
  // Anything deeper is a nested embedder's document and must never see credentials.
  const framingOk = ${postmessage ? "typeof parent === 'undefined' || typeof top === 'undefined' || parent === top" : "typeof window.top === 'undefined' || window === window.top"};
  if (!framingOk || window.__dshAutofillInpage) return;
  // The guest runtime is installed in whatever the page environment provides; autofill
  // is optional chrome and must never make the host runtime throw at install time.
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function'
    || typeof window.addEventListener !== 'function') return;
  window.__dshAutofillInpage = true;
  window.__dshAutofillRotate = nextToken => { if (typeof nextToken !== 'string' || nextToken === '') return false; TOKEN = nextToken; return true; };
  let TOKEN = ${token};
  const CAPTURE = ${capture};
  const PROXY_ROUTE = ${proxyRoute};
  const BINDING = '__dshBrowserAutofill';
  const TYPE = 'dsh.browser.guest.autofill';
  const CHANNEL_TYPE = 'dsh.browser.guest.autofill.channel';
  const REPLY_TYPE = 'dsh.browser.guest.autofill.reply';
  const attempt = fn => { try { return fn(); } catch {} };
  const extrasFn = () => { const value = (() => { try { return ${extras}; } catch { return undefined; } })(); return value !== null && typeof value === 'object' ? value : {}; };
  let nextRequestId = 1;
  const realUrl = () => {
    try {
      if (PROXY_ROUTE !== '') {
        const here = new URL(location.href);
        if (here.pathname === PROXY_ROUTE) {
          const inner = here.searchParams.get('u');
          if (inner) return new URL(inner).href;
        }
      }
      return location.href;
    } catch { return location.href; }
  };
  const realOrigin = () => { try { return new URL(realUrl()).origin; } catch { return ''; } };
  const timeout = typeof setTimeout === 'function' ? setTimeout : () => 0;
  const interval = typeof setInterval === 'function' ? setInterval : () => 0;
  let hostPort, postToHost;
  ${postmessage ? `try { if (parent !== window && typeof MessageChannel === 'function') { const channel = new MessageChannel(); const portPostMessage = MessagePort.prototype.postMessage; hostPort = channel.port1; postToHost = message => portPostMessage.call(hostPort, message); hostPort.addEventListener('message', event => { handle(event.data); }); hostPort.start(); let targetOrigin = ''; try { targetOrigin = new URL(location.href).origin; } catch {} if (targetOrigin !== '' && targetOrigin !== 'null') parent.postMessage(Object.assign({ type: CHANNEL_TYPE }, extrasFn(), { token: TOKEN }), targetOrigin, [channel.port2]); } } catch {}` : ''}
  const send = message => {
    try {
      const out = Object.assign({ token: TOKEN }, extrasFn(), message);
      ${postmessage
        ? `if (postToHost !== undefined) postToHost(out);`
        : `const binding = window[BINDING]; if (typeof binding === 'function') binding(JSON.stringify(out));`}
    } catch {}
  };

  /* ---------- field classification ---------- */
  const visible = input => input.getClientRects().length > 0;
  const normalizeHint = value => String(value || '').replace(/([a-z])([A-Z])/g, (match, lower, upper, offset, text) => lower === 'e' && (offset === 0 || /[^A-Za-z]/.test(text[offset - 1])) ? match : lower + ' ' + upper).toLowerCase();
  const hintOf = input => normalizeHint([input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' '));
  const hintGroups = input => [
    [input.name, input.id].map(normalizeHint).filter(hint => hint !== ''),
    [input.placeholder, input.getAttribute('aria-label')].map(normalizeHint).filter(hint => hint !== ''),
    [...(input.labels || []), ...String(input.getAttribute('aria-labelledby') || '').split(/\\s+/).slice(0, 8).map(id => document.getElementById(id))]
      .filter(label => label && visible(label)).map(label => normalizeHint(String(label.textContent || '').slice(0, 200))),
  ];
  const autocompleteTokens = input => String(input.autocomplete || '').toLowerCase().split(/[\\s,]+/).filter(Boolean);
  const usableText = input => {
    const type = String(input.type || 'text').toLowerCase();
    return !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file', 'range', 'color'].includes(type);
  };
  const otpGroup = input => {
    const container = input.form || (typeof input.closest === 'function' && input.closest('div,section,fieldset,main')) || document;
    if (!container || typeof container.querySelectorAll !== 'function') return undefined;
    const boxes = [...container.querySelectorAll('input')].filter(box => box.maxLength === 1
      && ['text', 'tel', 'number', ''].includes(String(box.type || 'text').toLowerCase())
      && !box.disabled && !box.readOnly && visible(box));
    return boxes.length >= 4 && boxes.length <= 8 && boxes.includes(input) ? boxes : undefined;
  };
  const isOtp = input => {
    if (!usableText(input) || !visible(input)) return false;
    const hint = hintOf(input);
    if ((input.autocomplete || '').toLowerCase().includes('one-time-code')) return true;
    if (otpGroup(input) !== undefined) return true;
    const numeric = ['numeric', 'tel'].includes(String(input.inputMode || '').toLowerCase()) || ['tel', 'number'].includes(String(input.type || '').toLowerCase());
    return numeric && /otp|totp|2fa|two-factor|two factor|verif|one-time|security[ -]?code|auth[ -]?code/.test(hint);
  };
  const paymentContext = input => {
    const form = input.form;
    if (form === null || form === undefined) return false;
    const fields = typeof form.querySelectorAll === 'function' ? [...form.querySelectorAll('input')] : [];
    if (fields.some(field => autocompleteTokens(field).some(token => token.startsWith('cc-')))) return true;
    const hint = [form.autocomplete, form.name, form.id, form.action, typeof form.className === 'string' ? form.className : '', String(form.textContent || '').slice(0, 500)].join(' ').toLowerCase();
    return /payment|checkout|credit[ -]?card|card|cvv|billing|\u4fe1\u7528\u5361/.test(hint);
  };
  const securityCodeInput = input => {
    if (!paymentContext(input)) return false;
    const type = String(input.type || 'text').toLowerCase();
    const numeric = String(input.inputMode || '').toLowerCase() === 'numeric' || ['tel', 'number'].includes(type);
    if (!numeric) return false;
    const lengthBox = input.maxLength >= 3 && input.maxLength <= 4;
    const value = String(input.value || '').replace(/\\s/g, '');
    return lengthBox || /^\\d{3,4}$/.test(value);
  };
  const paymentInput = input => {
    if (autocompleteTokens(input).some(token => token.startsWith('cc-'))) return true;
    if (securityCodeInput(input)) return true;
    return /credit[ -]?card|card[ -]?(number|code)|cvv|cvc|csc|\u4fe1\u7528\u5361/.test(hintOf(input));
  };
  const sensitiveForm = input => {
    const form = input.form;
    if (form === null || form === undefined) return false;
    const fields = typeof form.querySelectorAll === 'function' ? [...form.querySelectorAll('input')] : [];
    if (fields.some(field => String(field.type || '').toLowerCase() === 'password' || String(field.autocomplete || '').toLowerCase().includes('one-time-code') || autocompleteTokens(field).some(token => token.startsWith('cc-')))) return true;
    const hint = [form.autocomplete, form.name, form.id, form.action, typeof form.className === 'string' ? form.className : '', String(form.textContent || '').slice(0, 500)].join(' ').toLowerCase();
    return /payment|checkout|card|cvv|password|passwd|login|signin|sign-in|log-in|auth|\u767b\u5f55|\u767b\u5165|\u767b\u9646/.test(hint);
  };
  const profileKind = input => {
    if (!(input instanceof HTMLInputElement) || !usableText(input) || !visible(input) || isOtp(input) || paymentInput(input)) return undefined;
    const type = String(input.type || 'text').toLowerCase();
    const tokens = autocompleteTokens(input);
    if (tokens.includes('email')) return 'email';
    if (tokens.some(token => ['tel', 'tel-national', 'tel-local'].includes(token))) return 'tel';
    if (tokens.some(token => ['name', 'given-name', 'family-name', 'additional-name'].includes(token))) return 'name';
    if (tokens.includes('username')) return 'username';
    if (type === 'email') return 'email';
    if (type === 'tel') return 'tel';
    if (tokens.some(token => token === 'street-address' || token.startsWith('address-line') || token.startsWith('address-level'))) return undefined;
    const emailHint = hint => {
      const pattern = /(?<!voic)e-?mail|(^|[^a-z])mail([^a-z]|$)|\u90ae\u7bb1|\u90ae\u4ef6/g;
      let match;
      while ((match = pattern.exec(hint)) !== null) {
        const after = hint.slice(match.index + match[0].length);
        if (!/^[^a-z]*(?:subject|body|message|content|title|template|ing)/.test(after)) return true;
      }
      return false;
    };
    const kindIn = hints => {
      for (const hint of hints) {
        if (/(?:company|organi[sz]ation|business|product|project|file)[ -]?name|\\u516c\\u53f8\\u540d|\\u4f01\\u4e1a\\u540d/.test(hint)) continue;
        if (emailHint(hint)) return 'email';
        if (/phone|mobile|tel(?:ephone)?|\u624b\u673a|\u7535\u8bdd/.test(hint)) return 'tel';
        if (/full[ -]?name|first[ -]?name|last[ -]?name|given[ -]?name|family[ -]?name|holder[ -]?name|\u59d3\u540d|\u540d\u5b57/.test(hint)) return 'name';
        if (/user(?:name)?|account|login|nickname|\u8d26\u53f7|\u8d26\u6237|\u6635\u79f0|\u7528\u6237(?:\u540d)?/.test(hint)) return 'username';
        if (/(^|[^a-z])name([^a-z]|$)/.test(hint)) return 'name';
      }
      return undefined;
    };
    for (const hints of hintGroups(input)) {
      const kind = kindIn([hints.join(' ')]);
      if (kind !== undefined) return kind;
    }
    return undefined;
  };
  const classify = input => {
    if (!(input instanceof HTMLInputElement) || input.disabled || input.readOnly || !visible(input)) return undefined;
    const type = String(input.type || 'text').toLowerCase();
    const ac = String(input.autocomplete || '').toLowerCase();
    if (type === 'password') return ac.includes('new-password') ? 'new-password' : 'password';
    if (isOtp(input)) return 'otp';
    if (!usableText(input)) return undefined;
    const profile = profileKind(input);
    if (profile === undefined) return undefined;
    return profile;
  };
  const scopeOf = control => {
    let node = control;
    for (let depth = 0; node && depth < 12; depth += 1) {
      if (node.tagName === 'FORM') return node;
      node = node.parentNode;
    }
    return document;
  };
  const inputsOf = scope => {
    const root = scope && typeof scope.querySelectorAll === 'function' ? scope : document;
    return [...root.querySelectorAll('input')].filter(input => input instanceof HTMLInputElement);
  };
  const usernameInputIn = scope => {
    const inputs = inputsOf(scope).filter(usableText);
    const hinted = input => /user|email|account|login/.test(hintOf(input));
    let user = inputs.find(hinted) || inputs.find(input => String(input.type || '').toLowerCase() === 'email');
    if (user === undefined && scope !== document) {
      const outside = [...document.querySelectorAll('input')].filter(input => !inputsOf(scope).includes(input) && usableText(input));
      user = outside.find(hinted) || outside[0];
    }
    return user;
  };
  const passwordInputsIn = scope => inputsOf(scope).filter(input => String(input.type || '').toLowerCase() === 'password' && !input.disabled && !input.readOnly && visible(input));
  const setValue = (input, value) => {
    try {
      const proto = Object.getPrototypeOf(input);
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      descriptor.set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch { return false; }
  };

  /* ---------- shadow DOM dropdown ---------- */
  let hostNode;
  let shadow;
  let listNode;
  let boxNode;
  let countNode;
  const svgIcon = kind => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(ns, kind === 'ring' ? 'circle' : 'path');
    if (kind === 'ring') {
      shape.setAttribute('cx', '12'); shape.setAttribute('cy', '12'); shape.setAttribute('r', '10');
    } else shape.setAttribute('d', kind === 'trash' ? 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'
      : kind === 'shield' ? 'M12 2l8 4v6c0 5-8 10-8 10S4 17 4 12V6l8-4Zm-3 9h6v6H9v-6Zm1 0V9a2 2 0 0 1 4 0v2'
        : 'M14 13a6 6 0 1 0-3-3l-9 9v3h3l2-2v-2h2v-2h2l3-3Z');
    svg.appendChild(shape);
    return svg;
  };
  const ui = () => {
    if (hostNode !== undefined && document.documentElement.contains(hostNode)) return { hostNode, shadow, listNode };
    hostNode = document.createElement('div');
    hostNode.setAttribute('data-dsh-autofill', '');
    hostNode.style.cssText = 'position:fixed;z-index:2147483647;display:none;';
    shadow = hostNode.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = ':host{all:initial;color-scheme:light dark}.box{box-sizing:border-box;display:flex;flex-direction:column;font:13px/1.4 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;background:#fff;color:#202124;border:1px solid #d6d8de;border-radius:8px;box-shadow:0 4px 12px #1f232826,0 12px 28px #1f232814;width:100%;max-height:280px;overflow:hidden}'
      + '.header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;padding:9px 12px;background:#f7f8fa;border-bottom:1px solid #e3e4e8;font-size:12px;font-weight:600}.count{flex:none;border:1px solid #d6d8de;border-radius:12px;padding:1px 6px;color:#656a74;font-size:10px;font-weight:400;font-variant-numeric:tabular-nums}'
      + '.list{overflow-y:auto;overscroll-behavior:contain;min-height:0;scrollbar-width:thin}.row{display:flex;align-items:center;gap:10px;min-height:48px;box-sizing:border-box;padding:9px 12px;border-bottom:1px solid #ebecf0;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row:last-child{border-bottom:0}'
      + '.row.active,.row:hover{background:#f0f1f4}'
      + '.main{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}'
      + '.sub{display:block;font-size:11px;color:#747982;overflow:hidden;text-overflow:ellipsis}.icon{width:16px;height:16px;flex:none;color:#747982}'
      + '.tag{font-size:10px;color:#57606a;border:1px solid #d0d7de;border-radius:8px;padding:0 6px;flex:none}'
      + '.remove{display:flex;align-items:center;justify-content:center;width:24px;height:26px;border:0;border-radius:4px;background:transparent;color:#747982;cursor:pointer;padding:0;flex:none}.remove:hover{background:#e3e4e8;color:#202124}.remove svg{width:16px;height:16px}'
      + '.code{font-variant-numeric:tabular-nums;font-weight:600;font-size:17px;letter-spacing:1px}.timer{position:relative;display:grid;place-items:center;width:30px;height:30px;flex:none;color:#747982;font-size:9px;font-variant-numeric:tabular-nums}.timer svg{position:absolute;inset:0;width:30px;height:30px;transform:rotate(-90deg)}'
      + '@media (prefers-color-scheme:dark){.box{background:#202226;color:#f0f1f3;border-color:#41434b;box-shadow:0 4px 12px #0005,0 12px 28px #0003}.header{background:#25272c;border-color:#3a3c43}.count{border-color:#41434b;color:#a7abb4}.row{border-color:#383a41}.row.active,.row:hover{background:#2d3036}.sub,.icon,.timer{color:#a7abb4}.tag{color:#a7abb4;border-color:#474c54}.remove{color:#a7abb4}.remove:hover{background:#383a41;color:#f0f1f3}}';
    shadow.appendChild(style);
    boxNode = document.createElement('div');
    boxNode.className = 'box';
    const header = document.createElement('div');
    header.className = 'header';
    header.textContent = 'Saved Accounts & Keys';
    countNode = document.createElement('span');
    countNode.className = 'count';
    header.appendChild(countNode);
    boxNode.appendChild(header);
    listNode = document.createElement('div');
    listNode.className = 'list';
    listNode.setAttribute('role', 'listbox');
    listNode.setAttribute('aria-label', 'Autofill suggestions');
    boxNode.appendChild(listNode);
    shadow.appendChild(boxNode);
    (document.documentElement || document.body || document).appendChild(hostNode);
    return { hostNode, shadow, listNode };
  };
  const dropdown = { open: false, input: undefined, kind: undefined, items: [], allItems: [], index: 0, requestId: 0, totpRequest: 0, combined: undefined };
  const fillRequests = new Map(); const userEdited = new WeakMap();
  const position = () => {
    if (!dropdown.open || dropdown.input === undefined) return;
    const rect = dropdown.input.getBoundingClientRect();
    const parts = ui();
    const viewport = window.visualViewport;
    const left = viewport ? viewport.offsetLeft : 0;
    const top = viewport ? viewport.offsetTop : 0;
    const width = viewport ? viewport.width : window.innerWidth;
    const height = viewport ? viewport.height : window.innerHeight;
    if (rect.bottom <= top || rect.top >= top + height || rect.right <= left || rect.left >= left + width || !visible(dropdown.input)) { closeDropdown(); return; }
    parts.hostNode.style.width = Math.max(0, Math.min(340, width - 8)) + 'px';
    boxNode.style.maxHeight = '280px';
    const below = Math.max(0, top + height - rect.bottom - 8);
    const above = Math.max(0, rect.top - top - 8);
    const naturalHeight = parts.hostNode.getBoundingClientRect().height;
    const upward = naturalHeight > below && above > below;
    boxNode.style.maxHeight = Math.min(280, upward ? above : below) + 'px';
    const bounds = parts.hostNode.getBoundingClientRect();
    parts.hostNode.style.top = Math.max(top + 4, Math.min(top + height - bounds.height - 4, upward ? rect.top - bounds.height - 4 : rect.bottom + 4)) + 'px';
    parts.hostNode.style.left = Math.max(left + 4, Math.min(left + width - bounds.width - 4, rect.left)) + 'px';
  };
  const closeDropdown = () => {
    dropdown.open = false;
    dropdown.items = [];
    dropdown.allItems = [];
    dropdown.input = undefined;
    dropdown.kind = undefined;
    dropdown.combined = undefined;
    if (hostNode !== undefined) hostNode.style.display = 'none';
  };
  const render = () => {
    const parts = ui();
    countNode.textContent = String(dropdown.allItems.filter(item => item.sort !== 'generate').length) + ' saved';
    parts.listNode.textContent = '';
    dropdown.items.forEach((item, positionIndex) => {
      const row = document.createElement('div');
      row.className = 'row' + (positionIndex === dropdown.index ? ' active' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(positionIndex === dropdown.index));
      const icon = svgIcon(item.sort === 'totp' ? 'shield' : 'key');
      icon.setAttribute('class', 'icon');
      row.appendChild(icon);
      const main = document.createElement('div');
      main.className = 'main';
      if (item.sort === 'account') {
        main.textContent = item.username;
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = item.origin;
        main.appendChild(sub);
      } else if (item.sort === 'totp') {
        const code = document.createElement('span');
        code.className = 'code';
        code.textContent = item.code;
        main.textContent = 'One-time password';
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = item.username;
        main.appendChild(sub);
        row.appendChild(main);
        row.appendChild(code);
        const timer = document.createElement('span');
        timer.className = 'timer';
        timer.textContent = String(Math.max(0, item.remaining)) + 's';
        timer.setAttribute('aria-label', String(Math.max(0, item.remaining)) + ' seconds remaining');
        const ring = svgIcon('ring');
        const progress = ring.querySelector('circle');
        progress.setAttribute('stroke-dasharray', '63');
        progress.setAttribute('stroke-dashoffset', String(63 * (1 - Math.min(1, Math.max(0, item.remaining) / item.period))));
        timer.appendChild(ring);
        row.appendChild(timer);
      } else if (item.sort === 'profile') {
        main.textContent = item.value;
      } else {
        main.textContent = item.label;
        if (item.hint !== undefined) {
          const sub = document.createElement('span');
          sub.className = 'sub';
          sub.textContent = item.hint;
          main.appendChild(sub);
        }
      }
      if (item.sort !== 'totp') row.appendChild(main);
      if (item.sort === 'profile') {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'remove';
        remove.appendChild(svgIcon('trash'));
        remove.setAttribute('aria-label', 'Remove autofill suggestion');
        remove.addEventListener('mousedown', event => {
          if (event.isTrusted === false) return;
          event.preventDefault();
          event.stopPropagation();
          removeProfile(item);
        });
        row.appendChild(remove);
      }
      if (item.sort === 'account' && item.matchKind === 'related') {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = item.origin.replace(/^https?:\\/\\//, '');
        row.appendChild(tag);
      }
      row.addEventListener('mousedown', event => {
        if (event.isTrusted === false) return;
        event.preventDefault();
        choose(item);
      });
      row.addEventListener('mousemove', () => {
        if (dropdown.index !== positionIndex) { dropdown.index = positionIndex; render(); }
      });
      parts.listNode.appendChild(row);
    });
    const active = parts.listNode.children[dropdown.index];
    if (active) active.scrollIntoView({ block: 'nearest' });
  };
  const syncProfileFilter = () => {
    if (dropdown.kind !== 'profile' || dropdown.input === undefined) return;
    const prefix = String(dropdown.input.value || '').trim().toLowerCase();
    const active = dropdown.index >= 0 ? dropdown.items[dropdown.index] : undefined;
    dropdown.items = dropdown.allItems.filter(item => item.sort !== 'profile' || prefix === '' || item.value.toLowerCase().startsWith(prefix)).slice(0, 8);
    dropdown.index = active !== undefined && dropdown.items.includes(active) ? dropdown.items.indexOf(active) : -1;
    if (!dropdown.open) return;
    const parts = ui();
    parts.hostNode.style.display = dropdown.items.length === 0 ? 'none' : 'block';
    render();
    if (dropdown.items.length > 0) position();
  };
  const updateCombined = state => {
    if (dropdown.input !== state.input) return;
    const active = dropdown.index >= 0 ? dropdown.items[dropdown.index] : undefined;
    const items = [...state.accounts, ...state.profiles];
    dropdown.open = items.length > 0;
    dropdown.kind = 'profile';
    dropdown.allItems = items;
    dropdown.items = items.slice(0, 8);
    dropdown.index = active !== undefined && dropdown.items.includes(active) ? dropdown.items.indexOf(active) : -1;
    if (items.length === 0) {
      if (hostNode !== undefined) hostNode.style.display = 'none';
      return;
    }
    const parts = ui();
    parts.hostNode.style.display = 'block';
    syncProfileFilter();
  };
  const openDropdown = (input, kind, items, requestId) => {
    if (items.length === 0) { closeDropdown(); return; }
    const sameInput = dropdown.input === input && dropdown.open;
    dropdown.open = true;
    dropdown.input = input;
    dropdown.kind = kind;
    dropdown.allItems = items;
    dropdown.items = items.slice(0, 8);
    if (!sameInput || dropdown.index >= items.length) dropdown.index = -1;
    dropdown.requestId = requestId;
    const parts = ui();
    parts.hostNode.style.display = 'block';
    if (kind === 'profile') syncProfileFilter();
    else {
      render();
      position();
    }
  };

  /* ---------- fill execution ---------- */
  const fillLogin = (username, password, expectedOrigin, selected) => {
    try {
      if (expectedOrigin !== '' && realOrigin() !== expectedOrigin) return;
      const chosen = selected !== undefined && document.contains(selected) ? selected : undefined; const anchor = chosen !== undefined ? chosen : dropdown.input !== undefined && document.contains(dropdown.input) ? dropdown.input : undefined;
      const scope = anchor !== undefined ? scopeOf(anchor) : document;
      const passwords = passwordInputsIn(scope).length > 0 ? passwordInputsIn(scope) : passwordInputsIn(document);
      const anchorKind = anchor === undefined ? undefined : profileKind(anchor);
      const user = anchor !== undefined && ['email', 'username'].includes(anchorKind) ? anchor : usernameInputIn(scope);
      // Two-step sign-ins show a username-only or password-only step: fill whichever
      // half the step asks for rather than insisting on a complete pair.
      if (passwords.length === 0 && (user === undefined || username === '')) return;
      if (user !== undefined && username !== '') setValue(user, username);
      for (const passwordInput of passwords.slice(0, 1)) {
        setValue(passwordInput, password);
        passwordInput.__dshBrowserAutofilled = true;
        const corrected = event => {
          if (event.isTrusted !== true) return;
          delete passwordInput.__dshBrowserAutofilled;
          passwordInput.removeEventListener('input', corrected, true);
        };
        passwordInput.addEventListener('input', corrected, true);
      }
    } catch {} finally { closeDropdown(); }
  };
  const fillOtp = code => {
    try {
      const digits = String(code || '').replace(/\\D/g, '');
      if (digits === '') return;
      const anchor = dropdown.input;
      if (anchor !== undefined && document.contains(anchor)) {
        const group = otpGroup(anchor);
        if (group !== undefined) {
          group.forEach((box, position) => {
            setValue(box, digits[position] || '');
            if (position < group.length - 1 && digits[position] !== undefined) group[Math.min(position + 1, group.length - 1)].focus();
          });
          if (digits.length >= group.length) group[group.length - 1].focus();
          anchor.focus();
          return;
        }
        setValue(anchor, digits);
      }
    } catch {} finally { closeDropdown(); }
  };
  const fillStrongPassword = password => {
    try {
      const anchor = dropdown.input;
      if (anchor === undefined || !document.contains(anchor)) return;
      const scope = scopeOf(anchor);
      const fields = passwordInputsIn(scope);
      const targets = fields.length > 0 ? fields : [anchor];
      for (const field of targets.slice(0, 2)) setValue(field, password);
    } catch {} finally { closeDropdown(); }
  };

  const fillProfile = value => {
    try {
      const anchor = dropdown.input;
      if (anchor === undefined || !document.contains(anchor)) return;
      setValue(anchor, value);
    } catch {} finally { closeDropdown(); }
  };

  /* ---------- host replies ---------- */
  let networkCapture; const consumeFillInput = data => { const requestId = Number(data.requestId) || 0; const input = fillRequests.get(requestId);
    if (input !== undefined) fillRequests.delete(requestId); return input; };
  const handle = data => {
    try {
      if (data === null || typeof data !== 'object' || data.token !== TOKEN) return;
      if (data.kind === 'accounts') {
        const input = consumeQueryInput(data);
        if (input === undefined || input !== dropdown.input || !document.contains(input)) return;
        const items = (Array.isArray(data.accounts) ? data.accounts : []).slice(0, 8)
          .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.username === 'string')
          .map(entry => ({ sort: 'account', id: entry.id, username: String(entry.username).slice(0, 200), origin: String(entry.origin || '').slice(0, 300), matchKind: entry.matchKind === 'related' ? 'related' : 'exact' }));
        const state = dropdown.combined;
        const replyId = Number(data.requestId) || 0;
        if (state !== undefined && state.input === input && state.accountRequestId === replyId) {
          state.accounts = items;
          updateCombined(state);
          return;
        }
        openDropdown(input, 'login', items, replyId);
        return;
      }
      if (data.kind === 'totp') {
        const input = consumeQueryInput(data);
        if (input === undefined || input !== dropdown.input || !document.contains(input)) return;
        if (typeof data.code !== 'string' || data.code === '') { closeDropdown(); return; }
        openDropdown(input, 'otp', [{ sort: 'totp', code: data.code, username: String(data.username || ''), remaining: Number(data.remaining) || 0, period: Math.max(1, Number(data.period) || 30) }], Number(data.requestId) || 0);
        return;
      }
      if (data.kind === 'profile') {
        const input = consumeQueryInput(data);
        if (input === undefined || input !== dropdown.input || !document.contains(input)) return;
        const items = (Array.isArray(data.entries) ? data.entries : []).slice(0, 20)
          .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.value === 'string')
          .map(entry => ({ sort: 'profile', id: entry.id, value: String(entry.value).slice(0, 300) }));
        const state = dropdown.combined;
        const replyId = Number(data.requestId) || 0;
        if (state !== undefined && state.input === input && state.profileRequestId === replyId) {
          state.profiles = items;
          updateCombined(state);
          return;
        }
        openDropdown(input, 'profile', items, replyId);
        return;
      }
      if (data.kind === 'strong-password') { if (typeof data.password === 'string' && data.password !== '') fillStrongPassword(data.password); return; }
      if (data.kind === 'fill') {
        if (typeof data.username === 'string' && typeof data.password === 'string') fillLogin(data.username, data.password, String(data.origin || ''), consumeFillInput(data));
        return;
      }
      if (data.kind === 'network') { if (typeof networkCapture === 'function') networkCapture(data.method, data.body, data.contentType); return; }
      if (data.kind === 'dismiss') closeDropdown();
    } catch {}
  };
  ${postmessage
    ? ''
    : `window.__dshAutofillDeliver = payload => {
    try {
      const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      handle(data);
    } catch {}
  };`}

  /* ---------- choosing ---------- */
  const choose = item => {
    try {
      if (item.sort === 'account') {
        // Related-site rows are an awareness aid: the password manager contract verifies
        // exact same-origin before any secret moves, so a sibling account can never fill
        // its password here. The username is metadata the dropdown already shows, so
        // filling just it is safe and still saves the user the typing.
        if (item.matchKind === 'related') {
          const anchor = dropdown.input !== undefined && document.contains(dropdown.input) ? dropdown.input : undefined;
          const scope = anchor !== undefined ? scopeOf(anchor) : document;
          const user = usernameInputIn(scope);
          if (user !== undefined) setValue(user, item.username);
          closeDropdown();
          return;
        }
        const requestId = nextRequestId++;
        if (dropdown.input !== undefined) { fillRequests.set(requestId, dropdown.input); if (fillRequests.size > 20) fillRequests.delete(fillRequests.keys().next().value); }
        send({ kind: 'fill', id: item.id, requestId, userGesture: true });
      } else if (item.sort === 'totp') {
        fillOtp(item.code);
      } else if (item.sort === 'profile') {
        fillProfile(item.value);
      } else if (item.sort === 'strong') {
        send({ kind: 'strong-password', requestId: nextRequestId++ });
      }
    } catch {}
  };

  /* ---------- focus and keyboard ---------- */
  const queryInputs = new Map();
  const registerQuery = input => {
    const requestId = nextRequestId++;
    queryInputs.set(requestId, input);
    if (queryInputs.size > 100) queryInputs.delete(queryInputs.keys().next().value);
    return requestId;
  };
  const sendQuery = (message, input) => { const requestId = registerQuery(input); send(Object.assign({}, message, { requestId })); return requestId; };
  const consumeQueryInput = data => { const requestId = Number(data.requestId) || 0; const input = queryInputs.get(requestId); if (input !== undefined) queryInputs.delete(requestId); return input; };
  const removeProfile = item => {
    try {
      send({ kind: 'profile-delete', id: item.id, requestId: nextRequestId++ });
      dropdown.allItems = dropdown.allItems.filter(row => row !== item);
      dropdown.items = dropdown.items.filter(row => row !== item);
      if (dropdown.combined !== undefined) dropdown.combined.profiles = dropdown.combined.profiles.filter(row => row !== item);
      if (dropdown.allItems.length === 0) closeDropdown();
      else syncProfileFilter();
    } catch {}
  };
  const queryFor = (input, kind) => {
    if (['email', 'username'].includes(kind)) {
      const accountRequestId = registerQuery(input);
      const profileRequestId = registerQuery(input);
      dropdown.input = input;
      dropdown.open = dropdown.open && dropdown.input === input;
      dropdown.combined = { input, accountRequestId, profileRequestId, accounts: [], profiles: [] };
      send({ kind: 'query', context: 'login', requestId: accountRequestId });
      send({ kind: 'query', context: 'profile', profileKind: kind, requestId: profileRequestId });
      return;
    }
    if (['tel', 'name'].includes(kind)) {
      dropdown.input = input;
      dropdown.open = dropdown.open && dropdown.input === input;
      dropdown.combined = undefined;
      sendQuery({ kind: 'query', context: 'profile', profileKind: kind }, input);
      return;
    }
    if (kind === 'password') {
      dropdown.input = input;
      dropdown.open = dropdown.open && dropdown.input === input;
      sendQuery({ kind: 'query', context: 'login' }, input);
      return;
    }
    if (kind === 'otp') {
      dropdown.input = input;
      sendQuery({ kind: 'query', context: 'otp' }, input);
      return;
    }
    if (kind === 'new-password') {
      openDropdown(input, 'new-password', [{ sort: 'strong', label: 'Use strong password', hint: 'Generated locally, saved after sign-up' }], 0);
    }
  };
  document.addEventListener('focusin', event => {
    attempt(() => {
      const input = event.target;
      const kind = classify(input);
      if (kind === undefined) { if (dropdown.input !== input) closeDropdown(); return; }
      queryFor(input, kind);
    });
  }, true);
  document.addEventListener('input', event => {
    attempt(() => {
      if (event.isTrusted !== false && event.target instanceof HTMLInputElement) userEdited.set(event.target, String(event.target.value || ''));
      if (dropdown.input === event.target && dropdown.kind === 'profile') syncProfileFilter();
    });
  }, true);
  document.addEventListener('focusout', event => {
    attempt(() => {
      if (dropdown.input !== event.target) return;
      timeout(() => {
        if (document.activeElement !== dropdown.input) closeDropdown();
      }, 180);
    });
  }, true);
  document.addEventListener('keydown', event => {
    attempt(() => {
      if (!dropdown.open) return;
      if (event.key === 'Escape') { closeDropdown(); event.preventDefault(); event.stopPropagation(); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        dropdown.index = dropdown.index < 0
          ? (event.key === 'ArrowDown' ? 0 : dropdown.items.length - 1)
          : (dropdown.index + (event.key === 'ArrowDown' ? 1 : dropdown.items.length - 1)) % dropdown.items.length;
        render();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if ((event.key === 'Enter' || event.key === 'NumpadEnter') && dropdown.index >= 0 && dropdown.items[dropdown.index] !== undefined && dropdown.kind !== undefined) {
        // Nothing is pre-selected: Enter on a fresh dropdown must submit the form as
        // typed, never replace what the user typed with the first suggestion. The fill
        // happens only after the user navigated onto a row (arrows or pointer).
        if (event.isTrusted === false) return;
        if (dropdown.kind === 'otp' || dropdown.kind === 'new-password' || dropdown.input === event.target) {
          choose(dropdown.items[dropdown.index]);
          event.preventDefault();
          event.stopPropagation();
        }
      }
    });
  }, true);
  document.addEventListener('scroll', () => { if (dropdown.open) position(); }, true);
  window.addEventListener('resize', () => { if (dropdown.open) position(); });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => { if (dropdown.open) position(); });
    window.visualViewport.addEventListener('scroll', () => { if (dropdown.open) position(); });
  }

  /* ---------- TOTP countdown refresh ---------- */
  interval(() => {
    try {
      if (!dropdown.open || dropdown.kind !== 'otp') return;
      const item = dropdown.items[0];
      if (item === undefined || item.sort !== 'totp') return;
      item.remaining -= 1;
      if (item.remaining <= 0) {
        if (dropdown.input !== undefined) sendQuery({ kind: 'query', context: 'otp' }, dropdown.input);
        return;
      }
      render();
    } catch {}
  }, 1000);

  /* ---------- otpauth:// 2FA setup detection ---------- */
  const seenOtpauth = new Set();
  const scanOtpauth = () => {
    try {
      if (document.body === null) return;
      const found = new Set();
      const harvest = text => {
        if (typeof text !== 'string' || text.indexOf('otpauth://') < 0) return;
        const matches = text.match(/otpauth:\\/\\/totp\\/?[^\\s"'<>)]{1,400}/g) || [];
        for (const match of matches.slice(0, 4)) found.add(match);
      };
      harvest((document.body.innerText || '').slice(0, 100000));
      for (const anchor of [...document.querySelectorAll('a[href*="otpauth://"]')].slice(0, 10)) harvest(anchor.getAttribute('href'));
      for (const input of [...document.querySelectorAll('input')].slice(0, 100)) harvest(input.value);
      for (const uri of found) {
        if (seenOtpauth.has(uri)) continue;
        seenOtpauth.add(uri);
        send({ kind: 'otpauth', uri });
      }
    } catch {}
  };
  let scanAt = 0;
  const throttledScan = () => {
    const now = Date.now();
    if (now - scanAt < 2000) return;
    scanAt = now;
    scanOtpauth();
  };
  document.addEventListener('click', throttledScan, true);
  document.addEventListener('keydown', throttledScan, true);
  timeout(scanOtpauth, 1500);
  timeout(scanOtpauth, 6000);

  /* ---------- credential capture ---------- */
  if (CAPTURE !== 'none') {
    let intent;
    let profileIntent;
    let lastCapture = '';
    let lastProfileCapture = '';
    const cleanProfileValue = value => String(value || '').replace(/[\\u0000-\\u001f\\u007f]/g, '').replace(/\\s+/g, ' ').trim();
    const luhnLike = value => {
      const digits = String(value || '').replace(/\\D/g, '');
      if (digits.length < 13 || digits.length > 19) return false;
      let sum = 0;
      let doubleDigit = false;
      for (let index = digits.length - 1; index >= 0; index -= 1) {
        let digit = digits.charCodeAt(index) - 48;
        if (doubleDigit) {
          digit *= 2;
          if (digit > 9) digit -= 9;
        }
        sum += digit;
        doubleDigit = !doubleDigit;
      }
      return sum % 10 === 0;
    };
    const sameEnteredValue = (input, kind) => {
      const edited = userEdited.get(input);
      if (edited === undefined) return false;
      const current = String(input.value || '');
      if (edited === current) return true;
      const canonical = value => cleanProfileValue(value).toLowerCase();
      if (canonical(current) !== '' && canonical(edited) === canonical(current)) return true;
      if (kind !== 'tel') return false;
      const digits = value => String(value || '').replace(/\\D/g, '');
      return digits(current) !== '' && digits(edited) === digits(current);
    };
    const profileCandidate = input => {
      const kind = profileKind(input);
      if (kind === undefined || !sameEnteredValue(input, kind)) return undefined;
      const autocomplete = String(input.autocomplete || '').toLowerCase();
      if (autocomplete === 'off' && sensitiveForm(input)) return undefined;
      const value = cleanProfileValue(input.value);
      if (value === '' || value.length > 300 || luhnLike(value)) return undefined;
      return {
        kind,
        value,
        inputType: String(input.type || 'text').toLowerCase(),
        autocomplete,
        otp: isOtp(input),
        payment: paymentInput(input),
        sensitiveForm: sensitiveForm(input),
      };
    };
    const profileEntriesIn = scope => {
      const entries = [];
      const seen = new Set();
      for (const input of inputsOf(scope).slice(0, 100)) {
        const candidate = profileCandidate(input);
        if (candidate === undefined) continue;
        const key = candidate.kind + '\\n' + candidate.value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(candidate);
      }
      return entries.slice(0, 20);
    };
    const sendProfileEntries = entries => {
      try {
        if (entries.length === 0) return;
        const key = entries.map(entry => entry.kind + ':' + entry.value).join('\\n');
        const bucketed = key + '@' + Math.floor(Date.now() / 2000);
        if (lastProfileCapture === bucketed) return;
        lastProfileCapture = bucketed;
        send({ kind: 'profile-record', entries });
      } catch {}
    };
    const captureProfile = scope => {
      try {
        sendProfileEntries(profileEntriesIn(scope && typeof scope.querySelectorAll === 'function' ? scope : document));
      } catch {}
    };
    const rememberProfileIntent = scope => {
      try {
        const entries = profileEntriesIn(scope && typeof scope.querySelectorAll === 'function' ? scope : document);
        if (entries.length > 0) profileIntent = { entries, at: Date.now() };
      } catch {}
    };
    const snapshot = scope => {
      const inputs = inputsOf(scope);
      const passwords = inputs.filter(input => String(input.type || '').toLowerCase() === 'password' && !input.disabled && !input.readOnly && input.value !== '');
      const user = usernameInputIn(scope);
      const username = String(user && user.value || '').trim();
      const usablePasswords = passwords.length === 2 && passwords[0].value === passwords[1].value
        ? [passwords[0]]
        : passwords;
      if (usablePasswords.length === 1) {
        const password = usablePasswords[0];
        if (password.__dshBrowserAutofilled === true) return undefined;
        const secret = String(password.value || '');
        if (secret === '' || secret.length > 1024) return undefined;
        if (username !== '' && username.length <= 512) return { sort: 'full', username, secret };
        if (username === '') return { sort: 'password-only', secret };
        return undefined;
      }
      if (passwords.length === 0 && username !== '' && username.length <= 512) {
        const hinted = user !== undefined && (/user|email|account|login/.test(hintOf(user)) || ['username', 'email'].includes(String(user.autocomplete || '').toLowerCase()) || String(user.type || '').toLowerCase() === 'email');
        if (hinted) return { sort: 'username-only', username };
      }
      return undefined;
    };
    const emit = snap => {
      try {
        const key = snap.sort + ':' + (snap.username || '') + ':' + snap.secret || '';
        const now = Date.now();
        if (lastCapture === key + '@' + Math.floor(now / 2000)) return;
        lastCapture = key + '@' + Math.floor(now / 2000);
        if (snap.sort === 'full') {
          if (CAPTURE === 'full') send({ kind: 'capture', username: snap.username, password: snap.secret });
          return;
        }
        if (snap.sort === 'username-only') send({ kind: 'capture-username', username: snap.username });
        else if (snap.sort === 'password-only') send({ kind: 'capture-password', password: snap.secret });
      } catch {}
    };
    const captureNow = (scope, stored) => {
      try {
        const snap = stored || snapshot(scope);
        if (snap !== undefined) emit(snap);
      } catch {}
    };
    const activator = target => {
      let node = target;
      for (let depth = 0; node && depth < 8; depth += 1) {
        const tag = String(node.tagName || '').toUpperCase();
        const type = String(node.type || '').toLowerCase();
        const role = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase();
        if (!(tag === 'BUTTON' || tag === 'A' || role === 'button' || (tag === 'INPUT' && ['submit', 'button', 'image'].includes(type)))) {
          node = node.parentNode;
          continue;
        }
        const label = [node.textContent, node.value, node.name, node.id, node.title, typeof node.className === 'string' ? node.className : '', node.getAttribute && node.getAttribute('aria-label')].join(' ').toLowerCase();
        const confident = ['submit', 'image'].includes(type) || ['login', 'log in', 'signin', 'sign in', 'continue', 'next', 'submit', '\\u767b\\u5f55', '\\u767b\\u5165', '\\u767b\\u9646'].some(word => label.includes(word));
        return { control: node, confident };
      }
      return undefined;
    };
    document.addEventListener('click', event => {
      attempt(() => {
        const activation = activator(event.composedPath && typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target);
        if (activation === undefined) return;
        const scope = scopeOf(activation.control);
        rememberProfileIntent(scope);
        const snap = snapshot(scope);
        if (snap !== undefined) intent = { snap, confident: activation.confident, at: Date.now() };
      });
    }, true);
    document.addEventListener('keydown', event => {
      attempt(() => {
        if (!['Enter', 'NumpadEnter'].includes(String(event.key || ''))) return;
        const target = event.target;
        if (!['INPUT', 'TEXTAREA'].includes(String(target && target.tagName || '').toUpperCase())) return;
        const scope = scopeOf(target);
        rememberProfileIntent(scope);
        const snap = snapshot(scope);
        if (snap !== undefined) intent = { snap, confident: true, at: Date.now() };
      });
    }, true);
    document.addEventListener('submit', event => {
      attempt(() => {
        const scope = event.target && event.target.tagName === 'FORM' ? event.target : document;
        if (event.isTrusted !== false) {
          captureProfile(scope);
          captureNow(scope);
        }
        intent = undefined;
        profileIntent = undefined;
      });
    }, true);
    attempt(() => {
      const nativeSubmit = HTMLFormElement.prototype.submit;
      HTMLFormElement.prototype.submit = function() {
        try { captureProfile(this); captureNow(this); } catch {}
        intent = undefined;
        profileIntent = undefined;
        return nativeSubmit.call(this);
      };
    });
    const bodyText = body => {
      try {
        if (typeof body === 'string') return body;
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
        if (typeof FormData !== 'undefined' && body instanceof FormData) return [...body.entries()].map(([, value]) => typeof value === 'string' ? value : '').join(' ');
        if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
        if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(body) && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
      } catch {}
      return '';
    };
    const encodedVariants = value => {
      const escaped = encodeURIComponent(value);
      const formEscaped = escaped.replace(/[!'()~]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
      const jsonEscaped = JSON.stringify(value).slice(1, -1);
      return [value, escaped, formEscaped, escaped.replace(/%20/g, '+'), formEscaped.replace(/%20/g, '+'), jsonEscaped];
    };
    const bodyConfirms = (body, snap) => {
      const text = bodyText(body);
      if (text === '') return false;
      if (snap.secret !== undefined && encodedVariants(snap.secret).some(value => value !== '' && text.includes(value))) return true;
      return snap.username !== undefined && encodedVariants(snap.username).some(value => value !== '' && text.includes(value));
    };
    const bodyValues = (body, contentType) => {
      try {
        if (typeof contentType === 'string' && /multipart\\/form-data/i.test(contentType) && typeof body === 'string') { const multipart = []; const fields = body.matchAll(/name="[^"]*"[^\\r\\n]*\\r?\\n\\r?\\n([\\s\\S]*?)(?=\\r?\\n--|$)/g);
          for (const field of fields) if (typeof field[1] === 'string') multipart.push(field[1]); if (multipart.length > 0) return multipart; }
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return [...body.values()]; if (typeof FormData !== 'undefined' && body instanceof FormData) return [...body.values()].filter(value => typeof value === 'string');
      } catch {}
      const text = bodyText(body);
      if (text === '') return [];
      try {
        const parsed = JSON.parse(text); const values = [];
        const collect = value => {
          if (typeof value === 'string') values.push(value);
          else if (typeof value === 'number' && Number.isFinite(value)) values.push(String(value));
          else if (Array.isArray(value)) value.slice(0, 100).forEach(collect);
          else if (value !== null && typeof value === 'object') Object.values(value).slice(0, 100).forEach(collect);
        };
        collect(parsed);
        if (values.length > 0) return values.slice(0, 200);
      } catch {}
      if (text.includes('=')) {
        try {
          const values = [...new URLSearchParams(text).values()].filter(value => value !== '');
          if (values.length > 0) return values;
        } catch {}
      }
      return [text];
    };
    const sameSubmittedProfileValue = (submitted, entry) => {
      const canonical = value => cleanProfileValue(value).toLowerCase();
      if (canonical(submitted) !== '' && canonical(submitted) === canonical(entry.value)) return true;
      if (entry.kind !== 'tel') return false;
      const digits = value => String(value || '').replace(/\\D/g, '');
      return digits(submitted) !== '' && digits(submitted) === digits(entry.value);
    };
    const profileBodyEntries = (body, entries, contentType) => {
      const submitted = bodyValues(body, contentType);
      if (submitted.length === 0) return [];
      return entries.filter(entry => submitted.some(value => sameSubmittedProfileValue(value, entry)));
    };
    const captureNetwork = (method, body, contentType) => {
      try {
        if (!['POST', 'PUT', 'PATCH'].includes(String(method || 'GET').toUpperCase())) return;
        const now = Date.now();
        const currentProfile = profileIntent;
        if (currentProfile !== undefined) {
          if (now - currentProfile.at > 5000) profileIntent = undefined;
          else {
            const confirmed = profileBodyEntries(body, currentProfile.entries, contentType);
            if (confirmed.length > 0) {
              const remaining = currentProfile.entries.filter(entry => !confirmed.includes(entry));
              profileIntent = remaining.length > 0 ? { entries: remaining, at: currentProfile.at } : undefined;
              sendProfileEntries(confirmed);
            }
          }
        }
        const current = intent;
        if (current === undefined || now - current.at > 5000) return;
        if (bodyConfirms(body, current.snap)) {
          intent = undefined;
          captureNow(undefined, current.snap);
        }
      } catch {}
    }; networkCapture = captureNetwork;
    attempt(() => {
      const nativeFetch = window.fetch;
      if (typeof nativeFetch === 'function') {
        window.fetch = function(input, init) {
          try {
            const body = init && init.body !== undefined ? init.body : (typeof Request !== 'undefined' && input instanceof Request ? input : undefined);
            captureNetwork((init && init.method) || (typeof Request !== 'undefined' && input instanceof Request ? input.method : undefined) || 'GET', body);
          } catch {}
          return nativeFetch.apply(this, arguments);
        };
      }
    });
    attempt(() => {
      const open = XMLHttpRequest.prototype.open;
      const sendXhr = XMLHttpRequest.prototype.send;
      const methods = new WeakMap();
      XMLHttpRequest.prototype.open = function(method, url, ...args) {
        methods.set(this, String(method || 'GET').toUpperCase());
        return open.call(this, method, url, ...args);
      };
      XMLHttpRequest.prototype.send = function(...args) {
        try { captureNetwork(methods.get(this) || 'GET', args[0]); } catch {}
        return sendXhr.apply(this, args);
      };
    });
  }
})();`
}

/** In-page autofill dropdown + capture source for one injection surface. */
export function autofillInpageScript(options: AutofillInpageOptions): string {
  return embeddedSource(options)
}
