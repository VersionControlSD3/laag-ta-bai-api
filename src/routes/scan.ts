import { Router } from 'express'
import multer from 'multer'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { distanceMeters, type Coordinates } from '../domain/geo.js'
import { isInCebu, isInsideGeofence, NEARBY_RADIUS_METERS } from '../domain/geofence.js'
import { LANDMARK_CATEGORIES, type Landmark, type LandmarkSummary } from '../domain/types.js'
import type { Identification } from '../lib/ai.js'
import { badRequest, HttpError } from '../lib/errors.js'
import { optionalAuth } from '../middleware/auth.js'
import { tryRecordEngagement } from '../services/progress.js'
import { toSummary } from './landmarks.js'

// SRS 3.1.1.1.c supported formats. The 720p minimum is checked in the frontend
// before upload because decoding HEIC on the server would need a native library.
export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/heic', 'image/heif']
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MIN_CONFIDENCE = 0.8 // SRS 3.1.1.2.c
/** Non-identified scans always suggest between MIN_CANDIDATES and MAX_CANDIDATES landmarks. */
export const MIN_CANDIDATES = 3
export const MAX_CANDIDATES = 5

export type CandidateSource = 'geofence' | 'nearby' | 'visual_related' | 'popular'

/** Same order as GET /v1/landmarks/popular. */
function byPopularity(a: Landmark, b: Landmark): number {
  return b.rating - a.rating || b.visitCount - a.visitCount || a.id.localeCompare(b.id)
}

/**
 * Landmarks to offer when a scan is not identified (ClickUp #53).
 * `local` is the traveller's position only when they are in Cebu; elsewhere, or
 * with GPS off, distances are ignored and the photo itself decides.
 */
export function suggestCandidates(
  landmarks: Landmark[],
  local: Coordinates | undefined,
  identification: Pick<Identification, 'relatedLandmarkIds' | 'depictsPlace'>,
  guess: Landmark | null,
): { source: CandidateSource; candidates: LandmarkSummary[] } {
  const byId = new Map(landmarks.map((l) => [l.id, l]))
  const related = [guess?.id, ...(identification.relatedLandmarkIds ?? [])]
    .map((id) => (id ? byId.get(id) : undefined))
    .filter((l): l is Landmark => !!l)
  const popular = [...landmarks].sort(byPopularity)

  let source: CandidateSource
  let primary: Landmark[]
  const geofenced = local ? landmarks.filter((l) => isInsideGeofence(local, l)) : []
  const nearby = local
    ? landmarks.filter((l) => !geofenced.includes(l) && distanceMeters(local, l) <= NEARBY_RADIUS_METERS)
    : []
  const closest = (a: Landmark, b: Landmark) => distanceMeters(local!, a) - distanceMeters(local!, b)
  if (geofenced.length) {
    source = 'geofence'
    primary = [...geofenced.sort(closest), ...nearby.sort(closest)]
  } else if (nearby.length) {
    source = 'nearby'
    primary = nearby.sort(closest)
  } else if (identification.depictsPlace !== false && related.length) {
    source = 'visual_related'
    primary = related
  } else {
    source = 'popular'
    primary = popular
  }

  // Top up to MIN_CANDIDATES with image-related, then popular landmarks.
  const picked: Landmark[] = []
  for (const l of [...primary, ...related, ...popular]) {
    if (picked.length >= MAX_CANDIDATES) break
    if (picked.length >= MIN_CANDIDATES && !primary.includes(l)) break
    if (!picked.includes(l)) picked.push(l)
  }
  return { source, candidates: picked.map((l) => toSummary(l, local)) }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
})

const coordinateNumber = z.union([
  z.number(),
  z.string().trim().min(1).pipe(z.coerce.number()),
])
const latitude = coordinateNumber.pipe(z.number().min(-90).max(90))
const longitude = coordinateNumber.pipe(z.number().min(-180).max(180))

const scanBody = z
  .object({
    lat: latitude.optional(),
    lng: longitude.optional(),
  })
  .refine(
    (body) => (body.lat === undefined) === (body.lng === undefined),
    'Supply lat and lng together.',
  )

/**
 * Gemini may describe a catalogued landmark in other words (e.g. "Magellan's
 * Cross Kiosk"). The position is usually the traveler's GPS, so allow some slack.
 */
export const DUPLICATE_RADIUS_METERS = 300

function finiteOr(value: unknown, fallback: number): number {
  const n = typeof value === 'string' && value.trim() === '' ? NaN : Number(value ?? NaN)
  return Number.isFinite(n) ? n : fallback
}

/** Words ignored entirely when comparing names. */
const NAME_STOPWORDS = new Set(['the', 'of', 'de', 'del', 'la', 'ng', 'sa', 'cebu', 'city'])

/**
 * Words that describe a kind of place rather than a particular one. They still
 * have to match, but a name match needs at least one word outside this list,
 * so "Cebu City Museum" never matches "Casa Gorordo Museum" on "museum" alone.
 */
const GENERIC_NAME_WORDS = new Set([
  'ancestral', 'basilica', 'building', 'cathedral', 'center', 'centre', 'chapel', 'church', 'cross',
  'fort', 'garden', 'hall', 'heritage', 'house', 'kiosk', 'landmark', 'memorial', 'minore', 'monument',
  'museum', 'national', 'old', 'park', 'parish', 'plaza', 'san', 'santa', 'santo', 'shrine', 'sto',
  'temple', 'tower',
])

/** Lowercase, accent-free words with possessives and plurals folded ("Magellan's" / "Magellans" -> "magellan"). */
export function nameTokens(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/['‘’ʼ`]/g, '')
      .split(/[^a-z0-9]+/)
      .map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t))
      .filter((t) => t && !NAME_STOPWORDS.has(t)),
  )
}

/**
 * Finds an existing landmark that the discovered one most likely duplicates:
 * one nearby where every word of the shorter name appears in the longer one
 * and at least one shared word is distinctive (not GENERIC_NAME_WORDS).
 */
export function findDuplicate(
  landmarks: Landmark[],
  name: string,
  position: { latitude: number; longitude: number },
): Landmark | null {
  const discovered = nameTokens(name)
  let best: { landmark: Landmark; distance: number } | null = null
  for (const landmark of landmarks) {
    const distance = distanceMeters(position, landmark)
    if (distance > DUPLICATE_RADIUS_METERS) continue
    const existing = nameTokens(landmark.name)
    const shared = [...existing].filter((t) => discovered.has(t))
    // Every significant word of the shorter name must appear in the longer one.
    const smaller = Math.min(existing.size, discovered.size)
    if (smaller === 0 || shared.length < smaller) continue
    if (!shared.some((t) => !GENERIC_NAME_WORDS.has(t))) continue
    if (!best || distance < best.distance) best = { landmark, distance }
  }
  return best?.landmark ?? null
}

const rateError = { code: 'rate_limited', message: 'Too many scan requests. Please try again later.' }

export function scanRouter(ctx: AppContext) {
  const router = Router()
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: rateError },
  })

  router.post('/scan', limiter, optionalAuth(ctx.auth), upload.single('image'), async (req, res) => {
    const file = req.file
    if (!file) throw badRequest('Attach a photo in the "image" field.')
    if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      throw badRequest('Unsupported image format. Use JPEG, PNG or HEIC.')
    }
    const { lat, lng } = scanBody.parse(req.body)
    const origin = lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : undefined
    const inCebu = origin ? isInCebu(origin) : null
    // GPS is only meaningful inside Cebu; an internet photo scanned from abroad is judged on the image alone.
    const local = origin && inCebu ? origin : undefined

    const landmarks = await ctx.store.listLandmarks()
    const ordered = local
      ? [...landmarks].sort((a, b) => distanceMeters(local, a) - distanceMeters(local, b))
      : landmarks

    let result
    try {
      result = await ctx.ai.identifyLandmark({
        image: file.buffer,
        mimeType: file.mimetype,
        candidates: ordered.map(({ id, name, district }) => ({ id, name, district })),
      })
    } catch {
      throw new HttpError(503, 'ai_unavailable', 'The landmark scanner is temporarily unavailable. Please try again later.')
    }

    let match = ordered.find((l) => l.id === result.landmarkId) ?? null

    // If Gemini identified a Cebu heritage landmark that was not in our initial candidate list,
    // dynamically register and save it to the store so travelers can view it, chat about it,
    // and visit it.
    if (!match && result.discovered && result.confidence >= MIN_CONFIDENCE) {
      const slug =
        result.discovered.name
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)/g, '') || `landmark-${Date.now()}`

      const latitude = local?.latitude ?? finiteOr(result.discovered.latitude, 10.3157)
      const longitude = local?.longitude ?? finiteOr(result.discovered.longitude, 123.8854)
      const existing =
        (await ctx.store.getLandmark(slug)) ??
        // The full catalog, not the first page used for the candidate list,
        // so a name variant of a later-page landmark is still caught.
        findDuplicate(await ctx.store.listLandmarks({ allPages: true }), result.discovered.name, { latitude, longitude })
      if (existing) {
        match = existing
      } else {
        const category = (LANDMARK_CATEGORIES as readonly string[]).includes(result.discovered.category)
          ? result.discovered.category
          : 'monument'

        const newLandmark: Landmark = {
          id: slug,
          name: result.discovered.name.trim(),
          category,
          district: result.discovered.district.trim(),
          latitude,
          longitude,
          imageUrl: null,
          // Gemini can send non-numeric or fractional values; NaN would be stored as null.
          admissionFee: Math.max(0, Math.round(finiteOr(result.discovered.admissionFee, 0) * 100) / 100),
          rating: 4.5,
          visitCount: 0,
          estimatedVisitMinutes: Math.max(10, Math.round(finiteOr(result.discovered.estimatedVisitMinutes, 30))),
          visitingHours: result.discovered.visitingHours?.trim() || 'Open daily',
          story: {
            about: result.discovered.story.about.trim(),
            significance: result.discovered.story.significance.trim(),
            architecture: result.discovered.story.architecture.trim(),
            trivia: result.discovered.story.trivia.trim(),
          },
        }
        match = await ctx.store.saveLandmark(newLandmark)
      }
    }

    let status: 'identified' | 'low_confidence' | 'not_nearby' | 'unrecognized'
    let suggestion: ReturnType<typeof suggestCandidates> | null = null
    const geofenceVerified = !!(match && local && isInsideGeofence(local, match))
    if (match && result.confidence >= MIN_CONFIDENCE) {
      // In Cebu and standing inside a different landmark's geofence: the photo may be of where they
      // are, so ask, offering the visual match as well. Otherwise it is a remote preview: the story
      // opens, but only an on-site (geofence-verified) scan earns visit XP.
      const here = local && !geofenceVerified ? landmarks.filter((l) => l.id !== match.id && isInsideGeofence(local, l)) : []
      if (here.length) {
        status = 'not_nearby'
        const around = suggestCandidates(landmarks, local, { relatedLandmarkIds: [match.id] }, null)
        const withMatch = around.candidates.filter((c) => c.id !== match.id).slice(0, MAX_CANDIDATES - 1)
        suggestion = { source: 'geofence', candidates: [...withMatch, toSummary(match, local)] }
      } else {
        status = 'identified'
      }
    } else {
      status = match ? 'low_confidence' : 'unrecognized'
      suggestion = suggestCandidates(landmarks, local, result, match)
    }

    const engagement =
      status === 'identified' && geofenceVerified && match && req.user
        ? await tryRecordEngagement(ctx.store, req.user.id, match.id, 'scan', { displayName: req.user.displayName })
        : null

    res.set('Cache-Control', 'no-store')
    res.json({
      data: {
        status,
        confidence: result.confidence,
        landmark: status === 'identified' ? match : null,
        candidates: suggestion?.candidates ?? [],
        candidateSource: suggestion?.source ?? null,
        geofenceVerified: status === 'identified' && geofenceVerified,
        inCebu,
        detectedHint: result.detectedHint ?? null,
        progress: engagement && {
          xpAwarded: engagement.xpAwarded,
          rank: engagement.rank,
          leveledUp: engagement.leveledUp,
          newBadges: engagement.newBadges,
        },
      },
    })
  })

  return router
}
