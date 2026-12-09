import type {
  Landmark,
  PartnerOffer,
  Profile,
  ProfileUpdate,
  Quest,
  Redemption,
  SavedPlace,
  StoredPartner,
  UserAccount,
  Visit,
  VisitSource,
} from '../domain/types.js'

export type NewVisit = { userId: string; landmarkId: string; source: VisitSource; xpAwarded: number }

/**
 * Thrown by addVisit when the user already has an XP-earning visit at the
 * landmark on the same PHT day (enforced by the database, so concurrent
 * requests cannot both earn XP).
 */
export class DuplicateRewardError extends Error {
  constructor() {
    super('XP for this landmark was already awarded today')
    this.name = 'DuplicateRewardError'
  }
}

export type NewReward = NewVisit & { streakCount: number; lastActiveDate: string }

export type NewRedemption = Omit<Redemption, 'id' | 'createdAt'> & { idempotencyKey: string }

/** Thrown by redeemOffer when xp - xpSpent is below the offer's cost. */
export class InsufficientXpError extends Error {
  constructor() {
    super('Not enough XP for this offer')
    this.name = 'InsufficientXpError'
  }
}

/** Thrown by redeemOffer for a second redemption of one offer on the same PHT day. */
export class AlreadyRedeemedTodayError extends Error {
  constructor() {
    super('This offer was already redeemed today')
    this.name = 'AlreadyRedeemedTodayError'
  }
}

export type ProfileDefaults = {
  displayName?: string
  nationality?: string | null
  bio?: string | null
  termsAcceptedAt?: string | null
}

export type NewUserAccount = {
  email: string
  passwordHash: string
  displayName: string
  nationality?: string | null
  bio?: string | null
  termsAcceptedAt?: string | null
}
export type StoredUserAccount = UserAccount & { passwordHash: string }

/**
 * Data access used by the routes. Two implementations exist:
 * - memoryStore: seed data in process memory (local dev, tests, CI)
 * - supabaseStore: Supabase Postgres via the server-side secret key
 */
export interface DataStore {
  /** Request all pages when the caller needs to rank the full collection. */
  listLandmarks(options?: { allPages?: boolean }): Promise<Landmark[]>
  getLandmark(id: string): Promise<Landmark | null>
  saveLandmark(landmark: Landmark): Promise<Landmark>
  listQuests(): Promise<Quest[]>
  /** Returns the profile, creating a default one on first access. */
  getOrCreateProfile(userId: string, defaults?: ProfileDefaults): Promise<Profile>
  updateProfile(userId: string, update: ProfileUpdate & Partial<Pick<Profile, 'xp' | 'streakCount' | 'lastActiveDate' | 'termsAcceptedAt'>>): Promise<Profile>
  listVisits(userId: string): Promise<Visit[]>
  /** Throws DuplicateRewardError for a second XP-earning visit on the same PHT day. */
  addVisit(visit: NewVisit): Promise<Visit>
  /**
   * Saves an XP-earning visit and adds its XP and streak to the profile as one
   * all-or-nothing operation: a failure never leaves a visit whose XP was not
   * credited. XP is added as xp + n, so concurrent rewards both count. Throws
   * DuplicateRewardError when today's reward for the landmark was already taken.
   */
  recordReward(reward: NewReward): Promise<{ visit: Visit; profile: Profile }>
  /** Active partners only. */
  listPartners(): Promise<StoredPartner[]>
  /** Active partner with this QR token, or null. */
  findPartnerByQrToken(qrToken: string): Promise<StoredPartner | null>
  /** Active offers of active partners, optionally for one partner. */
  listPartnerOffers(partnerId?: string): Promise<PartnerOffer[]>
  /** Newest first. */
  listRedemptions(userId: string): Promise<Redemption[]>
  findRedemptionByKey(userId: string, idempotencyKey: string): Promise<Redemption | null>
  /**
   * Spends the XP and records the redemption as one all-or-nothing operation,
   * so concurrent requests cannot spend the same XP twice. A repeat of an
   * earlier idempotency key returns that redemption with replayed: true and
   * spends nothing. Throws InsufficientXpError or AlreadyRedeemedTodayError.
   */
  redeemOffer(redemption: NewRedemption): Promise<{ redemption: Redemption; profile: Profile; replayed: boolean }>
  createUserAccount?(user: NewUserAccount): Promise<UserAccount>
  findUserAccountByEmail?(email: string): Promise<StoredUserAccount | null>
  /** Whether any account (email, Google, confirmed or not) uses this email. Case-insensitive. */
  isEmailRegistered(email: string): Promise<boolean>
  findUserAccountById?(id: string): Promise<UserAccount | null>
  savePlace(userId: string, landmarkId: string): Promise<SavedPlace>
  listSavedPlaces(userId: string): Promise<SavedPlace[]>
  removeSavedPlace?(userId: string, landmarkId: string): Promise<boolean>
}
