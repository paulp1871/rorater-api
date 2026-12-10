import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchApi } from 'rozod'
import {
    getUserAvatar3dFromRoblox,
    getUserInfoFromRoblox,
    searchUsersFromRoblox,
} from '../../src/clients/roblox.client'
import { RobloxNotFoundError, RobloxRateLimitError } from '../../src/errors/roblox.errors'

vi.mock('rozod', () => ({ fetchApi: vi.fn() }))

const fetchMock = vi.mocked(fetchApi) as unknown as ReturnType<typeof vi.fn>

const status = (code: number, headers: Record<string, string> = {}) =>
    new Response('error', { status: code, headers })

beforeEach(() => {
    // Zero jitter so backoff sleeps resolve immediately.
    vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
    vi.useRealTimers()
})

describe('callRoblox (via the exported client functions)', () => {
    it('returns parsed JSON and asks rozod for the raw response', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ id: 1, name: 'Roblox' }))

        await expect(getUserInfoFromRoblox(1)).resolves.toEqual({ id: 1, name: 'Roblox' })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock.mock.calls[0]![1]).toEqual({ userId: 1 })
        expect(fetchMock.mock.calls[0]![2]).toMatchObject({ returnRaw: true })
    })

    it('retries transient 5xx failures', async () => {
        fetchMock
            .mockResolvedValueOnce(status(503))
            .mockResolvedValueOnce(status(500))
            .mockResolvedValueOnce(Response.json({ data: [] }))

        await expect(searchUsersFromRoblox('builderman', 25)).resolves.toEqual({ data: [] })
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('gives up after 3 retries on persistent 5xx', async () => {
        fetchMock.mockImplementation(async () => status(500))

        await expect(getUserInfoFromRoblox(1)).rejects.toThrow('Roblox API request failed with status 500')
        expect(fetchMock).toHaveBeenCalledTimes(4)
    })

    it('throws RobloxRateLimitError once 429 retries are exhausted', async () => {
        fetchMock.mockImplementation(async () => status(429))

        const error = await getUserInfoFromRoblox(1).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RobloxRateLimitError)
        expect((error as RobloxRateLimitError).retryAfterSeconds).toBeUndefined()
        expect(fetchMock).toHaveBeenCalledTimes(4)
    })

    it('honours a short Retry-After before retrying', async () => {
        vi.useFakeTimers()
        fetchMock
            .mockResolvedValueOnce(status(429, { 'Retry-After': '2' }))
            .mockResolvedValueOnce(Response.json({ id: 1 }))

        const promise = getUserInfoFromRoblox(1)
        await vi.advanceTimersByTimeAsync(1_999)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)

        await expect(promise).resolves.toEqual({ id: 1 })
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('surfaces a long Retry-After immediately instead of holding the request', async () => {
        fetchMock.mockResolvedValueOnce(status(429, { 'Retry-After': '30' }))

        const error = await getUserInfoFromRoblox(1).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RobloxRateLimitError)
        expect((error as RobloxRateLimitError).retryAfterSeconds).toBe(30)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('ignores an HTTP-date Retry-After hint', async () => {
        fetchMock.mockImplementation(async () => status(429, { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }))

        const error = await getUserInfoFromRoblox(1).catch((e: unknown) => e)
        expect((error as RobloxRateLimitError).retryAfterSeconds).toBeUndefined()
    })

    it('maps 404 to RobloxNotFoundError without retrying', async () => {
        fetchMock.mockResolvedValueOnce(status(404))

        await expect(getUserInfoFromRoblox(1)).rejects.toBeInstanceOf(RobloxNotFoundError)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not retry other 4xx responses', async () => {
        fetchMock.mockResolvedValueOnce(status(400))

        await expect(getUserInfoFromRoblox(1)).rejects.toThrow('status 400')
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('sends the OAuth bearer token for the 3D avatar endpoint', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ state: 'Completed' }))

        await getUserAvatar3dFromRoblox(9, 'access-token')
        expect(fetchMock.mock.calls[0]![2]).toMatchObject({
            headers: { Authorization: 'Bearer access-token' },
            returnRaw: true,
        })
    })
})
