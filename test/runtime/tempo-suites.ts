/**
 * Suites sharing the funded Tempo accounts. Keep these serial within each shard.
 * Values are summed test durations (ms), refreshed weekly by the Rebalance Test
 * Shards workflow from successful main CI reports. Membership is maintained
 * manually because it determines which suites need shared chain fixtures.
 */
export const tempoSuites: Record<string, number> = {
  'src/cli/cli.test.ts': 5900,
  'src/client/Mppx.test.ts': 708,
  'src/client/internal/Fetch.test.ts': 1426,
  'src/extensions/identity/tempo/TempoId.localnet.test.ts': 314,
  'src/mcp/client/McpClient.integration.test.ts': 5480,
  'src/mcp/client/McpClient.test.ts': 373,
  'src/middlewares/elysia.test.ts': 1279,
  'src/middlewares/express.test.ts': 1747,
  'src/middlewares/hono.test.ts': 1240,
  'src/middlewares/nextjs.test.ts': 1375,
  'src/proxy/Proxy.test.ts': 3126,
  'src/proxy/services/anthropic.test.ts': 305,
  'src/proxy/services/openai.test.ts': 65,
  'src/proxy/services/stripe.test.ts': 239,
  'src/server/Methods.test.ts': 34,
  'src/server/Mppx.test.ts': 2188,
  'src/tempo/AccessKeyAuthorization.test.ts': 222,
  'src/tempo/internal/fee-token.test.ts': 2574,
  'src/tempo/legacy/AccessKeyAuthorization.test.ts': 1190,
  'src/tempo/legacy/client/ChannelOps.test.ts': 478,
  'src/tempo/legacy/client/Session.test.ts': 485,
  'src/tempo/legacy/session/Chain.test.ts': 9404,
  'src/tempo/server/Charge.test.ts': 42870,
  'src/tempo/session/precompile/Chain.integration.test.ts': 4838,
  'src/tempo/session/server/Session.integration.test.ts': 8390,
  'src/x402/Exact.e2e.test.ts': 161,
}
