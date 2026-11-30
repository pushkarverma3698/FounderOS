# 2026-11-30 — Telegram log, morning triage, versioned skills

## What we did
- Every Telegram message now lands in one folder on the VPS, `/var/log/telegram` (2770 root:users):
  - `claude-notify` appends `notify-<user>.jsonl` (claude-agent-setup #57).
  - The jobs bot writes `founderos.jsonl`: its replies as `bot`, and the founder's own DMs that no command takes as `user` (#1393, T-14).
  - Group text is never written.
- `telegram-log` reads the folder as one digest per day, with one header line per message and repeats collapsed. It has `--cursor`/`--advance`, so a daily job sees each message once.
- The `telegram-triage` routine (scripts #84, 02:00 UTC) reads the digest every morning and files tracker cards per project, with the message quoted as Evidence.
- A problem that repeats on 3 or more days becomes a card in the new `agent-setup` lane (founderos-tracker `agent-setup.csv`). Its Done when names the skill or automation to add. That is the self-improvement loop.
- The five core skills (`ship`, `pr-adversary`, `production-ready`, `orchestrate-builders`, `systematic-debugging`) moved into the scripts repo (`ai-tools/agent-overlay/skills/`). The laptop links them. `sync-agent-rules` runs `skills-versioned` and stops on a loose or uncommitted skill (scripts #85).

## What we fixed
- The jobs bot's replies were never logged: `startJobsBot` built its Bot without `installScreenCapture`.
- The old log `~/.claude/screen.jsonl` was 0600 founderos, so no routine could read it. Its 474 lines are backfilled into `founderos.jsonl`.
- A DM with no command was dropped after a `log.info`. It is now noted, and the reply says the morning triage has it, but only when the note was written.
- `agent-setup.conf` had no `GUARD_REPOS` entry, so `routine-policy` refused it (scripts #86).

## Why
The founder reads routine reports, verdicts and blockers on his phone, and nothing turned them into tasks. Problems he only read were lost. Skill edits made on the laptop reached every phone session unreviewed.

## Metrics
- `pnpm gate`: 361 files, 4615 tests, exit 0. CI 8/8 on #1393 and on promotion #1394.
- `skills-versioned` on the laptop: exit 1 before (five loose skills), exit 0 after. The VPS skill hashes match the laptop.
- `telegram-log --since 30d` as claude-agent: 474 messages readable, where it was 0 before.

## Outstanding
- Promotion #1394 to `main`. token-guard refuses a Claude merge into FounderOS `main`, while the `ship` skill says Claude promotes. The rule conflict is logged in the brain.
- After the deploy: a DM to the jobs bot shows in `telegram-log --since 1h --who user` as FOUNDER.
- The `agent-setup` lane stays paused until claude-agent-setup `main` has branch protection.
