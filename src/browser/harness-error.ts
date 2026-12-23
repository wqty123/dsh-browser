/**
 * HarnessError base for the browser domain.
 *
 * The standalone Electron host is loaded by plain Node ESM resolution, outside the DSH
 * host loader that provides the `@deepseek-ai/dsh-error` peer. When the host package is
 * available we reuse its class so `instanceof HarnessError` stays true for host callers;
 * when it is absent (the standalone Electron child) we fall back to a local class with the
 * same public shape (`code`, `cause`, `name` from the concrete subclass).
 * @module dsh-browser/browser/harness-error
 */
type HarnessErrorConstructor = new (message: string, code: string, options?: ErrorOptions) => Error & { readonly code: string }

class LocalHarnessError extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = new.target.name
  }
}

/** Resolve the host HarnessError when its package is present, otherwise the local fallback. */
async function resolveHarnessError(): Promise<HarnessErrorConstructor> {
  try {
    const host = await import('@deepseek-ai/dsh-error') as { HarnessError?: unknown }
    if (typeof host.HarnessError === 'function') return host.HarnessError as HarnessErrorConstructor
  } catch { /* standalone Electron host has no DSH loader / peer package */ }
  return LocalHarnessError
}

export const HarnessError: HarnessErrorConstructor = await resolveHarnessError()
