import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/app'
import { redis } from '../../src/config/redis'
import { prisma } from '../../src/db/prisma'
import { getUserInfoFromRoblox } from '../../src/clients/roblox.client'
import { RobloxNotFoundError, RobloxRateLimitError } from '../../src/errors/roblox.errors'
import { closeConnections, FRONTEND_ORIGIN, loginAs, resetState } from './helpers'

vi.mock('../../src/clients/roblox.client')
vi.mock('../../src/clients/auth.client')

let cookie: string

beforeEach(async () => {
    await resetState()
    ;({ cookie } = await loginAs('111'))
    vi.mocked(getUserInfoFromRoblox).mockResolvedValue({ id: 222, name: 'ratee', displayName: 'Ratee' } as never)
})
afterAll(closeConnections)

const put = (userId: string, body: unknown) =>
    request(app).put(`/api/ratings/users/${userId}`).set('Origin', FRONTEND_ORIGIN).set('Cookie', cookie).send(body as object)

describe('authentication and origin checks', () => {
    it('requires a session for every rating route', async () => {
        expect((await request(app).get('/api/ratings/users/222')).status).toBe(401)
        expect((await request(app).put('/api/ratings/users/222').set('Origin', FRONTEND_ORIGIN).send({ score: 3 })).status).toBe(401)
        expect((await request(app).delete('/api/ratings/users/222').set('Origin', FRONTEND_ORIGIN)).status).toBe(401)
    })

    it('rejects cross-origin mutations', async () => {
        const res = await request(app).put('/api/ratings/users/222').set('Cookie', cookie).set('Origin', 'https://evil.example').send({ score: 5 })
        expect(res.status).toBe(403)
        expect(await prisma.rating.count()).toBe(0)
    })
})

describe('PUT /api/ratings/users/:userId', () => {
    it('creates a rating and the ratee users row', async () => {
        const res = await put('222', { score: 4 })

        expect(res.status).toBe(200)
        expect(res.body.rating).toMatchObject({ raterId: '111', ratedId: '222', score: 4 })
        expect(new Date(res.body.rating.createdAt).toISOString()).toBe(res.body.rating.createdAt)

        const ratee = await prisma.user.findUnique({ where: { robloxId: 222n } })
        expect(ratee).not.toBeNull()
        // The ratee has never logged in.
        expect(ratee?.lastLoginAt).toBeNull()
    })

    it('updates the existing rating instead of creating a second one', async () => {
        await put('222', { score: 4 })
        const res = await put('222', { score: 2 })

        expect(res.body.rating.score).toBe(2)
        expect(await prisma.rating.count()).toBe(1)
        expect(res.body.rating.updatedAt >= res.body.rating.createdAt).toBe(true)
    })

    it('rejects rating yourself', async () => {
        const res = await put('111', { score: 5 })
        expect(res.status).toBe(400)
        expect(res.body).toEqual({ message: 'You cannot rate yourself' })
    })

    it.each([[{ score: 0 }], [{ score: 6 }], [{ score: 3.5 }], [{ score: '3' }], [{}]])('rejects body %j', async (body) => {
        expect((await put('222', body)).status).toBe(400)
    })

    it.each(['abc', '0', '-1', '9007199254740992'])('rejects user id %s', async (userId) => {
        expect((await put(userId, { score: 3 })).status).toBe(400)
    })

    it('handles ids up to Number.MAX_SAFE_INTEGER end to end', async () => {
        const res = await put(String(Number.MAX_SAFE_INTEGER), { score: 3 })
        expect(res.status).toBe(200)
        expect(res.body.rating.ratedId).toBe('9007199254740991')
    })

    it('returns 404 for a user that does not exist on Roblox', async () => {
        vi.mocked(getUserInfoFromRoblox).mockRejectedValueOnce(new RobloxNotFoundError())

        const res = await put('999', { score: 3 })
        expect(res.status).toBe(404)
        expect(await prisma.user.count({ where: { robloxId: 999n } })).toBe(0)
    })

    it('returns 429 with Retry-After when Roblox is rate limiting', async () => {
        vi.mocked(getUserInfoFromRoblox).mockRejectedValueOnce(new RobloxRateLimitError(7))
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const res = await put('222', { score: 3 })
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('7')
    })

    it('skips the Roblox lookup when the profile is already cached', async () => {
        await redis.set('roblox:profile:333', '{}')

        expect((await put('333', { score: 5 })).status).toBe(200)
        expect(getUserInfoFromRoblox).not.toHaveBeenCalled()
    })
})

describe('GET /api/ratings/users/:userId', () => {
    it('returns null when you have not rated the user', async () => {
        const res = await request(app).get('/api/ratings/users/222').set('Cookie', cookie)
        expect(res.status).toBe(200)
        expect(res.body).toEqual({ rating: null })
    })

    it("returns only the caller's own rating", async () => {
        await put('222', { score: 4 })
        const other = await loginAs('555')
        await request(app).put('/api/ratings/users/222').set('Origin', FRONTEND_ORIGIN).set('Cookie', other.cookie).send({ score: 1 })

        const res = await request(app).get('/api/ratings/users/222').set('Cookie', cookie)
        expect(res.body.rating).toMatchObject({ raterId: '111', score: 4 })
    })
})

describe('DELETE /api/ratings/users/:userId', () => {
    it('deletes your rating, then 404s on a second delete', async () => {
        await put('222', { score: 4 })

        const del = () => request(app).delete('/api/ratings/users/222').set('Origin', FRONTEND_ORIGIN).set('Cookie', cookie)

        expect((await del()).status).toBe(204)
        expect(await prisma.rating.count()).toBe(0)

        const again = await del()
        expect(again.status).toBe(404)
        expect(again.body).toEqual({ message: 'No rating found to delete' })
    })
})
