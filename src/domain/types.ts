// Shapes returned by the API. Keep in sync with openapi.yaml and the
// frontend's src/api/types.ts.

export const LANDMARK_CATEGORIES = ['church', 'fort', 'monument', 'museum', 'heritage_house', 'temple'] as const
export type LandmarkCategory = (typeof LANDMARK_CATEGORIES)[number]

export type LandmarkStory = {
  about: string
  significance: string
  architecture: string
  trivia: string
}

export type Landmark = {
  id: string
  name: string
  category: LandmarkCategory
  district: string
  latitude: number
  longitude: number
  imageUrl: string | null
  admissionFee: number
  rating: number
  visitCount: number
  estimatedVisitMinutes: number
  visitingHours: string
  story: LandmarkStory
  /** On-site radius for scan verification; null or absent means DEFAULT_GEOFENCE_METERS. */
  geofenceRadiusMeters?: number | null
  distanceMeters?: number
}

export type LandmarkSummary = Omit<Landmark, 'story'> & { distanceMeters?: number }

export type Quest = {
  id: string
  title: string
  description: string
  badgeName: string
  landmarkIds: string[]
}

export type UserAccount = {
  id: string
  email: string
  displayName: string
  createdAt: string
}

export type Profile = {
  id: string
  displayName: string
  avatarUrl: string | null
  nationality: string | null
  bio: string | null
  language: 'en' | 'ceb'
  /** Lifetime XP. Drives rank and is never reduced by spending. */
  xp: number
  /** XP spent on partner rewards. The spendable balance is xp - xpSpent. */
  xpSpent: number
  streakCount: number
  lastActiveDate: string | null
  /** When the user accepted the Terms of Use; null until they do (e.g. a new Google account). */
  termsAcceptedAt: string | null
}

export type ProfileUpdate = Partial<
  Pick<Profile, 'displayName' | 'avatarUrl' | 'nationality' | 'bio' | 'language'>
>

export type VisitSource = 'scan' | 'chat' | 'manual'

export type Visit = {
  id: string
  userId: string
  landmarkId: string
  source: VisitSource
  xpAwarded: number
  createdAt: string
}

export type ChatMessage = { role: 'user' | 'model'; content: string; createdAt?: string }

export type SavedPlace = {
  id: string
  userId: string
  landmarkId: string
  createdAt: string
}

// Partner rewards: travelers spend XP on discounts at partner stores by
// scanning the store's QR code. Not in SRS v1.00; added for ticket #56.

export const DISCOUNT_TYPES = ['percent', 'fixed'] as const
export type DiscountType = (typeof DISCOUNT_TYPES)[number]

export type Partner = {
  id: string
  name: string
  category: string
  description: string
  address: string
  latitude: number
  longitude: number
  logoUrl: string | null
  /** How close (meters) a traveler must be to redeem; null turns the check off. */
  maxRedeemDistanceMeters: number | null
  distanceMeters?: number
}

/** Server-side partner record. The QR token never leaves the API. */
export type StoredPartner = Partner & { qrToken: string }

export type PartnerOffer = {
  id: string
  partnerId: string
  title: string
  description: string
  xpCost: number
  discountType: DiscountType
  /** Percent off (1-100) or pesos off, depending on discountType. */
  discountValue: number
}

export type Redemption = {
  id: string
  userId: string
  partnerId: string
  offerId: string
  xpSpent: number
  /** Short code the cashier reads off the voucher screen. */
  code: string
  createdAt: string
  expiresAt: string
}
