import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/app'
import { redis } from '../../src/config/redis'
import { prisma } from '../../src/db/prisma'
import {
    getUserAvatar3dFromRoblox,
    getUserAvatarDetailsFromRoblox,
    getUserAvatarsFromRoblox,
    getUserInfoFromRoblox,
    searchUsersFromRoblox,
} from '../../src/clients/roblox.client'
import { RobloxRateLimitError } from '../../src/errors/roblox.errors'
import { closeConnections, loginAs, resetState } from './helpers'

vi.mock('../../src/clients/roblox.client')
vi.mock('../../src/clients/auth.client')

let cookie: string

beforeEach(async () => {
    await resetState()
    ;({ cookie } = await loginAs('111'))
})
afterAll(closeConnections)

describe('GET /api/roblox/users/search', () => {
    beforeEach(() => {
        vi.mocked(searchUsersFromRoblox).mockResolvedValue({
            data: [{ id: 156, name: 'builderman', displayName: 'Builderman', hasVerifiedBadge: true, previousUsernames: [] }],
        } as never)
        vi.mocked(getUserAvatarsFromRoblox).mockResolvedValue({
            data: [{ targetId: 156, state: 'Completed', imageUrl: 'https://cdn/156' }],
        } as never)
    })

    it('requires a session', async () => {
        expect((await request(app).get('/api/roblox/users/search').query({ keyword: 'builderman' })).status).toBe(401)
    })

    it('validates the keyword', async () => {
        const res = await request(app).get('/api/roblox/users/search').query({ keyword: 'ab' }).set('Cookie', cookie)
        expect(res.status).toBe(400)
    })

    it('returns users with avatars and caches by lowercase keyword for 4h', async () => {
        const res = await request(app).get('/api/roblox/users/search').query({ keyword: 'Builderman' }).set('Cookie', cookie)

        expect(res.status).toBe(200)
        expect(res.body.users).toEqual([{
            id: 156,
            username: 'builderman',
            displayName: 'Builderman',
            hasVerifiedBadge: true,
            previousUsernames: [],
            avatar: { url: 'https://cdn/156', state: 'Completed' },
        }])

        await request(app).get('/api/roblox/users/search').query({ keyword: 'BUILDERMAN' }).set('Cookie', cookie).expect(200)
        expect(searchUsersFromRoblox).toHaveBeenCalledTimes(1)
        expect(await redis.ttl('roblox:search:builderman')).toBeGreaterThan(14_000)
    })

    it('caches empty results for only 60s', async () => {
        vi.mocked(searchUsersFromRoblox).mockResolvedValueOnce({ data: [] } as never)

        const res = await request(app).get('/api/roblox/users/search').query({ keyword: 'zzzzzz' }).set('Cookie', cookie)
        expect(res.body).toEqual({ users: [] })
        expect(await redis.ttl('roblox:search:zzzzzz')).toBeLessThanOrEqual(60)
    })

    it('maps a Roblox rate limit to 429', async () => {
        vi.mocked(searchUsersFromRoblox).mockRejectedValueOnce(new RobloxRateLimitError())
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const res = await request(app).get('/api/roblox/users/search').query({ keyword: 'limited' }).set('Cookie', cookie)
        expect(res.status).toBe(429)
    })
})

describe('GET /api/roblox/users/:id', () => {
    beforeEach(() => {
        vi.mocked(getUserInfoFromRoblox).mockResolvedValue({ id: 222, name: 'ratee', displayName: 'Ratee' } as never)
        vi.mocked(getUserAvatarsFromRoblox).mockResolvedValue({
            data: [{ targetId: 222, state: 'Completed', imageUrl: 'https://cdn/2d' }],
        } as never)
        vi.mocked(getUserAvatarDetailsFromRoblox).mockResolvedValue({
            assets: [{ id: 1, name: 'Cool Hat', assetType: { id: 8, name: 'Hat' } }],
        } as never)
        vi.mocked(getUserAvatar3dFromRoblox).mockResolvedValue({ state: 'Completed', imageUrl: 'https://cdn/3d' } as never)
    })

    const rate = async (raterId: number, score: number, at: Date) => {
        await prisma.user.upsert({ where: { robloxId: BigInt(raterId) }, update: {}, create: { robloxId: BigInt(raterId) } })
        await prisma.user.upsert({ where: { robloxId: 222n }, update: {}, create: { robloxId: 222n } })
        await prisma.rating.upsert({
            where: { raterId_ratedId: { raterId: BigInt(raterId), ratedId: 222n } },
            create: { raterId: BigInt(raterId), ratedId: 222n, score, createdAt: at, updatedAt: at },
            update: { score, updatedAt: at },
        })
    }

    it('assembles the profile with rating stats from Postgres', async () => {
        await rate(1, 5, new Date('2026-01-01T00:00:00Z'))
        await rate(2, 2, new Date('2026-02-01T00:00:00Z'))

        const res = await request(app).get('/api/roblox/users/222').set('Cookie', cookie)

        expect(res.status).toBe(200)
        expect(res.body).toEqual({
            id: 222,
            username: 'ratee',
            displayName: 'Ratee',
            avatar: { url: 'https://cdn/2d', state: 'Completed' },
            avatar3d: { url: 'https://cdn/3d', state: 'Completed' },
            currentlyWearing: [{ id: 1, name: 'Cool Hat', assetType: { id: 8, name: 'Hat' } }],
            averageRating: 3.5,
            mostRecentRating: { score: 2, createdAt: '2026-02-01T00:00:00.000Z' },
        })
        // The 3D endpoint uses the session's stored OAuth access token.
        expect(getUserAvatar3dFromRoblox).toHaveBeenCalledWith(222, 'access-111')
    })

    it('returns null stats for a user nobody has rated', async () => {
        const res = await request(app).get('/api/roblox/users/222').set('Cookie', cookie)
        expect(res.body).toMatchObject({ averageRating: null, mostRecentRating: null })
    })

    it('caches Roblox data but always serves fresh rating stats', async () => {
        await request(app).get('/api/roblox/users/222').set('Cookie', cookie).expect(200)
        await rate(1, 4, new Date())

        const res = await request(app).get('/api/roblox/users/222').set('Cookie', cookie)

        expect(getUserInfoFromRoblox).toHaveBeenCalledTimes(1)
        expect(res.body.averageRating).toBe(4)
        expect(await redis.ttl('roblox:profile:222')).toBeGreaterThan(43_000)
    })

    it('degrades to a null 3D avatar when Roblox rejects the bearer token', async () => {
        vi.mocked(getUserAvatar3dFromRoblox).mockRejectedValueOnce(new Error('403'))

        const res = await request(app).get('/api/roblox/users/222').set('Cookie', cookie)
        expect(res.status).toBe(200)
        expect(res.body.avatar3d).toBeNull()
    })

    it('returns 502 when Roblox is unreachable', async () => {
        vi.mocked(getUserInfoFromRoblox).mockRejectedValueOnce(new Error('ECONNRESET'))
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const res = await request(app).get('/api/roblox/users/222').set('Cookie', cookie)
        expect(res.status).toBe(502)
        expect(res.body).toEqual({ message: 'Unable to reach Roblox' })
        expect(await redis.exists('roblox:profile:222')).toBe(0)
    })

    it('validates the id', async () => {
        expect((await request(app).get('/api/roblox/users/abc').set('Cookie', cookie)).status).toBe(400)
    })
})
