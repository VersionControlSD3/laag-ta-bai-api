import { Router } from 'express'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { xpBalance } from '../domain/rewards.js'
import { phtDate } from '../domain/xp.js'
import { notFound } from '../lib/errors.js'
import { optionalAuth, requireAuth } from '../middleware/auth.js'
import { publicPartner, redeemOffer } from '../services/rewards.js'

// Partner rewards (ticket #56): spend XP on discounts at partner stores.

const qrToken = z.string().trim().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Not a partner QR code')

const numberQuery = z.string().trim().min(1).pipe(z.coerce.number())
const partnersQuery = z
  .object({
    lat: numberQuery.pipe(z.number().min(-90).max(90)).optional(),
    lng: numberQuery.pipe(z.number().min(-180).max(180)).optional(),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), 'Supply lat and lng together.')

const redeemBody = z
  .object({
    qrToken,
    offerId: z.string().trim().min(1),
    // One per confirm tap (e.g. crypto.randomUUID()); reuse it on retries.
    idempotencyKey: z.string().trim().min(8).max(100),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), 'Supply lat and lng together.')

export function partnersRouter(ctx: AppContext) {
  const router = Router()
  const authOptions = { ...ctx.auth, findDevAccount: ctx.store.findUserAccountById?.bind(ctx.store) }

  // All active partners with their offers, nearest first when lat/lng are sent.
  router.get('/partners', async (req, res) => {
    const { lat, lng } = partnersQuery.parse(req.query)
    const origin = lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : undefined
    const [partners, offers] = await Promise.all([ctx.store.listPartners(), ctx.store.listPartnerOffers()])
    const data = partners
      .map((p) => ({ ...publicPartner(p, origin), offers: offers.filter((o) => o.partnerId === p.id) }))
      .sort((a, b) => (origin ? a.distanceMeters! - b.distanceMeters! : a.name.localeCompare(b.name)))
    res.json({ data })
  })

  // What the app shows after scanning a partner QR code.
  router.get('/partners/by-qr/:token', optionalAuth(authOptions), async (req, res) => {
    const parsed = qrToken.safeParse(req.params.token)
    const partner = parsed.success ? await ctx.store.findPartnerByQrToken(parsed.data) : null
    if (!partner) throw notFound('Partner not found')

    const offers = await ctx.store.listPartnerOffers(partner.id)
    let balance: number | null = null
    let redeemedTodayOfferIds: string[] = []
    if (req.user) {
      res.set('Cache-Control', 'private, no-store')
      const [profile, redemptions] = await Promise.all([
        ctx.store.getOrCreateProfile(req.user.id, { displayName: req.user.displayName }),
        ctx.store.listRedemptions(req.user.id),
      ])
      balance = xpBalance(profile)
      const today = phtDate(new Date())
      redeemedTodayOfferIds = redemptions
        .filter((r) => r.partnerId === partner.id && phtDate(new Date(r.createdAt)) === today)
        .map((r) => r.offerId)
    }
    res.json({ data: { partner: publicPartner(partner), offers, xpBalance: balance, redeemedTodayOfferIds } })
  })

  router.post('/redemptions', requireAuth(authOptions), async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const { lat, lng, ...input } = redeemBody.parse(req.body)
    const origin = lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : undefined
    const { replayed, ...result } = await redeemOffer(ctx.store, req.user!, { ...input, origin })
    res.status(replayed ? 200 : 201).json({ data: result })
  })

  return router
}
