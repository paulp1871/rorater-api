import { PrismaClient } from '../generated/prisma'
import { PrismaNeon } from '@prisma/adapter-neon'
import { PrismaPg } from '@prisma/adapter-pg'
import { env } from '../config/env'

// The Neon serverless driver tunnels Postgres over WebSockets to Neon's proxy,
// so it cannot reach a plain Postgres server. Self-hosted databases use the
// node-postgres adapter instead (see DATABASE_ADAPTER in env.schema).
const adapter = env.DATABASE_ADAPTER === 'pg'
    ? new PrismaPg({ connectionString: env.DATABASE_URL })
    : new PrismaNeon({ connectionString: env.DATABASE_URL })

export const prisma = new PrismaClient({ adapter })

export const connectPrisma = (): Promise<void> => prisma.$connect()
