/**
 * Authenticated HTTP boundary for the credential vault. Metadata reads never include passwords;
 * the only plaintext-bearing operation is `use`, which is the explicit user-triggered fill step.
 * @module dsh-browser/browser-electron/credential-vault-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { GUEST_ROUTE, URL_PARSE_BASE } from '../../assets/browser-policy.mjs'
import { openCredentialVault, type CredentialVault } from '../host/credential-vault.ts'
import { generateStrongPassword } from '../host/password-generator.ts'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { readJsonBody } from '../host/http-body.ts'
import { writeJsonText } from '../host/json-reply.ts'
import { sameOrigin } from '../host/origin-admission.ts'

function reply(response: ServerResponse, status: number, body: unknown): void {
  writeJsonText(response, status, JSON.stringify(body), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, private',
    'x-content-type-options': 'nosniff',
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}


const fillTokens = new Map<string, number>()

function chromeReferer(request: IncomingMessage): boolean {
  const referer = String(request.headers.referer ?? '')
  if (referer !== '') {
    try {
      return !new URL(referer).pathname.startsWith(GUEST_ROUTE)
    } catch {
      return false
    }
  }
  // Desktop custom-scheme documents can omit Referer. Their POSTs still carry a shell or
  // opaque Origin; a proxied guest is same-origin with the app and cannot use either value.
  const origin = String(request.headers.origin ?? '').trim().toLowerCase()
  // Older desktop shells may omit both Referer and Origin; sameOrigin() has already
  // admitted only the legacy shell-shaped local request in that case. A same-origin
  // proxied guest cannot omit Origin on a readable POST, so absence is desktop evidence.
  return origin === '' || origin.startsWith('dsh-app:') || origin.startsWith('dsh-desktop:')
}

function fillToken(): string {
  const now = Date.now()
  for (const [token, expires] of fillTokens) if (expires <= now) fillTokens.delete(token)
  const token = randomUUID()
  fillTokens.set(token, now + 15_000)
  return token
}

function consumeFillToken(token: string): boolean {
  const expires = fillTokens.get(token)
  if (expires === undefined) return false
  fillTokens.delete(token)
  return expires > Date.now()
}

interface CredentialActionBody {
  action?: string
  id?: string
  origin?: string
  username?: string
  password?: string
  note?: string
  totpSecret?: string
  token?: string
  length?: number
}

export async function handleCredentialsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  openVault: () => Promise<CredentialVault> = () => openCredentialVault(),
): Promise<void> {
  const method = request.method ?? 'GET'
  if (!sameOrigin(request, method !== 'GET') || !isDirectLoopback(request)) {
    reply(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  try {
    const vault = await openVault()
    if (method === 'GET') {
      const url = new URL(request.url ?? '/', URL_PARSE_BASE)
      const origin = url.searchParams.get('origin') ?? undefined
      const includeDeleted = url.searchParams.get('includeDeleted') === '1'
      const credentials = url.searchParams.get('related') === '1' && origin !== undefined
        ? vault.listRelated(origin)
        : vault.list(origin, { includeDeleted })
      reply(response, 200, { ok: true, credentials, protection: vault.protection() })
      return
    }
    if (method !== 'POST') {
      response.writeHead(405, { allow: 'GET, POST' })
      response.end()
      return
    }

    const body = await readJsonBody<CredentialActionBody>(request, 16 * 1024)
    if (['add', 'update', 'remove', 'restore', 'purge', 'totp', 'audit'].includes(String(body.action)) && !chromeReferer(request)) {
      reply(response, 403, { ok: false, error: 'credential changes require the browser chrome' })
      return
    }
    if (body.action === 'add') {
      const entry = await vault.add({
        origin: String(body.origin ?? ''),
        username: String(body.username ?? ''),
        password: String(body.password ?? ''),
        ...(body.note === undefined ? {} : { note: String(body.note) }),
        ...(body.totpSecret === undefined ? {} : { totpSecret: String(body.totpSecret) }),
      })
      reply(response, 200, { ok: true, credential: entry })
      return
    }
    if (body.action === 'update') {
      const entry = await vault.update(String(body.id ?? ''), {
        ...(body.username === undefined ? {} : { username: String(body.username) }),
        ...(body.password === undefined ? {} : { password: String(body.password) }),
        ...(body.note === undefined ? {} : { note: String(body.note) }),
        ...(body.totpSecret === undefined ? {} : { totpSecret: String(body.totpSecret) }),
      })
      reply(response, 200, { ok: true, credential: entry })
      return
    }
    if (body.action === 'remove') {
      reply(response, 200, { ok: true, removed: await vault.remove(String(body.id ?? '')) })
      return
    }
    if (body.action === 'restore') {
      reply(response, 200, { ok: true, restored: await vault.restore(String(body.id ?? '')) })
      return
    }
    if (body.action === 'purge') {
      reply(response, 200, { ok: true, purged: await vault.purge(String(body.id ?? '')) })
      return
    }
    if (body.action === 'totp') {
      reply(response, 200, { ok: true, totp: await vault.totp(String(body.id ?? '')) })
      return
    }
    if (body.action === 'audit') {
      reply(response, 200, { ok: true, audit: await vault.audit() })
      return
    }
    if (body.action === 'generate-password') {
      reply(response, 200, { ok: true, password: generateStrongPassword(body.length === undefined ? 20 : Number(body.length)) })
      return
    }
    if (body.action === 'prepare-use') {
      if (!chromeReferer(request)) {
        reply(response, 403, { ok: false, error: 'credential fill requires the browser chrome' })
        return
      }
      reply(response, 200, { ok: true, token: fillToken() })
      return
    }
    if (body.action === 'use') {
      if (request.headers['x-dsh-browser-user-fill'] !== '1' || !chromeReferer(request) || !consumeFillToken(String(body.token ?? ''))) {
        reply(response, 403, { ok: false, error: 'credential fill requires a user action in the browser chrome' })
        return
      }
      const credential = await vault.use(String(body.id ?? ''), String(body.origin ?? ''))
      reply(response, 200, { ok: true, credential })
      return
    }
    reply(response, 400, { ok: false, error: 'unknown credential action' })
  } catch (error) {
    reply(response, 400, { ok: false, error: errorMessage(error) })
  }
}
