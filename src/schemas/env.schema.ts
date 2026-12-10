import { z } from 'zod'

export const envSchema = z
    .object({
        CLIENT_ID: z.string(),
        CLIENT_SECRET: z.string(),
        REDIRECT_URI: z.url(),
        FRONTEND_URL: z.url(),
        SCOPES: z.string(),
        NODE_ENV: z.enum(['development', 'production', 'test']),
        PORT: z.coerce.number().int().min(1).max(65535),
        REDIS_URL: z.string().min(1),
        DATABASE_URL: z.string().min(1),
        DIRECT_URL: z.string().min(1),
        // 'neon' speaks Neon's WebSocket protocol and only works against Neon.
        // 'pg' speaks the standard Postgres wire protocol, for self-hosted
        // Postgres (docker compose, CI service containers, local installs).
        DATABASE_ADAPTER: z.enum(['neon', 'pg']).default('neon'),
    })
    .superRefine((env, context) => {
        if (env.NODE_ENV !== 'production') {
            return
        }

        for (const field of ['REDIRECT_URI', 'FRONTEND_URL'] as const) {
            if (new URL(env[field]).protocol !== 'https:') {
                context.addIssue({
                    code: 'custom',
                    path: [field],
                    message: `${field} must use HTTPS in production`,
                })
            }
        }

        // Redis holds plaintext OAuth access/refresh tokens, so the transport
        // must be encrypted in production. node-redis uses the rediss:// scheme
        // to enable TLS.
        let redisProtocol: string | undefined
        try {
            redisProtocol = new URL(env.REDIS_URL).protocol
        } catch {
            context.addIssue({
                code: 'custom',
                path: ['REDIS_URL'],
                message: 'REDIS_URL must be a valid URL',
            })
        }

        if (redisProtocol !== undefined && redisProtocol !== 'rediss:') {
            context.addIssue({
                code: 'custom',
                path: ['REDIS_URL'],
                message: 'REDIS_URL must use TLS (rediss://) in production',
            })
        }
    })
