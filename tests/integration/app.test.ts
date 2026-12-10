import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/app'
import { prisma } from '../../src/db/prisma'
import { closeConnections, FRONTEND_ORIGIN, resetState } from './helpers'

vi.mock('../../src/clients/roblox.client')
vi.mock('../../src/clients/auth.client')

beforeEach(resetState)
afterAll(closeConnections)

describe('HTTP hardening', () => {
    it('sends helmet security headers', async () => {
        const res = await request(app).get('/api/leaderboard/top')
        expect(res.headers['x-content-type-options']).toBe('nosniff')
        expect(res.headers['content-security-policy']).toBeDefined()
        expect(res.headers['x-powered-by']).toBeUndefined()
    })

    it('allows credentialed CORS only for the frontend origin', async () => {
        const ok = await request(app).get('/api/leaderboard/top').set('Origin', FRONTEND_ORIGIN)
        expect(ok.headers['access-control-allow-origin']).toBe(FRONTEND_ORIGIN)
        expect(ok.headers['access-control-allow-credentials']).toBe('true')

        const other = await request(app).get('/api/leaderboard/top').set('Origin', 'https://evil.example')
        expect(other.headers['access-control-allow-origin']).not.toBe('https://evil.example')
    })

    // KNOWN BUG: robloxErrorHandler is the last error handler and maps every
    // non-AppError to "502 Unable to reach Roblox", including body-parser's own
    // client errors (413 too large, 400 malformed JSON). These assert the correct
    // behaviour and are marked it.fails until the handler respects err.status;
    // Vitest will flag them once that is fixed so they can become plain it().
    const bodyParserCases = [
        ['an oversized (>16kb) JSON body with 413', JSON.stringify({ pad: 'x'.repeat(20_000) }), 413],
        ['malformed JSON with 400', '{"score":', 400],
    ] as const

    it.fails.each(bodyParserCases)('rejects %s', async (_label, body, status) => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const res = await request(app)
            .put('/api/ratings/users/1')
            .set('Content-Type', 'application/json')
            .send(body)
        expect(res.status).toBe(status)
    })

    it('currently answers body-parser errors with 502 (documents the bug above)', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const res = await request(app)
            .put('/api/ratings/users/1')
            .set('Content-Type', 'application/json')
            .send('{"score":')
        expect(res.status).toBe(502)
    })

    it('applies the global rate limit (100/min, Redis-backed)', async () => {
        for (let i = 0; i < 100; i++) {
            await request(app).get('/api/leaderboard/recent').expect(200)
        }
        const res = await request(app).get('/api/leaderboard/recent')
        expect(res.status).toBe(429)
        expect(res.headers['ratelimit-limit'] ?? res.headers['ratelimit-policy']).toBeDefined()
    })
})

describe('database constraints (from the migration)', () => {
    beforeEach(async () => {
        await prisma.user.createMany({ data: [{ robloxId: 1n }, { robloxId: 2n }] })
    })

    const insert = (raterId: number, ratedId: number, score: number) =>
        prisma.$executeRawUnsafe(
            'INSERT INTO ratings (rater_id, rated_id, score, updated_at) VALUES ($1, $2, $3, now())',
            raterId, ratedId, score,
        )

    it.each([0, 6])('rejects score %i via CHECK constraint', async (score) => {
        await expect(insert(1, 2, score)).rejects.toThrow(/ratings_score_range/)
    })

    it('rejects self-rating via CHECK constraint', async () => {
        await expect(insert(1, 1, 3)).rejects.toThrow(/ratings_no_self_rating/)
    })

    it('enforces one rating per rater/ratee pair', async () => {
        await insert(1, 2, 3)
        await expect(insert(1, 2, 4)).rejects.toThrow(/ratings_rater_id_rated_id_key|unique/i)
    })

    it('requires both users to exist', async () => {
        await expect(insert(1, 3, 3)).rejects.toThrow(/foreign key|ratings_rated_id_fkey/i)
    })
})
