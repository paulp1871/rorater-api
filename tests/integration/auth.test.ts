import crypto from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '../../src/app'
import { redis } from '../../src/config/redis'
import { prisma } from '../../src/db/prisma'
import { exchangeCodeForTokens, verifyRobloxIdToken } from '../../src/clients/auth.client'
import { closeConnections, cookieValue, FRONTEND_ORIGIN, getSetCookies, loginAs, resetState } from './helpers'

// Only the calls that leave the process (Roblox's token endpoint and JWKS) are
// faked; PKCE, state, nonce, sessions, tokens and the DB all run for real.
vi.mock('../../src/clients/auth.client')
vi.mock('../../src/clients/roblox.client')

const AUTH_ERROR_URL = `${FRONTEND_ORIGIN}/?auth_error=1`

beforeEach(resetState)
afterAll(closeConnections)

const startLogin = async () => {
    const res = await request(app).post('/api/auth/login').set('Origin', FRONTEND_ORIGIN)
    expect(res.status).toBe(200)
    const authorizationUrl = new URL(res.body.authorizationUrl)
    const state = authorizationUrl.searchParams.get('state')!
    return {
        state,
        nonce: authorizationUrl.searchParams.get('nonce')!,
        codeChallenge: authorizationUrl.searchParams.get('code_challenge')!,
        stateCookie: cookieValue(res.headers, 'oauth_state'),
    }
}

const mockRobloxLogin = (nonce: string, sub = '4242') => {
    vi.mocked(exchangeCodeForTokens).mockResolvedValueOnce({
        access_token: 'roblox-access',
        id_token: 'roblox-id-token',
        refresh_token: 'roblox-refresh',
        expires_in: 900,
        token_type: 'Bearer',
    })
    vi.mocked(verifyRobloxIdToken).mockResolvedValueOnce({
        sub,
        nonce,
        preferred_username: 'builderman',
        name: 'Builder Man',
        picture: null,
    })
}

const callback = (query: Record<string, string>, cookies: string[]) =>
    request(app).get('/api/auth/roblox/callback').query(query).set('Cookie', cookies)

describe('POST /api/auth/login', () => {
    it('requires the frontend Origin', async () => {
        const res = await request(app).post('/api/auth/login')
        expect(res.status).toBe(403)
    })

    it('stores PKCE state in Redis and sets a matching state cookie', async () => {
        const { state, nonce, codeChallenge, stateCookie } = await startLogin()

        expect(stateCookie).toBe(state)
        const saved = JSON.parse((await redis.get(`oauth_state:${state}`))!)
        expect(saved.nonce).toBe(nonce)
        expect(crypto.createHash('sha256').update(saved.codeVerifier).digest('base64url')).toBe(codeChallenge)
        expect(await redis.ttl(`oauth_state:${state}`)).toBeGreaterThan(590)
    })

    it('is protected by the auth rate limiter (20 per 15 minutes)', async () => {
        for (let i = 0; i < 20; i++) {
            await request(app).post('/api/auth/login').set('Origin', FRONTEND_ORIGIN).expect(200)
        }
        const res = await request(app).post('/api/auth/login').set('Origin', FRONTEND_ORIGIN)
        expect(res.status).toBe(429)
    })
})

describe('GET /api/auth/roblox/callback', () => {
    it('completes the OAuth flow: creates a session, stores tokens and upserts the user', async () => {
        const { state, nonce } = await startLogin()
        const saved = JSON.parse((await redis.get(`oauth_state:${state}`))!)
        mockRobloxLogin(nonce)

        const res = await callback({ code: 'auth-code', state }, [`oauth_state=${state}`])

        expect(res.status).toBe(302)
        expect(res.headers.location).toBe(FRONTEND_ORIGIN)
        expect(exchangeCodeForTokens).toHaveBeenCalledWith('auth-code', saved.codeVerifier)

        const sessionId = cookieValue(res.headers, 'session')!
        const sessionCookie = getSetCookies(res.headers).find((c) => c.startsWith('session='))!
        expect(sessionCookie).toMatch(/HttpOnly/i)
        expect(sessionCookie).toMatch(/SameSite=Lax/i)

        // State is single-use.
        expect(await redis.exists(`oauth_state:${state}`)).toBe(0)
        expect(JSON.parse((await redis.get(`roblox_token:session:${sessionId}`))!)).toMatchObject({
            accessToken: 'roblox-access',
            refreshToken: 'roblox-refresh',
        })

        const user = await prisma.user.findUnique({ where: { robloxId: 4242n } })
        expect(user?.lastLoginAt).toBeInstanceOf(Date)

        const me = await request(app).get('/api/auth/me').set('Cookie', `session=${sessionId}`)
        expect(me.body).toEqual({
            user: { robloxUserId: '4242', username: 'builderman', displayName: 'Builder Man', avatarUrl: null },
        })
    })

    it('rejects a replayed callback', async () => {
        const { state, nonce } = await startLogin()
        mockRobloxLogin(nonce)
        await callback({ code: 'c', state }, [`oauth_state=${state}`])

        const replay = await callback({ code: 'c', state }, [`oauth_state=${state}`])
        expect(replay.headers.location).toBe(AUTH_ERROR_URL)
        expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1)
    })

    it('rejects a state that does not match the browser cookie (login CSRF)', async () => {
        const { state } = await startLogin()

        const res = await callback({ code: 'c', state }, ['oauth_state=someone-elses-state'])
        expect(res.headers.location).toBe(AUTH_ERROR_URL)
        expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    })

    it('redirects with an error when the user denies consent', async () => {
        const { state } = await startLogin()

        const res = await callback({ error: 'access_denied', state }, [`oauth_state=${state}`])
        expect(res.headers.location).toBe(AUTH_ERROR_URL)
        expect(cookieValue(res.headers, 'oauth_state')).toBe('')
    })

    it('does not log in when the ID token nonce does not match', async () => {
        const { state } = await startLogin()
        mockRobloxLogin('a-different-nonce')
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const res = await callback({ code: 'c', state }, [`oauth_state=${state}`])
        expect(res.headers.location).toBe(AUTH_ERROR_URL)
        expect(cookieValue(res.headers, 'session')).toBeUndefined()
        expect(await prisma.user.count()).toBe(0)
    })

    it('replaces the previous session only after the new login succeeds', async () => {
        const previous = await loginAs('1')
        const { state, nonce } = await startLogin()
        mockRobloxLogin(nonce)

        const res = await callback({ code: 'c', state }, [`oauth_state=${state}`, previous.cookie])

        expect(cookieValue(res.headers, 'session')).not.toBe(previous.sessionId)
        expect(await redis.exists(`session:${previous.sessionId}`)).toBe(0)
        expect(await redis.exists(`roblox_token:session:${previous.sessionId}`)).toBe(0)
    })

    it('keeps the previous session when the new login fails', async () => {
        const previous = await loginAs('1')
        const { state } = await startLogin()
        vi.mocked(exchangeCodeForTokens).mockRejectedValueOnce(new Error('invalid_grant'))
        vi.spyOn(console, 'error').mockImplementation(() => {})

        await callback({ code: 'c', state }, [`oauth_state=${state}`, previous.cookie])

        expect(await redis.exists(`session:${previous.sessionId}`)).toBe(1)
    })

    it('rejects a callback missing state', async () => {
        const res = await request(app).get('/api/auth/roblox/callback').query({ code: 'c' })
        expect(res.status).toBe(400)
    })
})

describe('GET /api/auth/me', () => {
    it('returns 401 without a session', async () => {
        expect((await request(app).get('/api/auth/me')).status).toBe(401)
        expect((await request(app).get('/api/auth/me').set('Cookie', 'session=nope')).status).toBe(401)
    })
})

describe('POST /api/auth/logout', () => {
    it('requires the frontend Origin', async () => {
        const { cookie } = await loginAs('1')
        expect((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status).toBe(403)
    })

    it('destroys the session and its tokens', async () => {
        const { sessionId, cookie } = await loginAs('1')

        const res = await request(app).post('/api/auth/logout').set('Origin', FRONTEND_ORIGIN).set('Cookie', cookie)

        expect(res.status).toBe(204)
        expect(await redis.exists(`session:${sessionId}`)).toBe(0)
        expect(await redis.exists(`roblox_token:session:${sessionId}`)).toBe(0)
        expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401)
    })
})
