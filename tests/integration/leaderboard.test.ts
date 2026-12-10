import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/app'
import { redis } from '../../src/config/redis'
import { prisma } from '../../src/db/prisma'
import { getUserAvatarsFromRoblox, getUsersByIdsFromRoblox } from '../../src/clients/roblox.client'
import { closeConnections, resetState } from './helpers'

vi.mock('../../src/clients/roblox.client')
vi.mock('../../src/clients/auth.client')

const DAY_MS = 24 * 60 * 60 * 1000

// Roblox knows every id except 404, which simulates a deleted account.
const mockRoblox = () => {
    vi.mocked(getUsersByIdsFromRoblox).mockImplementation(async (ids: number[]) => ({
        data: ids.filter((id) => id !== 404).map((id) => ({
            id, name: `user${id}`, displayName: `User ${id}`, hasVerifiedBadge: false,
        })),
    }) as never)
    vi.mocked(getUserAvatarsFromRoblox).mockImplementation(async (ids: number[]) => ({
        data: ids.map((id) => ({ targetId: id, state: 'Completed', imageUrl: `https://cdn/${id}` })),
    }) as never)
}

const seedRating = async (raterId: number, ratedId: number, score: number, at: Date = new Date()) => {
    for (const id of [raterId, ratedId]) {
        await prisma.user.upsert({ where: { robloxId: BigInt(id) }, update: {}, create: { robloxId: BigInt(id) } })
    }
    await prisma.rating.create({
        data: { raterId: BigInt(raterId), ratedId: BigInt(ratedId), score, createdAt: at, updatedAt: at },
    })
}

beforeEach(async () => {
    await resetState()
    mockRoblox()
})
afterAll(closeConnections)

describe('public access', () => {
    it('does not require a session and returns an empty board with no data', async () => {
        const res = await request(app).get('/api/leaderboard/top')
        expect(res.status).toBe(200)
        expect(res.body).toEqual({ entries: [] })
        expect(getUsersByIdsFromRoblox).not.toHaveBeenCalled()
    })

    it.each(['0', '51', 'abc'])('rejects limit=%s', async (limit) => {
        expect((await request(app).get('/api/leaderboard/top').query({ limit })).status).toBe(400)
        expect((await request(app).get('/api/leaderboard/recent').query({ limit })).status).toBe(400)
    })
})

describe('GET /api/leaderboard/top', () => {
    beforeEach(async () => {
        const now = Date.now()
        // 100: avg 4.67 from 3 ratings — qualifies, ranks first.
        await seedRating(1, 100, 5)
        await seedRating(2, 100, 5)
        await seedRating(3, 100, 4)
        // 200: perfect score but only 2 ratings — below the minimum sample.
        await seedRating(1, 200, 5)
        await seedRating(2, 200, 5)
        // 300: avg 3 from 4 ratings — qualifies, ranks second.
        for (const rater of [1, 2, 3, 4]) await seedRating(rater, 300, 3)
        // 400: great ratings, but all older than the 7-day window.
        for (const rater of [1, 2, 3]) await seedRating(rater, 400, 5, new Date(now - 8 * DAY_MS))
        // 404: qualifies in the DB but no longer exists on Roblox.
        for (const rater of [1, 2, 3]) await seedRating(rater, 404, 4)
    })

    it('ranks by average over the last 7 days, requiring at least 3 ratings', async () => {
        const res = await request(app).get('/api/leaderboard/top')

        expect(res.status).toBe(200)
        expect(res.body.entries.map((e: { user: { id: number } }) => e.user.id)).toEqual([100, 300])
        expect(res.body.entries[0]).toEqual({
            user: { id: 100, username: 'user100', displayName: 'User 100', hasVerifiedBadge: false, avatar: { url: 'https://cdn/100', state: 'Completed' } },
            averageRating: expect.closeTo(4.667, 3),
            ratingCount: 3,
        })
        expect(res.body.entries[1]).toMatchObject({ averageRating: 3, ratingCount: 4 })
    })

    it('applies the limit', async () => {
        const res = await request(app).get('/api/leaderboard/top').query({ limit: 1 })
        expect(res.body.entries).toHaveLength(1)
    })

    it('serves repeated requests from the 60s Redis cache', async () => {
        await request(app).get('/api/leaderboard/top')
        await seedRating(4, 100, 1)
        const second = await request(app).get('/api/leaderboard/top').query({ limit: 5 })

        expect(getUsersByIdsFromRoblox).toHaveBeenCalledTimes(1)
        // Unchanged because it came from the cache.
        expect(second.body.entries[0].ratingCount).toBe(3)
        const ttl = await redis.ttl('roblox:leaderboard:top')
        expect(ttl).toBeGreaterThan(0)
        expect(ttl).toBeLessThanOrEqual(60)
    })
})

describe('GET /api/leaderboard/recent', () => {
    it('orders by the most recent rating, including re-rates', async () => {
        const now = Date.now()
        await seedRating(1, 100, 5, new Date(now - 3 * DAY_MS))
        await seedRating(1, 200, 2, new Date(now - 2 * DAY_MS))
        await seedRating(2, 300, 4, new Date(now - DAY_MS))
        // Re-rating 100 now should bump it to the top.
        await prisma.rating.update({
            where: { raterId_ratedId: { raterId: 1n, ratedId: 100n } },
            data: { score: 3, updatedAt: new Date(now) },
        })

        const res = await request(app).get('/api/leaderboard/recent')

        expect(res.body.entries.map((e: { user: { id: number } }) => e.user.id)).toEqual([100, 300, 200])
        expect(res.body.entries[0]).toMatchObject({ averageRating: 3, ratingCount: 1, lastRatedAt: new Date(now).toISOString() })
    })
})
