/**
 * Transient user-triggered sign-in candidates captured inside a guest page.
 * They are never persisted or exposed to tools; the user must explicitly save one.
 */
import { referenceOwnerKey } from '../../reference-owner.ts'

export interface CredentialCandidate {
  readonly id: string
  readonly owner: string
  readonly pageId: string
  readonly url: string
  readonly origin: string
  readonly username: string
  readonly password: string
  readonly createdAt: number
}

const CANDIDATE_TTL_MS = 2 * 60_000
const candidates = new Map<string, CredentialCandidate>()
const listeners = new Set<() => void>()

function key(owner: string, pageId: string): string {
  return JSON.stringify([referenceOwnerKey(owner), pageId])
}

function notify(): void {
  for (const listener of listeners) listener()
}

function erase(candidate: CredentialCandidate): void {
  const mutable = candidate as { password: string }
  mutable.password = ''
}

export function subscribeCredentialCandidates(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function publishCredentialCandidate(input: Omit<CredentialCandidate, 'id' | 'createdAt'>): CredentialCandidate | undefined {
  if (!/^https?:\/\//iu.test(input.url) || input.username === '' || input.password === ''
    || input.username.length > 512 || input.password.length > 1024) return undefined
  let origin: string
  try { origin = new URL(input.url).origin } catch { return undefined }
  const old = candidates.get(key(input.owner, input.pageId))
  if (old !== undefined) erase(old)
  const candidate = { ...input, origin, id: crypto.randomUUID(), createdAt: Date.now() }
  candidates.set(key(input.owner, input.pageId), candidate)
  // Do not close over `input`: its password string must become collectable as soon as the
  // candidate is dismissed, replaced, or its page closes, rather than when this timer fires.
  const owner = input.owner
  const pageId = input.pageId
  const timer = setTimeout(() => {
    const mapKey = key(owner, pageId)
    if (candidates.get(mapKey)?.id !== candidate.id) return
    candidates.delete(mapKey)
    erase(candidate)
    notify()
  }, CANDIDATE_TTL_MS)
  // Node tests and host-side harnesses must not stay alive only because a prompt expired.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
  notify()
  return candidate
}

export function credentialCandidate(owner: string, pageId: string | undefined): CredentialCandidate | undefined {
  if (pageId === undefined) return undefined
  const candidate = candidates.get(key(owner, pageId))
  if (candidate === undefined) return undefined
  if (candidate.createdAt + CANDIDATE_TTL_MS <= Date.now()) {
    candidates.delete(key(owner, pageId))
    erase(candidate)
    return undefined
  }
  return candidate
}

export function consumeCredentialCandidate(candidate: CredentialCandidate): void {
  const mapKey = key(candidate.owner, candidate.pageId)
  if (candidates.get(mapKey)?.id === candidate.id) candidates.delete(mapKey)
  erase(candidate)
  notify()
}

export function discardCredentialCandidates(owner: string, pageId: string): void {
  const mapKey = key(owner, pageId)
  const candidate = candidates.get(mapKey)
  if (candidate === undefined) return
  candidates.delete(mapKey)
  erase(candidate)
  notify()
}
