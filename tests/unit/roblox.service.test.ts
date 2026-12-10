import { describe, expect, it, vi } from 'vitest'
import { getRobloxUserProfile, searchRobloxUsersWithAvatars } from '../../src/services/roblox.service'
import {
    getUserAvatar3dFromRoblox,
    getUserAvatarDetailsFromRoblox,
    getUserAvatarsFromRoblox,
    getUserInfoFromRoblox,
    searchUsersFromRoblox,
} from '../../src/clients/roblox.client'
import { getUserRatingStats } from '../../src/db/user.db'
import { getValidAccessToken } from '../../src/services/token.service'
import { withCache } from '../../src/stores/roblox.cache'
import { formatAvatar } from '../../src/services/avatar.format'

vi.mock('../../src/clients/roblox.client', () => ({
    getUserAvatar3dFromRoblox: vi.fn(),
    getUserAvatarDetailsFromRoblox: vi.fn(),
    getUserAvatarsFromRoblox: vi.fn(),
    getUserInfoFromRoblox: vi.fn(),
    searchUsersFromRoblox: vi.fn(),
}))
vi.mock('../../src/db/user.db', () => ({ getUserRatingStats: vi.fn() }))
vi.mock('../../src/services/token.service', () => ({ getValidAccessToken: vi.fn() }))
vi.mock('../../src/stores/roblox.cache', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/stores/roblox.cache')>()),
    withCache: vi.fn((_key: string, _ttl: unknown, fetch: () => Promise<unknown>) => fetch()),
}))
vi.mock('../../src/config/redis', () => ({ redis: {} }))

describe('formatAvatar', () => {
    it('handles missing, pending and completed thumbnails', () => {
        expect(formatAvatar(undefined)).toBeNull()
        expect(formatAvatar(null)).toBeNull()
        expect(formatAvatar({ state: 'Blocked', imageUrl: 'x' } as never)).toEqual({ url: null, state: 'Blocked' })
        expect(formatAvatar({ state: 'Completed', imageUrl: 'x' } as never)).toEqual({ url: 'x', state: 'Completed' })
    })
})

describe('searchRobloxUsersWithAvatars', () => {
    it('returns an empty result without calling the avatar API', async () => {
        vi.mocked(searchUsersFromRoblox).mockResolvedValueOnce({ data: [] } as never)

        await expect(searchRobloxUsersWithAvatars({ keyword: 'nobody' })).resolves.toEqual({ users: [] })
        expect(searchUsersFromRoblox).toHaveBeenCalledWith('nobody', 25)
        expect(getUserAvatarsFromRoblox).not.toHaveBeenCalled()
    })

    it('caches empty results briefly and real results for 4h', async () => {
        vi.mocked(searchUsersFromRoblox).mockResolvedValueOnce({ data: [] } as never)
        await searchRobloxUsersWithAvatars({ keyword: 'x' })

        const ttl = vi.mocked(withCache).mock.calls[0]![1] as (result: { users: unknown[] }) => number
        expect(vi.mocked(withCache).mock.calls[0]![0]).toBe('roblox:search:x')
        expect(ttl({ users: [] })).toBe(60)
        expect(ttl({ users: [{}] })).toBe(14400)
    })

    it('joins search hits with their avatars', async () => {
        vi.mocked(searchUsersFromRoblox).mockResolvedValueOnce({
            data: [
                { id: 1, name: 'a', displayName: 'A', hasVerifiedBadge: false, previousUsernames: ['old'] },
                { id: 2, name: 'b', displayName: 'B', hasVerifiedBadge: true, previousUsernames: [] },
            ],
        } as never)
        vi.mocked(getUserAvatarsFromRoblox).mockResolvedValueOnce({
            data: [{ targetId: 1, state: 'Completed', imageUrl: 'https://cdn/1' }],
        } as never)

        const { users } = await searchRobloxUsersWithAvatars({ keyword: 'ab' })

        expect(getUserAvatarsFromRoblox).toHaveBeenCalledWith([1, 2])
        expect(users).toEqual([
            { id: 1, username: 'a', displayName: 'A', hasVerifiedBadge: false, previousUsernames: ['old'], avatar: { url: 'https://cdn/1', state: 'Completed' } },
            { id: 2, username: 'b', displayName: 'B', hasVerifiedBadge: true, previousUsernames: [], avatar: null },
        ])
    })
})

describe('getRobloxUserProfile', () => {
    const mockProfileCalls = () => {
        vi.mocked(getUserInfoFromRoblox).mockResolvedValueOnce({ id: 5, name: 'five', displayName: 'Five' } as never)
        vi.mocked(getUserAvatarsFromRoblox).mockResolvedValueOnce({
            data: [{ targetId: 5, state: 'Completed', imageUrl: 'https://cdn/2d' }],
        } as never)
        vi.mocked(getUserAvatarDetailsFromRoblox).mockResolvedValueOnce({
            assets: [{ id: 10, name: 'Hat', assetType: { id: 8, name: 'Hat' }, currentVersionId: 1 }],
        } as never)
        vi.mocked(getValidAccessToken).mockResolvedValueOnce('token')
        vi.mocked(getUserRatingStats).mockResolvedValueOnce({
            averageRating: 4.5,
            mostRecentRating: { score: 5, createdAt: '2026-06-01T00:00:00.000Z' },
        })
    }

    it('assembles the profile and merges fresh rating stats', async () => {
        mockProfileCalls()
        vi.mocked(getUserAvatar3dFromRoblox).mockResolvedValueOnce({ state: 'Completed', imageUrl: 'https://cdn/3d' } as never)

        const profile = await getRobloxUserProfile(5, 'session-1')

        expect(getValidAccessToken).toHaveBeenCalledWith('session-1')
        expect(getUserAvatar3dFromRoblox).toHaveBeenCalledWith(5, 'token')
        expect(getUserRatingStats).toHaveBeenCalledWith(5n)
        expect(vi.mocked(withCache).mock.calls[0]!.slice(0, 2)).toEqual(['roblox:profile:5', 43200])
        expect(profile).toEqual({
            id: 5,
            username: 'five',
            displayName: 'Five',
            avatar: { url: 'https://cdn/2d', state: 'Completed' },
            avatar3d: { url: 'https://cdn/3d', state: 'Completed' },
            // Only the fields the frontend needs are passed through.
            currentlyWearing: [{ id: 10, name: 'Hat', assetType: { id: 8, name: 'Hat' } }],
            averageRating: 4.5,
            mostRecentRating: { score: 5, createdAt: '2026-06-01T00:00:00.000Z' },
        })
    })

    it('degrades to a null 3D avatar when that call fails', async () => {
        mockProfileCalls()
        vi.mocked(getUserAvatar3dFromRoblox).mockRejectedValueOnce(new Error('403'))

        const profile = await getRobloxUserProfile(5, 'session-1')
        expect(profile.avatar3d).toBeNull()
        expect(profile.username).toBe('five')
    })

    it('fails when a required Roblox call fails', async () => {
        mockProfileCalls()
        vi.mocked(getUserInfoFromRoblox).mockReset().mockRejectedValueOnce(new Error('Roblox down'))

        await expect(getRobloxUserProfile(5, 'session-1')).rejects.toThrow('Roblox down')
    })
})
