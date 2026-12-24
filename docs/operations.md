# Operations and recovery

| Situation | Expected handling |
| --- | --- |
| A source changes during a read | Reread once; block if still unstable |
| Header/range/coverage is incomplete | Preserve evidence, prevent business apply |
| A request times out around apply | Query the receipt/context; do not assume rollback |
| Same request is submitted again | Return the terminal receipt without a second import |
| New request has identical business state | no_change; preserve identities and timestamps |
| Conflicting identities or stale review callback | Preserve/quarantine state until valid evidence/decision |
| Incomplete VH1 identifier | Isolate the slot per policy and preserve existing learning results |
| Notification delivery is uncertain | Reconcile claim/receipt state; avoid blind resend |
| Apps Script response is lost | Recover the reserved operation; do not issue another code |
| Manual source edit races a script | Reread fingerprint immediately before write |

Monitor business receipt status, age of the last successful batch, blocking issues and source coverage. Engine success alone is insufficient. Historical captures/receipts contain personal data in a real deployment and require an explicit retention/access policy; this portfolio contains only synthetic inputs.

## Local demo lifecycle

`docker compose stop` stops only this project's service. `docker compose down` removes its container/network while retaining the named volume. `docker compose down --volumes` deletes the disposable demo database; use it only when intentionally resetting this example. These commands do not manage team/cloud services.

Integration tests require an initially empty demo business dataset. They use transactions/rollback and temporary identities. Run them after migration and before loading the persistent walkthrough dataset, as CI does.
