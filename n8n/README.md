# Workflow artifacts

`workflows/` contains five sanitized captured definitions. Main reads both PHO_CAP and VH1. The preview and helper workflows have independent historical update dates recorded in `docs/release-manifest.json`.

All exports are inactive, schedule nodes are disabled, and readiness/apply/email flags are off. Credential names/IDs, endpoints, recipients, staff aliases and source identifiers are demo values. Importing a JSON file does not configure external credentials or Data Table state.

`npm run build:workflows` generates configurable templates in the ignored `generated/` folder. This does not overwrite historical captured exports and does not contact a live n8n instance. Use `node src/sync/build-workflows.mjs path/to/local-config.json` for your own demo configuration; keep that file outside tracked source if it contains private values.

See `docs/cloud-setup.md` for wiring and `docs/operations.md` for receipt/recovery semantics.
