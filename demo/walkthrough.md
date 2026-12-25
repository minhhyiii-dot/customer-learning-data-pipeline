# Interview walkthrough

For a no-install start, open the [interactive demo](https://minhhyiii-dot.github.io/customer-learning-data-pipeline/) and follow the [demo guide](../docs/demo-guide.md). It executes the real adapter with four synthetic scenarios; actual SQL writes are covered in step 3 below.

## 1. Explain the problem and grain

Open the architecture and ERD. Show that two operational sources share a customer code, while each program gets a separate enrollment. The eight-week results belong to the VH1 enrollment. Explain the current-cohort limitation before presenting any cohort counts.

## 2. Run the offline path

```sh
npm ci
npm test
npm run demo
```

Inspect `demo/input.mjs` and `demo/fixtures/sheets.mjs`. They construct native-shaped Google GridData, including formulas, effective values and technical slots. No source account is contacted. The demo has two fictional people: one in both programs and one in recruitment only. It also injects a formula error and asserts the batch is blocked.

## 3. Run native SQL

```sh
docker compose up -d --wait
npm run db:migrate
npm run test:integration
npm run demo:database
npm run db:verify
```

Expected business state: **2 customers, 3 enrollments, 8 weekly rows, 3 assessment rows**. The same request retry must return the same receipt. A fresh identical snapshot must report `no_change` and zero business changes. Do not compare random batch UUIDs or timestamps as fixed expected output.

Use a fresh demo database for the integration suite. The persistent walkthrough runs after it; intentionally resetting the disposable Compose volume is documented in operations.

## 4. Show one failure and one recovery mechanism

Choose a relevant test: a changed captured mapping is rejected; contact conflicts quarantine only the affected identity; stale callbacks cannot change a new observation; or an Apps Script write failure reuses its reserved code. Explain why a transport error differs from a transaction rollback.

## 5. Show the multi-platform artifacts

Open the captured main workflow JSON and SQL migrations, then the Apps Script reservation/journal source. The local demo validates processing logic and PostgreSQL behavior. Optional hosted wiring requires separate credentials and is not claimed as a fresh production deployment of this portfolio copy.

## Discussion prompts

- Why preserve raw contact values while normalizing comparison keys?
- Why not automatically merge equal phone numbers or names?
- What would change for repeat enrollments/event history?
- How is freshness affected by scheduled snapshot ingestion?
- What does the database enforce that a JavaScript check alone cannot?
- How would you evolve snapshot retention, monitoring and per-user access?
