import { distanceMeters, type Coordinates } from '../domain/geo.js'
import { VOUCHER_TTL_MINUTES, voucherCode, xpBalance } from '../domain/rewards.js'
import type { Partner, PartnerOffer, Redemption, StoredPartner } from '../domain/types.js'
import { HttpError, notFound } from '../lib/errors.js'
import { AlreadyRedeemedTodayError, InsufficientXpError, type DataStore } from '../repositories/store.js'

/** Partner as sent to clients: never includes the QR token. */
export function publicPartner({ qrToken: _qrToken, ...partner }: StoredPartner, origin?: Coordinates): Partner {
  return origin ? { ...partner, distanceMeters: distanceMeters(origin, partner) } : partner
}

export type RedemptionView = Redemption & {
  /** True until expiresAt; the voucher screen shows a countdown. */
  active: boolean
  partner: { id: string; name: string; address: string } | null
  offer: Pick<PartnerOffer, 'id' | 'title' | 'discountType' | 'discountValue'> | null
}

/** Adds partner and offer names so the app can show a voucher or history row on its own. */
export async function describeRedemptions(store: DataStore, redemptions: Redemption[], now = new Date()) {
  if (redemptions.length === 0) return []
  const [partners, offers] = await Promise.all([store.listPartners(), store.listPartnerOffers()])
  return redemptions.map((r): RedemptionView => {
    const partner = partners.find((p) => p.id === r.partnerId)
    const offer = offers.find((o) => o.id === r.offerId)
    return {
      ...r,
      active: new Date(r.expiresAt).getTime() > now.getTime(),
      partner: partner ? { id: partner.id, name: partner.name, address: partner.address } : null,
      offer: offer
        ? { id: offer.id, title: offer.title, discountType: offer.discountType, discountValue: offer.discountValue }
        : null,
    }
  })
}

const keyReused = () =>
  new HttpError(409, 'idempotency_key_reused', 'This idempotency key was already used for another offer')

export type RedeemInput = {
  qrToken: string
  offerId: string
  idempotencyKey: string
  origin?: Coordinates
}

/**
 * Spends XP on a partner offer and issues a short-lived voucher. A retry with
 * the same idempotency key returns the first voucher (replayed: true) without
 * spending again or re-checking location.
 */
export async function redeemOffer(
  store: DataStore,
  user: { id: string; displayName?: string },
  input: RedeemInput,
  now = new Date(),
) {
  const profile = await store.getOrCreateProfile(user.id, { displayName: user.displayName })

  const earlier = await store.findRedemptionByKey(user.id, input.idempotencyKey)
  if (earlier) {
    if (earlier.offerId !== input.offerId) throw keyReused()
    const [redemption] = await describeRedemptions(store, [earlier], now)
    return { redemption: redemption!, xpBalance: xpBalance(profile), replayed: true }
  }

  const partner = await store.findPartnerByQrToken(input.qrToken)
  if (!partner) throw notFound('Partner not found')
  const offer = (await store.listPartnerOffers(partner.id)).find((o) => o.id === input.offerId)
  if (!offer) throw notFound('Offer not found')

  if (partner.maxRedeemDistanceMeters !== null) {
    if (!input.origin) {
      throw new HttpError(400, 'location_required', 'Share your location to redeem at this partner')
    }
    const distance = distanceMeters(input.origin, partner)
    if (distance > partner.maxRedeemDistanceMeters) {
      throw new HttpError(403, 'too_far', `Redeem this offer at ${partner.name}`, {
        distanceMeters: distance,
        maxDistanceMeters: partner.maxRedeemDistanceMeters,
      })
    }
  }

  try {
    const result = await store.redeemOffer({
      userId: user.id,
      partnerId: partner.id,
      offerId: offer.id,
      xpSpent: offer.xpCost,
      code: voucherCode(),
      idempotencyKey: input.idempotencyKey,
      expiresAt: new Date(now.getTime() + VOUCHER_TTL_MINUTES * 60_000).toISOString(),
    })
    // A concurrent request with the same key can commit between the check
    // above and this call; the store then replays that request's voucher,
    // which may be for another offer. Nothing was spent by this request.
    if (result.replayed && result.redemption.offerId !== offer.id) throw keyReused()
    const [redemption] = await describeRedemptions(store, [result.redemption], now)
    return { redemption: redemption!, xpBalance: xpBalance(result.profile), replayed: result.replayed }
  } catch (error) {
    if (error instanceof InsufficientXpError) {
      throw new HttpError(409, 'insufficient_xp', error.message, {
        xpBalance: xpBalance(await store.getOrCreateProfile(user.id)),
        xpCost: offer.xpCost,
      })
    }
    if (error instanceof AlreadyRedeemedTodayError) {
      throw new HttpError(409, 'already_redeemed_today', error.message)
    }
    throw error
  }
}
