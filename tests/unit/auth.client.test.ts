import * as jose from 'jose'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { exchangeCodeForTokens, refreshAccessToken, verifyRobloxIdToken } from '../../src/clients/auth.client'

// Keep jose's real verification logic; only replace the remote JWKS fetch with
// a local key set so ID tokens can be signed and verified offline.
vi.mock('jose', async (importOriginal) => {
    const actual = await importOriginal<typeof import('jose')>()
    return { ...actual, createRemoteJWKSet: vi.fn() }
})

const ISSUER = 'https://apis.roblox.com/oauth/'
const CLIENT_ID = 'test-client-id'

let signingKey: CryptoKey
let localKeySet: ReturnType<typeof jose.createLocalJWKSet>

beforeAll(async () => {
    const { publicKey, privateKey } = await jose.generateKeyPair('ES256')
    signingKey = privateKey
    const jwk = { ...(await jose.exportJWK(publicKey)), kid: 'k1', alg: 'ES256' }
    localKeySet = jose.createLocalJWKSet({ keys: [jwk] })
})

// Re-applied per test because mockReset clears it between tests.
beforeEach(() => {
    vi.mocked(jose.createRemoteJWKSet).mockReturnValue(localKeySet as never)
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

type TokenOptions = {
    audience?: string | string[]
    issuer?: string
    expiresIn?: string
    claims?: Record<string, unknown>
    key?: CryptoKey
}

const signIdToken = ({
    audience = CLIENT_ID,
    issuer = ISSUER,
    expiresIn = '5m',
    claims = { nonce: 'nonce-1' },
    key,
}: TokenOptions = {}) =>
    new jose.SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setSubject('42')
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(expiresIn)
        .sign(key ?? signingKey)

describe('verifyRobloxIdToken', () => {
    it('returns the payload of a valid token', async () => {
        const payload = await verifyRobloxIdToken(await signIdToken())
        expect(payload).toMatchObject({ sub: '42', nonce: 'nonce-1', iss: ISSUER, aud: CLIENT_ID })
        expect(jose.createRemoteJWKSet).toHaveBeenCalledWith(new URL('https://apis.roblox.com/oauth/v1/certs'))
    })

    it('rejects a token issued for another client', async () => {
        await expect(verifyRobloxIdToken(await signIdToken({ audience: 'other-client' }))).rejects.toThrow()
    })

    it('rejects a token from another issuer', async () => {
        await expect(verifyRobloxIdToken(await signIdToken({ issuer: 'https://evil.example/' }))).rejects.toThrow()
    })

    it('rejects an expired token', async () => {
        await expect(verifyRobloxIdToken(await signIdToken({ expiresIn: '-1m' }))).rejects.toThrow()
    })

    it('rejects a token signed by an unknown key', async () => {
        const { privateKey } = await jose.generateKeyPair('ES256')
        await expect(verifyRobloxIdToken(await signIdToken({ key: privateKey }))).rejects.toThrow()
    })

    it('rejects a token without a nonce', async () => {
        await expect(verifyRobloxIdToken(await signIdToken({ claims: {} }))).rejects.toThrow()
    })

    it('requires azp when there are multiple audiences', async () => {
        const token = await signIdToken({ audience: [CLIENT_ID, 'other'] })
        await expect(verifyRobloxIdToken(token)).rejects.toThrow('missing an authorized party')
    })

    it('accepts multiple audiences when azp is this client', async () => {
        const token = await signIdToken({ audience: [CLIENT_ID, 'other'], claims: { nonce: 'n', azp: CLIENT_ID } })
        await expect(verifyRobloxIdToken(token)).resolves.toMatchObject({ azp: CLIENT_ID })
    })

    it('rejects an azp naming a different client', async () => {
        const token = await signIdToken({ claims: { nonce: 'n', azp: 'other' } })
        await expect(verifyRobloxIdToken(token)).rejects.toThrow('Invalid authorized party')
    })
})

describe('token endpoint', () => {
    const mockFetch = (response: Response) => {
        const fetchMock = vi.fn().mockResolvedValue(response)
        vi.stubGlobal('fetch', fetchMock)
        return fetchMock
    }

    const tokenJson = {
        access_token: 'access',
        id_token: 'id',
        refresh_token: 'refresh-2',
        expires_in: 900,
        token_type: 'Bearer',
    }

    it('exchanges an authorization code with the PKCE verifier', async () => {
        const fetchMock = mockFetch(Response.json(tokenJson))

        await expect(exchangeCodeForTokens('the-code', 'the-verifier')).resolves.toEqual(tokenJson)

        const [url, init] = fetchMock.mock.calls[0]!
        expect(url).toBe('https://apis.roblox.com/oauth/v1/token')
        expect(init.method).toBe('POST')
        expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
            grant_type: 'authorization_code',
            client_id: 'test-client-id',
            client_secret: 'test-client-secret',
            code: 'the-code',
            redirect_uri: 'http://localhost:3000/api/auth/roblox/callback',
            code_verifier: 'the-verifier',
        })
    })

    it('surfaces token endpoint errors', async () => {
        mockFetch(new Response('invalid_grant', { status: 400 }))
        await expect(exchangeCodeForTokens('c', 'v')).rejects.toThrow('Roblox token endpoint error: invalid_grant')
    })

    it('rejects a malformed token response', async () => {
        mockFetch(Response.json({ access_token: 'only' }))
        await expect(exchangeCodeForTokens('c', 'v')).rejects.toThrow()
    })

    it('refreshes and maps the response to stored-token shape', async () => {
        vi.useFakeTimers({ now: 5_000, toFake: ['Date'] })
        const fetchMock = mockFetch(Response.json(tokenJson))

        await expect(refreshAccessToken('refresh-1')).resolves.toEqual({
            accessToken: 'access',
            refreshToken: 'refresh-2',
            expiresAt: 5_000 + 900_000,
        })
        expect(Object.fromEntries(fetchMock.mock.calls[0]![1].body as URLSearchParams)).toMatchObject({
            grant_type: 'refresh_token',
            refresh_token: 'refresh-1',
        })
    })

    it('omits refreshToken when the refresh response has none', async () => {
        const { refresh_token: _omit, ...rest } = tokenJson
        mockFetch(Response.json(rest))
        expect(await refreshAccessToken('r')).not.toHaveProperty('refreshToken')
    })
})
