import './instrument.js'

// Express must load after Sentry registers its instrumentation hooks.
const { createApp, createContext } = await import('./createApp.js')
const { loadEnv } = await import('./config/env.js')

const env = loadEnv()
const ctx = createContext(env)
const app = createApp(ctx)

app.listen(env.PORT, () => {
  console.log(`laag-ta-bai-api listening on http://localhost:${env.PORT}`)
  console.log(`  data source: ${ctx.dataSource}   ai: ${ctx.ai.mode}   dev auth: ${env.devAuthEnabled}`)
})
