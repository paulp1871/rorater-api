import { connectRedis, redis } from '../../src/config/redis'
import { prisma } from '../../src/db/prisma'
import { upsertUser } from '../../src/db/user.db'
import { createSession } from '../../src/stores/session.store'
import { saveTokens } from '../../src/stores/token.store'

export const FRONTEND_ORIGIN = 'http://localhost:5173'

// Wipes Postgres and Redis between tests. Flushing Redis also resets the
// rate-limit counters, so no test inherits another's request budget.
export const resetState = async (): Promise<void> => {
    await connectRedis()
    await Promise.all([
        prisma.$executeRawUnsafe('TRUNCATE TABLE ratings, users RESTART IDENTITY CASCADE'),
        redis.flushDb(),
    ])
}

export const closeConnections = async (): Promise<void> => {
    await Promise.all([prisma.$disconnect(), redis.close()])
}

// Shortcut for an already-logged-in user: the same users row, session and token
// records the OAuth callback would create (the callback itself is covered in
// auth.test.ts).
export const loginAs = async (robloxUserId: string): Promise<{ sessionId: string; cookie: string }> => {
    await upsertUser(BigInt(robloxUserId))
    const sessionId = await createSession({
        robloxUserId,
        username: `user${robloxUserId}`,
        displayName: `User ${robloxUserId}`,
    })
    await saveTokens(sessionId, {
        accessToken: `access-${robloxUserId}`,
        refreshToken: `refresh-${robloxUserId}`,
        expiresAt: Date.now() + 60 * 60 * 1000,
    })
    return { sessionId, cookie: `session=${sessionId}` }
}

export const getSetCookies = (headers: Record<string, unknown>): string[] => {
    const value = headers['set-cookie']
    return Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
}

export const cookieValue = (headers: Record<string, unknown>, name: string): string | undefined => {
    const cookie = getSetCookies(headers).find((c) => c.startsWith(`${name}=`))
    return cookie?.slice(name.length + 1).split(';')[0]
}
