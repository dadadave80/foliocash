# Getting help with FolioCash

FolioCash uses Solana devnet. Test tokens have no cash value. You can try the [public planner](https://foliocash.up.railway.app/planner) without connecting a wallet.

## Common questions

| What you see | What to check |
| --- | --- |
| Sign-in or approval is unavailable on the hosted site | The [public preview](https://foliocash.up.railway.app) supports local drafts and a recorded receipt. Sign-in, starter packs and automatic sales are paused there. The [wallet walkthrough](../README.md#try-the-wallet-demo) describes a separately configured setup. |
| The planner asks you to refresh prices | Check the provider time under **How benchmarks are calculated**. A stale reference pauses planning. Refresh the review and check the terms before approving. See [how prices are used](data-semantics.md). |
| A quote differs from a holding's benchmark value | The benchmark tracks a production token. A devnet quote uses pool reserves and fees. The [sale receipt](../README.md#inspect-a-completed-run) shows the actual credit. |
| Funding or a sale appears pending | Reopen **Mandates** with the same wallet and check the existing request and its transaction history. A timeout leaves the outcome uncertain. Resolve the original transaction before signing another request. |
| You want unsold tokens back | Only the owner can cancel an active mandate. After cancellation, completion or expiry, use **Owner recovery**. If the service is offline, see [independent recovery](../examples/cli/README.md#cancel-and-recover-independently). |

## Contact the project

Search [open and closed issues](https://github.com/dadadave80/foliocash/issues?q=is%3Aissue) first. For a public question, [open an issue](https://github.com/dadadave80/foliocash/issues/new) with the step you reached, what you expected and what happened.

- [Report a bug](https://github.com/dadadave80/foliocash/issues/new?template=bug_report.md) or [copy the bug template](ISSUE_TEMPLATE/bug_report.md).
- [Request a feature](https://github.com/dadadave80/foliocash/issues/new?template=feature_request.md) or [copy the feature template](ISSUE_TEMPLATE/feature_request.md).
- [Report a security problem privately](SECURITY.md) or [report misconduct](CODE_OF_CONDUCT.md#reporting-and-moderation).

Remove email addresses, wallet identifiers, private URLs, credentials and signed transaction bytes from public screenshots and logs. Nobody needs your seed phrase, a transfer or a wallet signature to answer a support question.
