---
'mppx': patch
---

Added `maxPayments` and `maxResends` to `McpClient.wrap` and its `callTool` options, limiting how many new Credentials one tool call may create and how often it may send one again. A call over a limit ends with a `PaymentLimitExceededError` whose `reason` is `count`.
