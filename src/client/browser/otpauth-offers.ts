/**
 * Transient 2FA setup offers: a page exposed an otpauth:// URI during user interaction,
 * and the chrome offers to attach the secret to the site's saved login. Memory-only;
 * the user must explicitly accept.
 */
export interface OtpauthOffer {
  readonly id: string
  readonly owner: string
  readonly pageId: string
  readonly origin: string
  readonly uri: string
  readonly secret: string
  readonly createdAt: number
}

const OFFER_TTL_MS = 2 * 60_000
const offers = new Map<string, OtpauthOffer>()
const listeners = new Set<() => void>()

function key(owner: string, pageId: string): string {
  return JSON.stringify([owner, pageId])
}

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribeOtpauthOffers(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Parse the secret out of an otpauth://totp/ URI; undefined when the URI is unusable. */
export function otpauthSecret(uri: string): string | undefined {
  try {
    const url = new URL(uri)
    if (url.protocol !== 'otpauth:' || url.hostname !== 'totp') return undefined
    const secret = (url.searchParams.get('secret') ?? '').replace(/\s/g, '').toUpperCase()
    if (!/^[A-Z2-7]{16,128}={0,6}$/.test(secret)) return undefined
    return secret
  } catch { return undefined }
}

export function publishOtpauthOffer(input: Omit<OtpauthOffer, 'id' | 'secret' | 'createdAt'>): OtpauthOffer | undefined {
  const secret = otpauthSecret(input.uri)
  if (secret === undefined || input.origin === '') return undefined
  const offer = { ...input, secret, id: crypto.randomUUID(), createdAt: Date.now() }
  offers.set(key(input.owner, input.pageId), offer)
  const owner = input.owner
  const pageId = input.pageId
  const timer = setTimeout(() => {
    if (offers.get(key(owner, pageId))?.id !== offer.id) return
    offers.delete(key(owner, pageId))
    notify()
  }, OFFER_TTL_MS)
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
  notify()
  return offer
}

export function otpauthOffer(owner: string, pageId: string | undefined): OtpauthOffer | undefined {
  if (pageId === undefined) return undefined
  const offer = offers.get(key(owner, pageId))
  if (offer === undefined) return undefined
  if (offer.createdAt + OFFER_TTL_MS <= Date.now()) {
    offers.delete(key(owner, pageId))
    return undefined
  }
  return offer
}

export function consumeOtpauthOffer(offer: OtpauthOffer): void {
  if (offers.get(key(offer.owner, offer.pageId))?.id === offer.id) offers.delete(key(offer.owner, offer.pageId))
  notify()
}
