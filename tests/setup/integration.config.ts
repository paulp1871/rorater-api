// Shared by the integration globalSetup (runs migrations) and the per-file
// setup (configures the app), so both always point at the same database.
//
// Defaults match the compose.yaml services published on localhost. The test
// database (rorater_test) and Redis DB 15 are kept separate from the app's own
// (rorater / DB 0), because the tests wipe both between cases.
export const integrationDatabaseUrl =
    process.env.TEST_DATABASE_URL ?? 'postgresql://rorater:rorater@localhost:5432/rorater_test'

export const integrationRedisUrl =
    process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15'

// The tests TRUNCATE tables and FLUSHDB Redis. Refuse to run against anything
// that looks like a hosted/production database.
export const assertSafeTarget = (): void => {
    const host = new URL(integrationDatabaseUrl).hostname
    if (host.endsWith('neon.tech') || host.endsWith('.neon.build')) {
        throw new Error(`Refusing to run destructive integration tests against ${host}`)
    }
}
