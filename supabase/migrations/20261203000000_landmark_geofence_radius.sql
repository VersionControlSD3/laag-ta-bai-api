-- Per-landmark on-site radius for scan verification (ClickUp #53).
-- Null means the API default (DEFAULT_GEOFENCE_METERS in src/domain/geofence.ts).
-- Set a larger value for big sites, e.g.:
--   update public.landmarks set geofence_radius_m = 400 where id = 'fort-san-pedro';
alter table public.landmarks
  add column if not exists geofence_radius_m integer
    check (geofence_radius_m is null or geofence_radius_m between 25 and 5000);
