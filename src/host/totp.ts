/**
 * Pure-local RFC 6238 TOTP generation. Supports plain Base32 secrets and otpauth:// URIs.
 * @module dsh-browser/host/totp
 */
import { createHmac } from 'node:crypto'

export interface ParsedTotpSecret {
  readonly secret: string
  readonly digits: number
  readonly period: number
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function decodeBase32(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/u, '')
  if (normalized === '' || !/^[A-Z2-7]+$/u.test(normalized)) throw new Error('TOTP secret must be Base32')
  let bits = 0
  let value = 0
  const output: number[] = []
  for (const character of normalized) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(character)
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  if (output.length === 0) throw new Error('TOTP secret must be Base32')
  return Buffer.from(output)
}

export function canonicalBase32Secret(input: string): string {
  const normalized = input.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/u, '')
  decodeBase32(normalized)
  return normalized
}

export function parseTotpSecret(input: string): ParsedTotpSecret {
  const value = String(input ?? '').trim()
  if (value === '') throw new Error('TOTP secret is required')
  if (!value.toLowerCase().startsWith('otpauth://totp/')) {
    return { secret: canonicalBase32Secret(value), digits: 6, period: 30 }
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('TOTP otpauth URI is invalid')
  }
  if (url.protocol !== 'otpauth:' || url.hostname.toLowerCase() !== 'totp') throw new Error('only otpauth TOTP URIs are supported')
  const secret = url.searchParams.get('secret')
  if (secret === null) throw new Error('TOTP otpauth URI is missing its secret')
  const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase()
  if (algorithm !== 'SHA1' && algorithm !== 'SHA-1') throw new Error('only HMAC-SHA1 TOTP secrets are supported')
  const digits = Number(url.searchParams.get('digits') ?? '6')
  const period = Number(url.searchParams.get('period') ?? '30')
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error('TOTP digits must be 6, 7 or 8')
  if (!Number.isInteger(period) || period < 5 || period > 300) throw new Error('TOTP period must be between 5 and 300 seconds')
  return { secret: canonicalBase32Secret(secret), digits, period }
}

export function normalizeTotpSecretInput(input: string): string {
  const value = String(input ?? '').trim()
  const parsed = parseTotpSecret(value)
  if (value.toLowerCase().startsWith('otpauth://totp/')) return value
  return parsed.secret
}

export function generateTotp(input: string, timestamp = Date.now()): { code: string; remainingSeconds: number; period: number } {
  const parsed = parseTotpSecret(input)
  const step = Math.floor(timestamp / 1000 / parsed.period)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', decodeBase32(parsed.secret)).update(counter).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  const modulus = 10 ** parsed.digits
  const seconds = Math.floor(timestamp / 1000)
  return {
    code: String(binary % modulus).padStart(parsed.digits, '0'),
    remainingSeconds: parsed.period - (seconds % parsed.period),
    period: parsed.period,
  }
}
