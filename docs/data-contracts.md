# Source and batch contracts

## Recruitment source

Eligible tabs are named `K` followed by a cohort number. The historical layout has headers on row 5 and customers from row 6, with code in B and profile/contact fields in C:G. The fixtures cover older owner-in-K and later owner-in-L layouts. Migration 009 can locate the owner/two-session checkbox within its historical header window; it does not include the later K31/K32 expanded-header fix.

The demo intentionally uses historical layouts. Newer real spreadsheets are not implied to be compatible with this frozen release.

## Eight-week source

`DANH_SACH_GOC` contains roster headers on row 16, learners from row 17 and technical slot keys. Four `CHANG_1`–`CHANG_4` tabs each cover two weeks. A staff/matrix tab provides PK1–PK8 mentor assignments. Technical slots join the roster/stage rows; customer codes join business identities across programs. A reused or moved established slot requires reconciliation.

The configured buffer is 1,000 slots. Header/range/coverage checks protect against truncated captures or unexpected occupied rows beyond that contract.

## Envelope

Each source returns a `luahoa-sheet-sync-v1` envelope containing source/mapping, raw metadata and GridData, before/after versions, coverage, normalized arrays and issues. Error/empty branches still return an envelope. Both sources are required before the common apply path.

`userEnteredValue`, formulas, `effectiveValue` and error cells retain different meanings. A formula's computed customer code may be accepted; a formula error is not a blank and cannot silently erase an existing value.

Mappings bind source IDs, spreadsheet IDs, layout versions and employee aliases. Blank identities are not guessed from row position, name or phone. Synthetic registry defaults in this repo must be replaced with a matching demo registry when connecting Google APIs.

## Issues and receipt

- Blocking issues prevent business apply for the paired batch.
- Certain incomplete VH1 slots are isolated: their existing data is preserved and valid customers can proceed.
- Identity/contact conflicts can quarantine a customer pending an explicit, non-stale decision.
- Terminal receipts are `succeeded`, `no_change` or `failed`; an uncertain transport result must be reconciled.

The database independently validates captured evidence and relevant normalized values. JavaScript validation alone is not the write authority.
