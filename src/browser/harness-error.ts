/**
 * Minimal host-independent HarnessError base for the browser domain.
 *
 * The standalone Electron host is loaded by plain Node ESM resolution, outside the DSH
 * host loader that provides the `@deepseek-ai/dsh-error` peer. Keeping this base local
 * preserves the HarnessError public shape (`code`, `cause`, `name` from the concrete
 * subclass) without making the host closure depend on a package it cannot resolve.
 * @module dsh-browser/browser/harness-error
 */
export class HarnessError extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = new.target.name
  }
}
