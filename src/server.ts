import './instrument.js'

// Vercel detects Express here, and the dynamic import lets Sentry initialize first.
const { default: express } = await import('express')
const { createApp, createContext } = await import('./createApp.js')
const { loadEnv } = await import('./config/env.js')

const env = loadEnv()
const ctx = createContext(env)
const app = createApp(ctx, express())

app.listen(env.PORT, () => {
  console.log(`laag-ta-bai-api listening on http://localhost:${env.PORT}`)
  console.log(`  data source: ${ctx.dataSource}   ai: ${ctx.ai.mode}   dev auth: ${env.devAuthEnabled}`)
})
