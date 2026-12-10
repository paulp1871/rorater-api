import { execFileSync } from 'node:child_process'
import { Client } from 'pg'
import { assertSafeTarget, integrationDatabaseUrl } from './integration.config'

// Creates the test database if needed, then applies the real migrations so
// the tests exercise the same schema (including the hand-written CHECK
// constraints) that production runs.
export default async function setup(): Promise<void> {
    assertSafeTarget()

    const target = new URL(integrationDatabaseUrl)
    const databaseName = decodeURIComponent(target.pathname.slice(1))
    const maintenance = new URL(integrationDatabaseUrl)
    maintenance.pathname = '/postgres'

    const client = new Client({ connectionString: maintenance.toString() })
    await client.connect()
    try {
        const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName])
        if (rowCount === 0) {
            await client.query(`CREATE DATABASE "${databaseName.replaceAll('"', '""')}"`)
        }
    } finally {
        await client.end()
    }

    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        stdio: 'inherit',
        env: { ...process.env, DIRECT_URL: integrationDatabaseUrl },
    })
}
