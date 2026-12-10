import { describe, expect, it, vi } from 'vitest'
import { getMyRating, rateUser, removeRating } from '../../src/services/rating.service'
import { ensureUserExists } from '../../src/db/user.db'
import { deleteRating, getRating, upsertRating } from '../../src/db/rating.db'
import { getUserInfoFromRoblox } from '../../src/clients/roblox.client'
import { hasCachedProfile } from '../../src/stores/roblox.cache'
import { RatedUserNotFoundError, RatingNotFoundError, SelfRatingError } from '../../src/errors/rating.errors'
import { RobloxNotFoundError, RobloxRateLimitError } from '../../src/errors/roblox.errors'

vi.mock('../../src/db/user.db', () => ({ ensureUserExists: vi.fn() }))
vi.mock('../../src/db/rating.db', () => ({ deleteRating: vi.fn(), getRating: vi.fn(), upsertRating: vi.fn() }))
vi.mock('../../src/clients/roblox.client', () => ({ getUserInfoFromRoblox: vi.fn() }))
vi.mock('../../src/stores/roblox.cache', () => ({ hasCachedProfile: vi.fn() }))

const record = {
    raterId: '1',
    ratedId: '2',
    score: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('rateUser', () => {
    it('rejects self-rating before touching Roblox or the database', async () => {
        await expect(rateUser(7n, 7n, 5)).rejects.toBeInstanceOf(SelfRatingError)
        expect(hasCachedProfile).not.toHaveBeenCalled()
        expect(upsertRating).not.toHaveBeenCalled()
    })

    it('skips the Roblox existence check when the profile is cached', async () => {
        vi.mocked(hasCachedProfile).mockResolvedValueOnce(true)
        vi.mocked(upsertRating).mockResolvedValueOnce(record)

        await expect(rateUser(1n, 2n, 4)).resolves.toEqual(record)
        expect(hasCachedProfile).toHaveBeenCalledWith(2)
        expect(getUserInfoFromRoblox).not.toHaveBeenCalled()
    })

    it('confirms an uncached user exists on Roblox, then ensures the users row before upserting', async () => {
        vi.mocked(hasCachedProfile).mockResolvedValueOnce(false)
        vi.mocked(getUserInfoFromRoblox).mockResolvedValueOnce({} as never)
        vi.mocked(upsertRating).mockResolvedValueOnce(record)

        await rateUser(1n, 2n, 4)

        expect(getUserInfoFromRoblox).toHaveBeenCalledWith(2)
        expect(ensureUserExists).toHaveBeenCalledWith(2n)
        expect(upsertRating).toHaveBeenCalledWith(1n, 2n, 4)
        // The FK on ratings.rated_id requires the users row first.
        expect(vi.mocked(ensureUserExists).mock.invocationCallOrder[0]!)
            .toBeLessThan(vi.mocked(upsertRating).mock.invocationCallOrder[0]!)
    })

    it('maps a missing Roblox user to RatedUserNotFoundError and persists nothing', async () => {
        vi.mocked(hasCachedProfile).mockResolvedValueOnce(false)
        vi.mocked(getUserInfoFromRoblox).mockRejectedValueOnce(new RobloxNotFoundError())

        await expect(rateUser(1n, 2n, 4)).rejects.toBeInstanceOf(RatedUserNotFoundError)
        expect(ensureUserExists).not.toHaveBeenCalled()
        expect(upsertRating).not.toHaveBeenCalled()
    })

    it('propagates Roblox rate limits unchanged', async () => {
        const error = new RobloxRateLimitError(5)
        vi.mocked(hasCachedProfile).mockResolvedValueOnce(false)
        vi.mocked(getUserInfoFromRoblox).mockRejectedValueOnce(error)

        await expect(rateUser(1n, 2n, 4)).rejects.toBe(error)
        expect(upsertRating).not.toHaveBeenCalled()
    })
})

describe('getMyRating', () => {
    it('reads the rater/ratee pair', async () => {
        vi.mocked(getRating).mockResolvedValueOnce(null)
        await expect(getMyRating(1n, 2n)).resolves.toBeNull()
        expect(getRating).toHaveBeenCalledWith(1n, 2n)
    })
})

describe('removeRating', () => {
    it('resolves when a rating was deleted', async () => {
        vi.mocked(deleteRating).mockResolvedValueOnce({ count: 1 })
        await expect(removeRating(1n, 2n)).resolves.toBeUndefined()
    })

    it('throws RatingNotFoundError when there was nothing to delete', async () => {
        vi.mocked(deleteRating).mockResolvedValueOnce({ count: 0 })
        await expect(removeRating(1n, 2n)).rejects.toBeInstanceOf(RatingNotFoundError)
    })
})
