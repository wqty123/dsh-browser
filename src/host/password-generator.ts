/**
 * Cryptographically random local password generation.
 * @module dsh-browser/host/password-generator
 */
import { randomBytes } from 'node:crypto'

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const DIGITS = '0123456789'
const SYMBOLS = '!@#$%^&*()-_=+[]{};:,.?'
const ALL = UPPER + LOWER + DIGITS + SYMBOLS

function randomIndex(length: number): number {
  const limit = Math.floor(256 / length) * length
  for (;;) {
    const value = randomBytes(1)[0]
    if (value < limit) return value % length
  }
}

function randomCharacter(alphabet: string): string {
  return alphabet[randomIndex(alphabet.length)]
}

export function generateStrongPassword(length = 20): string {
  if (!Number.isInteger(length) || length < 4 || length > 256) throw new Error('password length must be an integer between 4 and 256')
  const characters = [
    randomCharacter(UPPER),
    randomCharacter(LOWER),
    randomCharacter(DIGITS),
    randomCharacter(SYMBOLS),
  ]
  while (characters.length < length) characters.push(randomCharacter(ALL))
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swap = randomIndex(index + 1)
    const value = characters[index]
    characters[index] = characters[swap]
    characters[swap] = value
  }
  return characters.join('')
}
