// Unit tests never touch real infrastructure: modules that open connections
// (config/redis, db/prisma) are mocked per test file. These values only need to
// satisfy envSchema, which is parsed when config/env is first imported.
Object.assign(process.env, {
    NODE_ENV: 'test',
    PORT: '3000',
    CLIENT_ID: 'test-client-id',
    CLIENT_SECRET: 'test-client-secret',
    REDIRECT_URI: 'http://localhost:3000/api/auth/roblox/callback',
    FRONTEND_URL: 'http://localhost:5173',
    SCOPES: 'openid profile',
    REDIS_URL: 'redis://unit-tests.invalid:6379',
    DATABASE_URL: 'postgresql://unit:unit@unit-tests.invalid:5432/unit',
    DIRECT_URL: 'postgresql://unit:unit@unit-tests.invalid:5432/unit',
    DATABASE_ADAPTER: 'pg',
})
