import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['{installer,kernel,supervisor,hands-daemon,site-link,packages/*}/test/**/*.test.ts'],
    setupFiles: ['./test-setup.ts'],
    // Many test files boot real kernels, PowerShell and git at once; with one worker per CPU the
    // timing-sensitive tests (clock liveness, Discord heartbeats) starve and flake.
    maxWorkers: '50%',
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
