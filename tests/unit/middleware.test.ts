import express, { type ErrorRequestHandler, type RequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { validateBody, validateParams, validateQuery } from '../../src/middleware/validation.middleware'
import { appErrorHandler } from '../../src/middleware/appError.middleware'
import { robloxErrorHandler } from '../../src/middleware/robloxError.middleware'
import { requireFrontendOrigin } from '../../src/middleware/origin.middleware'
import { requireSession } from '../../src/middleware/auth.middleware'
import { RatingNotFoundError, SelfRatingError } from '../../src/errors/rating.errors'
import { RobloxRateLimitError } from '../../src/errors/roblox.errors'
import { getSession } from '../../src/stores/session.store'

vi.mock('../../src/stores/session.store', () => ({ getSession: vi.fn() }))

const echoLocals: RequestHandler = (req, res) => {
    res.json(res.locals)
}

describe('validation middleware', () => {
    const app = express()
    app.use(express.json())
    app.get('/query', validateQuery(z.object({ n: z.coerce.number().int() })), echoLocals)
    app.get('/params/:id', validateParams(z.object({ id: z.string().regex(/^\d+$/, 'id must be numeric') })), echoLocals)
    app.post('/body', validateBody(z.object({ name: z.string().min(1, 'name is required') })), echoLocals)

    it('stores parsed query values on res.locals', async () => {
        const res = await request(app).get('/query?n=7')
        expect(res.status).toBe(200)
        expect(res.body).toEqual({ validatedQuery: { n: 7 } })
    })

    it('returns 400 with the first issue message for a bad query', async () => {
        const res = await request(app).get('/query?n=abc')
        expect(res.status).toBe(400)
        expect(res.body).toHaveProperty('message')
    })

    it('validates route params', async () => {
        expect((await request(app).get('/params/12')).body).toEqual({ validatedParams: { id: '12' } })
        const bad = await request(app).get('/params/x')
        expect(bad.status).toBe(400)
        expect(bad.body).toEqual({ message: 'id must be numeric' })
    })

    it('validates the JSON body', async () => {
        expect((await request(app).post('/body').send({ name: 'a' })).body).toEqual({ validatedBody: { name: 'a' } })
        const bad = await request(app).post('/body').send({ name: '' })
        expect(bad.status).toBe(400)
        expect(bad.body).toEqual({ message: 'name is required' })
    })
})

const appWithError = (error: unknown, ...handlers: ErrorRequestHandler[]) => {
    const app = express()
    app.get('/', () => {
        throw error
    })
    handlers.forEach((handler) => app.use(handler))
    // Final catch-all so a passed-through error is observable.
    app.use(((err, req, res, _next) => {
        res.status(599).json({ passedThrough: err instanceof Error ? err.message : String(err) })
    }) as ErrorRequestHandler)
    return app
}

describe('appErrorHandler', () => {
    it.each([
        [new SelfRatingError(), 400, 'You cannot rate yourself'],
        [new RatingNotFoundError(), 404, 'No rating found to delete'],
    ])('maps %s to its status code', async (error, status, message) => {
        const res = await request(appWithError(error, appErrorHandler)).get('/')
        expect(res.status).toBe(status)
        expect(res.body).toEqual({ message })
    })

    it('passes non-AppErrors along', async () => {
        const res = await request(appWithError(new Error('boom'), appErrorHandler)).get('/')
        expect(res.status).toBe(599)
        expect(res.body).toEqual({ passedThrough: 'boom' })
    })
})

describe('robloxErrorHandler', () => {
    it('maps a Roblox rate limit to 429 and forwards Retry-After', async () => {
        const res = await request(appWithError(new RobloxRateLimitError(12), robloxErrorHandler)).get('/')
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBe('12')
    })

    it('omits Retry-After when Roblox gave no hint', async () => {
        const res = await request(appWithError(new RobloxRateLimitError(), robloxErrorHandler)).get('/')
        expect(res.status).toBe(429)
        expect(res.headers['retry-after']).toBeUndefined()
    })

    it('maps any other error to 502', async () => {
        const res = await request(appWithError(new Error('socket hang up'), robloxErrorHandler)).get('/')
        expect(res.status).toBe(502)
        expect(res.body).toEqual({ message: 'Unable to reach Roblox' })
    })

    it('runs after appErrorHandler without swallowing AppErrors', async () => {
        const res = await request(appWithError(new SelfRatingError(), appErrorHandler, robloxErrorHandler)).get('/')
        expect(res.status).toBe(400)
    })
})

describe('requireFrontendOrigin', () => {
    const app = express()
    app.post('/', requireFrontendOrigin, (req, res) => {
        res.status(204).end()
    })

    it('allows the configured frontend origin', async () => {
        expect((await request(app).post('/').set('Origin', 'http://localhost:5173')).status).toBe(204)
    })

    it.each([undefined, 'http://evil.example', 'http://localhost:5173.evil.example', 'null'])(
        'rejects origin %s',
        async (origin) => {
            const req = request(app).post('/')
            const res = await (origin === undefined ? req : req.set('Origin', origin))
            expect(res.status).toBe(403)
            expect(res.body).toEqual({ error: 'Invalid request origin' })
        },
    )
})

describe('requireSession', () => {
    const app = express()
    app.use(cookieParser())
    app.get('/', requireSession, echoLocals)

    it('rejects a request without a session cookie', async () => {
        const res = await request(app).get('/')
        expect(res.status).toBe(401)
        expect(getSession).not.toHaveBeenCalled()
    })

    it('rejects an unknown or expired session', async () => {
        vi.mocked(getSession).mockResolvedValueOnce(null)
        const res = await request(app).get('/').set('Cookie', 'session=stale')
        expect(res.status).toBe(401)
        expect(getSession).toHaveBeenCalledWith('stale')
    })

    it('exposes the session id and user on res.locals', async () => {
        const user = { robloxUserId: '1', username: 'builderman' }
        vi.mocked(getSession).mockResolvedValueOnce(user)
        const res = await request(app).get('/').set('Cookie', 'session=abc')
        expect(res.status).toBe(200)
        expect(res.body).toEqual({ sessionId: 'abc', user })
    })
})
