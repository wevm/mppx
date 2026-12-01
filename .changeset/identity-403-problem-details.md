---
'mppx': patch
---

Changed a 403 identity rejection to answer with an \`application/problem+json\` Problem Details body (\`https://paymentauth.org/problems/access-denied\`) that says access was denied and no payment was settled. Other identity rejections still answer with the reason as plain text.
