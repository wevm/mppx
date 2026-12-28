/**
 * Suites sharing the funded Tempo accounts. Keep these serial within each shard.
 * Values are summed test durations (ms), refreshed weekly by the Rebalance Test
 * Shards workflow from successful main CI reports. Membership is maintained
 * manually because it determines which suites need shared chain fixtures.
 */
export const tempoSuites: Record<string, number> = {
  'src/cli/cli.test.ts': 6373,
  'src/client/Mppx.test.ts': 809,
  'src/client/internal/Fetch.test.ts': 1624,
  'src/extensions/identity/tempo/TempoId.localnet.test.ts': 328,
  'src/mcp/client/McpClient.integration.test.ts': 5490,
  'src/mcp/client/McpClient.test.ts': 343,
  'src/middlewares/elysia.test.ts': 1276,
  'src/middlewares/express.test.ts': 1622,
  'src/middlewares/hono.test.ts': 1342,
  'src/middlewares/nextjs.test.ts': 1206,
  'src/proxy/Proxy.test.ts': 3229,
  'src/proxy/services/anthropic.test.ts': 220,
  'src/proxy/services/openai.test.ts': 41,
  'src/proxy/services/stripe.test.ts': 231,
  'src/server/Methods.test.ts': 39,
  'src/server/Mppx.test.ts': 2226,
  'src/tempo/AccessKeyAuthorization.test.ts': 605,
  'src/tempo/internal/fee-token.test.ts': 2578,
  'src/tempo/legacy/AccessKeyAuthorization.test.ts': 1042,
  'src/tempo/legacy/session/Chain.test.ts': 9402,
  'src/tempo/server/Charge.test.ts': 48137,
  'src/tempo/session/precompile/Chain.integration.test.ts': 4923,
  'src/tempo/session/server/Session.integration.test.ts': 8410,
  'src/x402/Exact.e2e.test.ts': 148,
}
