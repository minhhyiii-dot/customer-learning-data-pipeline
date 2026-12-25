# Demo guide

Start with the [interactive browser demo](https://minhhyiii-dot.github.io/customer-learning-data-pipeline/). It needs no account, installation or access to the original team systems. Every person, contact and source identifier is synthetic.

## 1. Browser demo: a two-minute walkthrough

1. Select **Valid import**, then **Run adapter**. Three source records represent **two customer identities**: `DEMO001` appears in both recruitment and learning; `DEMO002` appears in recruitment only.
2. Inspect **Learning progress**: eight weekly rows, with one passed result, one needing support and six ungraded values. Unknown results remain unknown. Three stage assessments are also emitted; open **Inspect normalized JSON** to see their records.
3. Select **Formula error**, then run again. The batch is blocked. The issue identifies `K21`, row 6, column B; a broken formula is not treated as an empty cell that permits clearing existing data.
4. Select **Duplicate code** and run. Two occurrences of `DEMO001` within K21 block the batch. This differs from the valid case of one customer participating in two programs.
5. Select **Missing VH1 code** and run. The incomplete learning slot and its stage data are skipped with a warning. The two valid recruitment profiles remain eligible for SQL validation. No weekly rows are emitted for that incomplete slot.
6. **Run again** compares the normalized output for identical input. **Reset** returns to the valid fixture and clears the output.

| Scenario | Expected status | Candidate identities | Weekly rows | Assessments |
| --- | --- | ---: | ---: | ---: |
| Valid import | Validation passed | 2 | 8 | 3 |
| Formula error | Batch blocked | 2 | 8 | 3 |
| Duplicate code | Batch blocked | 2 | 8 | 3 |
| Missing VH1 code | Eligible rows retained, warning | 2 | 0 | 0 |

Counts are **normalized candidates**, not committed records. A blocked batch may still contain candidates for inspection. Business apply is prohibited while blocking issues exist.

The page executes the repository's [actual adapter](../src/sync/adapter.mjs) against [synthetic GridData fixtures](../demo/fixtures/sheets.mjs). The same scenarios are unit-tested. Browser replay demonstrates deterministic normalization; database retry/no-op behavior is exercised separately below. The page does not execute n8n, make Google API calls, send messages or write to a database.

To run the same page locally, install Node.js 22+ and Git, then:

```sh
git clone https://github.com/minhhyiii-dot/customer-learning-data-pipeline.git
cd customer-learning-data-pipeline
npm ci
npm run demo:web
```

Open `http://127.0.0.1:4173/` yourself. The server binds only to loopback and does not open a browser automatically. Stop it with Ctrl+C. If that port is in use, set `DEMO_PORT` in your shell to another available port. `npm run build:demo` produces a standalone static site in `outputs/site/` for any static host.

## 2. Native PostgreSQL demo

This path verifies **actual SQL capture, transactional apply, retry and no-change detection**. Use a disposable demo database; it is unrelated to the original team's database.

Requirements: Node.js 22+, Docker with Compose, and the cloned repository. From its root, after `npm ci`:

```sh
docker compose up -d --wait
npm run db:migrate
npm run test:integration
npm run demo:database
npm run db:verify
```

Run the integration suite against a fresh demo database **before** the persistent database demo. The default connection uses `127.0.0.1:55432`, role `portfolio`, password `portfolio` and database `portfolio`. These are public disposable demo credentials. The scripts reject remote hosts, other database/role names and PostgreSQL versions below 18. No private connection string is needed. See [.env.example](../.env.example) if a loopback port override is necessary; export `DATABASE_URL` in the shell because Node does not automatically load `.env`.

Read the printed receipts and assertions:

- Initial apply: **2 customers, 3 enrollments, 8 weekly rows, 3 assessments**.
- Retry the same request: the same durable receipt is returned.
- Submit a fresh identical snapshot: status is `no_change`, with **zero business changes**.
- Final schema verification: migration 009 remains applied.

Batch UUIDs and timestamps vary. Inspect business counts, receipt identity and outcome instead of expecting a fixed UUID. The native integration suite checks additional failures, including rejected direct writes and stale state. Intentionally rejected SQL can print expected error messages while assertions pass.

Stop the demo database without deleting its data:

```sh
docker compose stop
```

For a fresh rerun, the [operations guide](operations.md) explains how to reset the disposable volume. Do not point these demo commands at a team database.

If Docker is unavailable, use the [passing CI runs](https://github.com/minhhyiii-dot/customer-learning-data-pipeline/actions/workflows/ci.yml) and [verification record](verification.md). In a run, open the **postgres** job and inspect the integration and database-demo steps. The browser and CLI-only adapter demo (`npm run demo`) work without Docker.

## 3. What to discuss in an interview

Start with the shared customer identity in the valid case, explain a blocked formula error, then show the SQL retry/no-op receipt in CI or locally. Open the [architecture](architecture.md), [data model](data-model.md) and [engineering decisions](engineering-decisions.md) to explain how the workflow handles those cases.

For the complete Google Sheets → n8n → PostgreSQL path, follow [cloud setup](cloud-setup.md) with separate demo resources. The public workflow exports are inactive templates; they do not include OAuth grants or a running n8n service. The [interview walkthrough](../demo/walkthrough.md) provides deeper discussion prompts.
