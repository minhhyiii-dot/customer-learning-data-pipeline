# Architecture and component boundaries

The write boundary is PostgreSQL. n8n coordinates IO and supplies captured evidence; the database validates the capture and applies business rows within a transaction. Apps Script manages source identity independently and does not call the database.

1. A schedule/manual request allocates a UUID batch key and registers both source receipts.
2. Each source reader discovers eligible tabs, builds bounded ranges and reads metadata/GridData and Drive versions. An unstable source is reread once; continued instability blocks apply.
3. The adapter preserves raw metadata and cells while emitting normalized profiles, weekly results, assessments, enrollment fields and issues.
4. The batch joins both source envelopes and registered database context. Identity conflicts may require a recorded human decision rather than automatic matching.
5. `lean_capture_sync_batch` freezes evidence. `lean_apply_sync_batch` rechecks relevant rules against that evidence and commits both sources together.
6. Reporting and review helpers use terminal receipts/proposals. An uncertain response is reconciled from the database rather than blindly replaying business writes.

## State owned by each component

| Component | State |
| --- | --- |
| Sheets | Human-maintained source cells and layouts |
| Apps Script | Document Properties counters and `_LH_CODES`/`_LH_LOG` reservations/journal; workbook templates/backups |
| n8n | Workflow definitions, OAuth credentials, execution state, review/notification Data Table |
| Business PostgreSQL | Customer/program/progress rows, source registry, captured raw evidence and sync receipts |
| Git | Source, migrations, tests, templates and release documentation |

The business database and n8n's internal storage are distinct. Importing workflow JSON does not restore n8n credentials, waiting executions, Data Tables or its encryption key. Rebuilding a business schema does not reproduce historical customer records.

## Portfolio adaptation

The standalone database runner uses only a disposable loopback PostgreSQL 18 database. Production host/project guards were replaced with local-demo guards. SQL migrations are preserved apart from newline normalization. Helper modules were extracted from the captured v009 Code node and have their module exports restored. The public manifest records provenance and hashes.
