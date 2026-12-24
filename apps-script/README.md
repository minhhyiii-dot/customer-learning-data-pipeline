# Source identity tooling

Historical bound-script source issues stable customer codes, registers a customer in another cohort, and recovers reserved operations after failures or an undone code cell. Source profiles and codes are not shared between independent demo/production workbooks.

Build with `npm run build:apps-script -- YOUR_DEMO_SPREADSHEET_ID`. Install the generated `.gs` and manifest into that demo workbook's bound script. The build contains a portfolio-only `LH_setupDemo` initializer for a completely blank workbook; it creates the legacy K21/K22 layout and hidden administrative tabs. It refuses existing content.

The initializer and configurable packaging are demo conveniences. `core.js`, `batch-core.js`, `runtime.gs`, `batch-runtime.gs` and `Dialog.html` preserve the historical implementation with workbook identifiers replaced. Automated tests use a fake SpreadsheetApp runtime; they are not a new native Google deployment test.
