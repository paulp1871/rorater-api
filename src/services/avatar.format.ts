import type { getUserAvatarsFromRoblox } from '../clients/roblox.client'

export type AvatarData = Awaited<ReturnType<typeof getUserAvatarsFromRoblox>>['data'][number]

export type Thumbnail = { url: string | null; state: string } | null

export const formatAvatar = (avatar: AvatarData | null | undefined): Thumbnail => {
    if (!avatar) return null
    return {
        url: avatar.state === 'Completed' ? avatar.imageUrl : null,
        state: avatar.state,
    }
}
