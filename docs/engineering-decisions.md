# Engineering decisions and trade-offs

These notes distinguish historical design from portfolio packaging. They document rationale rather than claiming every original decision was optimal.

## 1. Snapshot batch ETL with n8n orchestration — historical

The inputs are human-edited spreadsheets and the useful update cadence is scheduled/manual. n8n provides API scheduling, branching and notifications while JavaScript/SQL keep business logic testable. Direct row-trigger writes would be difficult to reconcile across formulas and two files. The trade-off is freshness tied to the last successful batch and no cross-file atomic read.

## 2. Stable customer code plus database UUID — historical

The code is a business key shared between spreadsheets; the UUID is the relational key. Apps Script issues durable codes rather than deriving them from current row numbers. Names/phone/email are evidence for review, not automatic identity. This adds reconciliation work but avoids silently merging unrelated people.

## 3. Current-state customer × program model — historical

A profile can participate in multiple programs. Weekly values belong to a VH1 enrollment. The selected PHO_CAP cohort is updated on the existing enrollment. This keeps the operational model small, but does not support full attendance history or event-level learning analytics. A future event-history design should be a separate migration with explicit grain.

## 4. Capture evidence before atomic apply — historical

Raw capture, mapping and receipt are retained and fenced against mutation. SQL routines validate and write business changes in a transaction. A request key can be retried without a second logical import. Fresh identical evidence returns no_change without timestamp churn. Independent writes per source were rejected because partial profile/progress updates complicate recovery.

## 5. Explicit ambiguity and bounded partial isolation — historical

Incomplete identifiers, contact collisions and name differences have distinct policies. Some cases block the whole batch; others preserve/quarantine the affected customer or VH1 slot while valid rows proceed. Decisions are tied to observed evidence and checked for staleness. This is more code than unconditional UPSERT, but makes the identity policy reviewable.

## 6. Receipt-based recovery and notification deduplication — historical

An HTTP timeout does not prove a transaction rolled back. Reconcile the durable receipt before retrying. Email delivery is also not exactly-once; helper claims and stable notification identities limit duplicates. A handled source error may finish an n8n execution successfully, so operational monitoring must inspect the business receipt.

## 7. Apps Script reservation journal and document lock — historical

Reserve a code before writing a row, retain the high-water mark, then verify/finalize. Retry can identify an already written result. The lock serializes script writers but does not lock manual edits, so source fingerprints are reread before writes. Disjoint selected ranges are written in runs rather than overwriting intervening rows.

## 8. SQL is the authority; restricted routine role — historical

The n8n sync role has routine execution instead of direct business-table update access. Functions fix their search_path and validate source registry/captures. The demo tests SET ROLE, allowed routine calls and denied direct writes. This is a database privilege boundary, not a complete application authentication design.

## 9. Frozen historical release with explicit provenance — portfolio

The current operating system evolved beyond this project version. Packaging freezes the paired-source pipeline at migration 009. Helper source was recovered from captured Code nodes, not inferred from the latest PC-only implementation. The manifest records source/published hashes, workflow dates and demo adaptations. Later dashboard metrics and auth tables are excluded from this release.

## 10. Local PostgreSQL demo plus optional cloud deployment — portfolio

The reviewer's shortest path runs synthetic fixtures and native SQL locally. Full Google/n8n/email OAuth setup is optional and documented separately. An isolated loopback database avoids giving a reviewer access to team systems. Current cloud account state and a historical workflow export cannot be assumed identical.

## 11. Synthetic fixtures, inactive exports and configuration placeholders — portfolio

The repository contains no copied customer roster or execution history. Workflow export identifiers, aliases, recipients and endpoints are replaced; schedules and apply/email flags are disabled. The public-content scan is a useful check, not a proof that every possible secret format is recognized. A private one-time comparison against known source identifiers is performed before publication.

## 12. Separate legacy logic from demo convenience — portfolio

The configurable Apps Script build, blank-workbook initializer, fixture exporter, local connection runner, CI and documentation support reproduction. They are not presented as historical production features. Customer/progress demo rows are written through the adapter and capture/apply routines rather than bypassing them with a prefilled database dump.

## 13. Static interactive adapter demo — portfolio

A reviewer can try four synthetic cases without accounts or local setup. The page imports the real browser-compatible adapter, so the visible outcome comes from executing the same validation code as the CLI fixtures. Only an allowlist of static assets, adapter modules and synthetic fixture modules is published. No credentials, server API, analytics or external runtime dependencies are required.

Browser replay checks deterministic output, not persistence or SQL idempotence. Actual capture/apply/retry behavior remains in the native PostgreSQL demo and CI. This reduces deployment and access friction while keeping the demonstrated boundary clear. It does not claim a fresh hosted deployment of Google Sheets or n8n. Headless browser checks cover all four cases, desktop/mobile layout and absence of external service requests.
