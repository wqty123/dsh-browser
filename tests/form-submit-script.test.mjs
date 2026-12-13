import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { setValueBody } from '../lib/browser-electron/set-value-script.js'
import { fillFormScript } from '../lib/browser-electron/fill-form-script.js'

function submitHarness(fireSubmit) {
  const listeners = new Set()
  const root = {
    addEventListener(type, listener) { if (type === 'submit') listeners.add(listener) },
    removeEventListener(type, listener) { if (type === 'submit') listeners.delete(listener) },
    dispatchSubmit() { for (const listener of [...listeners]) listener({ type: 'submit' }) },
  }
  const form = {
    submitCalls: 0,
    getRootNode: () => root,
    requestSubmit() {
      this.submitCalls += 1
      if (fireSubmit) root.dispatchSubmit()
    },
  }
  return { root, form }
}

class FakeEvent {
  constructor(type, options) { this.type = type; Object.assign(this, options) }
}

function inputFor(HTMLInputElement, form, transform) {
  const el = Object.create(HTMLInputElement.prototype)
  return Object.assign(el, {
    tagName: 'INPUT',
    type: 'text',
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    min: '',
    max: '',
    form,
    transform,
    closest: () => form,
    dispatchEvent: () => true,
    getRootNode: () => form.getRootNode(),
  })
}

function inputClass() {
  class HTMLInputElement {}
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    configurable: true,
    get() { return this._value ?? '' },
    set(value) { this._value = this.transform ? String(value).toUpperCase() : String(value) },
  })
  return HTMLInputElement
}

test('setValue submit is true only when the submit event fires', async () => {
  const HTMLInputElement = inputClass()
  for (const fireSubmit of [true, false]) {
    const { root, form } = submitHarness(fireSubmit)
    const el = inputFor(HTMLInputElement, form, false)
    const result = await vm.runInNewContext(`(async () => { ${setValueBody('hi', true)} })()`, { el, HTMLInputElement, document: root, Event: FakeEvent })
    assert.equal(result.readbackVerified, true)
    assert.equal(result.submitted, fireSubmit)
    assert.equal(form.submitCalls, 1)
  }
})

test('setValue append appends in-page before one replacement commit', async () => {
  const HTMLInputElement = inputClass()
  const { root, form } = submitHarness(false)
  const el = inputFor(HTMLInputElement, form, false)
  el.value = 'he'
  const result = await vm.runInNewContext(`(async () => { ${setValueBody('llo', false, true)} })()`, { el, HTMLInputElement, document: root, Event: FakeEvent })
  assert.equal(el.value, 'hello')
  assert.equal(result.value, 'hello')
  assert.equal(result.readbackVerified, true)
})

test('setValue does not submit a value that failed readback', async () => {
  const HTMLInputElement = inputClass()
  const { root, form } = submitHarness(true)
  const el = inputFor(HTMLInputElement, form, true)
  const result = await vm.runInNewContext(`(async () => { ${setValueBody('hi', true)} })()`, { el, HTMLInputElement, document: root, Event: FakeEvent })
  assert.equal(result.readbackVerified, false)
  assert.equal(result.submitted, false)
  assert.equal(form.submitCalls, 0, 'a mismatched controlled input must not be saved')
})

function formPage(fireSubmit) {
  const { root, form } = submitHarness(fireSubmit)
  const HTMLInputElement = inputClass()
  const input = inputFor(HTMLInputElement, form, false)
  Object.assign(input, {
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    shadowRoot: null,
  })
  const document = Object.assign(root, {
    querySelectorAll(selector) {
      if (selector === '#good') return [input]
      if (selector === 'input, textarea, select, [contenteditable="true"]') return [input]
      return []
    },
    querySelector: () => null,
  })
  const sandbox = {
    document,
    HTMLInputElement,
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    Event: FakeEvent,
  }
  return { sandbox, form }
}

test('fillForm does not submit a partially failed batch', () => {
  const { sandbox, form } = formPage(true)
  const script = fillFormScript({
    fields: [
      { selector: '#good', value: 'hi' },
      { selector: '#missing', value: 'x' },
    ],
    submit: true,
  })
  const result = vm.runInNewContext(script, sandbox)
  assert.equal(result.fields[0].ok, true)
  assert.equal(result.fields[1].ok, false)
  assert.equal(result.submitted, false)
  assert.equal(form.submitCalls, 0, 'a partial form must not be saved')
})

test('fillForm submit reflects validation instead of requestSubmit returning normally', () => {
  for (const fireSubmit of [true, false]) {
    const { sandbox, form } = formPage(fireSubmit)
    const script = fillFormScript({ fields: [{ selector: '#good', value: 'hi' }], submit: true })
    const result = vm.runInNewContext(script, sandbox)
    assert.equal(result.fields[0].ok, true)
    assert.equal(result.submitted, fireSubmit)
    assert.equal(form.submitCalls, 1)
  }
})

function textareaClass() {
  class HTMLTextAreaElement {}
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
    configurable: true,
    get() { return this._value ?? '' },
    set(value) { this._value = String(value).replace(/\r\n?/g, '\n') },
  })
  return HTMLTextAreaElement
}

function textareaFor(HTMLTextAreaElement, form) {
  const el = Object.create(HTMLTextAreaElement.prototype)
  return Object.assign(el, {
    tagName: 'TEXTAREA',
    type: '',
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    form,
    closest: () => form,
    dispatchEvent: () => true,
    getRootNode: () => form.getRootNode(),
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    shadowRoot: null,
  })
}

test('setValue accepts browser-normalized textarea newlines and still submits', async () => {
  const HTMLTextAreaElement = textareaClass()
  const { root, form } = submitHarness(true)
  const el = textareaFor(HTMLTextAreaElement, form)
  const result = await vm.runInNewContext(`(async () => { ${setValueBody('a\r\nb', true)} })()`, { el, HTMLTextAreaElement, document: root, Event: FakeEvent })
  assert.equal(result.value, 'a\nb')
  assert.equal(result.readbackVerified, true)
  assert.equal(result.submitted, true)
  assert.equal(form.submitCalls, 1)
})

test('fillForm accepts browser-normalized textarea newlines and still submits', () => {
  const HTMLTextAreaElement = textareaClass()
  const { root, form } = submitHarness(true)
  const area = textareaFor(HTMLTextAreaElement, form)
  const document = Object.assign(root, {
    querySelectorAll(selector) {
      if (selector === '#notes') return [area]
      if (selector === 'input, textarea, select, [contenteditable="true"]') return [area]
      return []
    },
    querySelector: () => null,
  })
  const sandbox = {
    document,
    HTMLInputElement: class {},
    HTMLTextAreaElement,
    HTMLSelectElement: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    Event: FakeEvent,
  }
  const result = vm.runInNewContext(fillFormScript({ fields: [{ selector: '#notes', value: 'a\r\nb' }], submit: true }), sandbox)
  assert.equal(result.fields[0].readbackVerified, true)
  assert.equal(result.submitted, true)
  assert.equal(form.submitCalls, 1)
})
