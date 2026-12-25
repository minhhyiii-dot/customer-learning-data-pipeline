# Customer & Learning Progress Data Pipeline

[![Validate pipeline](https://github.com/minhhyiii-dot/customer-learning-data-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/minhhyiii-dot/customer-learning-data-pipeline/actions/workflows/ci.yml)

A production-derived **batch ETL pipeline** that consolidates customer records and an eight-week learning journey from two Google Sheets sources into PostgreSQL. Google Apps Script issues stable customer codes at the source; n8n orchestrates reads, validation, transactional writes and human review.

This public release reconstructs the historical **PHO_CAP + VH1** pipeline through database migration **009**. It contains synthetic examples, inactive workflow exports and no production credentials or customer records. Later dashboard/auth additions and the retirement of the VH1 source are outside this release.

**[Try the interactive demo](https://minhhyiii-dot.github.io/customer-learning-data-pipeline/)** · **[Demo user guide](docs/demo-guide.md)**

Choose valid input, a formula error, a duplicate code or an incomplete learning roster. The browser runs the real adapter on synthetic data and explains its decisions. It requires no login or installation. Native PostgreSQL writes and retry behavior have a separate reproducible demo below and in CI.

## Start in five minutes

Requirements: Node.js 22+ and npm. Docker is only needed for the PostgreSQL demo.

```sh
npm ci
npm test
npm run demo
```

The offline demo normalizes two synthetic sources, produces two customer identities, eight weekly rows and three assessments, and demonstrates a formula error blocking a batch. Tests exercise the adapter, workflow logic, identity decisions and Apps Script recovery against fake IO.

To serve the interactive demo locally, run `npm run demo:web` and open `http://127.0.0.1:4173/`. See the [guide](docs/demo-guide.md) for expected results and controls.

For a real PostgreSQL 18 integration:

```sh
docker compose up -d --wait
npm run db:migrate
npm run test:integration
npm run demo:database
npm run db:verify
```

Use a fresh demo database for the integration suite, before loading the persistent demo. The Compose service is bound to `127.0.0.1:55432`; its public disposable credentials are `portfolio` / `portfolio`, database `portfolio`. The runner rejects remote hosts, another database name, another role, and PostgreSQL versions below 18. `DATABASE_URL` may override the loopback port; `.env.example` documents its format. Export the variable in your shell if changing it; the Node scripts do not auto-load `.env`.

The database demo runs the actual SQL capture/apply routines. It checks two customers, three enrollments, eight weeks and three assessments, retries the same request, then submits a fresh identical snapshot and asserts zero business changes.

## Business problem

An operations team maintained recruitment cohorts and learning progress in separate spreadsheets. Row positions, repeated participation, formulas, inconsistent contact formatting and incomplete identifiers made a direct copy unreliable. The pipeline establishes a shared customer identity, validates source coverage, preserves raw evidence, and writes related business changes together.

```mermaid
flowchart LR
  A[Google Sheets: recruitment cohorts] --> C[Sheets / Drive API reads]
  B[Google Sheets: eight-week journey] --> C
  S[Apps Script: stable codes and cohort transfer] --> A
  C --> D[n8n orchestration]
  D --> E[JavaScript normalization and validation]
  E --> F[SQL register / capture / atomic apply]
  F --> G[(PostgreSQL: nine tables)]
  E --> H[Review proposals and notifications]
  H --> I[Validated human decisions]
  I --> D
```

## Engineering work demonstrated

- **Source consistency:** metadata-based read plans, coverage checks, formula/error handling, and before/after Drive versions with a bounded reread.
- **Identity and modeling:** stable business codes, database UUIDs, shared profiles across programs, scoped duplicate handling and explicit review of conflicting evidence.
- **Transactional processing:** paired source receipts, immutable captures, idempotent request retries, no-op detection, leases and stale-worker guards.
- **Data quality:** blocking versus warning policies, incomplete-slot isolation, contact/identity quarantine and rejection of silent destructive clears.
- **Operations:** raw snapshot evidence, separate business receipts, recovery paths, notification deduplication and callback validation.
- **Source tooling:** batched customer-code allocation, durable reservations, document locking, disjoint row selection and recovery after partial writes or Undo.

See [technical decisions](docs/engineering-decisions.md) for rationale and trade-offs, and [operations](docs/operations.md) for failure/recovery behavior.

## Repository map

| Path | Contents |
| --- | --- |
| `src/sync/` | Adapter, identity logic, workflow runtime helpers and generator recovered from the historical release |
| `database/migrations/` | Nine ordered SQL migrations, including relational model and sync routines |
| `n8n/workflows/` | Five sanitized historical exports: main, preview, review, notification and unexpected-error handler |
| `apps-script/` | Historical source, dialog, manifest, configurable build and a fresh-workbook demo initializer |
| `demo/` | Browser demo, synthetic GridData fixtures, offline/database walkthrough and Sheets template exporter |
| `tests/` | Unit, fake-runtime Apps Script/workflow and native PostgreSQL integration tests |
| `docs/` | Architecture, ERD, contracts, decisions, operations, release provenance and verification |

## Connect the optional cloud demo

The local demo needs no Google, n8n, Neon or email account. To exercise the complete hosted path, use separate demo resources and follow [cloud setup](docs/cloud-setup.md). Workflow JSON does not include OAuth grants, a running n8n instance, Data Table contents or a database backup.

```sh
npm run build:workflows
npm run build:apps-script -- YOUR_DEMO_SPREADSHEET_ID
node demo/export-sheets.mjs
```

Generated files are ignored by Git. Captured exports remain the historical reference; generator output is a configurable deployment template and may differ in layout/metadata. All published schedules, apply flags and email flags are disabled.

## Scope and limits

- This is scheduled/manual snapshot ETL, not CDC or streaming. Source version checks do not form a distributed atomic snapshot across two files.
- `enrollments` is one customer × program with the selected current cohort, not an event history of every cohort attended.
- Weekly results are current values. NULL means unknown/ungraded; the model does not implement a complete learning-event history.
- The 1,000-slot VH1 buffer is a read contract, not a claim of 1,000 production learners or a throughput benchmark.
- Automated local tests simulate n8n/Apps Script IO; native PostgreSQL is exercised separately. The portfolio copy has not been redeployed to Google/n8n production.
- Business success is determined from the SQL receipt, not only the n8n execution color. A handled validation failure can finish an engine execution normally.
- Synthetic examples and demo-only bootstrap changes are distinguished from historical implementation in the [release manifest](docs/release-manifest.json).

For an interview walkthrough, start with the [demo guide](docs/demo-guide.md), [demo/walkthrough.md](demo/walkthrough.md), the [data model](docs/data-model.md), and the [verification record](docs/verification.md).
