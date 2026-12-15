import { guestReferenceHandlerScript } from '../browser-reference/page-script.ts'
import { guestStorageScript, type GuestStorageConfig } from './guest-storage-runtime.ts'
import { guestCssRuntimeScript } from './guest-css-runtime.ts'
import { GUEST_ACCESS_PARAM, GUEST_DOWNLOAD_PARAM, GUEST_ROUTE } from '../../assets/browser-policy.mjs'
import { autofillInpageScript } from '../browser/autofill-inpage-script.ts'

/** Early, self-contained interception for documents served from the guest proxy. */
export function guestRuntimeScript(pageUrl: string, storage?: GuestStorageConfig, referrerPolicy = '', accessToken = '', mintedId = ''): string {
  return `(() => {
  if (window.__dshGuestRuntime) return;
  window.__dshGuestRuntime = true;
  let real = ${JSON.stringify(pageUrl).replace(/</gu, '\\u003c')};
  const route = ${JSON.stringify(GUEST_ROUTE)};
  const downloadParam = ${JSON.stringify(GUEST_DOWNLOAD_PARAM)};
  const accessParam = ${JSON.stringify(GUEST_ACCESS_PARAM)};
  const attempt = fn => { try { return fn(); } catch {} };
  attempt(() => {
    // A sandboxed opaque guest exposes IndexedDB on Chromium but open() then throws a
    // SecurityError. Feature-detection fallbacks key off the API being absent, so hiding it is
    // more compatible than leaving a guaranteed-throwing object behind.
    for (const name of ['indexedDB', 'webkitIndexedDB', 'mozIndexedDB', 'msIndexedDB']) {
      try { Object.defineProperty(window, name, { configurable: true, writable: true, value: undefined }); }
      catch { try { window[name] = undefined; } catch {} }
    }
  });
  attempt(() => {
    const cache = { match: async () => undefined, matchAll: async () => [], keys: async () => [],
      add: async () => {}, addAll: async () => {}, put: async () => {}, delete: async () => false };
    const caches = { open: async () => cache, match: async () => undefined, has: async () => false,
      delete: async () => false, keys: async () => [] };
    Object.defineProperty(window, 'caches', { configurable: true, enumerable: true, get: () => caches });
  });
  ${storage === undefined ? '' : 'attempt(() => { ' + guestStorageScript(storage, 'accessToken') + ' });'}
  const storageContext = ${JSON.stringify(storage?.context ?? '')};
  let accessToken = ${JSON.stringify(accessToken).replace(/</gu, '\\u003c')};
  const mobileLayout = attempt(() => new URL(location.href).searchParams.get('mobile') === '1') === true;
  if (mobileLayout) attempt(() => {
    const mobileUserAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    Object.defineProperty(window.navigator, 'userAgent', { configurable: true, get: () => mobileUserAgent });
  });
  const contextual = value => {
    if (!storageContext && !accessToken && !mobileLayout) return value;
    const url = new URL(value, location.href);
    if (storageContext) url.searchParams.set('storage-context', storageContext);
    if (accessToken) url.searchParams.set(accessParam, accessToken);
    if (mobileLayout) url.searchParams.set('mobile', '1');
    return value.startsWith('/') ? url.pathname + url.search + url.hash : url.href;
  };
  const realURL = value => {
    const raw = String(value);
    const proxyURL = new URL(raw, location.origin + '/');
    if (proxyURL.origin === location.origin && proxyURL.pathname === route) {
      const inner = proxyURL.searchParams.get('u');
      if (inner) return new URL(inner);
    }
    const own = raw === '' || /^[?#]/.test(raw) ? undefined : new URL(raw, location.href);
    if (own && own.origin === location.origin && own.pathname === route && !own.searchParams.has('u')) {
      const url = new URL(real);
      url.search = own.search;
      url.hash = own.hash;
      return url;
    }
    let url = new URL(raw, real);
    if (url.origin === location.origin) {
      url = new URL(url.pathname + url.search + url.hash, new URL(real).origin);
    }
    return url;
  };
  const toProxy = value => {
    try {
      const raw = String(value);
      const hostURL = new URL(raw, location.origin + '/');
      if (hostURL.origin === location.origin && hostURL.pathname === route) return contextual(raw);
      const url = realURL(raw);
      return /^https?:$/.test(url.protocol) ? contextual(route + '?u=' + encodeURIComponent(url.href)) : raw;
    } catch { return value; }
  };
  window.__dshGuestToProxy = toProxy;
  const locationFacade = {
    assign: value => location.assign(toProxy(value)),
    replace: value => location.replace(toProxy(value)),
    toString: () => real,
  };
  const realParts = () => new URL(real);
  const navigatePart = (part, value) => {
    const url = realParts();
    url[part] = String(value);
    location.assign(toProxy(url.href));
  };
  for (const part of ['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
    Object.defineProperty(locationFacade, part, {
      configurable: true,
      enumerable: true,
      get: () => realParts()[part],
      set: value => navigatePart(part, value),
    });
  }
  Object.defineProperty(locationFacade, 'origin', { configurable: true, enumerable: true, get: () => realParts().origin });
  Object.defineProperty(locationFacade, 'href', {
    configurable: true,
    enumerable: true,
    get: () => real,
    set: value => location.assign(toProxy(value)),
  });
  // Chromium's Location object is unforgeable, so proxied scripts are source-rewritten to use
  // this facade for direct location reads and navigation. The facade itself deliberately uses
  // the native methods after converting the target back into the proxy.
  window.__dshGuestLocation = locationFacade;
  attempt(() => {
    window.__dshGuestWindow = new Proxy({}, {
      get: (_, key) => key === 'location' ? locationFacade : Reflect.get(window, key),
      has: (_, key) => key === 'location' || key in window,
    });
  });
  const policies = ['no-referrer', 'no-referrer-when-downgrade', 'origin', 'origin-when-cross-origin', 'same-origin', 'strict-origin', 'strict-origin-when-cross-origin', 'unsafe-url'];
  const referrerPolicy = override => {
    if (policies.includes(override)) return override;
    const metas = attempt(() => [...document.querySelectorAll('meta[name="referrer" i]')]) || [];
    const last = value => String(value || '').split(',').map(item => item.trim().toLowerCase()).reverse().find(item => policies.includes(item));
    for (const meta of metas.reverse()) {
      const token = last(meta.content);
      if (token) return token;
    }
    return last(${JSON.stringify(referrerPolicy).replace(/</gu, '\\u003c')}) || '';
  };
  const requestInit = ['body', 'cache', 'credentials', 'duplex', 'headers', 'integrity', 'keepalive', 'method', 'mode', 'priority', 'redirect', 'referrer', 'referrerPolicy', 'signal', 'window'];
  const refererHeaders = (set, override) => {
    set('x-dsh-guest-referer', real);
    const policy = referrerPolicy(override);
    if (policy) set('x-dsh-guest-referrer-policy', policy);
  };
  const nativeFetch = window.fetch && window.fetch.bind(window);
  window.__dshGuestFetch = nativeFetch;
  attempt(() => {
    window.fetch = (input, init) => {
      try {
        const isRequest = input instanceof Request;
        const url = toProxy(isRequest ? input.url : input);
        if (!/^https?:$/.test(new URL(url, location.href).protocol)) return nativeFetch(input, init);
        const headers = new Headers(init && init.headers || (isRequest ? input.headers : undefined));
        headers.set('x-dsh-guest-headers', [...headers.keys()].filter(name => !name.startsWith('x-dsh-')).join(','));
        headers.set('x-dsh-guest-sub', '1');
        const source = init && requestInit.some(name => init[name] !== undefined) ? init : isRequest ? input : {};
        refererHeaders((name, value) => headers.set(name, value), source.referrer === '' ? 'no-referrer' : source.referrerPolicy || '');
        const options = Object.assign({}, init, { headers, mode: 'cors', credentials: 'omit' });
        const body = init && init.body !== undefined ? init.body : isRequest ? input : undefined;
        credentialNetwork((init && init.method) || (isRequest ? input.method : undefined) || source.method || 'GET', body);
        return nativeFetch(isRequest ? new Request(new URL(url, location.href), input) : url, options);
      } catch (error) { return Promise.reject(error); }
    };
  });
  attempt(() => {
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;
    const header = XMLHttpRequest.prototype.setRequestHeader;
    const names = new WeakMap();
    const methods = new WeakMap();
    XMLHttpRequest.prototype.open = function(method, url, ...args) {
      const result = open.call(this, method, toProxy(url), ...args);
      names.set(this, new Set());
      methods.set(this, String(method || 'GET').toUpperCase());
      attempt(() => this.setRequestHeader('x-dsh-guest-sub', '1'));
      attempt(() => refererHeaders((name, value) => this.setRequestHeader(name, value)));
      return result;
    };
    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
      const result = header.call(this, name, value);
      const key = String(name).toLowerCase();
      if (!key.startsWith('x-dsh-')) names.get(this)?.add(key);
      return result;
    };
    XMLHttpRequest.prototype.send = function(...args) {
      this.withCredentials = false;
      credentialNetwork(methods.get(this) || 'GET', args[0]);
      header.call(this, 'x-dsh-guest-headers', [...(names.get(this) || [])].join(','));
      return send.apply(this, args);
    };
  });
  attempt(() => {
    navigator.sendBeacon = (url, data) => {
      try {
        const headers = { 'x-dsh-guest-sub': '1' };
        refererHeaders((name, value) => { headers[name] = value; });
        nativeFetch(toProxy(url), { method: 'POST', body: data, keepalive: true, headers }).catch(() => {});
        return true;
      } catch { return false; }
    };
  });
  let childRequestId = 0;
  const childError = code => {
    const error = new Error(code + ': this sidebar supports URL-only tabs, not native child windows or opener relationships');
    error.name = 'NotSupportedError'; error.code = code;
    return error;
  };
  const childRequest = (mode, url) => {
    if (loadId === undefined) throw childError('sidebar-tab-owner-not-ready');
    parent.postMessage({ type: 'dsh.browser.guest.child.request', loadId, requestId: ++childRequestId, mode, url }, '*');
  };
  const nativeChild = url => {
    attempt(() => childRequest('native-opener', url));
    throw childError('BROWSER_NATIVE_CHILD_UNAVAILABLE');
  };
  const detached = features => String(features || '').split(',').some(feature => {
    const [key, value] = feature.trim().toLowerCase().split(/\\s*=\\s*/);
    return ['noopener', 'noreferrer'].includes(key) && !['0', 'no', 'false'].includes(value);
  });
  attempt(() => { window.open = (url, target = '_blank', features = '') => {
    const name = String(target || '_blank').toLowerCase();
    if (name !== '_self' && (name !== '_blank' || !detached(features))) return nativeChild(String(url || ''));
    const next = realURL(url == null || String(url) === '' ? 'about:blank' : url);
    if (!/^https?:$/.test(next.protocol)) throw childError('invalid-child-url');
    if (name === '_self') { location.assign(toProxy(next.href)); return window; }
    childRequest('url-only', next.href);
    return null;
  }; });
  for (const name of ['pushState', 'replaceState']) attempt(() => {
    const original = history[name];
    const reason = name === 'pushState' ? 'push' : 'replace';
    history[name] = function(state, title, url) {
      if (url == null) {
        const result = original.call(this, state, title, url);
        if (name === 'pushState') report(reason);
        return result;
      }
      const next = attempt(() => realURL(url));
      // A document can never history-navigate across origins in a real browser, and the
      // proxy document's effective origin is its upstream one: rewriting the upstream
      // origin here is how a hostile page would impersonate another site, so it throws
      // the same SecurityError instead of moving the tracked real URL onto it.
      if (next !== undefined && next.origin !== new URL(real).origin) {
        throw typeof DOMException === 'function' ? new DOMException('Cannot pushState or replaceState to a different origin', 'SecurityError') : new Error('Cannot pushState or replaceState to a different origin');
      }
      const result = original.call(this, state, title, toProxy(url));
      if (next && /^https?:$/.test(next.protocol)) real = next.href;
      report(reason);
      return result;
    };
  });
  let loadId;
  const mintedDocumentId = ${JSON.stringify(mintedId)};
  const documentId = mintedDocumentId !== '' ? mintedDocumentId : String(Date.now()) + ':' + String(Math.random());
  let referenceRequestId = 0;
  const reference = ${guestReferenceHandlerScript()};
  const cloneAutomationValue = value => {
    if (value === undefined) return null;
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    if (typeof value === 'bigint') return String(value);
    try {
      const text = JSON.stringify(value);
      return text === undefined ? null : JSON.parse(text);
    } catch {
      try { return String(value); } catch { return null; }
    }
  };
  const runAutomation = spec => {
    if (!spec || typeof spec.script !== 'string' || spec.script.length === 0 || spec.script.length > 200000) throw new Error('invalid automation script');
    const args = Array.isArray(spec.args) ? spec.args.slice(0, 20) : [];
    const body = /^\s*return\b/.test(spec.script) ? spec.script : 'return (' + spec.script + ')';
    let value;
    try {
      value = Function(body).apply(null, args);
    } catch (error) {
      return { exception: String(error && error.stack || error).slice(0, 2000) };
    }
    return Promise.resolve(value).then(
      resolved => ({ value: cloneAutomationValue(resolved) }),
      error => ({ exception: String(error && error.stack || error).slice(0, 2000) }),
    );
  };
  const autoFilledPasswords = new WeakSet();
  const fillLogin = spec => {
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(input => !input.disabled && !input.readOnly);
    if (passwords.length === 0) return { filled: 0, reason: 'password-field-not-found' };
    const password = passwords[0];
    const form = password.form || document;
    const textish = input => {
      const type = String(input.type || 'text').toLowerCase();
      return !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(type);
    };
    const hint = input => [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' ').toLowerCase();
    const inputs = [...form.querySelectorAll('input')].filter(textish);
    const user = inputs.find(input => /user|email|account|login/.test(hint(input))) || inputs[0];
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
    if (set(user, spec.username)) filled += 1;
    if (set(password, spec.password)) {
      autoFilledPasswords.add(password);
      if (typeof password.addEventListener === 'function') {
        const corrected = event => {
          if (event.isTrusted !== true) return;
          autoFilledPasswords.delete(password);
          password.removeEventListener('input', corrected, true);
        };
        password.addEventListener('input', corrected, true);
      }
      filled += 1;
    }
    return { filled, username: user !== undefined, password: true, submitted: false };
  };
  const navType = () => {
    const entry = attempt(() => performance.getEntriesByType && performance.getEntriesByType('navigation')[0]);
    return entry && typeof entry.type === 'string' ? entry.type : undefined;
  };
  attempt(() => window.addEventListener('keydown', event => {
    if (event.isTrusted !== true || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = String(event.key || '').toLowerCase();
    let shortcut;
    if (key === 'f') shortcut = 'find';
    else if (key === '+' || key === '=') shortcut = 'zoom-in';
    else if (key === '-' || key === '_') shortcut = 'zoom-out';
    else if (key === '0') shortcut = 'zoom-reset';
    if (shortcut === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    parent.postMessage({ type: 'dsh.browser.guest.chrome.shortcut', shortcut }, '*');
  }, true));
  const report = (reason) => attempt(() => {
    // A nested guest's parent is another embedder, not the browser chrome, and the chrome ignores
    // reports whose source is not the owned frame. Emitting one anyway would hand this document's
    // server-minted identity to the embedder, which could then claim it for its own frame — the
    // identity is exactly what the chrome verifies credential decisions against.
    if (typeof parent !== 'undefined' && typeof top !== 'undefined' && parent !== top) return;
    const navigationType = navType();
    parent.postMessage({
      type: 'dsh.browser.guest.navigation',
      url: real,
      depth: history.length,
      loadId,
      documentId,
      ready: document.readyState !== 'loading',
      ...(typeof reason === 'string' && reason ? { reason } : {}),
      ...(navigationType ? { navigationType } : {}),
    }, '*');
  });
  const findState = { query: '', active: 0, ranges: [], matches: 0, dirty: false };
  const clearFindHighlights = () => {
    attempt(() => {
      if (window.CSS && CSS.highlights) {
        CSS.highlights.delete('dsh-browser-find');
        CSS.highlights.delete('dsh-browser-find-current');
      }
    });
  };
  const collectFindRanges = query => {
    const needle = String(query || '').toLowerCase().replace(/\\u03c2/gu, '\\u03c3');
    const ranges = [];
    if (!needle || !document.body) return { ranges, matches: 0 };
    let matches = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const element = node.parentElement;
        if (!element || element.closest('script,style,noscript,template,[hidden],[aria-hidden="true"]')) return NodeFilter.FILTER_REJECT;
        if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ checkVisibilityCSS: true })) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const raw = String(node.data || '');
      let text = '';
      const starts = [];
      const ends = [];
      for (let at = 0; at < raw.length;) {
        const character = String.fromCodePoint(raw.codePointAt(at));
        const folded = character.toLowerCase().replace(/\\u03c2/gu, '\\u03c3');
        for (let offset = 0; offset < folded.length; offset++) {
          starts[text.length + offset] = at;
          ends[text.length + offset + 1] = at + character.length;
        }
        text += folded;
        at += character.length;
      }
      starts[text.length] = raw.length;
      let at = 0;
      while (at <= text.length) {
        const index = text.indexOf(needle, at);
        if (index < 0) break;
        matches += 1;
        if (ranges.length < 1000) {
          const range = document.createRange();
          range.setStart(node, starts[index] ?? 0);
          range.setEnd(node, ends[index + needle.length] ?? raw.length);
          ranges.push(range);
        }
        at = index + Math.max(1, needle.length);
      }
    }
    return { ranges, matches };
  };
  const paintFindHighlights = (ranges, active) => {
    attempt(() => {
      if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
      let style = document.getElementById('dsh-browser-find-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'dsh-browser-find-style';
        style.textContent = '::highlight(dsh-browser-find){background-color:rgba(255,213,79,.45);color:inherit}::highlight(dsh-browser-find-current){background-color:rgba(255,143,0,.75);color:inherit}';
        (document.head || document.documentElement).appendChild(style);
      }
      const inactive = ranges.filter((range, index) => index + 1 !== active);
      const current = active > 0 && ranges[active - 1] ? [ranges[active - 1]] : [];
      CSS.highlights.set('dsh-browser-find', new Highlight(...inactive));
      CSS.highlights.set('dsh-browser-find-current', new Highlight(...current));
    });
  };
  const performFind = spec => {
    const query = String(spec && spec.query || '').slice(0, 512);
    const direction = spec && spec.direction === 'backward' ? 'backward' : 'forward';
    clearFindHighlights();
    if (!query) {
      findState.query = '';
      findState.active = 0;
      findState.ranges = [];
      findState.matches = 0;
      findState.dirty = false;
      attempt(() => window.getSelection()?.removeAllRanges());
      return { matches: 0, active: 0 };
    }
    const foundRanges = findState.query === query && findState.dirty !== true && spec.restart !== true
      ? { ranges: findState.ranges, matches: findState.matches }
      : collectFindRanges(query);
    if (foundRanges.matches === 0) {
      findState.query = query;
      findState.active = 0;
      findState.ranges = [];
      findState.matches = 0;
      findState.dirty = false;
      return { matches: 0, active: 0 };
    }
    const previousActive = spec.restart === true ? 0 : findState.query === query ? findState.active : 0;
    if (spec.restart === true) attempt(() => window.getSelection()?.removeAllRanges());
    const selected = typeof window.find === 'function' && window.find(query, false, direction === 'backward', true);
    if (!selected) {
      findState.query = query;
      findState.active = 0;
      findState.ranges = foundRanges.ranges;
      findState.matches = foundRanges.matches;
      findState.dirty = false;
      return { matches: foundRanges.matches, active: 0 };
    }
    let active = 0;
    const selection = window.getSelection();
    const selectedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : undefined;
    if (selectedRange) {
      for (let index = 0; index < foundRanges.ranges.length; index++) {
        try {
          if (selectedRange.compareBoundaryPoints(Range.END_TO_END, foundRanges.ranges[index]) === 0
            && selectedRange.compareBoundaryPoints(Range.START_TO_START, foundRanges.ranges[index]) === 0) {
            active = index + 1;
            break;
          }
        } catch {}
      }
    }
    if (!active) {
      active = previousActive > 0
        ? ((previousActive - 1 + (direction === 'backward' ? -1 : 1) + foundRanges.matches) % foundRanges.matches) + 1
        : direction === 'backward' ? foundRanges.matches : 1;
    }
    findState.query = query;
    findState.active = active;
    findState.ranges = foundRanges.ranges;
    findState.matches = foundRanges.matches;
    findState.dirty = false;
    paintFindHighlights(foundRanges.ranges, active);
    return { matches: foundRanges.matches, active };
  };
  const stopFind = () => {
    findState.query = '';
    findState.active = 0;
    findState.ranges = [];
    findState.matches = 0;
    findState.dirty = false;
    clearFindHighlights();
    attempt(() => window.getSelection()?.removeAllRanges());
    return { matches: 0, active: 0 };
  };
  attempt(() => window.addEventListener('message', event => {
    if (event.source !== parent || !event.data) return;
    if (event.data.type === 'dsh.browser.guest.access') {
      // Nested guests receive this from an opaque parent whose event.origin is "null"; event.source is the trust boundary.
      if (typeof event.data.token !== 'string' || !/^[\\w-]{32,128}$/u.test(event.data.token)) return;
      accessToken = event.data.token;
      if (typeof document.querySelectorAll === 'function') for (const frame of document.querySelectorAll('iframe')) {
        try {
          const src = new URL(frame.getAttribute('src') || '', location.href);
          if (src.origin === location.origin && src.pathname === route) frame.contentWindow?.postMessage(event.data, '*');
        } catch { /* One malformed or unloading frame must not stop rotation in the rest of the tree. */ }
      }
      return;
    }
    if (event.data.type === 'dsh.browser.guest.navigation.request') {
      if (!Number.isSafeInteger(event.data.loadId) || event.data.loadId <= 0) return;
      loadId = event.data.loadId;
      report('sync');
    } else if (event.data.type === 'dsh.browser.guest.reference.request') {
      const data = event.data;
      if (event.origin !== location.origin || data.loadId !== loadId || loadId === undefined || data.documentId !== documentId
        || !Number.isSafeInteger(data.requestId) || data.requestId <= referenceRequestId) return;
      referenceRequestId = data.requestId;
      const ack = { type: 'dsh.browser.guest.reference.ack', requestId: data.requestId, loadId, documentId, url: real };
      try {
        const current = new URL(real), source = new URL(data.url);
        current.hash = ''; source.hash = '';
        if (current.href !== source.href || document.readyState === 'loading') throw new Error('source document is not ready');
        if (!data.spec || typeof data.spec !== 'object' || Array.isArray(data.spec) || !['text', 'highlight', 'element', 'summary', 'autofill', 'find', 'stopFind', 'automation'].includes(data.operation)) throw new Error('invalid reference command');
        if (!['element', 'autofill', 'find', 'stopFind', 'automation'].includes(data.operation) && (!Number.isSafeInteger(data.spec.maxChars) || data.spec.maxChars <= 0
          || data.spec.maxChars > 2000000 || typeof data.spec.legacy !== 'boolean')) throw new Error('invalid text specification');
        if (data.operation === 'find' && (typeof data.spec.query !== 'string' || data.spec.query.length > 512
          || !['forward', 'backward', undefined].includes(data.spec.direction))) throw new Error('invalid find specification');
        if (data.operation === 'element' && (!['image', 'table'].includes(data.spec.kind)
          || !data.spec.anchor || typeof data.spec.anchor !== 'object' || Array.isArray(data.spec.anchor))) throw new Error('invalid element specification');
        if (data.operation === 'highlight' && (!Number.isSafeInteger(data.spec.start) || !Number.isSafeInteger(data.spec.end)
          || data.spec.start < 0 || data.spec.end <= data.spec.start)) throw new Error('invalid text positions');
        if (data.operation === 'autofill' && (typeof data.spec.username !== 'string' || typeof data.spec.password !== 'string'
          || data.spec.username.length > 512 || data.spec.password.length > 1024)) throw new Error('invalid autofill specification');
        const value = data.operation === 'summary'
          ? { url: real, title: String(document.title || '').slice(0, 1000), snapshotHint: reference('text', { maxChars: 1500, legacy: false }).text, fresh: true }
          : data.operation === 'automation' ? runAutomation(data.spec)
            : data.operation === 'autofill' ? fillLogin(data.spec)
              : data.operation === 'find' ? performFind(data.spec)
                : data.operation === 'stopFind' ? stopFind() : reference(data.operation, data.spec);
        Promise.resolve(value).then(resolved => {
          if (data.operation === 'autofill') data.spec.password = '';
          parent.postMessage({ ...ack, ok: true, value: resolved }, event.origin);
        }, error => {
          if (data.operation === 'autofill') data.spec.password = '';
          parent.postMessage({ ...ack, ok: false, reason: String(error).slice(0, 200) }, event.origin);
        });
      } catch (error) { parent.postMessage({ ...ack, ok: false, reason: String(error).slice(0, 200) }, event.origin); }
    } else if (event.data.type === 'dsh.browser.guest.history') {
      if (event.data.delta === -1) history.back();
      else if (event.data.delta === 1) history.forward();
    } else if (event.data.type === 'dsh.browser.guest.stop') {
      attempt(() => window.stop());
    }
  }));
  attempt(() => window.addEventListener('DOMContentLoaded', () => report('ready')));
  attempt(() => window.addEventListener('pageshow', event => { if (event && event.persisted) report('pageshow'); }));
  attempt(() => window.addEventListener('popstate', () => {
    const next = attempt(() => realURL(location.href));
    if (next && next.origin === attempt(() => new URL(real).origin)) real = next.href;
    report('pop');
  }));
  attempt(() => {
    const proxyResource = value => {
      if (/^(#|data:|blob:|about:|javascript:)/i.test(value.trim())) return value;
      return toProxy(value);
    };
    ${guestCssRuntimeScript()}
    const proxySrcset = value => {
      let result = '', position = 0;
      while (position < value.length) {
        const start = position;
        while (position < value.length && /[\\s,]/.test(value[position])) position++;
        result += value.slice(start, position);
        if (position === value.length) break;
        const urlStart = position;
        while (position < value.length && !/\\s/.test(value[position])) position++;
        let urlEnd = position;
        while (urlEnd > urlStart && value[urlEnd - 1] === ',') urlEnd--;
        result += proxyResource(value.slice(urlStart, urlEnd)) + value.slice(urlEnd, position);
        if (urlEnd < position) continue;
        const descriptors = position;
        while (position < value.length && value[position] !== ',') position++;
        result += value.slice(descriptors, position);
      }
      return result;
    };
    const resourceAttribute = (name, value) => name.toLowerCase() === 'style' ? proxyCss(value)
      : name.toLowerCase() === 'srcset' ? proxySrcset(String(value)) : proxyResource(String(value));
    const set = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (this.tagName === 'LINK' && /^integrity$/i.test(name)) {
        this.removeAttribute('integrity');
        return;
      }
      if (/^crossorigin$/i.test(name) && String(value).trim().toLowerCase() === 'use-credentials') {
        return set.call(this, name, 'anonymous');
      }
      return set.call(this, name, /^(src|href|action|poster|srcset|style)$/i.test(name) ? resourceAttribute(name, value) : value);
    };
    for (const [name, prop] of [['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'],
      ['HTMLIFrameElement', 'src'], ['HTMLLinkElement', 'href'], ['HTMLSourceElement', 'src'],
      ['HTMLImageElement', 'srcset'], ['HTMLSourceElement', 'srcset'], ['HTMLVideoElement', 'poster']]) attempt(() => {
      const proto = window[name].prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor || !descriptor.set) return;
      Object.defineProperty(proto, prop, Object.assign({}, descriptor, {
        set(value) { descriptor.set.call(this, resourceAttribute(prop, value)); }
      }));
    });
    for (const name of ['HTMLImageElement', 'HTMLLinkElement', 'HTMLScriptElement', 'HTMLMediaElement']) attempt(() => {
      const proto = window[name].prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'crossOrigin');
      if (!descriptor || !descriptor.set) return;
      Object.defineProperty(proto, 'crossOrigin', Object.assign({}, descriptor, {
        set(value) {
          descriptor.set.call(this, String(value).trim().toLowerCase() === 'use-credentials' ? 'anonymous' : value);
        }
      }));
    });
    const rewriteResource = node => {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName === 'LINK' && node.hasAttribute('integrity')) node.removeAttribute('integrity');
      // opaque media elements use CORS so Chromium never applies no-cors ORB to valid proxied bytes.
      if (/^(?:IMG|VIDEO|AUDIO|SOURCE)$/.test(node.tagName) && !node.hasAttribute('crossorigin')) node.setAttribute('crossorigin', 'anonymous');
      if (String(node.getAttribute('crossorigin') || '').trim().toLowerCase() === 'use-credentials') node.setAttribute('crossorigin', 'anonymous');
      rewriteStyleText(node);
      const attributes = /^(A|FORM)$/.test(node.tagName) ? ['style'] : ['src', 'href', 'srcset', 'poster', 'style'];
      for (const attribute of attributes) attempt(() => {
        const value = node.getAttribute(attribute);
        if (!value || !value.trim()) return;
        const next = resourceAttribute(attribute, value);
        if (next !== value) node.setAttribute(attribute, next);
      });
      if (node.tagName === 'A') attempt(() => {
        const href = node.getAttribute('href');
        if (!href || !href.trim()) return;
        const current = new URL(href, location.href);
        if (current.origin !== location.origin || current.pathname !== route) {
          if (!node.hasAttribute('download')) return;
        } else if (!node.hasAttribute('download')) {
          if (!current.searchParams.has(downloadParam)) return;
          current.searchParams.delete(downloadParam);
          const unmarked = current.pathname + current.search + current.hash;
          if (unmarked !== href) node.setAttribute('href', unmarked);
          return;
        }
        const proxied = new URL(toProxy(href), location.href);
        if (proxied.origin !== location.origin || proxied.pathname !== route) return;
        proxied.searchParams.set(downloadParam, node.getAttribute('download') || '');
        const next = proxied.pathname + proxied.search + proxied.hash;
        if (next !== href) node.setAttribute('href', next);
      });
    };
    const rewriteTree = node => {
      rewriteResource(node);
      if (node && node.querySelectorAll) {
        for (const descendant of node.querySelectorAll('[src],[href],[srcset],[poster],[style],[integrity],style')) rewriteResource(descendant);
      }
    };
    for (const name of ['Node', 'Element', 'Document', 'DocumentFragment']) {
      for (const method of ['appendChild', 'insertBefore', 'replaceChild', 'append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren', 'insertAdjacentElement']) attempt(() => {
        const proto = window[name].prototype;
        if (!Object.prototype.hasOwnProperty.call(proto, method)) return;
        const original = proto[method];
        proto[method] = function(...args) {
          if (isStyle(this)) args = args.map(value => {
            if (typeof value === 'string') return proxyCss(value);
            if (value && value.nodeType === 3) value.textContent = proxyCss(value.textContent);
            return value;
          });
          for (const node of args) if (node && typeof node === 'object') rewriteTree(node);
          return original.apply(this, args);
        };
      });
    }
    const html = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    let inert;
    const rewriteMarkup = (value, context) => {
      if (!inert) inert = document.implementation.createHTMLDocument('');
      const container = context && context.nodeType === 1
        ? inert.createElementNS(context.namespaceURI, context.localName) : inert.createElement('div');
      html.set.call(container, value);
      rewriteTree(container.content || container);
      return html.get.call(container);
    };
    for (const prop of ['innerHTML', 'outerHTML']) attempt(() => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, prop);
      Object.defineProperty(Element.prototype, prop, Object.assign({}, descriptor, {
        set(value) { descriptor.set.call(this, rewriteMarkup(value, prop === 'innerHTML' ? this : this.parentElement)); }
      }));
    });
    attempt(() => {
      const original = Element.prototype.insertAdjacentHTML;
      Element.prototype.insertAdjacentHTML = function(position, value) {
        const outside = /^(beforebegin|afterend)$/i.test(position);
        return original.call(this, position, rewriteMarkup(value, outside ? this.parentElement : this));
      };
    });
    attempt(() => {
      const original = window.Range.prototype.createContextualFragment;
      window.Range.prototype.createContextualFragment = function(value) {
        const context = this.startContainer.nodeType === 1 ? this.startContainer : this.startContainer.parentElement;
        return original.call(this, rewriteMarkup(value, context));
      };
    });
    const observer = new MutationObserver(records => {
      const findStyle = node => node && node.id === 'dsh-browser-find-style';
      if (records.some(record => !(record.type === 'childList'
        && [...(record.addedNodes || []), ...(record.removedNodes || [])].every(findStyle)))) findState.dirty = true;
      for (const record of records) attempt(() => {
        if (record.type === 'attributes') rewriteResource(record.target);
        else if (record.type === 'characterData') rewriteStyleText(record.target.parentNode);
        else for (const node of record.addedNodes) rewriteTree(node);
      });
    });
    observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ['src', 'href', 'srcset', 'poster', 'action', 'style', 'integrity', 'crossorigin', 'download'] });
    const findVisibilityObserver = new MutationObserver(() => { findState.dirty = true });
    findVisibilityObserver.observe(document, { subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style'] });
    rewriteTree(document.documentElement);
  });
  attempt(() => document.addEventListener('click', event => {
    attempt(() => noteCredentialIntent(event.target));
    attempt(() => {
      let node = event.target;
      while (node && node.tagName !== 'A') node = node.parentNode;
      if (!node || !node.hasAttribute('href')) return;
      const href = node.getAttribute('href');
      const url = realURL(href);
      if (!/^https?:$/.test(url.protocol)) return;
      if (node.hasAttribute('download')) {
        const proxied = new URL(toProxy(href), location.href);
        proxied.searchParams.set(downloadParam, node.getAttribute('download') || '');
        const next = proxied.pathname + proxied.search + proxied.hash;
        if (next !== href) node.setAttribute('href', next);
        if ((node.getAttribute('target') || '_self').toLowerCase() !== '_self') node.setAttribute('target', '_self');
        return;
      }
      event.preventDefault();
      const target = (node.getAttribute('target') || '_self').toLowerCase();
      if (target !== '_self') {
        const opener = /(?:^|\\s)opener(?:\\s|$)/i.test(node.getAttribute('rel') || '');
        try { if (target !== '_blank' || opener) nativeChild(url.href); else childRequest('url-only', url.href); }
        catch (error) { console.error('[dsh-browser]', error); }
        return;
      }
      location.assign(toProxy(href));
    });
  }, true));
  let credentialIntent;
  let lastCredentialCapture;
  const credentialInputs = scope => {
    const root = scope && typeof scope.querySelectorAll === 'function' ? scope : document;
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const inputs = [...root.querySelectorAll('input')];
    try {
      if (root !== document && root.elements) for (const input of root.elements) if (!inputs.includes(input)) inputs.push(input);
    } catch { /* A form-like object without iterable elements still uses its tree inputs. */ }
    return inputs;
  };
  const credentialSnapshot = scope => {
    const inputs = credentialInputs(scope);
    const pair = inputs.filter(input => String(input.type || '').toLowerCase() === 'password' && !input.disabled && !input.readOnly && input.value !== '');
    // A sign-up form with a matching confirmation field carries one password, not two.
    const passwords = pair.length === 2 && pair[0].value === pair[1].value ? [pair[0]] : pair;
    if (passwords.length !== 1) return undefined;
    const password = passwords[0];
    if (autoFilledPasswords.has(password)) return undefined;
    const textish = input => {
      const type = String(input.type || 'text').toLowerCase();
      return !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(type);
    };
    const hint = input => [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' ').toLowerCase();
    const hinted = input => /user|email|account|login/.test(hint(input));
    const usable = inputs.filter(textish);
    let user = usable.find(hinted) || usable[0];
    if (user === undefined && scope !== document && typeof document.querySelectorAll === 'function') {
      const outside = [...document.querySelectorAll('input')].filter(input => !inputs.includes(input) && textish(input));
      user = outside.find(hinted) || outside[0];
    }
    const username = String(user && user.value || '').trim();
    const secret = String(password.value || '');
    if (username === '' || secret === '' || username.length > 512 || secret.length > 1024) return undefined;
    return { username, secret };
  };
  const captureCredential = (scope, stored) => {
    try {
      // A nested guest's parent is another embedder, not the browser chrome. Forwarding a
      // password upward there would disclose it to that embedder, so nested logins are not captured.
      if (parent !== top) return;
      const credential = stored || credentialSnapshot(scope);
      if (credential === undefined) return;
      const now = Date.now();
      if (lastCredentialCapture && lastCredentialCapture.username === credential.username
        && lastCredentialCapture.secret === credential.secret && now - lastCredentialCapture.at < 2000) return;
      lastCredentialCapture = { username: credential.username, secret: credential.secret, at: now };
      parent.postMessage({ type: 'dsh.browser.guest.credentials.candidate', loadId, documentId, url: real, username: credential.username, password: credential.secret }, '*');
    } catch { /* Credential capture is best-effort and must never break login. */ }
  };
  const credentialScope = control => {
    let node = control;
    for (let depth = 0; node && depth < 12; depth += 1) {
      if (node.tagName === 'FORM') return node;
      node = node.parentNode;
    }
    return document;
  };
  const credentialActivator = target => {
    let node = target;
    for (let depth = 0; node && depth < 8; depth += 1) {
      const tag = String(node.tagName || '').toUpperCase();
      const type = String(node.type || '').toLowerCase();
      const role = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase();
      if (!(tag === 'BUTTON' || tag === 'A' || role === 'button' || (tag === 'INPUT' && ['submit', 'button', 'image'].includes(type)))) {
        node = node.parentNode;
        continue;
      }
      const label = [node.textContent, node.value, node.name, node.id, node.title, typeof node.className === 'string' ? node.className : '', node.getAttribute && node.getAttribute('aria-label')].join(' ');
      const words = label.toLowerCase();
      const confident = ['submit', 'image'].includes(type) || ['login', 'log in', 'signin', 'sign in', 'continue', 'next', 'submit', '\u767b\u5f55', '\u767b\u5165', '\u767b\u9646'].some(word => words.includes(word));
      return { control: node, confident };
    }
    return undefined;
  };
  const noteCredentialIntent = target => {
    try {
      const activation = credentialActivator(target);
      if (activation === undefined) return;
      const scope = credentialScope(activation.control);
      const credential = credentialSnapshot(scope);
      if (credential === undefined) return;
      credentialIntent = { credential, confident: activation.confident, at: Date.now() };
    } catch { /* Credential capture is best-effort and must never break login. */ }
  };
  const noteCredentialKey = event => {
    try {
      if (!event || !['Enter', 'NumpadEnter'].includes(String(event.key || ''))) return;
      const target = event.target;
      const tag = String(target && target.tagName || '').toUpperCase();
      if (!['INPUT', 'TEXTAREA'].includes(tag)) return;
      const scope = credentialScope(target);
      const credential = credentialSnapshot(scope);
      if (credential === undefined) return;
      credentialIntent = { credential, confident: true, at: Date.now() };
    } catch { /* Credential capture is best-effort and must never break login. */ }
  };
  const credentialBodyText = body => {
    try {
      if (typeof body === 'string') return body;
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
      if (typeof FormData !== 'undefined' && body instanceof FormData) return [...body.entries()].map(([, value]) => typeof value === 'string' ? value : '').join(' ');
      if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(body) && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
    } catch { /* Unsupported bodies simply cannot confirm the credential. */ }
    return '';
  };
  const credentialBodyConfirms = (body, credential) => {
    const text = credentialBodyText(body);
    if (text === '') return false;
    const encoded = value => {
      const escaped = encodeURIComponent(value);
      return [value, escaped, escaped.replace(/%20/g, '+')];
    };
    return encoded(credential.secret).some(value => value !== '' && text.includes(value))
      || encoded(credential.username).some(value => value !== '' && text.includes(value));
  };
  const credentialNetwork = (method, body) => {
    try {
      if (!['POST', 'PUT', 'PATCH'].includes(String(method || 'GET').toUpperCase())) return;
      const intent = credentialIntent;
      if (intent === undefined || Date.now() - intent.at > 5000) return;
      if (intent.confident) {
        credentialIntent = undefined;
        captureCredential(undefined, intent.credential);
        return;
      }
      if (credentialBodyConfirms(body, intent.credential)) {
        credentialIntent = undefined;
        captureCredential(undefined, intent.credential);
        return;
      }
      // A Request body is stream-shaped and cannot be inspected synchronously. Clone it before
      // fetch consumes it, then keep the click intent unless the body really carries the login.
      if ((typeof Request !== 'undefined' && body instanceof Request && typeof body.clone === 'function')
        || (body && typeof body.text === 'function')) {
        const readable = typeof Request !== 'undefined' && body instanceof Request ? body.clone() : body;
        try {
          readable.text().then(text => {
            try {
              if (credentialIntent !== intent || Date.now() - intent.at > 5000) return;
              if (!credentialBodyConfirms(text, intent.credential)) return;
              credentialIntent = undefined;
              captureCredential(undefined, intent.credential);
            } catch { /* Credential capture is best-effort and must never break login. */ }
          }, () => {});
        } catch { /* Unsupported bodies simply cannot confirm the credential. */ }
      }
    } catch { /* Credential capture is best-effort and must never break login. */ }
  };
  const prepareForm = (form, submitter) => {
    const action = submitter && submitter.getAttribute('formaction') || form.getAttribute('action') || real;
    const method = (submitter && submitter.getAttribute('formmethod') || form.getAttribute('method') || 'GET').toUpperCase();
    const url = realURL(action);
    if (!/^https?:$/.test(url.protocol)) return false;
    const target = (submitter && submitter.getAttribute('formtarget') || form.getAttribute('target') || '_self').toLowerCase();
    if (target !== '_self' && (target !== '_blank' || method !== 'GET'
      || /(?:^|\\s)opener(?:\\s|$)/i.test(form.getAttribute('rel') || ''))) {
      try { nativeChild(url.href); } catch (error) { console.error('[dsh-browser]', error); }
      return true;
    }
    if (method === 'GET') {
      const params = new URLSearchParams();
      const data = submitter ? new FormData(form, submitter) : new FormData(form);
      for (const [key, value] of data) params.append(key, typeof value === 'string' ? value : value.name);
      url.search = params.toString();
      if (target === '_blank') {
        try { childRequest('url-only', url.href); } catch (error) { console.error('[dsh-browser]', error); }
      } else location.assign(toProxy(url.href));
      return true;
    }
    form.setAttribute('action', toProxy(url.href));
    form.setAttribute('target', '_self');
    if (submitter && submitter.hasAttribute('formaction')) submitter.setAttribute('formaction', toProxy(url.href));
    if (submitter && submitter.hasAttribute('formtarget')) submitter.setAttribute('formtarget', '_self');
    return false;
  };
  attempt(() => document.addEventListener('keydown', event => {
    attempt(() => noteCredentialKey(event));
  }, true));
  attempt(() => document.addEventListener('submit', event => {
    attempt(() => {
      if (!event.target || event.target.tagName !== 'FORM') return;
      if (event.isTrusted !== false) captureCredential(event.target);
      if (prepareForm(event.target, event.submitter)) event.preventDefault();
    });
  }, true));
  attempt(() => {
    const submit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function() {
      captureCredential(this);
      if (!attempt(() => prepareForm(this))) return submit.call(this);
    };
  });
  ${autofillInpageScript({ transport: 'postmessage', token: 'sidebar-proxied', capture: 'partial', extras: '{ loadId, documentId }', proxyRoute: GUEST_ROUTE })}
})();`;
}
