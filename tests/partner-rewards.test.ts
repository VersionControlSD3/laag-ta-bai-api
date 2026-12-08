import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp, createContext } from '../src/createApp.js'
import type { AppContext } from '../src/context.js'
import { loadEnv } from '../src/config/env.js'
import { PARTNERS } from '../src/data/seed.js'
import { VOUCHER_TTL_MINUTES } from '../src/domain/rewards.js'
import { createMemoryStore } from '../src/repositories/memoryStore.js'
import { redeemOffer } from '../src/services/rewards.js'

// Demo partners from src/data/seed.ts.
const kapehan = PARTNERS.find((p) => p.id === 'demo-sugbo-kapehan')!
const pasalubong = PARTNERS.find((p) => p.id === 'demo-parian-pasalubong')!
const atKapehan = { lat: kapehan.latitude, lng: kapehan.longitude }
const auth = { Authorization: 'Bearer dev:spender' }

let ctx: AppContext
let app: ReturnType<typeof createApp>

beforeEach(() => {
  ctx = createContext(loadEnv())
  app = createApp(ctx)
})

async function giveXp(userId: string, xp: number) {
  await ctx.store.getOrCreateProfile(userId)
  await ctx.store.updateProfile(userId, { xp })
}

const redeem = (body: Record<string, unknown>, headers = auth) =>
  request(app)
    .post('/v1/redemptions')
    .set(headers)
    .send({ qrToken: kapehan.qrToken, offerId: 'demo-kapehan-10-off', idempotencyKey: crypto.randomUUID(), ...atKapehan, ...body })

describe('GET /v1/partners', () => {
  it('lists active partners with their offers and never exposes QR tokens', async () => {
    const res = await request(app).get('/v1/partners')

    expect(res.status).toBe(200)
    expect(res.body.data.map((p: { id: string }) => p.id).sort()).toEqual([kapehan.id, pasalubong.id].sort())
    expect(res.body.data.find((p: { id: string }) => p.id === kapehan.id).offers).toHaveLength(2)
    expect(JSON.stringify(res.body)).not.toContain(kapehan.qrToken)
  })

  it('sorts by distance when lat and lng are sent', async () => {
    const res = await request(app).get('/v1/partners').query({ lat: pasalubong.latitude, lng: pasalubong.longitude })

    expect(res.body.data[0].id).toBe(pasalubong.id)
    expect(res.body.data[0].distanceMeters).toBe(0)
  })

  it('rejects lat without lng', async () => {
    const res = await request(app).get('/v1/partners').query({ lat: 10.3 })
    expect(res.status).toBe(400)
  })
})

describe('GET /v1/partners/by-qr/:token', () => {
  it('returns 404 for an unknown or malformed code', async () => {
    expect((await request(app).get('/v1/partners/by-qr/not-a-real-token')).status).toBe(404)
    expect((await request(app).get('/v1/partners/by-qr/x')).status).toBe(404)
  })

  it('returns the partner and offers, with no balance when signed out', async () => {
    const res = await request(app).get(`/v1/partners/by-qr/${kapehan.qrToken}`)

    expect(res.status).toBe(200)
    expect(res.body.data.partner).toMatchObject({ id: kapehan.id, name: kapehan.name })
    expect(res.body.data.partner.qrToken).toBeUndefined()
    expect(res.body.data.offers.map((o: { id: string }) => o.id)).toEqual(['demo-kapehan-10-off', 'demo-kapehan-50-pesos'])
    expect(res.body.data.xpBalance).toBeNull()
    expect(res.body.data.redeemedTodayOfferIds).toEqual([])
  })

  it('includes the spendable balance and today\'s redemptions when signed in', async () => {
    await giveXp('spender', 1000)
    await redeem({})

    const res = await request(app).get(`/v1/partners/by-qr/${kapehan.qrToken}`).set(auth)

    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body.data.xpBalance).toBe(700)
    expect(res.body.data.redeemedTodayOfferIds).toEqual(['demo-kapehan-10-off'])
  })
})

describe('POST /v1/redemptions', () => {
  it('requires sign-in', async () => {
    const res = await redeem({}, { Authorization: '' })
    expect(res.status).toBe(401)
  })

  it.each([
    { qrToken: '' },
    { offerId: '' },
    { idempotencyKey: 'short' },
    { lat: 10.3, lng: undefined },
  ])('validates the body: %j', async (body) => {
    const res = await redeem(body)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('validation_error')
  })

  it('returns 404 for an unknown partner, or an offer from another partner', async () => {
    await giveXp('spender', 1000)
    expect((await redeem({ qrToken: 'unknownToken123' })).status).toBe(404)
    const res = await redeem({ offerId: 'demo-pasalubong-15-off' })
    expect(res.status).toBe(404)
    expect(res.body.error.message).toBe('Offer not found')
  })

  it('requires the traveler\'s location', async () => {
    await giveXp('spender', 1000)
    const res = await redeem({ lat: undefined, lng: undefined })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('location_required')
  })

  it('refuses redemption away from the store', async () => {
    await giveXp('spender', 1000)
    // Fort San Pedro, roughly 500 m from the demo café.
    const res = await redeem({ lat: 10.29236, lng: 123.90587 })

    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('too_far')
    expect(res.body.error.details.maxDistanceMeters).toBe(200)
    expect(res.body.error.details.distanceMeters).toBeGreaterThan(200)
  })

  it('refuses when the balance is below the cost and spends nothing', async () => {
    await giveXp('spender', 250)
    const res = await redeem({})

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('insufficient_xp')
    expect(res.body.error.details).toEqual({ xpBalance: 250, xpCost: 300 })
    expect((await ctx.store.listRedemptions('spender'))).toHaveLength(0)
  })

  it('issues a voucher and lowers the balance, not the rank', async () => {
    await giveXp('spender', 1000)
    const before = Date.now()
    const res = await redeem({})

    expect(res.status).toBe(201)
    expect(res.headers['cache-control']).toBe('private, no-store')
    const { redemption, xpBalance } = res.body.data
    expect(xpBalance).toBe(700)
    expect(redemption).toMatchObject({
      offerId: 'demo-kapehan-10-off',
      partnerId: kapehan.id,
      xpSpent: 300,
      active: true,
      partner: { id: kapehan.id, name: kapehan.name },
      offer: { id: 'demo-kapehan-10-off', discountType: 'percent', discountValue: 10 },
    })
    expect(redemption.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/)
    const ttl = new Date(redemption.expiresAt).getTime() - before
    expect(ttl).toBeGreaterThanOrEqual(VOUCHER_TTL_MINUTES * 60_000 - 1000)
    expect(ttl).toBeLessThanOrEqual(VOUCHER_TTL_MINUTES * 60_000 + 1000)

    const me = await request(app).get('/v1/me').set(auth)
    expect(me.body.data.profile).toMatchObject({ xp: 1000, xpSpent: 300 })
    expect(me.body.data.xpBalance).toBe(700)
    expect(me.body.data.rank.xp).toBe(1000)
  })

  it('returns the first voucher for a retried request without spending again', async () => {
    await giveXp('spender', 1000)
    const idempotencyKey = crypto.randomUUID()
    const first = await redeem({ idempotencyKey })
    // A retry may come from elsewhere; it is not re-checked for location.
    const retry = await redeem({ idempotencyKey, lat: undefined, lng: undefined })

    expect(first.status).toBe(201)
    expect(retry.status).toBe(200)
    expect(retry.body.data.redemption.id).toBe(first.body.data.redemption.id)
    expect(retry.body.data.redemption.code).toBe(first.body.data.redemption.code)
    expect(retry.body.data.xpBalance).toBe(700)
  })

  it('rejects an idempotency key reused for a different offer', async () => {
    await giveXp('spender', 1000)
    const idempotencyKey = crypto.randomUUID()
    await redeem({ idempotencyKey })
    const res = await redeem({ idempotencyKey, offerId: 'demo-kapehan-50-pesos' })

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('idempotency_key_reused')
  })

  it('allows one redemption per offer per day', async () => {
    await giveXp('spender', 1000)
    await redeem({})
    const again = await redeem({})
    const otherOffer = await redeem({ offerId: 'demo-kapehan-50-pesos' })

    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('already_redeemed_today')
    expect(otherOffer.status).toBe(201)
    expect(otherOffer.body.data.xpBalance).toBe(200)
  })

  it('cannot spend the same XP twice through simultaneous requests', async () => {
    await giveXp('spender', 600)
    const [a, b] = await Promise.all([redeem({}), redeem({ offerId: 'demo-kapehan-50-pesos' })])

    expect([a.status, b.status].sort()).toEqual([201, 409])
    const profile = await ctx.store.getOrCreateProfile('spender')
    expect(profile.xpSpent).toBeLessThanOrEqual(profile.xp)
    expect(await ctx.store.listRedemptions('spender')).toHaveLength(1)
  })
})

describe('GET /v1/me/redemptions', () => {
  it('lists the traveler\'s own vouchers, newest first', async () => {
    await giveXp('spender', 1000)
    await giveXp('someone-else', 1000)
    await redeem({})
    await redeem({ offerId: 'demo-kapehan-50-pesos' })
    await redeem({}, { Authorization: 'Bearer dev:someone-else' })

    const res = await request(app).get('/v1/me/redemptions').set(auth)

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body.data.map((r: { offerId: string }) => r.offerId).sort()).toEqual([
      'demo-kapehan-10-off',
      'demo-kapehan-50-pesos',
    ])
    expect(res.body.data.every((r: { userId: string; active: boolean }) => r.userId === 'spender' && r.active)).toBe(true)
  })

  it('requires sign-in', async () => {
    expect((await request(app).get('/v1/me/redemptions')).status).toBe(401)
  })
})

describe('idempotency key reused for another offer in a race', () => {
  it('is rejected when the other request commits after the early check', async () => {
    const memory = createMemoryStore()
    // The early lookup misses, as if the other request had not committed yet.
    const store = { ...memory, findRedemptionByKey: async () => null }
    await memory.getOrCreateProfile('u')
    await memory.updateProfile('u', { xp: 1000 })
    const idempotencyKey = crypto.randomUUID()
    const input = { qrToken: kapehan.qrToken, idempotencyKey, origin: { latitude: kapehan.latitude, longitude: kapehan.longitude } }

    await redeemOffer(store, { id: 'u' }, { ...input, offerId: 'demo-kapehan-10-off' })
    const second = redeemOffer(store, { id: 'u' }, { ...input, offerId: 'demo-kapehan-50-pesos' })

    await expect(second).rejects.toMatchObject({ status: 409, code: 'idempotency_key_reused' })
    expect((await memory.getOrCreateProfile('u')).xpSpent).toBe(300)
  })
})

describe('partners without a distance limit', () => {
  it('redeem without a location', async () => {
    const memory = createMemoryStore()
    const store = {
      ...memory,
      findPartnerByQrToken: async (token: string) => {
        const partner = await memory.findPartnerByQrToken(token)
        return partner && { ...partner, maxRedeemDistanceMeters: null }
      },
    }
    await memory.getOrCreateProfile('u')
    await memory.updateProfile('u', { xp: 300 })

    const result = await redeemOffer(store, { id: 'u' }, {
      qrToken: kapehan.qrToken,
      offerId: 'demo-kapehan-10-off',
      idempotencyKey: crypto.randomUUID(),
    })

    expect(result.xpBalance).toBe(0)
    expect(result.replayed).toBe(false)
  })
})
