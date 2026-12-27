# Gitleaks full-history triage, 2026-12-09 (T-84)

Scan: gitleaks 8.30.1, default rules, every ref on origin (heads, tags, wip, pull refs), values redacted. 52 findings: 51 generic-api-key, 1 github-pat.

Result: 52 false positives, 0 real secrets. Verdicts come from reading the redacted match and the surrounding code; no value was used against any service.

Fingerprints of all 52 are in `.gitleaksignore` (repo root). The PR workflow `gitleaks.yml` scans from the repo root, so gitleaks reads that file.

| File | Commit | Line | Rule | Verdict | Reason |
|---|---|---|---|---|---|
| .c-suite/tests/test_security_audit.py | c8fe059 | 37 | generic-api-key | Fake test fixture | sk- plus the alphabet abcdefg... in a scrubber test. |
| src/db/job-queries.ts | c2876e7 | 384 | generic-api-key | Identifier | Column name tailored_*_s3_key (object-key field name); no value. |
| src/db/job-queries.ts | c2876e7 | 385 | generic-api-key | Identifier | Column name tailored_*_s3_key (object-key field name); no value. |
| src/gateway/jobhunt-goal.ts | d59da34 | 15 | generic-api-key | Identifier | Metric key name (e.g. applications_7d), not a secret. |
| src/goals/metrics.ts | aec899a | 50 | generic-api-key | Identifier | Metric key name (e.g. applications_7d), not a secret. |
| src/infra/boot-report.ts | 8638e71 | 64 | generic-api-key | Identifier | Status text 'COMPOSIO_API_KEY set' in a boot report; no value. |
| tests/helpers/goal-repo-contract.ts | c879751 | 62 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/helpers/goal-repo-contract.ts | c879751 | 70 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/integration/goals-postgres.test.ts | 65a0e50 | 87 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/apply-api.test.ts | b4416c2 | 21 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-api.test.ts | cfef154 | 21 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-flow.test.ts | a68d8e5 | 23 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-flow.test.ts | a85618b | 23 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-handoff-card.test.ts | 2efc890 | 18 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-handoff-routes.test.ts | 2efc890 | 20 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-home-entry.test.ts | 0aed04f | 25 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-home-entry.test.ts | 47255fd | 25 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-home.test.ts | 0aed04f | 20 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-home.test.ts | 47255fd | 20 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-queue.test.ts | 221452a | 19 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-queue.test.ts | f41ecae | 19 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-routes.test.ts | 9c43ae3 | 24 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/apply-routes.test.ts | a85618b | 24 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/goal-buttons.test.ts | 510aa5f | 51 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/goal-buttons.test.ts | 510aa5f | 215 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/goal-commands.test.ts | 510aa5f | 41 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/goal-commands.test.ts | 510aa5f | 151 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/goal-commands.test.ts | 510aa5f | 273 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/gateway/profile-api.test.ts | 8b96760 | 71 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/profile-api.test.ts | e60d612 | 71 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/profile-fact-sheet.test.ts | 6183158 | 63 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/gateway/questions-api.test.ts | 7ec725e | 72 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/goals/evaluate.test.ts | 30fbef2 | 37 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/evaluate.test.ts | 30fbef2 | 63 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/evaluate.test.ts | 30fbef2 | 90 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/evaluate.test.ts | 30fbef2 | 103 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/evaluate.test.ts | 30fbef2 | 122 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/parse.test.ts | 69d4b99 | 304 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/parse.test.ts | 6ea59ef | 304 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/parse.test.ts | aec899a | 54 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/parse.test.ts | eec9827 | 304 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/plan-prompt.test.ts | 11b1be6 | 29 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/render.test.ts | 30fbef2 | 20 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/standup-schedule.test.ts | fd996f7 | 58 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/goals/standup.test.ts | fd996f7 | 82 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/infra/path-guard.test.ts | 8a63dfc | 127 | generic-api-key | Fake test fixture | sk-proj-AbC123... made-up key in a redaction test. |
| tests/unit/infra/path-guard.test.ts | 8a63dfc | 136 | github-pat | Fake test fixture | Synthetic token in a redactor test: digits 0-9 then letters a-f repeating, sequential. Not a credential. |
| tests/unit/jobhunt/apply-link.test.ts | a68d8e5 | 20 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/jobhunt/apply-link.test.ts | a85618b | 20 | generic-api-key | Fake test fixture | Test HMAC secret ('test-secret-...abcdef'), used only in tests. |
| tests/unit/scripts/goals-standup-cli.test.ts | fd996f7 | 34 | generic-api-key | Identifier | Test data: metric/goal key name, not a secret. |
| tests/unit/tools/read-logs.test.ts | 963c2a9 | 207 | generic-api-key | Fake test fixture | Made-up AIza-shaped string in a log-redaction test (alternating letters/digits). |
| tests/unit/tools/read-logs.test.ts | fa0a755 | 207 | generic-api-key | Fake test fixture | Made-up AIza-shaped string in a log-redaction test (alternating letters/digits). |
