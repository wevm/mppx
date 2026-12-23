import path from 'node:path'

import { defineConfig } from 'vp'
import { playwright } from 'vp/test/browser-playwright'

import Sequencer from './test/runtime/Sequencer.js'
import { tempoSuites } from './test/runtime/tempo-suites.js'

// Shared aliases used by both projects
const alias = {
  'next/server': path.resolve(import.meta.dirname, 'node_modules/next/server.js'),
  'mppx/extensions/identity/attestation': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/attestation',
  ),
  'mppx/extensions/identity/email-otp': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/email-otp',
  ),
  'mppx/extensions/identity/http-signature': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/http-signature',
  ),
  'mppx/extensions/identity/erc8004': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/erc8004',
  ),
  'mppx/extensions/identity/link': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/link',
  ),
  'mppx/extensions/identity/persona': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/persona',
  ),
  'mppx/extensions/identity/poppy': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/poppy',
  ),
  'mppx/extensions/identity/tempo': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/tempo',
  ),
  'mppx/extensions/identity/tap': path.resolve(import.meta.dirname, 'src/extensions/identity/tap'),
  'mppx/extensions/identity/web-bot-auth': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/web-bot-auth',
  ),
  'mppx/extensions/identity/world': path.resolve(
    import.meta.dirname,
    'src/extensions/identity/world',
  ),
  'mppx/extensions/identity': path.resolve(import.meta.dirname, 'src/extensions/identity'),
  'mppx/identity': path.resolve(import.meta.dirname, 'src/identity'),
  'mppx/client/core': path.resolve(import.meta.dirname, 'src/client/core.ts'),
  'mppx/client': path.resolve(import.meta.dirname, 'src/client'),
  'mppx/cloudflare': path.resolve(import.meta.dirname, 'src/cloudflare'),
  'mppx/discovery': path.resolve(import.meta.dirname, 'src/discovery'),
  'mppx/mcp/client': path.resolve(import.meta.dirname, 'src/mcp/client'),
  'mppx/mcp/server': path.resolve(import.meta.dirname, 'src/mcp/server'),
  'mppx/mcp-sdk/client': path.resolve(import.meta.dirname, 'src/mcp/client'),
  'mppx/mcp-sdk/server': path.resolve(import.meta.dirname, 'src/mcp/server'),
  'mppx/proxy': path.resolve(import.meta.dirname, 'src/proxy'),
  'mppx/server/core': path.resolve(import.meta.dirname, 'src/server/core.ts'),
  'mppx/server': path.resolve(import.meta.dirname, 'src/server'),
  'mppx/tempo/client': path.resolve(import.meta.dirname, 'src/tempo/client'),
  'mppx/tempo/server': path.resolve(import.meta.dirname, 'src/tempo/server'),
  'mppx/tempo': path.resolve(import.meta.dirname, 'src/tempo'),
  'mppx/hono': path.resolve(import.meta.dirname, 'src/middlewares/hono'),
  'mppx/express': path.resolve(import.meta.dirname, 'src/middlewares/express'),
  'mppx/nextjs': path.resolve(import.meta.dirname, 'src/middlewares/nextjs'),
  'mppx/elysia': path.resolve(import.meta.dirname, 'src/middlewares/elysia'),
  'mppx/stripe': path.resolve(import.meta.dirname, 'src/stripe'),
  'mppx/stripe/client': path.resolve(import.meta.dirname, 'src/stripe/client'),
  'mppx/stripe/server/spt': path.resolve(import.meta.dirname, 'src/stripe/server/spt.ts'),
  'mppx/stripe/server': path.resolve(import.meta.dirname, 'src/stripe/server'),
  'mppx/validation': path.resolve(import.meta.dirname, 'src/validation'),
  'mppx/x402/express': path.resolve(import.meta.dirname, 'src/x402/middlewares/express'),
  'mppx/x402/hono': path.resolve(import.meta.dirname, 'src/x402/middlewares/hono'),
  'mppx/x402/tempo': path.resolve(import.meta.dirname, 'src/x402/tempo'),
  'mppx/x402/mcp': path.resolve(import.meta.dirname, 'src/x402/mcp.ts'),
  'mppx/x402/next': path.resolve(import.meta.dirname, 'src/x402/middlewares/next'),
  'mppx/x402': path.resolve(import.meta.dirname, 'src/x402'),
  mppx: path.resolve(import.meta.dirname, 'src'),
  '~test': path.resolve(import.meta.dirname, 'test'),
}

const tempoTestFiles = Object.keys(tempoSuites)

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**'],
      exclude: ['test/**', 'src/cli/**', 'src/bin.ts', '**/*.test-d.ts'],
      thresholds: {
        statements: 70,
        branches: 70,
        functions: 70,
      },
    },
    sequence: { sequencer: Sequencer },
    projects: [
      {
        test: {
          name: 'node',
          alias,
          globalSetup: ['./test/setup.html.ts'],
          include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
          exclude: [
            ...tempoTestFiles,
            'test/html/**',
            '**/node_modules/**',
            'src/**/*.browser.test.ts',
            'src/cli/**/*.test.ts',
            'src/x402/Exact.localnet.test.ts',
            'src/x402/CoinbaseClient.integration.test.ts',
            'src/tempo/Charge.zones.integration.test.ts',
          ],
          typecheck: {
            include: ['src/**/*.test-d.ts'],
          },
          server: {
            deps: { inline: ['@x402/next'] },
          },
          fileParallelism: true,
          maxWorkers: 4,
          globals: true,
          retry: 3,
          testTimeout: 10_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'tempo',
          alias,
          include: tempoTestFiles,
          globalSetup: ['./test/setup.global.ts'],
          server: { deps: { inline: ['@x402/next'] } },
          fileParallelism: false,
          globals: true,
          retry: 3,
          testTimeout: 10_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'x402-localnet',
          alias,
          include: ['src/x402/Exact.localnet.test.ts'],
          globals: true,
          retry: 0,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'zones',
          alias,
          include: ['src/tempo/Charge.zones.integration.test.ts'],
          globalSetup: ['./test/zones/setup.global.ts'],
          fileParallelism: false,
          globals: true,
          retry: 0,
          testTimeout: 120_000,
          hookTimeout: 240_000,
        },
      },
      {
        test: {
          name: 'x402-coinbase-client',
          alias,
          include: ['src/x402/CoinbaseClient.integration.test.ts'],
          globals: true,
          retry: 0,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'cli',
          alias,
          include: ['src/cli/**/*.test.ts'],
          exclude: tempoTestFiles,
          fileParallelism: true,
          maxWorkers: 4,
          globals: true,
          retry: 3,
          testTimeout: 10_000,
          hookTimeout: 60_000,
        },
      },
      {
        resolve: {
          alias: {
            // constantTimeEqual uses node:crypto which is unavailable in browser.
            // The browser tests don't exercise challenge verification, so a shim is fine.
            './internal/constantTimeEqual.js': path.resolve(
              import.meta.dirname,
              'test/browser/constantTimeEqual.shim.ts',
            ),
          },
        },
        test: {
          name: 'browser',
          alias,
          include: ['src/**/*.browser.test.ts'],
          globals: true,
          retry: 1,
          testTimeout: 10_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
  lint: {
    categories: {
      correctness: 'error',
      suspicious: 'warn',
    },
    plugins: ['typescript', 'oxc'],
    env: {
      builtin: true,
    },
    rules: {
      'typescript/no-non-null-assertion': 'off',
      'typescript/no-explicit-any': 'off',
      'no-shadow-restricted-names': 'off',
      'no-shadow': 'off',
      'no-control-regex': 'off',
      'no-underscore-dangle': 'off',
    },
    settings: {
      polyfills: ['PaymentRequest', 'URLPattern', 'crypto', 'navigator'],
    },
    overrides: [
      {
        files: ['src/**/*.ts'],
        rules: {
          'compat/compat': 'error',
        },
        jsPlugins: ['eslint-plugin-compat'],
      },
    ],
  },
  fmt: {
    singleQuote: true,
    semi: false,
    sortImports: {},
    sortPackageJson: false,
  },
  staged: {
    '*': 'vp fmt --write --no-error-on-unmatched-pattern',
    '*.{js,jsx,ts,tsx,mjs,cjs}': 'vp lint --fix',
    '*.{ts,tsx}': "bash -c 'vp check'",
  },
})
