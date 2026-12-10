import crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    buildRobloxAuthorizationUrl,
    completeRobloxLogin,
    createPkcePair,
    createRandomString,
} from '../../src/services/auth.service'
import { exchangeCodeForTokens, verifyRobloxIdToken } from '../../src/clients/auth.client'

vi.mock('../../src/clients/auth.client', () => ({
    exchangeCodeForTokens: vi.fn(),
    verifyRobloxIdToken: vi.fn(),
}))

afterEach(() => {
    vi.useRealTimers()
})

describe('createRandomString', () => {
    it('returns 32 bytes of url-safe randomness', () => {
        const value = createRandomString()
        expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(createRandomString()).not.toBe(value)
    })
})

describe('createPkcePair', () => {
    it('derives an S256 challenge from the verifier', () => {
        const { codeVerifier, codeChallenge } = createPkcePair()
        const expected = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
        expect(codeChallenge).toBe(expected)
        // RFC 7636: verifier is 43-128 chars of unreserved characters.
        expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
    })
})

describe('buildRobloxAuthorizationUrl', () => {
    it('includes every OAuth/OIDC/PKCE parameter', () => {
        const url = new URL(buildRobloxAuthorizationUrl({ state: 'st', nonce: 'no', codeChallenge: 'ch' }))
        expect(url.origin + url.pathname).toBe('https://apis.roblox.com/oauth/v1/authorize')
        expect(Object.fromEntries(url.searchParams)).toEqual({
            response_type: 'code',
            client_id: 'test-client-id',
            redirect_uri: 'http://localhost:3000/api/auth/roblox/callback',
            scope: 'openid profile',
            state: 'st',
            nonce: 'no',
            code_challenge: 'ch',
            code_challenge_method: 'S256',
        })
    })
})

describe('completeRobloxLogin', () => {
    const tokenResponse = {
        access_token: 'access',
        id_token: 'id-token',
        refresh_token: 'refresh',
        expires_in: 900,
        token_type: 'Bearer',
    }

    it('exchanges the code and maps ID-token claims to a user', async () => {
        vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
        vi.mocked(exchangeCodeForTokens).mockResolvedValueOnce(tokenResponse)
        vi.mocked(verifyRobloxIdToken).mockResolvedValueOnce({
            sub: '42',
            nonce: 'expected',
            preferred_username: 'builderman',
            name: 'Builder Man',
            picture: 'https://tr.rbxcdn.com/a.png',
        })

        const result = await completeRobloxLogin('code', 'verifier', 'expected')

        expect(exchangeCodeForTokens).toHaveBeenCalledWith('code', 'verifier')
        expect(verifyRobloxIdToken).toHaveBeenCalledWith('id-token')
        expect(result).toEqual({
            user: {
                robloxUserId: '42',
                username: 'builderman',
                displayName: 'Builder Man',
                avatarUrl: 'https://tr.rbxcdn.com/a.png',
            },
            tokens: { accessToken: 'access', refreshToken: 'refresh', expiresAt: 1_000_000 + 900_000 },
        })
    })

    it('omits refreshToken when Roblox does not return one', async () => {
        const { refresh_token: _omit, ...withoutRefresh } = tokenResponse
        vi.mocked(exchangeCodeForTokens).mockResolvedValueOnce(withoutRefresh)
        vi.mocked(verifyRobloxIdToken).mockResolvedValueOnce({ sub: '42', nonce: 'n' })

        const { tokens } = await completeRobloxLogin('code', 'verifier', 'n')
        expect(tokens).not.toHaveProperty('refreshToken')
    })

    it('rejects a nonce that does not match this login attempt', async () => {
        vi.mocked(exchangeCodeForTokens).mockResolvedValueOnce(tokenResponse)
        vi.mocked(verifyRobloxIdToken).mockResolvedValueOnce({ sub: '42', nonce: 'attacker' })

        await expect(completeRobloxLogin('code', 'verifier', 'expected')).rejects.toThrow('Invalid nonce')
    })

    it('rejects claims missing a subject', async () => {
        vi.mocked(exchangeCodeForTokens).mockResolvedValueOnce(tokenResponse)
        vi.mocked(verifyRobloxIdToken).mockResolvedValueOnce({ nonce: 'n' })

        await expect(completeRobloxLogin('code', 'verifier', 'n')).rejects.toThrow()
    })
})
