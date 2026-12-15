# FolioCash security policy

**[Report a vulnerability privately on GitHub](https://github.com/dadadave80/foliocash/security/advisories/new).** You can also open the repository's [security advisories](https://github.com/dadadave80/foliocash/security/advisories) and choose **Report a vulnerability**. Keep the details out of public issues, pull requests and comments while the report is under review.

## What to report

Include findings about the current `main` branch, the hosted preview or the [Solana devnet deployment](../config/devnet.json). Identify the exact commit or program address you examined. Deployed code can differ from the latest checkout.

Examples include a sale outside the owner's signed terms, a change to the recipient, an unauthorized withdrawal, a receipt that counts unrelated funds, duplicate execution after a restart, or exposure of private account data or credentials.

For a display problem or setup question with no security impact, use [support](SUPPORT.md). If you are unsure whether a report is sensitive, use the private channel.

## What helps us investigate

- Name the affected component and environment. Distinguish the preview, a local test, an isolated validator and devnet.
- Describe what you expected, what you observed and who could be affected.
- Include a minimal local reproduction with synthetic inputs if one is available. A redacted error message or failing test is useful.
- For a transaction you already observed, include the network and an approximate UTC time. Share a public transaction reference only if you are comfortable linking it to your report.

Keep seed phrases, private keys, API keys, session data, credential-bearing URLs, private logs, database files and signed transaction bytes out of the report. If a credential was exposed, revoke or rotate it with its provider and describe the exposure without repeating the value.

## Safe testing and disclosure

Use disposable local fixtures and accounts you control. Do not test against other people's wallets, move their assets, consume shared provider credits or disrupt the hosted service. You do not need to submit a live transaction to file a report.

Use the private advisory thread for follow-up and coordinate public disclosure there. The [verification report](verification.md) describes the accounting properties checked in Lean and the parts of the system outside that proof.
