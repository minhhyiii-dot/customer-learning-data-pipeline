# Relational model and grain

| Table | One row represents | Key rules |
| --- | --- | --- |
| `customers` | One person/business customer code | UUID PK; unique normalized customer code; raw contact values retained |
| `employees` | One operational staff member | UUID PK; referenced as owner or mentor |
| `programs` | One program type | Unique code: PHO_CAP, VH1, VH2 |
| `customer_stages` | One program stage | Program FK; stage/program consistency |
| `enrollments` | One customer in one program | UNIQUE(customer_id, program_id); owner and current stage FKs |
| `vh1_weekly_progress` | One enrollment × week | Weeks 1–8; unique enrollment/week; optional result/mentor |
| `vh1_stage_assessments` | One enrollment × assessment stage | Stages 1–3; unique enrollment/stage |
| `sync_sources` | One registered spreadsheet source | Unique spreadsheet ID; program/layout version |
| `sync_runs` | One source in one request | Unique source/request; immutable capture; terminal status/time rules |

```mermaid
erDiagram
  customers ||--o{ enrollments : participates
  programs ||--o{ enrollments : defines
  programs ||--o{ customer_stages : contains
  customer_stages ||--o{ enrollments : current_stage
  employees o|--o{ enrollments : owns
  enrollments ||--o{ vh1_weekly_progress : has
  employees o|--o{ vh1_weekly_progress : mentors
  enrollments ||--o{ vh1_stage_assessments : has
  programs ||--o{ sync_sources : receives
  sync_sources ||--o{ sync_runs : captures
```

PHO_CAP denotes recruitment/cohort participation. VH1 denotes an eight-week learning journey; VH2 is a catalog placeholder. One customer can have PHO_CAP and VH1 enrollments without creating another profile. Creating a VH1 enrollment initializes eight weekly rows and three assessment rows. Final graduation/style fields reside on the enrollment.

`cohort_code` is the selected current cohort; it must not be inferred from the customer-code prefix. Repeat participation in the same program is not modeled as multiple enrollment events. Counting people requires customer grain; counting enrollments can count a person twice.

NULL outcomes are unknown/ungraded. Weekly outcomes include passed/not_passed/needs_support. Business contacts remain raw; normalized keys are used only for comparisons and conflict review.

The core contains no dashboard metric/auth/branch-governance tables. Historical routine names and domain labels are retained to reduce changes to tested logic.
