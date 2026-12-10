import { afterEach, describe, expect, it, vi } from 'vitest'
import { getRecentlyRatedLeaderboard, getTopRatedLeaderboard } from '../../src/services/leaderboard.service'
import { getRecentlyRatedUsers, getTopRatedUsersSince } from '../../src/db/rating.db'
import { getUserAvatarsFromRoblox, getUsersByIdsFromRoblox } from '../../src/clients/roblox.client'
import { withCache } from '../../src/stores/roblox.cache'

vi.mock('../../src/db/rating.db', () => ({ getRecentlyRatedUsers: vi.fn(), getTopRatedUsersSince: vi.fn() }))
vi.mock('../../src/clients/roblox.client', () => ({
    getUserAvatarsFromRoblox: vi.fn(),
    getUsersByIdsFromRoblox: vi.fn(),
}))
vi.mock('../../src/stores/roblox.cache', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/stores/roblox.cache')>()),
    withCache: vi.fn((_key: string, _ttl: number, fetch: () => Promise<unknown>) => fetch()),
}))
vi.mock('../../src/config/redis', () => ({ redis: {} }))

const robloxUser = (id: number) => ({ id, name: `user${id}`, displayName: `User ${id}`, hasVerifiedBadge: id === 1 })

const mockRoblox = (ids: number[]) => {
    vi.mocked(getUsersByIdsFromRoblox).mockResolvedValueOnce({ data: ids.map(robloxUser) } as never)
    vi.mocked(getUserAvatarsFromRoblox).mockResolvedValueOnce({
        data: ids.map((id) => ({
            targetId: id,
            state: id === 2 ? 'Pending' : 'Completed',
            imageUrl: `https://cdn/${id}.webp`,
        })),
    } as never)
}

afterEach(() => {
    vi.useRealTimers()
})

describe('getTopRatedLeaderboard', () => {
    it('queries the last 7 days with a minimum sample, caching the full 50-entry board', async () => {
        vi.useFakeTimers({ now: new Date('2026-06-15T00:00:00Z'), toFake: ['Date'] })
        vi.mocked(getTopRatedUsersSince).mockResolvedValueOnce([])

        await expect(getTopRatedLeaderboard(10)).resolves.toEqual({ entries: [] })

        expect(withCache).toHaveBeenCalledWith('roblox:leaderboard:top', 60, expect.any(Function))
        expect(getTopRatedUsersSince).toHaveBeenCalledWith(new Date('2026-06-08T00:00:00Z'), 50, 3)
        // Nothing to enrich, so Roblox is not called at all.
        expect(getUsersByIdsFromRoblox).not.toHaveBeenCalled()
    })

    it('enriches rows with Roblox data, drops unresolved users, keeps order and slices to limit', async () => {
        vi.mocked(getTopRatedUsersSince).mockResolvedValueOnce([
            { ratedId: 3n, averageRating: 5, ratingCount: 4 },
            { ratedId: 99n, averageRating: 4.8, ratingCount: 3 }, // deleted on Roblox
            { ratedId: 1n, averageRating: 4.5, ratingCount: 6 },
            { ratedId: 2n, averageRating: 4, ratingCount: 3 },
        ])
        mockRoblox([1, 2, 3])

        const { entries } = await getTopRatedLeaderboard(2)

        expect(getUsersByIdsFromRoblox).toHaveBeenCalledWith([3, 99, 1, 2])
        expect(entries).toEqual([
            {
                user: { id: 3, username: 'user3', displayName: 'User 3', hasVerifiedBadge: false, avatar: { url: 'https://cdn/3.webp', state: 'Completed' } },
                averageRating: 5,
                ratingCount: 4,
            },
            {
                user: { id: 1, username: 'user1', displayName: 'User 1', hasVerifiedBadge: true, avatar: { url: 'https://cdn/1.webp', state: 'Completed' } },
                averageRating: 4.5,
                ratingCount: 6,
            },
        ])
    })

    it('hides the image URL of a thumbnail that is not yet Completed', async () => {
        vi.mocked(getTopRatedUsersSince).mockResolvedValueOnce([{ ratedId: 2n, averageRating: 4, ratingCount: 3 }])
        mockRoblox([2])

        const { entries } = await getTopRatedLeaderboard(5)
        expect(entries[0]!.user.avatar).toEqual({ url: null, state: 'Pending' })
    })
})

describe('getRecentlyRatedLeaderboard', () => {
    it('serializes lastRatedAt as an ISO string', async () => {
        vi.mocked(getRecentlyRatedUsers).mockResolvedValueOnce([
            { ratedId: 1n, lastRatedAt: new Date('2026-06-14T12:00:00Z'), averageRating: 3, ratingCount: 1 },
        ])
        mockRoblox([1])

        const { entries } = await getRecentlyRatedLeaderboard(20)

        expect(getRecentlyRatedUsers).toHaveBeenCalledWith(50)
        expect(entries).toEqual([
            expect.objectContaining({ lastRatedAt: '2026-06-14T12:00:00.000Z', averageRating: 3, ratingCount: 1 }),
        ])
    })
})
