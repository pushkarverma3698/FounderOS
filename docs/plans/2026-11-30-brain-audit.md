# turicks-brain audit — 2026-11-30

**Status:** findings + ranked fixes. Read-only audit: no brain row was changed. Fixes are filed as `agent-setup` tracker cards.

## Result in one paragraph

The brain is used constantly: about 1,300 searches and 1,800 saves a month across the laptop and VPS transcripts. But it is a write-mostly log that never forgets. Of 3,142 rows, 1,382 are live. Agent rows grow by 40–120 a week, with no near-duplicate check and no way to supersede an old row. The only correction that names its target (b4f2ff17 corrects f3224e55) still ranks below that target. The project tags are split, so filtered searches miss: BH has 4 tags, and agent-setup work sits under `claude-agent-setup` or `founderos`. The `agent-audit` routine searches a tag with 0 rows. Two cheap fixes go furthest: a tag registry checked on write, and a `supersedes` argument that marks the old row SUPERSEDED. Then status logs stay out of the brain.

## 1. Storage

| Measure | Value |
|---|---|
| Rows | 3,142, all embedded, 2026-08-26 → 2026-11-30 |
| Live (ACTIVE) | docs 857 · agent 501 · other 24 = 1,382 |
| SUPERSEDED / ARCHIVED | 256 / 1,504 (mostly docs, re-synced nightly) |
| Docs chunks | 2,434 from 254 sources, all tagged `founderos` |
| Agent rows (`ide_mcp`) | 675. Average 728 chars, p90 1,066, max 6,214 |
| Agent writes / week | 122, 71, 76, 47, 90, 86, 50, 38, 57, 18 (since 09-28) |
| Legacy sources | 33 (brand guidelines 18, old audits 7, antigravity 8) |

**Schema:** `brain.brain_memories` (`src/db/schema.ts:447`). Key columns: `memory_type`, `project`, `status` ACTIVE/STALE/SUPERSEDED/ARCHIVED, `importance`, and `metadata.provenance`. There is no `supersedes` column, no `expires_at` and no `last_read_at`.

**Writers:**
1. `save_decision`: type decision, importance 0.9.
2. `save_bug`: type bug, importance 0.8.
3. `remember`: type note.
4. The nightly `brain-sync.yml`, which writes the docs.

Dedupe is an exact sha256 on content only (`src/db/brain-ingest.ts`).

**Tags:** these are fragmented.

| Tag | Rows | Problem |
|---|---|---|
| `bachelor-house-backend` / `bachelor-house` / `-client` / `-design-pack` | 144 / 13 / 5 / 1 | one product, 4 tags |
| `claude-agent-setup` | 10 | the tracker lane and `agent-audit` use `agent-setup` (0 rows) |
| `founderos` | ~2,900 incl. docs | also holds most agent-setup and VPS process decisions |
| `oplify`, `linkedin-growth-engine`, `turicks`, `house-of-hulda` | ~167, 50, 22, 7 | fine |
| jobhunt / founderos-app | 0 | no tag yet, though FounderOS is splitting into these two products (11-30 decision) |

**Provenance:** `client=unknown` on 517 agent rows (`BRAIN_CLIENT` is never set), no provenance at all on 158, and `session_id` on only 3. So you cannot tell which session or tool wrote a row.

**Duplicates:**
- 0 exact duplicates.
- 29 ACTIVE agent pairs with cosine > 0.90. All 3 pairs above 0.95 are bh-morning "started nothing" status rows (2f78b00c, 64f69cfa, 532d07a8). These are run logs, not facts.

**Stale and contradicted rows:**
- 12 ACTIVE rows say they correct or supersede something. Only 1 names an id, and its target (f3224e55) is still ACTIVE.
- The promotion and merge rules conflict across 3 ACTIVE rows, dated 10-26, 11-27 and 11-30.
- ACTIVE docs still cite the deleted kernel: an evidence-map strategy doc, and the 08-26 strategy doc that says "SaaS deferred", which the 11-30 decision overrides.
- The 10-20 VPS swap row (swappiness 10, 2G) is ACTIVE. Its replacement (swappiness 60, 6G, zswap, 11-25) exists only in Claude file memory.

**Secrets and personal data** (counts and ids only):

| Check | Hits |
|---|---|
| API key, bot token, UPI, DB URL with password | 0 each |
| Phone pattern | 1, b26496e5: false positive (a job id) |
| `password=` pattern | 1, 68791e2c: false positive |
| Personal webmail address | 2 doc rows: 004129a3 (ACTIVE, `docs/plans/2026-08-22-portfolio-and-recruitment-readiness-audit.md`) and a4ddcfbc (ARCHIVED) |

## 2. Retrieval

**How a search works** (`src/db/rag-hybrid.ts`, `rag-search.ts`):
1. A vector search (nomic-embed-text, 768 dimensions, HNSW cosine) and an ILIKE keyword search run in parallel.
2. Their results are merged with RRF.
3. A recency weight applies (down to 0.7 at 90 days), then one result per source before repeats, top 10.
4. The filters are an exact match on `project` and `memory_type`. SUPERSEDED and ARCHIVED rows are hidden.

**Defects:**
1. **No nomic task prefixes.** nomic-embed-text expects `search_query: ` / `search_document: ` (`src/lib/embed.ts` sends neither). Without them, unrelated text scores 0.4–0.6, so the cosine cannot separate a hit from noise.
2. **The abstain message never fires.** The threshold is 0.55 and the code marks it as not calibrated. It fired 11 times in about 1,276 searches over 30 days.
3. **The displayed "Score" misleads.** A keyword-only hit shows `1.000` (a term-overlap fraction), and results are not sorted by the shown score. An agent reading the scores trusts noise.
4. **Tag filtering works but hides rows.** "bh-morning started nothing" with `project=bachelor-house` returned 0 relevant rows, because they live under `bachelor-house-backend`.

**16 real queries, top 5 scored** (relevant/5):

| # | Query (filter) | Rel | Note |
|---|---|---|---|
| 1 | promotion merge rule | 3 | contradicting rows mixed in; one Oplify bug shown at 1.000 |
| 2 | Oplify promotion who merges | 4 | a FounderOS row ranks #1 above the Oplify answer |
| 3 | Apify token | 5 | points to env var names, no values |
| 4 | FounderOS product plan EC2 | 3 | 2 stale strategy docs |
| 5 | jobs split | 3 | the corrected row ranks above its correction |
| 6 | Recruitee hCaptcha auto apply | 5 | |
| 7 | bh-morning started nothing (bachelor-house) | 0 | wrong tag of 4 |
| 8 | model chain / no paid OpenRouter | 1 | no pointer to `apply-prod-env-overrides.sh` |
| 9 | deploy Oplify to production (oplify) | 5 | but 2 superseded deploy rows still ACTIVE |
| 10 | tracker add command flags | 2 | exact CLI syntax not stored |
| 11 | VPS memory lag swap thrash | 4 | all stale; the 11-25 fix is not in the brain |
| 12 | LinkedIn growth engine posting schedule | 0 | FounderOS docs crowd out LGE without a filter |
| 13 | swappiness 60 zswap fix | 0 | confirms #11: the fix is not stored |
| 14 | restart brain hub MCP | 3 | |
| 15 | Antigravity brief checklist | 3 | right doc, shown at 1.000 |
| 16 | BH backend branch + CI (bachelor-house-backend) | 5 | |

Average 2.9/5. The filtered, current queries (#6, #9, #16) are good. The failures come from tags (#7, #12), stale rows (#5, #11, #13) and facts kept elsewhere (#8, #10).

## 3. Who uses it

| Caller | How |
|---|---|
| `~/.agents/AGENTS.md`, repo AGENTS.md, `linkedin-automation-tool/CLAUDE.md` | "search before non-trivial work, save decisions/bugs" |
| Routines `bh-morning`, `founderos-run`, `oplify-run` | `search_memory` once with the project, `save_bug` per root-caused bug |
| Routine `agent-audit` | searches `agent-setup`, **a tag with 0 rows** |
| SessionStart `session-brief` | `recent_memories` for the repo's tag (`BRIEF_TAG_ALIASES`) |

**Tool calls, last 30 days** (transcript mentions; forked sessions repeat history, so these are upper bounds):

| Tool | Laptop (436 sessions) | VPS (1,039 sessions) |
|---|---|---|
| search_memory | 800 | 476 |
| save_bug | 633 | 440 |
| save_decision | 517 | 234 |
| get_memory | 250 | 96 |
| recent_memories | 88 | 19 |
| remember | 94 | 1 |

376 of 436 laptop sessions and 917 of 1,039 VPS sessions call `search_memory`, so nearly every session searches. 25 calls went to tools that no longer exist (`add_turicks_note`, `search_turicks_decisions` and 3 others), so some prompts or old sessions still name the pre-hub tools.

NOT VERIFIED: whether the results were used. The transcripts alone don't show it. The abstain count and the query scores suggest an agent gets at least one wrong or stale row in its top 5 more often than not.

## 4. Overlap: who owns which fact

| Kind of fact | Owner | Brain role |
|---|---|---|
| How a repo works, its rules, ADRs, plans | the repo's `docs/` (already synced nightly) | index only. Archive or supersede in the doc, never by hand in the brain |
| Cross-session decisions and root-caused bugs | **brain** | owner |
| Infra and VPS state (swap, timers, users) | **brain** (tag `agent-setup`) | owner. Today it is often only in file memory |
| How Claude should work with the founder (feedback) | Claude file memory (136 files, 15 projects) | none |
| Work to do, task status | tracker CSVs (9 lanes) | none. Status logs ("started nothing") do not belong in the brain |
| Personal and career data | `personal-rag` | none. Keep it out |
| Model chain, secrets | `scripts/apply-prod-env-overrides.sh`, `.env` | one pointer row ("where it lives"), never the values |

The collisions found: in-flight infra facts held only in file memory (the 11-25 swap fix), routine run logs written to the brain, and docs that override each other with no Status line.

## 5. Recommendations, ranked by value

1. **A tag registry, checked on write and read.** Keep one list with aliases in `src/mcp/`: `bachelor-house` (aliases -backend, -client, -design-pack), `agent-setup` (alias `claude-agent-setup`), `founderos`, `jobhunt`, `oplify`, `linkedin-growth-engine`, `turicks`. Saves with an unknown tag are refused. Searches expand aliases. Re-tag the old rows once, which needs the founder's OK. Fixes queries #7 and #12 and the `agent-audit` miss.
2. **A `supersedes: <id>` argument on save_decision and save_bug.** The hub marks the old row SUPERSEDED in the same transaction. Fixes #5 and #11 and the promotion-rule conflict.
3. **A near-duplicate check on write.** If an ACTIVE row with the same project and type has cosine > 0.92, return it and ask the caller to pass `supersedes`, rather than inserting a twin.
4. **No status logs.** Add one rule to the routine skills: run outcomes go to the tracker and Telegram, never to the brain. Archive the bh-morning "started nothing" rows (founder's OK).
5. **nomic task prefixes, then one re-embed.** Add `search_query: ` and `search_document: `, re-embed the 1,382 live rows, then calibrate the abstain threshold on the 16 queries above.
6. **Honest scores.** Show the cosine, or "keyword match" with no number, instead of 1.000.
7. **Provenance.** Set `BRAIN_CLIENT` per tool in the hub launcher and pass `session_id`, so every row says who wrote it.
8. **One-time cleanup** (founder's OK): mark f3224e55 and the 10-20 swap row SUPERSEDED; save the 11-25 swap fix; add a Status line to the kernel-era strategy docs; move the webmail address out of the 08-22 plan doc; add a pointer row for the model policy.
9. **Auto-expire** (later): rows of type `note` that have not been read for 120 days go STALE. This needs a `last_read_at`, so it comes after 1–3.

**The write rule** (one line for AGENTS.md):
> Save one fact per row, with a registered project tag and a PR or T-id, and pass `supersedes` when it replaces an older row. Never save run status.

**The read rule:**
> Search with your project tag first, then without a filter. Trust only ACTIVE rows, and when two rows disagree, trust the newer one and mark the older superseded.

**Per-project vs shared:** keep one table and one hub, with `project` as a required registered tag. Cross-project questions run unfiltered. There is no separate store per project.
