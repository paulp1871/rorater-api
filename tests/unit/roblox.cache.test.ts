import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    hasCachedProfile,
    leaderboardCacheKey,
    profileCacheKey,
    searchCacheKey,
    withCache,
} from '../../src/stores/roblox.cache'
import { redis } from '../../src/config/redis'

// A minimal in-memory stand-in for the node-redis client.
vi.mock('../../src/config/redis', () => {
    const store = new Map<string, string>()
    return {
        redis: {
            store,
            get: vi.fn(async (key: string) => store.get(key) ?? null),
            set: vi.fn(async (key: string, value: string) => {
                store.set(key, value)
                return 'OK'
            }),
            exists: vi.fn(async (key: string) => (store.has(key) ? 1 : 0)),
        },
    }
})

const fakeRedis = redis as unknown as {
    store: Map<string, string>
    set: ReturnType<typeof vi.fn>
}

beforeEach(() => {
    fakeRedis.store.clear()
})

describe('cache keys', () => {
    it('normalizes search keywords to lowercase', () => {
        expect(searchCacheKey('BuilderMan')).toBe('roblox:search:builderman')
        expect(profileCacheKey(42)).toBe('roblox:profile:42')
        expect(leaderboardCacheKey('top')).toBe('roblox:leaderboard:top')
    })
})

describe('withCache', () => {
    it('returns a cached value without calling fetch', async () => {
        fakeRedis.store.set('k', JSON.stringify({ hit: true }))
        const fetch = vi.fn()

        await expect(withCache('k', 60, fetch)).resolves.toEqual({ hit: true })
        expect(fetch).not.toHaveBeenCalled()
    })

    it('fetches on a miss and stores the JSON with the TTL', async () => {
        const result = await withCache('k', 120, async () => ({ fresh: 1 }))

        expect(result).toEqual({ fresh: 1 })
        expect(fakeRedis.set).toHaveBeenCalledWith('k', '{"fresh":1}', { EX: 120 })
    })

    it('derives the TTL from the result when given a function', async () => {
        const ttl = vi.fn((value: number[]) => (value.length === 0 ? 5 : 500))

        await withCache('empty', ttl, async () => [])
        await withCache('full', ttl, async () => [1])

        expect(fakeRedis.set).toHaveBeenCalledWith('empty', '[]', { EX: 5 })
        expect(fakeRedis.set).toHaveBeenCalledWith('full', '[1]', { EX: 500 })
    })

    it('collapses concurrent misses on the same key into one fetch', async () => {
        let resolveFetch!: (value: string) => void
        const fetch = vi.fn(() => new Promise<string>((resolve) => { resolveFetch = resolve }))

        const callers = Promise.all([withCache('hot', 60, fetch), withCache('hot', 60, fetch), withCache('hot', 60, fetch)])
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
        resolveFetch('value')

        await expect(callers).resolves.toEqual(['value', 'value', 'value'])
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('does not cache a failed fetch, so the next call retries', async () => {
        await expect(withCache('k', 60, async () => { throw new Error('upstream down') })).rejects.toThrow('upstream down')
        expect(fakeRedis.store.has('k')).toBe(false)

        await expect(withCache('k', 60, async () => 'recovered')).resolves.toBe('recovered')
    })
})

describe('hasCachedProfile', () => {
    it('reports whether a profile entry exists', async () => {
        expect(await hasCachedProfile(1)).toBe(false)
        fakeRedis.store.set('roblox:profile:1', '{}')
        expect(await hasCachedProfile(1)).toBe(true)
    })
})
