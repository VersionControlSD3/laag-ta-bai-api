import { distanceMeters, type Coordinates } from './geo.js'
import type { Landmark } from './types.js'

/**
 * On-site radius used when a landmark has no `geofenceRadiusMeters` of its own.
 * Scans inside it count as a visit (XP, quest credit).
 */
export const DEFAULT_GEOFENCE_METERS = 250

/** In Cebu but outside every geofence: landmarks within this distance are suggested as "nearby". */
export const NEARBY_RADIUS_METERS = 2000

/**
 * Rough Cebu service area: Cebu island plus Bantayan, Camotes, Mactan and Olango.
 * GPS distances are only used when the traveller is inside it, so an internet photo
 * scanned from Manila never shows "570 km away". The box also touches the nearest
 * coasts of Negros and Bohol; there, nothing is within NEARBY_RADIUS_METERS, so the
 * scan falls back to image-related suggestions anyway.
 */
export const CEBU_BOUNDS = { south: 9.4, north: 11.3, west: 123.25, east: 124.45 }

export function isInCebu({ latitude, longitude }: Coordinates): boolean {
  return (
    latitude >= CEBU_BOUNDS.south &&
    latitude <= CEBU_BOUNDS.north &&
    longitude >= CEBU_BOUNDS.west &&
    longitude <= CEBU_BOUNDS.east
  )
}

export function geofenceRadius(landmark: Pick<Landmark, 'geofenceRadiusMeters'>): number {
  const radius = landmark.geofenceRadiusMeters
  return typeof radius === 'number' && radius > 0 ? radius : DEFAULT_GEOFENCE_METERS
}

export function isInsideGeofence(origin: Coordinates, landmark: Landmark): boolean {
  return distanceMeters(origin, landmark) <= geofenceRadius(landmark)
}
