# PRODUCT — FounderOS (jobs pipeline)

Read at step 0 by every builder of this repo. Cite it in `Decided:` lines ("Decided … per PRODUCT.md: <rule>").
Drafted 2026-12-09 by Claude (T-83) from the brain, repo docs and the tracker only. The founder corrects it once, then it is the rule.
"Founder decides" marks what no source states: do not guess it; use `tracker block --default`.

## Who it is for
The founder, looking for roles in the Netherlands whose employer is a lawful visa sponsor, working mostly from a phone over Telegram (`docs/JOBHUNT.md`).
A second search profile runs on the same pipeline (`docs/JOBHUNT.md` § Screening).
Job search as a product for other people is a separate later product, not this repo's job (brain decision 2026-11-30).

## The one outcome metric
Applications sent and confirmed per week: the "Applied this week" line of the job digest (`src/tools/jobhunt/digest-format.ts:62`).
Today it reads 0 (tracker T-38, T-72). The weekly target number: founder decides.

## Done looks like
- A role that passes every gate is prepared, sent on a form without a bot check, and recorded `applied` only on the employer's positive confirmation (`docs/decisions/018-job-application-confirmed-submit-only.md`).
- The founder is asked only when something needs him, one Telegram message per decision (tracker T-32, T-82).
- A failed sweep reaches him once with the cause, not as a repeated alert (tracker T-10, T-16).
- Every change is shown on the real path: Telegram probe, the digest, or a prod `job_applications` row.

## Non-goals
- No CAPTCHA solving or stealth (brain decision 2026-11-14).
- No CV text that claims what the base CV does not state (tracker T-36; `docs/JOBHUNT.md`).
- No paid OpenRouter fallback (AGENTS.md hard limit 4); no paid calls in the dev loop.
- No kernel, planner or JARVIS UI (tombstoned, AGENTS.md).
- No job-search SaaS built from this repo until the founder re-opens it.

## Decided defaults
- Auto-send only when the form has no bot check, except that a form whose only bot check is an invisible reCAPTCHA Enterprise may auto-send when `JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA` is on (default off; decided 2026-12-15, reversible, tracker T-94); a visible challenge never does. The bot submits through the normal browser flow and never uses a CAPTCHA solver or token service. Every answer must also have a recorded source, and limits must allow: 10 a day, one per company per 30 days, kill switch `/autoapply off` (ADR-018 amendment 2026-11-15; switched on 2026-12-08, tracker T-72).
- Sponsor gate: a role must match the IND recognised-sponsor register (`docs/JOBHUNT.md` § Screening).
- Workday ranks low (tracker T-3, answer 2026-12-02).
- Daily brief: 6 do-today plus 4 stretch, 24 h freshness (`docs/JOBHUNT.md`).
- Anything sent as him gets its DB approval row first (AGENTS.md hard limit 2).
- Routing and guards are pure unit-tested functions; a fail-open catch carries `// allow-failopen: <reason>` (AGENTS.md).
- Reversible choices are made by the agent and written on the card as `Decided … (reversible)`.
- Salary floors, title level, countries beyond NL, the weekly sent target: founder decides.
