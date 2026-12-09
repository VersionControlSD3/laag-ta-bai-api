import type { SupabaseClient } from '@supabase/supabase-js'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { hashPassword, verifyPassword } from '../lib/authCrypto.js'
import { badRequest, conflict, unauthorized } from '../lib/errors.js'
import { withRetry } from '../lib/retry.js'
import { requireAuth } from '../middleware/auth.js'
import { passwordRecoveryRouter } from './passwordRecovery.js'

const optionalTrimmedText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional()

const signupSchema = z
  .object({
    email: z.string().trim().email(),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    displayName: z.string().trim().min(1, 'Display name is required').max(60),
    nationality: optionalTrimmedText(60),
    bio: optionalTrimmedText(280),
    // The server stamps the time; clients can only accept, never backdate or withdraw.
    acceptTerms: z.literal(true).optional(),
    emailRedirectTo: z
      .url({ protocol: /^https?$/ })
      .refine((value) => {
        const url = URL.parse(value)
        return (
          Boolean(url) &&
          !url!.username &&
          !url!.password &&
          !value.includes('#') &&
          (url!.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url!.hostname))
        )
      }, 'Use an HTTPS redirect URL without credentials or a fragment (HTTP is allowed for localhost)')
      .optional(),
  })
  .strict()

function isAllowedRedirectOrigin(redirectTo: string, corsOrigins: string[]): boolean {
  if (corsOrigins.includes('*')) return true
  const targetOrigin = URL.parse(redirectTo)?.origin
  if (!targetOrigin) return false
  const allowed = new Set(corsOrigins.map((origin) => URL.parse(origin)?.origin ?? origin))
  return allowed.has(targetOrigin)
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

  // Issue #6 / Bug #24: Sign Up API
  router.post('/auth/signup', async (req, res) => {
    const { email, password, displayName, nationality, bio, acceptTerms, emailRedirectTo } = signupSchema.parse(req.body)
    if (emailRedirectTo && !isAllowedRedirectOrigin(emailRedirectTo, ctx.corsOrigins)) {
      throw badRequest('Invalid emailRedirectTo origin')
    }

    const termsAcceptedAt = acceptTerms ? new Date().toISOString() : undefined

    const authClient = sessionClient(ctx)
    if (authClient) {
      // Supabase would answer a taken email as if it were new (and email the owner), so check first.
      if (await ctx.store.isEmailRegistered(email)) throw conflict(EMAIL_TAKEN)
      const metadata: Record<string, string> = { display_name: displayName }
      if (nationality) metadata.nationality = nationality
      if (bio) metadata.bio = bio

      const { data, error } = await authClient.auth.signUp({
        email,
        password,
        options: {
          data: metadata,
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

      // Bug #24: persist nationality, bio, and server-stamped Terms acceptance at sign-up time
      // so confirming the email in any browser/WebView/device skips /complete-profile.
      const profilePatch: { nationality?: string | null; bio?: string | null; termsAcceptedAt?: string } = {}
      if (nationality !== undefined) profilePatch.nationality = nationality
      if (bio !== undefined) profilePatch.bio = bio
      if (termsAcceptedAt) profilePatch.termsAcceptedAt = termsAcceptedAt

      if (user && Object.keys(profilePatch).length > 0) {
        try {
          await withRetry(
            async () => {
              const current = await ctx.store.getOrCreateProfile(user.id, { displayName })
              const update = { ...profilePatch }
              // Keep the first acceptance as the consent record.
              if (update.termsAcceptedAt && current.termsAcceptedAt) delete update.termsAcceptedAt
              if (Object.keys(update).length > 0) {
                await ctx.store.updateProfile(user.id, update)
              }
            },
            { attempts: 3, baseDelayMs: 150 },
          )
        } catch (err) {
          // The auth user was already created; do not fail with 500 or retries would hit 409.
          console.warn('Failed to persist sign-up profile fields:', err instanceof Error ? err.message : String(err))
        }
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
      nationality: nationality ?? null,
      bio: bio ?? null,
      termsAcceptedAt: termsAcceptedAt ?? null,
    })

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

