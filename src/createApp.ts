import cors from 'cors'
import express, { type RequestHandler } from 'express'
import helmet from 'helmet'
import type { AppContext } from './context.js'
import { loadEnv, type Env } from './config/env.js'
import { createGeminiService, createStubAiService } from './lib/ai.js'
import { createGoogleRoutesService, createUnavailableCommuteService } from './lib/commute.js'
import { createSupabaseAdmin } from './lib/supabase.js'
import { errorHandler, notFoundHandler } from './middleware/errors.js'
import { createMemoryStore } from './repositories/memoryStore.js'
import { createSupabaseStore } from './repositories/supabaseStore.js'
import { authRouter } from './routes/auth.js'
import { chatRouter } from './routes/chat.js'
import { commuteRouter } from './routes/commute.js'
import { healthRouter } from './routes/health.js'
import { landmarksRouter } from './routes/landmarks.js'
import { meRouter } from './routes/me.js'
import { partnersRouter } from './routes/partners.js'
import { questsRouter } from './routes/quests.js'
import { scanRouter } from './routes/scan.js'

// Keep the static import for Vercel's dependency tracer. Its TypeScript builder
// can type Helmet's callable default export as the CommonJS module namespace.
const createHelmet = helmet as typeof helmet & (() => RequestHandler)

export function createContext(env: Env): AppContext {
  const { SUPABASE_URL: url, SUPABASE_SECRET_KEY: secretKey, PASSWORD_RESET_REDIRECT_URL: redirectTo } = env
  const createAuthClient = url && secretKey ? () => createSupabaseAdmin(url, secretKey) : undefined
  const supabase = createAuthClient?.() ?? null
  // The store gets its own client that never handles auth calls, so its
  // queries always run with the secret key (bypassing RLS) and never as a user.
  const storeClient = env.dataSource === 'supabase' ? (createAuthClient?.() ?? null) : null
  return {
    store: storeClient ? createSupabaseStore(storeClient) : createMemoryStore(),
    ai: env.GEMINI_API_KEY ? createGeminiService(env.GEMINI_API_KEY, env.GEMINI_MODEL) : createStubAiService(),
    commute: env.GOOGLE_MAPS_API_KEY ? createGoogleRoutesService(env.GOOGLE_MAPS_API_KEY) : createUnavailableCommuteService(),
    auth: { supabase, devAuthEnabled: env.devAuthEnabled, createSessionClient: createAuthClient },
    passwordRecovery: createAuthClient && redirectTo ? { createAuthClient, redirectTo } : undefined,
    corsOrigins: env.CORS_ORIGINS,
    dataSource: env.dataSource,
  }
}

export function createApp(ctx: AppContext = createContext(loadEnv()), app = express()) {
  app.disable('x-powered-by')
  app.set('trust proxy', 1)
  app.use(createHelmet())
  app.use(cors({ origin: ctx.corsOrigins, credentials: false }))
  app.use(express.json({ limit: '1mb' }))

  app.use(healthRouter(ctx))
  const v1 = express.Router()
  v1.use(authRouter(ctx))
  v1.use(landmarksRouter(ctx))
  v1.use(questsRouter(ctx))
  v1.use(scanRouter(ctx))
  v1.use(chatRouter(ctx))
  v1.use(commuteRouter(ctx))
  v1.use(meRouter(ctx))
  v1.use(partnersRouter(ctx))
  app.use('/v1', v1)

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
