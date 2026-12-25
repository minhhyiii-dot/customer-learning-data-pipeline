# Verification record

The public release is checked in two layers. The Actions badge links to the latest full run; individual tests describe their assertions in source.

## Reconstructed release checks

- **169 local unit/fake-runtime tests passed** across adapter, identity/cohort/contact rules, workflow execution simulations, release integrity and Apps Script allocation/recovery.
- Offline synthetic demo passed: two customer codes, two source envelopes, eight weekly rows, three assessments, no blocking issues in the valid case; a formula error is blocked.
- Workflow generator builds 104-node main, 26-node review, 16-node notification and seven-node error templates.
- Apps Script build and synthetic Sheets template export passed without contacting Google services.
- Published workflow exports are inactive with disabled schedules. Release hashes and common-secret/production-reference checks are automated.

These checks validate the portfolio reconstruction. Earlier production deployments and native Sheet tests motivated the implementation, but their private execution records/customer snapshots are not published as fresh portfolio-run evidence.

## Native PostgreSQL verification

**90/90 native PostgreSQL integration tests passed**, with no skipped cases, on source commit `a17da89b626ec227453379811ba52375aa57ec7a`. Both jobs passed in [the recorded Actions run](https://github.com/minhhyiii-dot/customer-learning-data-pipeline/actions/runs/51620198586).

CI started a clean PostgreSQL 18 service, applied all nine migrations, ran the SQL integration suite, executed the persistent database walkthrough and verified the schema again. It checked relational constraints, batch retries/no-ops, identity decisions, restricted-role writes, stale state and rollback cleanup. Deliberately rejected SQL cases can emit expected PostgreSQL ERROR messages while their assertions pass.

The walkthrough produced **2 customers, 3 enrollments, 8 weekly rows and 3 assessments**. Initial apply returned succeeded; same-request retry returned the same receipt; a fresh identical snapshot returned no_change with zero business changes. The final schema verification remained on migration 009.

Use the linked Actions run or current badge to confirm integration status for the commit being reviewed. These 90 native tests are separate from the 169 unit/fake-runtime tests. Native execution was verified on the CI runner; the local integration command uses the disposable Compose database.

## Interactive demo checks

The v1.1 portfolio adds four scenario tests, bringing `npm test` to **173 passing unit/fake-runtime tests**. They assert shared cross-program identity, blocking formula/duplicate errors, isolation of an incomplete VH1 slot and stable repeated normalization. Historical migration/workflow hashes remain unchanged.

`npm run test:browser` executes all four scenarios, replay, reset and JSON inspection at **1440 px** and **390 px** widths in an isolated headless browser. It rejects page/console errors, external service requests and horizontal page overflow. Local checks passed using installed Chrome with a temporary test profile; CI installs its own Playwright Chromium. The static artifact contains only the explicit allowlist in `scripts/build-demo.mjs`.

To reproduce the browser check with a Playwright-managed browser:

```sh
npm ci
npx playwright install --with-deps --only-shell chromium
npm run test:browser
```

The browser demo is published separately by [the Pages workflow](https://github.com/minhhyiii-dot/customer-learning-data-pipeline/actions/workflows/pages.yml), after unit tests, the public-content check and browser tests pass. Full validation also runs the native PostgreSQL suite in the main CI workflow. Browser replay makes no persistence claim; native retry/no-op assertions remain in the database layer.

## Boundaries

Tests do not perform new Google OAuth grants, Gmail sends or hosted n8n execution. The optional cloud path requires user-owned demo resources. Scanning known/common secret patterns does not prove that every possible sensitive string format is recognized; the release also receives an explicit comparison against source deployment identifiers before publication.
