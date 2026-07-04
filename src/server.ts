import { env } from './config/env'
import { connectRedis } from './config/redis'
import { connectPrisma } from './db/prisma'
import { app } from './app'

const PORT = env.PORT

const main = async (): Promise<void> => {
    await Promise.all([connectRedis(), connectPrisma()])

    app.listen(PORT, (): void => {
        console.log(`Server is running on http://localhost:${PORT}`)
    })
}

main().catch((error): void => {
    console.error('Failed to start server', error)
    process.exit(1)
})
