# 2026-12-15 — T-58 aggregator drops vs the board registry

## What we did
Read the 7-day prod action_log (`job_aggregator_resolved` 15, `job_aggregator_dropped` 26, 37%) and joined the 26 drops to employer names (25 distinct). Checked each name against `docs/strategy/data/free-ats-boards.csv` (3,244 rows: greenhouse, workable, bamboohr, workday, smartrecruiters, ashby, recruitee, lever, teamtailor, personio) and the prod discovered registry `/opt/founderos-data/free-ats-discovered.csv` (32 rows).

## What we fixed
Nothing in code. The extension the card proposed would add 0 resolves.

## Why
- `resolveFromBoards` (aggregator-resolve.ts) already matches the employer name against the whole registry, which includes the Recruitee, Personio, Teamtailor and BambooHR boards and the discovered file. The name guess (#1471) already tries Recruitee.
- Registry name hits among the 25 dropped employers: 3 (Canonical, Indeed: greenhouse; Astreya: workday). All 3 were already read; their drops say `(1 board(s) read)`, so the posting was not on the board (title mismatch or posting gone), not a missing lookup.
- Discovered file hits: 0.
- The other 22 employers (for example Chegg, Mercor, Nextcloud, Evergrowth) are in no registry file; Pleo has no employer link and only a substring match (Apleona), which is correctly refused.
- New by-name hits from extending the lookup: about 0 of 26.

## Metrics
Resolve rate 15 / 41 = 37% over 7 days, target 60%. The gap is employers the registry has never seen plus the aggregator page being 403 from the VPS IP, so the redirect cannot name the employer's ATS.

## Outstanding
Lever is registry supply or a non-blocked path to the employer link (a Mac-worker fetch of the Himalayas page, T-50 style, or board-harvest of these 22 employers). Not built here: it needs a design choice and a paid or off-VPS fetch. T-58 stays open.
