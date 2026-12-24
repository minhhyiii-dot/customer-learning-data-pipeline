# Optional Google / n8n / PostgreSQL setup

This path requires your own demo resources. The automated tests do not sign into Google, send email, or execute workflows on a hosted n8n instance.

## Sheets and Apps Script

1. Create a completely blank recruitment demo spreadsheet. Run `npm run build:apps-script -- YOUR_DEMO_SPREADSHEET_ID`.
2. In its bound Apps Script project, install `apps-script/generated/CustomerIds.gs` and the generated manifest. The manifest has only current-spreadsheet and dialog scopes.
3. Manually run `LH_setupDemo`. This portfolio helper checks the configured workbook ID and refuses a workbook containing data. It creates historical K21/K22 layouts and the hidden journal/ledger/template tabs.
4. Reload the Sheet, authorize the script and use its customer-code/registration menu on synthetic rows. Each workbook owns its counters, reservations and journal.
5. For full source templates, run `node demo/export-sheets.mjs`. It writes two Sheets API batchUpdate request bodies under `outputs/sheets/` without sending requests. Apply each to a separate fresh spreadsheet using your authenticated tooling. Values derived from fixture formulas are exported as literals, so the template has no external lookup dependencies.

The fixture-exported recruitment workbook and the Apps Script blank-workbook initializer are alternative demo starting points. The initializer refuses an already populated fixture workbook. Match the documented historical layouts; the later expanded K31+ layout is not part of this release.

## Business database

The provided runner is intentionally loopback-only. For an independent hosted PostgreSQL/Neon demo, apply the reviewed SQL migrations 001–009 through your own migration tooling on an empty database. Register the two demo sources with matching IDs/layouts, seed synthetic employees and grant the restricted sync role to a separately configured login. Do not point the portfolio runner at a team database.

## n8n

1. Import the five files in `n8n/workflows/` into a separate demo instance. They are historical reference exports with schedules disabled and apply/email flags off.
2. Create Google Sheets/Drive read credentials, restricted PostgreSQL routine credentials, optional Gmail credentials and an n8n execution-lookup credential. Replace placeholder credential references.
3. Create the review/notification Data Table and map its ID in configuration. Rebind helper/error/notification workflow IDs after import; IDs are instance-specific.
4. Set the demo Sheet IDs, source registry, employee aliases and a demo notification recipient consistently. Use `src/sync/build-workflows.mjs` with a local config file as a starting point, or update the captured config nodes. `npm run build:workflows` writes configurable templates under ignored `n8n/generated/`.
5. Start with preview/manual reads, verify both envelopes, coverage and issues, then explicitly configure readiness/apply on the demo instance if desired. Enable schedule/mail only after testing your demo wiring.

The generator emits main/review/notification/error templates. The separate captured preview is retained as a historical artifact with its own update date. Canvas metadata and optional settings may differ between generator output and captured exports; see the release manifest.

Reference: [n8n import/export](https://docs.n8n.io/build/manage-workflows/export-and-import.md), [Apps Script clasp](https://developers.google.com/apps-script/guides/clasp). Export JSON alone does not include OAuth grants, n8n Data Table records, encryption keys or waiting-execution state.
