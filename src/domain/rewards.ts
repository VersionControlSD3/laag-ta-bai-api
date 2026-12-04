import { randomInt } from 'node:crypto'

/** A voucher is valid this long after redemption, enough to reach the counter. */
export const VOUCHER_TTL_MINUTES = 15

/** Default "must be at the store" radius for new partners. */
export const DEFAULT_REDEEM_DISTANCE_METERS = 200

// No 0/O, 1/I/L: the cashier reads the code off a phone screen.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const VOUCHER_CODE_LENGTH = 6

export function voucherCode(): string {
  let code = ''
  for (let i = 0; i < VOUCHER_CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return code
}

export function xpBalance(profile: { xp: number; xpSpent: number }): number {
  return Math.max(profile.xp - profile.xpSpent, 0)
}
