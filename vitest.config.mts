import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    name: 'unit',
                    include: ['tests/unit/**/*.test.ts'],
                    environment: 'node',
                    setupFiles: ['tests/setup/unit.env.ts'],
                    // Reset call history and queued *Once values between tests
                    // so one test's unused mock can't leak into the next.
                    mockReset: true,
                    restoreMocks: true,
                },
            },
            {
                test: {
                    name: 'integration',
                    include: ['tests/integration/**/*.test.ts'],
                    environment: 'node',
                    setupFiles: ['tests/setup/integration.env.ts'],
                    globalSetup: ['tests/setup/integration.global.ts'],
                    // Each test sets up the Roblox mock responses it needs.
                    mockReset: true,
                    restoreMocks: true,
                    // Every file shares one Postgres database and one Redis
                    // database, so files must not run concurrently.
                    fileParallelism: false,
                    testTimeout: 15_000,
                    hookTimeout: 30_000,
                },
            },
        ],
    },
})
