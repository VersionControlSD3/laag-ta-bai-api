import type { SupabaseClient } from '@supabase/supabase-js'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { hashPassword, verifyPassword } from '../lib/authCrypto.js'
import { conflict, unauthorized } from '../lib/errors.js'
import { requireAuth } from '../middleware/auth.js'
import { passwordRecoveryRouter } from './passwordRecovery.js'

const signupSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  displayName: z.string().trim().min(1, 'Display name is required').max(60),
  // Bug #24: the sign-up form already collects these, so save them with the account instead of
  // waiting for a browser-local PATCH /v1/me after confirmation (lost in another browser or device).
  // Date of birth is only for the 18+ check in the app and is never sent (DPA proportionality).
  nationality: z.string().trim().max(60).nullable().optional(),
  bio: z.string().trim().max(280).nullable().optional(),
  // The Terms checkbox on the form. The server stamps the time; clients can't send one.
  acceptTerms: z.literal(true).optional(),
  // Where the confirmation link lands (e.g. https://<frontend>/onboarding). Only used when its
  // origin is an allowed CORS origin; Supabase also checks its own redirect allow list.
  emailRedirectTo: z.url({ protocol: /^https?$/ }).optional(),
})

type SignupInput = z.infer<typeof signupSchema>

/** The redirect URL when its origin is one of the app's own (CORS) origins, else undefined. */
function allowedRedirect(url: string | undefined, origins: string[]): string | undefined {
  const parsed = url ? URL.parse(url) : null
  return parsed && origins.includes(parsed.origin) ? url : undefined
}

/**
 * Bug #24: persist the profile fields from the sign-up form on the new account, so GET /v1/me
 * returns them (and a non-null termsAcceptedAt) wherever the email is confirmed.
 */
async function saveSignupProfile(ctx: AppContext, userId: string, input: SignupInput) {
  const update: { nationality?: string | null; bio?: string | null; termsAcceptedAt?: string } = {}
  if (input.nationality !== undefined) update.nationality = input.nationality || null
  if (input.bio !== undefined) update.bio = input.bio || null
  if (input.acceptTerms) update.termsAcceptedAt = new Date().toISOString()
  if (Object.keys(update).length === 0) return
  // The on_auth_user_created trigger normally creates the row; this covers a missing one.
  await ctx.store.getOrCreateProfile(userId, { displayName: input.displayName })
  await ctx.store.updateProfile(userId, update)
}

const emailStatusSchema = z.object({ email: z.string().trim().email() })

const EMAIL_TAKEN = 'An account with this email already exists.'

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1, 'Password is required'),
})

/**
 * A request-scoped client for sign-up / sign-in. signUp and signInWithPassword
 * store the user's session in the client; on the shared client that made every
 * later query on the instance run as that user under RLS (QA #50: "new row
 * violates row-level security policy for table visits").
 */
function sessionClient(ctx: AppContext): SupabaseClient | null {
  if (!ctx.auth.supabase) return null
  if (!ctx.auth.createSessionClient) {
    throw new Error('auth.createSessionClient is required when Supabase auth is enabled')
  }
  return ctx.auth.createSessionClient()
}

export function authRouter(ctx: AppContext) {
  const router = Router()
  router.use('/auth', passwordRecoveryRouter(ctx.passwordRecovery))

  // Bugs #11 / #16: the sign-up form asks before calling Supabase, because Supabase hides taken
  // emails (no error, a fake new user, and a "reset your password" email to the owner).
  // This does tell a caller whether an email has an account, so it is rate limited per IP.
  const emailStatusLimiter = rateLimit({
    windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many requests. Please try again in a minute.' } },
  })
  router.post('/auth/email-status', emailStatusLimiter, async (req, res) => {
    const { email } = emailStatusSchema.parse(req.body)
    res.set('Cache-Control', 'no-store')
    res.json({ data: { registered: await ctx.store.isEmailRegistered(email) } })
  })

  // Issue #6: Sign Up API
  router.post('/auth/signup', async (req, res) => {
    const input = signupSchema.parse(req.body)
    const { email, password, displayName } = input

    const authClient = sessionClient(ctx)
    if (authClient) {
      // Supabase would answer a taken email as if it were new (and email the owner), so check first.
      if (await ctx.store.isEmailRegistered(email)) throw conflict(EMAIL_TAKEN)
      const emailRedirectTo = allowedRedirect(input.emailRedirectTo, ctx.corsOrigins)
      const { data, error } = await authClient.auth.signUp({
        email,
        password,
        options: {
          // Only display_name goes in auth metadata; profile fields are saved on the profile row below.
          data: { display_name: displayName },
          ...(emailRedirectTo ? { emailRedirectTo } : {}),
        },
      })

      if (error) {
        if (error.message.toLowerCase().includes('already registered') || error.status === 422) {
          throw conflict('User with this email already exists')
        }
        throw conflict(error.message)
      }

      // Raced with another sign-up for the same email: Supabase returns a user with no identities.
      if (data.user && data.user.identities?.length === 0) throw conflict(EMAIL_TAKEN)

      const user = data.user
      const session = data.session

      if (user) {
        // The account exists now; a profile write failure must not turn the sign-up into an error
        // (a retry would hit 409). The app still records Terms with PATCH /v1/me as a fallback.
        await saveSignupProfile(ctx, user.id, input).catch((profileError: unknown) => {
          console.error('Saving the sign-up profile failed', profileError)
        })
      }

      return res.status(201).json({
        data: {
          user: user
            ? {
                id: user.id,
                email: user.email ?? email,
                displayName: (user.user_metadata?.display_name as string) ?? displayName,
              }
            : null,
          session: session
            ? {
                accessToken: session.access_token,
                refreshToken: session.refresh_token,
                tokenType: 'bearer',
                expiresIn: session.expires_in,
              }
            : null,
        },
      })
    }

    // In-memory mode (for local testing & dev)
    if (!ctx.store.createUserAccount) {
      throw new Error('User creation not supported on current store')
    }

    if (await ctx.store.isEmailRegistered(email)) throw conflict(EMAIL_TAKEN)

    const passwordHash = hashPassword(password)
    const user = await ctx.store.createUserAccount({
      email,
      passwordHash,
      displayName,
    })
    await saveSignupProfile(ctx, user.id, input)

    return res.status(201).json({
      data: {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
        },
        session: {
          accessToken: `dev:${user.id}`,
          tokenType: 'bearer',
          expiresIn: 3600,
        },
      },
    })
  })

  // Issue #7: Login API
  router.post('/auth/login', async (req, res) => {
    const { email, password } = loginSchema.parse(req.body)

    const authClient = sessionClient(ctx)
    if (authClient) {
      const { data, error } = await authClient.auth.signInWithPassword({
        email,
        password,
      })

      if (error || !data.user) {
        throw unauthorized('Invalid email or password')
      }

      const user = data.user
      const session = data.session

      return res.json({
        data: {
          user: {
            id: user.id,
            email: user.email ?? email,
            displayName: (user.user_metadata?.display_name as string) ?? 'Traveler',
          },
          session: session
            ? {
                accessToken: session.access_token,
                refreshToken: session.refresh_token,
                tokenType: 'bearer',
                expiresIn: session.expires_in,
              }
            : null,
        },
      })
    }

    // In-memory mode (for local testing & dev)
    const stored = await ctx.store.findUserAccountByEmail?.(email)
    if (!stored || !verifyPassword(password, stored.passwordHash)) {
      throw unauthorized('Invalid email or password')
    }

    return res.json({
      data: {
        user: {
          id: stored.id,
          email: stored.email,
          displayName: stored.displayName,
        },
        session: {
          accessToken: `dev:${stored.id}`,
          tokenType: 'bearer',
          expiresIn: 3600,
        },
      },
    })
  })

  // Issue #7: Session verification API
  router.get('/auth/session', requireAuth(ctx.auth), async (req, res) => {
    const user = req.user!
    const profile = await ctx.store.getOrCreateProfile(user.id, { displayName: user.displayName })

    return res.json({
      data: {
        user: {
          id: user.id,
          email: user.email,
          displayName: profile.displayName || user.displayName || 'Traveler',
        },
        profile,
      },
    })
  })

  return router
}

