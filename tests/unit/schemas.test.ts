import { describe, expect, it } from 'vitest'
import { envSchema } from '../../src/schemas/env.schema'
import { ratedUserIdParamSchema, ratingBodySchema } from '../../src/schemas/rating.schema'
import { userIdParamSchema, userSearchQuerySchema } from '../../src/schemas/roblox.schema'
import { leaderboardQuerySchema } from '../../src/schemas/leaderboard.schema'
import { robloxCallbackQuerySchema, robloxIdTokenClaimsSchema } from '../../src/schemas/auth.schema'

const baseEnv = {
    CLIENT_ID: 'id',
    CLIENT_SECRET: 'secret',
    REDIRECT_URI: 'http://localhost:3000/api/auth/roblox/callback',
    FRONTEND_URL: 'http://localhost:5173',
    SCOPES: 'openid profile',
    NODE_ENV: 'development',
    PORT: '3000',
    REDIS_URL: 'redis://localhost:6379',
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    DIRECT_URL: 'postgresql://u:p@localhost:5432/db',
}

const productionEnv = {
    ...baseEnv,
    NODE_ENV: 'production',
    REDIRECT_URI: 'https://api.example.com/api/auth/roblox/callback',
    FRONTEND_URL: 'https://example.com',
    REDIS_URL: 'rediss://cache.example.com:6380',
}

const issuePaths = (result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
    result.error?.issues.map((issue) => issue.path.join('.')) ?? []

describe('envSchema', () => {
    it('accepts a valid development config and coerces PORT', () => {
        const env = envSchema.parse(baseEnv)
        expect(env.PORT).toBe(3000)
    })

    it('defaults DATABASE_ADAPTER to neon so existing deployments are unchanged', () => {
        expect(envSchema.parse(baseEnv).DATABASE_ADAPTER).toBe('neon')
        expect(envSchema.parse({ ...baseEnv, DATABASE_ADAPTER: 'pg' }).DATABASE_ADAPTER).toBe('pg')
    })

    it('rejects an unknown DATABASE_ADAPTER', () => {
        expect(envSchema.safeParse({ ...baseEnv, DATABASE_ADAPTER: 'mysql' }).success).toBe(false)
    })

    it.each(['0', '65536', 'abc'])('rejects PORT=%s', (PORT) => {
        expect(envSchema.safeParse({ ...baseEnv, PORT }).success).toBe(false)
    })

    it('rejects a missing required variable', () => {
        const { CLIENT_SECRET: _omit, ...rest } = baseEnv
        expect(issuePaths(envSchema.safeParse(rest))).toContain('CLIENT_SECRET')
    })

    it('accepts a hardened production config', () => {
        expect(envSchema.safeParse(productionEnv).success).toBe(true)
    })

    it('requires HTTPS public URLs in production', () => {
        const result = envSchema.safeParse({
            ...productionEnv,
            REDIRECT_URI: 'http://api.example.com/cb',
            FRONTEND_URL: 'http://example.com',
        })
        expect(issuePaths(result)).toEqual(expect.arrayContaining(['REDIRECT_URI', 'FRONTEND_URL']))
    })

    it('requires TLS Redis in production', () => {
        const result = envSchema.safeParse({ ...productionEnv, REDIS_URL: 'redis://cache:6379' })
        expect(issuePaths(result)).toEqual(['REDIS_URL'])
    })

    it('reports an unparseable REDIS_URL in production', () => {
        const result = envSchema.safeParse({ ...productionEnv, REDIS_URL: 'not a url' })
        expect(result.success).toBe(false)
        expect(result.error?.issues[0]?.message).toBe('REDIS_URL must be a valid URL')
    })

    it('does not enforce HTTPS/TLS outside production', () => {
        expect(envSchema.safeParse({ ...baseEnv, NODE_ENV: 'test' }).success).toBe(true)
    })
})

describe('ratedUserIdParamSchema', () => {
    it('parses a numeric string into a BigInt', () => {
        expect(ratedUserIdParamSchema.parse({ userId: '123' })).toEqual({ userId: 123n })
    })

    it('accepts the maximum safe Roblox id', () => {
        expect(ratedUserIdParamSchema.parse({ userId: String(Number.MAX_SAFE_INTEGER) }).userId)
            .toBe(BigInt(Number.MAX_SAFE_INTEGER))
    })

    it.each([
        ['0', 'User ID is out of range'],
        ['9007199254740992', 'User ID is out of range'],
        ['-5', 'User ID must be a positive integer'],
        ['12a', 'User ID must be a positive integer'],
        ['1.5', 'User ID must be a positive integer'],
    ])('rejects %s', (userId, message) => {
        const result = ratedUserIdParamSchema.safeParse({ userId })
        expect(result.success).toBe(false)
        expect(result.error?.issues[0]?.message).toBe(message)
    })
})

describe('ratingBodySchema', () => {
    it.each([1, 2, 3, 4, 5])('accepts score %i', (score) => {
        expect(ratingBodySchema.parse({ score })).toEqual({ score })
    })

    it.each([0, 6, 2.5, '3', null])('rejects score %s', (score) => {
        expect(ratingBodySchema.safeParse({ score }).success).toBe(false)
    })

    it('rejects a missing score with a helpful message', () => {
        expect(ratingBodySchema.safeParse({}).error?.issues[0]?.message).toBe('A score is required')
    })
})

describe('userSearchQuerySchema', () => {
    it('trims the keyword', () => {
        expect(userSearchQuerySchema.parse({ keyword: '  builderman  ' })).toEqual({ keyword: 'builderman' })
    })

    it.each([
        ['ab', 'Not a valid ROBLOX username (minimum 3 characters)'],
        ['   ab   ', 'Not a valid ROBLOX username (minimum 3 characters)'],
        ['a'.repeat(21), 'Not a valid ROBLOX username (maximum 20 characters)'],
    ])('rejects %j', (keyword, message) => {
        expect(userSearchQuerySchema.safeParse({ keyword }).error?.issues[0]?.message).toBe(message)
    })

    it('requires a keyword', () => {
        expect(userSearchQuerySchema.safeParse({}).error?.issues[0]?.message)
            .toBe('A keyword query parameter is required')
    })
})

describe('userIdParamSchema', () => {
    it('coerces the id to a number', () => {
        expect(userIdParamSchema.parse({ id: '42' })).toEqual({ id: 42 })
    })

    it.each(['0', '-1', '1.5', 'abc', '9007199254740992'])('rejects %s', (id) => {
        expect(userIdParamSchema.safeParse({ id }).success).toBe(false)
    })
})

describe('leaderboardQuerySchema', () => {
    it('defaults limit to 20', () => {
        expect(leaderboardQuerySchema.parse({})).toEqual({ limit: 20 })
    })

    it('coerces limit from the query string', () => {
        expect(leaderboardQuerySchema.parse({ limit: '50' })).toEqual({ limit: 50 })
    })

    it.each(['0', '51', '2.5', 'abc'])('rejects limit=%s', (limit) => {
        expect(leaderboardQuerySchema.safeParse({ limit }).success).toBe(false)
    })
})

describe('robloxCallbackQuerySchema', () => {
    it('accepts a success callback', () => {
        expect(robloxCallbackQuerySchema.parse({ code: 'c', state: 's' })).toEqual({ code: 'c', state: 's' })
    })

    it('accepts an error callback', () => {
        expect(robloxCallbackQuerySchema.parse({ error: 'access_denied', state: 's' }))
            .toEqual({ error: 'access_denied', state: 's' })
    })

    it.each([{ code: 'c' }, { error: 'access_denied' }, { code: '', state: 's' }, {}])(
        'rejects %j',
        (query) => {
            expect(robloxCallbackQuerySchema.safeParse(query).success).toBe(false)
        },
    )
})

describe('robloxIdTokenClaimsSchema', () => {
    it('allows a null picture', () => {
        expect(robloxIdTokenClaimsSchema.parse({ sub: '1', nonce: 'n', picture: null }).picture).toBeNull()
    })

    it('requires sub and nonce', () => {
        expect(robloxIdTokenClaimsSchema.safeParse({ sub: '1' }).success).toBe(false)
        expect(robloxIdTokenClaimsSchema.safeParse({ nonce: 'n' }).success).toBe(false)
    })
})
