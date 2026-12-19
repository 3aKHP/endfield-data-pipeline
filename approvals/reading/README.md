# Reading Cross-Generation Approvals (`efdp-reading-approval/1`)

This directory holds PR-reviewed approval records for legitimate upstream removals, blanked entries, or count decreases caught by the cross-generation diff (`efdp reading diff`) or consumer acceptance gate (`EndField-MCP` `accept:reading`).

## Workflow

1. Routine new-version updates with clean growth auto-publish on schedule without any approval file. When a scheduled or manual `dry_run: true` run of `.github/workflows/reading-pipeline.yml` stops instead of publishing, it distinguishes three failure classes:
   - **Unconfirmed same-version drift (exit 2 in `build`)**: upstream inputs or rules changed inside the same `res_version`. Inspect `reading-reports` (`reading.diff.json`); to confirm a republication, re-run with an explicit higher `revision`.
   - **Consumer acceptance regression (in `gate`)**: `EndField-MCP` `accept:reading --strict-baseline` failed against the previous published release (`reading-acceptance` artifact).
   - **Producer diff regression (in `gate` dry-run producer check and `publish`)**: `efdp reading diff` recorded unapproved structural or count regressions (`reading-reports` artifact).
2. A maintainer verifies that every listed change is an expected official upstream revision (not an extractor bug or truncated build).
3. Open a PR against `main` adding a regular tracked file `approvals/reading/<name>.json`:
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
5. After the PR is merged into `main`, ensure the active `READING_MCP_REF` (GitHub Repository Variable or workflow default) points to a reviewed `EndField-MCP` commit whose `accept:reading` report emits `strictBaseline`, `baselineDatabaseSha256`, and `approvalSha256` (post-`v0.5.2`), then trigger `Reading Pipeline` via `workflow_dispatch` on `main` with `dry_run: false` and `approval_file: "<name>.json"` (plus `revision: "<N>"` if confirming a same-version republication). Both `gate` (consumer + read-only producer check) and `publish` verify the exact SHA-256 of the same tracked approval file.
