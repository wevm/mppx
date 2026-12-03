/**
 * Suites sharing the funded Tempo accounts. Keep these serial within each shard.
 * Values are summed test durations (ms), refreshed weekly by the Rebalance Test
 * Shards workflow from successful main CI reports. Membership is maintained
 * manually because it determines which suites need shared chain fixtures.
 */
export const tempoSuites: Record<string, number> = {
  'src/cli/cli.test.ts': 5654,
  'src/client/Mppx.test.ts': 583,
  'src/client/internal/Fetch.test.ts': 1337,
  'src/extensions/identity/tempo/TempoId.localnet.test.ts': 137,
  'src/mcp/client/McpClient.integration.test.ts': 5053,
  'src/mcp/client/McpClient.test.ts': 459,
  'src/middlewares/elysia.test.ts': 1161,
  'src/middlewares/express.test.ts': 1609,
  'src/middlewares/hono.test.ts': 1210,
  'src/middlewares/nextjs.test.ts': 994,
  'src/proxy/Proxy.test.ts': 3003,
  'src/proxy/services/anthropic.test.ts': 171,
  'src/proxy/services/openai.test.ts': 47,
  'src/proxy/services/stripe.test.ts': 169,
  'src/server/Methods.test.ts': 29,
  'src/server/Mppx.test.ts': 2005,
  'src/tempo/AccessKeyAuthorization.test.ts': 190,
  'src/tempo/internal/fee-token.test.ts': 2170,
  'src/tempo/legacy/AccessKeyAuthorization.test.ts': 1200,
  'src/tempo/legacy/client/ChannelOps.test.ts': 458,
  'src/tempo/legacy/client/Session.test.ts': 479,
  'src/tempo/legacy/session/Chain.test.ts': 9402,
  'src/tempo/server/Charge.test.ts': 38149,
  'src/tempo/session/precompile/Chain.integration.test.ts': 4757,
  'src/tempo/session/server/Session.integration.test.ts': 8263,
  'src/x402/Exact.e2e.test.ts': 148,
}
