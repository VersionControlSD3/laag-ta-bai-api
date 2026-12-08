import { createClient } from '@supabase/supabase-js'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp, createContext } from '../src/createApp.js'
import { loadEnv } from '../src/config/env.js'

describe('GET /v1/me', () => {
  it('returns the signed-in local account and ignores another user ID in the query', async () => {
    const app = createApp(createContext(loadEnv()))
    const signup = async (email: string, displayName: string) => {
      const response = await request(app).post('/v1/auth/signup')
        .send({ email, displayName, password: 'Test password 2026' })
      expect(response.status).toBe(201)
      return response.body.data
    }
    const first = await signup('first@example.test', 'First Traveler')
    const other = await signup('other@example.test', 'Other Traveler')

    const response = await request(app).get('/v1/me')
      .set('Authorization', `Bearer ${first.session.accessToken}`)
      .query({ userId: other.user.id })
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.body.data).toMatchObject({
      profile: { id: first.user.id, displayName: 'First Traveler' },
      email: 'first@example.test',
      rank: { xp: 0 },
      stats: { visitedCount: 0 },
      badges: [],
      recentVisits: [],
    })
    expect(response.body.data.profile).not.toHaveProperty('passwordHash')
  })

  it('preserves email-less guest profiles in development', async () => {
    const app = createApp(createContext(loadEnv()))
    const response = await request(app).get('/v1/me').set('Authorization', 'Bearer dev:guest')
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({ profile: { id: 'guest' }, email: null })
  })

  it('returns the profile for the Supabase-verified user and rejects an invalid bearer token', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe('/auth/v1/user')
      const token = new Headers(init?.headers).get('authorization')
      return token === 'Bearer verified-token'
        ? Response.json({
          id: 'verified-user',
          email: 'verified@example.test',
          user_metadata: { display_name: 'Verified Traveler' },
        })
        : Response.json({ code: 'bad_jwt' }, { status: 401 })
    })
    const supabase = createClient('https://supabase.example.test', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch },
    })
    const ctx = createContext(loadEnv())
    const app = createApp({ ...ctx, auth: { supabase, devAuthEnabled: false } })
    const verified = await request(app).get('/v1/me').set('Authorization', 'Bearer verified-token')
    expect(verified.status).toBe(200)
    expect(verified.body.data).toMatchObject({
      profile: { id: 'verified-user', displayName: 'Verified Traveler' },
      email: 'verified@example.test',
    })
    expect((await request(app).get('/v1/me').set('Authorization', 'Bearer invalid-token')).status).toBe(401)
    expect((await request(app).get('/v1/me').set('Authorization', 'Bearer dev:verified-user')).status).toBe(401)
  })
})

describe('PATCH /v1/me terms acceptance', () => {
  it('stamps termsAcceptedAt once and keeps the first acceptance', async () => {
    const app = createApp(createContext(loadEnv()))
    const auth = { Authorization: 'Bearer dev:new-google-user' }

    const before = await request(app).get('/v1/me').set(auth)
    expect(before.body.data.profile.termsAcceptedAt).toBeNull()

    const first = await request(app).patch('/v1/me').set(auth).send({ nationality: 'Filipino', acceptTerms: true })
    expect(first.status).toBe(200)
    expect(first.body.data).toMatchObject({ nationality: 'Filipino' })
    const acceptedAt = first.body.data.termsAcceptedAt
    expect(new Date(acceptedAt).toString()).not.toBe('Invalid Date')

    const again = await request(app).patch('/v1/me').set(auth).send({ acceptTerms: true, bio: 'Hi' })
    expect(again.body.data.termsAcceptedAt).toBe(acceptedAt)

    const other = await request(app).patch('/v1/me').set(auth).send({ bio: 'Still accepted' })
    expect(other.body.data.termsAcceptedAt).toBe(acceptedAt)
  })

  it('rejects anything but acceptTerms: true, including a client timestamp', async () => {
    const app = createApp(createContext(loadEnv()))
    const auth = { Authorization: 'Bearer dev:someone' }
    expect((await request(app).patch('/v1/me').set(auth).send({ acceptTerms: false })).status).toBe(400)
    expect((await request(app).patch('/v1/me').set(auth).send({ termsAcceptedAt: '2020-01-01T00:00:00Z' })).status).toBe(400)
  })
})

describe('POST /v1/auth/signup profile persistence (bug #24)', () => {
  it('persists nationality, bio, and server-stamped termsAcceptedAt in memory mode', async () => {
    const app = createApp(createContext(loadEnv()))
    const res = await request(app).post('/v1/auth/signup').send({
      email: 'signup.terms@example.test',
      password: 'Password123!',
      displayName: 'Maria Clara',
      nationality: '  Filipino  ',
      bio: '  Exploring Cebu heritage  ',
      acceptTerms: true,
      emailRedirectTo: 'http://localhost:5173/onboarding',
    })

    expect(res.status).toBe(201)
    const me = await request(app)
      .get('/v1/me')
      .set('Authorization', `Bearer ${res.body.data.session.accessToken}`)
    expect(me.status).toBe(200)
    expect(me.body.data.profile).toMatchObject({
      displayName: 'Maria Clara',
      nationality: 'Filipino',
      bio: 'Exploring Cebu heritage',
    })
    expect(me.body.data.profile.termsAcceptedAt).toEqual(expect.any(String))
    expect(new Date(me.body.data.profile.termsAcceptedAt).toString()).not.toBe('Invalid Date')
  })

  it('normalizes blank nationality/bio to null and leaves termsAcceptedAt null when acceptTerms is omitted', async () => {
    const app = createApp(createContext(loadEnv()))
    const res = await request(app).post('/v1/auth/signup').send({
      email: 'no.terms@example.test',
      password: 'Password123!',
      displayName: 'No Terms Yet',
      nationality: '   ',
      bio: '',
    })

    expect(res.status).toBe(201)
    const me = await request(app)
      .get('/v1/me')
      .set('Authorization', `Bearer ${res.body.data.session.accessToken}`)
    expect(me.status).toBe(200)
    expect(me.body.data.profile).toMatchObject({
      nationality: null,
      bio: null,
      termsAcceptedAt: null,
    })
  })

  it('rejects dateOfBirth, client timestamps, acceptTerms: false, and untrusted redirect URLs', async () => {
    const app = createApp(createContext(loadEnv({ CORS_ORIGINS: 'https://laagtabaistaging.vercel.app' })))
    const base = { email: 'strict@example.test', password: 'Password123!', displayName: 'Strict User' }

    expect((await request(app).post('/v1/auth/signup').send({ ...base, acceptTerms: false })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, termsAcceptedAt: '2020-01-01T00:00:00Z' })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, dateOfBirth: '1995-05-05' })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, date_of_birth: '1995-05-05' })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, nationality: 'a'.repeat(61) })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, bio: 'a'.repeat(281) })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, emailRedirectTo: 'https://evil.example/onboarding' })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, emailRedirectTo: 'http://laagtabaistaging.vercel.app/onboarding' })).status).toBe(400)
    expect((await request(app).post('/v1/auth/signup').send({ ...base, emailRedirectTo: 'https://laagtabaistaging.vercel.app/onboarding#frag' })).status).toBe(400)
  })

  it('persists profile fields before email confirmation in Supabase mode so first GET /v1/me bypasses /complete-profile', async () => {
    const confirmedUserId = '22222222-2222-4222-8222-222222222222'
    const googleUserId = '33333333-3333-4333-8333-333333333333'
    let capturedSignupUrl: URL | null = null
    let capturedSignupBody: Record<string, unknown> | null = null

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/auth/v1/signup') {
        capturedSignupUrl = url
        capturedSignupBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        // Email confirmation enabled: Supabase returns the newly created user with session: null.
        return Response.json({
          id: confirmedUserId,
          aud: 'authenticated',
          email: 'confirmed.elsewhere@example.test',
          user_metadata: { display_name: 'Cebu Explorer' },
          app_metadata: { provider: 'email' },
          identities: [{ id: 'id-1', provider: 'email' }],
          created_at: '2026-12-08T15:00:00Z',
        })
      }
      if (url.pathname === '/auth/v1/user') {
        const token = new Headers(init?.headers).get('authorization')
        if (token === 'Bearer confirmed-email-token') {
          return Response.json({
            id: confirmedUserId,
            email: 'confirmed.elsewhere@example.test',
            user_metadata: { display_name: 'Cebu Explorer' },
          })
        }
        if (token === 'Bearer new-google-token') {
          return Response.json({
            id: googleUserId,
            email: 'google.user@example.test',
            user_metadata: { display_name: 'Google Traveler' },
          })
        }
        return Response.json({ code: 'bad_jwt' }, { status: 401 })
      }
      return Response.json({ message: `unexpected ${url.pathname}` }, { status: 500 })
    })

    const makeClient = () =>
      createClient('https://supabase.example.test', 'sb_secret_test', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: fetchMock },
      })

    const ctx = createContext(loadEnv({ CORS_ORIGINS: 'https://laagtabaistaging.vercel.app' }))
    const app = createApp({
      ...ctx,
      auth: { supabase: makeClient(), devAuthEnabled: false, createSessionClient: makeClient },
    })

    const signupRes = await request(app).post('/v1/auth/signup').send({
      email: 'confirmed.elsewhere@example.test',
      password: 'Password123!',
      displayName: 'Cebu Explorer',
      nationality: 'Filipino',
      bio: 'Love historical landmarks',
      acceptTerms: true,
      emailRedirectTo: 'https://laagtabaistaging.vercel.app/onboarding',
    })

    expect(signupRes.status).toBe(201)
    expect(signupRes.body.data.session).toBeNull()
    expect(signupRes.body.data.user).toEqual({
      id: confirmedUserId,
      email: 'confirmed.elsewhere@example.test',
      displayName: 'Cebu Explorer',
    })
    expect(capturedSignupUrl!.searchParams.get('redirect_to')).toBe('https://laagtabaistaging.vercel.app/onboarding')
    expect(capturedSignupBody!.data).toEqual({
      display_name: 'Cebu Explorer',
      nationality: 'Filipino',
      bio: 'Love historical landmarks',
    })

    // User opens confirmation link in another browser/WebView (no localStorage, no PATCH /v1/me).
    const emailMe = await request(app)
      .get('/v1/me')
      .set('Authorization', 'Bearer confirmed-email-token')
    expect(emailMe.status).toBe(200)
    expect(emailMe.body.data.profile).toMatchObject({
      id: confirmedUserId,
      displayName: 'Cebu Explorer',
      nationality: 'Filipino',
      bio: 'Love historical landmarks',
    })
    expect(emailMe.body.data.profile.termsAcceptedAt).toEqual(expect.any(String))

    // A brand-new Google OAuth user still has termsAcceptedAt: null and hits /complete-profile.
    const googleMe = await request(app)
      .get('/v1/me')
      .set('Authorization', 'Bearer new-google-token')
    expect(googleMe.status).toBe(200)
    expect(googleMe.body.data.profile.termsAcceptedAt).toBeNull()
  })

  it('does not overwrite an existing profile when Supabase reports a raced duplicate signup', async () => {
    const existingUserId = '44444444-4444-4444-8444-444444444444'
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({
        id: existingUserId,
        aud: 'authenticated',
        email: 'taken@example.test',
        user_metadata: { display_name: 'Original' },
        identities: [],
        created_at: '2026-12-08T15:00:00Z',
      }),
    )
    const makeClient = () =>
      createClient('https://supabase.example.test', 'sb_secret_test', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: fetchMock },
      })

    const ctx = createContext(loadEnv())
    await ctx.store.getOrCreateProfile(existingUserId, { displayName: 'Original', nationality: 'Japanese' })
    const app = createApp({
      ...ctx,
      auth: { supabase: makeClient(), devAuthEnabled: false, createSessionClient: makeClient },
    })

    const res = await request(app).post('/v1/auth/signup').send({
      email: 'taken@example.test',
      password: 'Password123!',
      displayName: 'Attacker',
      nationality: 'Other',
      acceptTerms: true,
    })

    expect(res.status).toBe(409)
    const unchanged = await ctx.store.getOrCreateProfile(existingUserId)
    expect(unchanged.nationality).toBe('Japanese')
    expect(unchanged.termsAcceptedAt).toBeNull()
  })

  it('still returns 201 if persisting sign-up profile fields fails after Supabase created the user', async () => {
    const createdUserId = '55555555-5555-4555-8555-555555555555'
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({
        id: createdUserId,
        aud: 'authenticated',
        email: 'flaky@example.test',
        user_metadata: { display_name: 'Flaky' },
        identities: [{ id: 'id-1', provider: 'email' }],
        created_at: '2026-12-08T15:00:00Z',
      }),
    )
    const makeClient = () =>
      createClient('https://supabase.example.test', 'sb_secret_test', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: fetchMock },
      })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = createContext(loadEnv())
    ctx.store.updateProfile = vi.fn().mockRejectedValue(new Error('transient db error'))
    const app = createApp({
      ...ctx,
      auth: { supabase: makeClient(), devAuthEnabled: false, createSessionClient: makeClient },
    })

    const res = await request(app).post('/v1/auth/signup').send({
      email: 'flaky@example.test',
      password: 'Password123!',
      displayName: 'Flaky',
      nationality: 'Filipino',
      acceptTerms: true,
    })

    expect(res.status).toBe(201)
    expect(res.body.data.user.id).toBe(createdUserId)
    expect(ctx.store.updateProfile).toHaveBeenCalledTimes(3)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()
  })
})
