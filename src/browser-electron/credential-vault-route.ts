/**
 * Authenticated HTTP boundary for the credential vault. Metadata reads never include passwords;
 * the only plaintext-bearing operation is `use`, which is the explicit user-triggered fill step.
 * @module dsh-browser/browser-electron/credential-vault-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { URL_PARSE_BASE } from '../../assets/browser-policy.mjs'
import { openCredentialVault, type CredentialVault } from './credential-vault.ts'
import { readJsonBody } from './http-body.ts'
import { writeJsonText } from './json-reply.ts'
import { sameOrigin } from './settings-route.ts'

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

interface CredentialActionBody {
  action?: string
  id?: string
  origin?: string
  username?: string
  password?: string
  note?: string
}

export async function handleCredentialsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  openVault: () => Promise<CredentialVault> = () => openCredentialVault(),
): Promise<void> {
  const method = request.method ?? 'GET'
  if (!sameOrigin(request, method !== 'GET')) {
    reply(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  try {
    const vault = await openVault()
    if (method === 'GET') {
      const url = new URL(request.url ?? '/', URL_PARSE_BASE)
      const origin = url.searchParams.get('origin') ?? undefined
      reply(response, 200, { ok: true, credentials: vault.list(origin), protection: vault.protection() })
      return
    }
    if (method !== 'POST') {
      response.writeHead(405, { allow: 'GET, POST' })
      response.end()
      return
    }

    const body = await readJsonBody<CredentialActionBody>(request, 16 * 1024)
    if (body.action === 'add') {
      const entry = await vault.add({
        origin: String(body.origin ?? ''),
        username: String(body.username ?? ''),
        password: String(body.password ?? ''),
        ...(body.note === undefined ? {} : { note: String(body.note) }),
      })
      reply(response, 200, { ok: true, credential: entry })
      return
    }
    if (body.action === 'update') {
      const entry = await vault.update(String(body.id ?? ''), {
        ...(body.username === undefined ? {} : { username: String(body.username) }),
        ...(body.password === undefined ? {} : { password: String(body.password) }),
        ...(body.note === undefined ? {} : { note: String(body.note) }),
      })
      reply(response, 200, { ok: true, credential: entry })
      return
    }
    if (body.action === 'remove') {
      reply(response, 200, { ok: true, removed: vault.remove(String(body.id ?? '')) })
      return
    }
    if (body.action === 'use') {
      const credential = await vault.use(String(body.id ?? ''), String(body.origin ?? ''))
      reply(response, 200, { ok: true, credential })
      return
    }
    reply(response, 400, { ok: false, error: 'unknown credential action' })
  } catch (error) {
    reply(response, 400, { ok: false, error: errorMessage(error) })
  }
}
