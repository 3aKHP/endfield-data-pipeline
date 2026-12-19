# Reading Cross-Generation Approvals (`efdp-reading-approval/1`)

This directory holds PR-reviewed approval records for legitimate upstream removals, blanked entries, or count decreases caught by the cross-generation diff (`efdp reading diff`) or consumer acceptance gate (`EndField-MCP` `accept:reading`).

## Workflow

1. A scheduled or manual `dry_run: true` run of `.github/workflows/reading-pipeline.yml` fails with unapproved regressions in `reading-reports` (`reading.diff.json`) and/or `reading-acceptance` (`acceptance.json`).
2. A maintainer verifies that every listed change is an expected official upstream revision (not an extractor bug or truncated build).
3. Open a PR against `main` adding `approvals/reading/<name>.json`:
   ```json
   {
     "schema": "efdp-reading-approval/1",
     "reason": "Official patch explanation (no game text bodies)",
     "baselineSnapshot": "<64-hex baseline snapshot>",
     "baselineDatabaseSha256": "<64-hex baseline endfield.sqlite SHA-256>",
     "candidateSnapshot": "<64-hex candidate snapshot>",
     "candidateDatabaseSha256": "<64-hex candidate endfield.sqlite SHA-256>",
     "approvedChanges": [
       "<exact verbatim regression string from reading.diff.json or acceptance.json>"
     ]
   }
   ```
4. Wildcards (`*`) and empty `approvedChanges` are rejected by both producer and consumer.
5. After the PR is merged into `main`, trigger `Reading Pipeline` via `workflow_dispatch` on `main` with `dry_run: false` and `approval_file: "<name>.json"` (plus `revision: "<N>"` if confirming a same-version republication). Both `gate` and `publish` verify the exact SHA-256 of the same approval file.
