import { assertSafeTarget, integrationDatabaseUrl, integrationRedisUrl } from './integration.config'

assertSafeTarget()

// Assigned before any app module is imported, so config/env (whose dotenv call
// never overrides existing variables) can't pick up a developer's .env values
// such as a production DATABASE_URL.
Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    CLIENT_ID: 'test-client-id',
    CLIENT_SECRET: 'test-client-secret',
    REDIRECT_URI: 'http://localhost:3000/api/auth/roblox/callback',
    FRONTEND_URL: 'http://localhost:5173',
    SCOPES: 'openid profile',
    REDIS_URL: integrationRedisUrl,
    DATABASE_URL: integrationDatabaseUrl,
    DIRECT_URL: integrationDatabaseUrl,
    DATABASE_ADAPTER: 'pg',
})
