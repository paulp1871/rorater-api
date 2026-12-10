import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getValidAccessToken } from '../../src/services/token.service'
import { getStoredTokens, updateTokens } from '../../src/stores/token.store'
import { refreshAccessToken } from '../../src/clients/auth.client'

vi.mock('../../src/stores/token.store', () => ({
    getStoredTokens: vi.fn(),
    updateTokens: vi.fn(),
}))
vi.mock('../../src/clients/auth.client', () => ({ refreshAccessToken: vi.fn() }))

const NOW = 10_000_000

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})

afterEach(() => {
    vi.useRealTimers()
})

describe('getValidAccessToken', () => {
    it('requires re-authentication when no tokens are stored', async () => {
        vi.mocked(getStoredTokens).mockResolvedValueOnce(null)
        await expect(getValidAccessToken('s')).rejects.toThrow('re-authentication required')
    })

    it('returns the stored token while it is comfortably valid', async () => {
        vi.mocked(getStoredTokens).mockResolvedValueOnce({
            accessToken: 'fresh',
            refreshToken: 'r',
            expiresAt: NOW + 61_000,
        })

        await expect(getValidAccessToken('s')).resolves.toBe('fresh')
        expect(refreshAccessToken).not.toHaveBeenCalled()
    })

    it('refreshes inside the 60s pre-expiry buffer and keeps the old refresh token', async () => {
        const stored = { accessToken: 'old', refreshToken: 'r1', expiresAt: NOW + 30_000 }
        vi.mocked(getStoredTokens).mockResolvedValueOnce(stored)
        vi.mocked(refreshAccessToken).mockResolvedValueOnce({ accessToken: 'new', expiresAt: NOW + 900_000 })

        await expect(getValidAccessToken('sess')).resolves.toBe('new')
        expect(refreshAccessToken).toHaveBeenCalledWith('r1')
        expect(updateTokens).toHaveBeenCalledWith('sess', {
            accessToken: 'new',
            refreshToken: 'r1',
            expiresAt: NOW + 900_000,
        })
    })

    it('stores a rotated refresh token', async () => {
        vi.mocked(getStoredTokens).mockResolvedValueOnce({ accessToken: 'old', refreshToken: 'r1', expiresAt: NOW - 1 })
        vi.mocked(refreshAccessToken).mockResolvedValueOnce({ accessToken: 'new', refreshToken: 'r2', expiresAt: NOW + 1 })

        await getValidAccessToken('sess')
        expect(vi.mocked(updateTokens).mock.calls[0]![1].refreshToken).toBe('r2')
    })

    it('requires re-authentication when expired without a refresh token', async () => {
        vi.mocked(getStoredTokens).mockResolvedValueOnce({ accessToken: 'old', expiresAt: NOW - 1 })
        await expect(getValidAccessToken('s')).rejects.toThrow('no refresh token')
        expect(refreshAccessToken).not.toHaveBeenCalled()
    })
})
