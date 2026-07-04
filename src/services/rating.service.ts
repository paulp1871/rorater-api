import { ensureUserExists } from '../db/user.db'
import { deleteRating, getRating, upsertRating, type RatingRecord } from '../db/rating.db'
import { getUserInfoFromRoblox } from '../clients/roblox.client'
import { RatedUserNotFoundError, RatingNotFoundError, SelfRatingError } from '../errors/rating.errors'
import { RobloxNotFoundError } from '../errors/roblox.errors'
import { hasCachedProfile } from '../stores/roblox.cache'

// Creates or updates the rater's rating of another user. The unique
// (raterId, ratedId) constraint makes this idempotent, so there is no separate
// create/update path.
export const rateUser = async (
    raterId: bigint,
    ratedId: bigint,
    score: number,
): Promise<RatingRecord> => {
    if (raterId === ratedId) {
        throw new SelfRatingError()
    }

    // Confirm the rated account actually exists on Roblox before persisting
    // anything, so a caller can't seed the DB/leaderboards with fabricated IDs.
    // A cached profile already proves existence (the usual flow is view
    // profile → rate), so Roblox is only asked when there is no cache entry.
    // ratedId is bounded to the safe integer range by the schema, so the Number
    // conversion required by the Roblox client is exact.
    if (!(await hasCachedProfile(Number(ratedId)))) {
        try {
            await getUserInfoFromRoblox(Number(ratedId))
        } catch (error) {
            if (error instanceof RobloxNotFoundError) {
                throw new RatedUserNotFoundError()
            }
            // Rate limits / upstream failures propagate unchanged (→ 429 / 502).
            throw error
        }
    }

    // The rated user may have been rated without ever logging in; ensure their
    // users row exists before the rating's foreign key references it.
    await ensureUserExists(ratedId)

    return upsertRating(raterId, ratedId, score)
}

export const getMyRating = (
    raterId: bigint,
    ratedId: bigint,
): Promise<RatingRecord | null> => getRating(raterId, ratedId)

export const removeRating = async (
    raterId: bigint,
    ratedId: bigint,
): Promise<void> => {
    const { count } = await deleteRating(raterId, ratedId)

    if (count === 0) {
        throw new RatingNotFoundError()
    }
}
