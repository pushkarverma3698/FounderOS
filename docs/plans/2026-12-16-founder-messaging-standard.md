# Founder messaging standard: every update, ask and alert

**Status:** Accepted 2026-12-16 (Claude, reviewer). Built the same day: §4 "My own answer" (FounderOS #1553), digests count cards instead of restating them (claude-agent-setup #161, scripts #136). The rest is filed as agent-setup tracker cards, one per ★ item and items 4, 8.
**Data:** `/var/log/telegram/notify-claude-agent.jsonl`, `notify-founderos.jsonl` and `notify-root.jsonl`, plus `decisions/cards.json`, `feed.json` and `taps.jsonl` on founderos-vps, for 2026-12-09 13:00Z to 2026-12-16 13:00Z. Senders are read at claude-agent-setup `643b67d` (origin/main), FounderOS origin/main, founderos-ui origin/main and `/opt/agent-rules/skills-routines/*`.

## 0. The result in 5 lines

1. He got **456 messages in 7 days (65 a day)**. 0 of them had a button. 94 (21%) arrived between 23:00 and 07:00 IST.
2. **Most of them ask nothing.** 69 run reports said "Needs you: 0". Another 100+ were status lines about work that agents fix themselves (CI red, PR body, auto-merge).
3. **One ask is repeated by up to 7 senders.** The GitHub push block on 12-16 produced 16 messages from 6 routines in 7 hours, plus 5 app fallbacks. The `msg-test-app` ask appeared 20 times in the week, and the GitHub billing ask 21 times.
4. **Cards exist but are buried.** There are 30 cards on file and 6 taps since 12-11. The same asks also arrive as plain text with a different reply route: "Open the FounderOS app, Decide tab" or "reply `<project> T-n: ok` in the Claude app".
5. **Target:** 4 kinds of message, at most about 8 a day. Every ask is a card. One digest goes out at 19:00 IST. Alerts go out only when a cause stops work and only he can fix it. Everything else stays silent in the log and the PDF.

## 1. Inventory: every kind he gets today

The counts cover 7 days of `notify-claude-agent.jsonl`, unless the table says otherwise. Paths are in claude-agent-setup unless named.

| # | Kind (what it looks like) | Sender | Trigger | 7d (per day) | What he can do with it | Verdict |
|---|---|---|---|---|---|---|
| 1 | Routine run report ("✅ Oplify app: 2 fixes are on staging…", "⚠️ Job hunt: 1 ready, 2 stuck…", "agent-setup T-142: PR #146…") | `project-run`, `bh-morning`, `bh-client` and `project-task` SKILL.md, step "Report" (`claude-notify`) | End of every routine run and of task-builder sessions | 161 (23); 43 at night; 69 say "Needs you: 0" | Read it. His asks repeat what the cards already hold | **Cut** to silent. One line per project goes into the digest |
| 2 | "Promotion ready: <URL>" | Same skills, step `PROMOTE=tap` | Promotion PR ready in a tap repo | 17 (2.4) | Open GitHub and merge | **Cut**: the decision-worker promotion card already asks this |
| 3 | "Decision waiting: <project>: <title> (push not opened in 30 min). Open the FounderOS app, Decide tab" and "CI red on 3 PRs…" | founderos-ui `apps/bff/src/push/router.ts:134` (Telegram fallback through `claude-notify`) | App push not opened within 30 min | 80 (11.4) | Open another app. Half are "PR is stuck" or "CI red", which is agent work | **Cut** the fallback. Decisions are cards and CI is agent work |
| 4 | "BLOCKED <project> T-n - <title> / needs founder / environment / run / branch / PR / action / until you answer" | `routines/bin/tracker` `cmd_block` (`run_notify`) | `tracker block --needs founder` | 56 (8); 9 in one minute on 12-16 13:00Z | Read 6 lines of ids. The answer route is not stated | **Turn into a card.** The card is the only message, and `cmd_block` stops sending text |
| 5 | Routine verdict ("Oplify, 17:30 UTC 12-15 / 1. Finished / 2. Merged + checks / 3. Needs you: 10") | `routine-verdict` (timers `routine-verdict@<group>`, 6 groups) | Daily per group | 31 (4.4); median 1,029 chars, longest 2,118 | Read. Its "Needs you" list mixes tracker asks with founder-ledger items up to 51 days old that never became cards | **Merge** into the digest: one line per project. Ledger items become tracker asks, so they get cards |
| 6 | "<repo> promotion #N is ready and every check is green. PROMOTE=auto: it merges itself, no tap needed. <URL>" | `routines/bin/decision-worker:104` | Auto-promotion ready; fires again when the head moves (#1542 and #1548 each sent twice) | 25 (3.6) | Nothing | **Cut** to silent. "Deploy failed" (line 145) stays as an alert |
| 7 | Promotion card [Promote to prod] [Hold] | `decision-worker` (tick) → `decision-bridge` → FounderOS `src/gateway/decision-loop.ts` | `PROMOTE=tap` promotion ready | 12 of the 30 cards on file; 5 taps | Tap | **Keep** (card) |
| 8 | Decision card ([Suggestion] [Done] [You decide] [Not now]) | `routines/bin/decision-bridge` → FounderOS `decision-cards.ts` and `decision-loop.ts` | Blocked tracker row with a plain question | 18 of the 30 on file; 15 of all 30 had only one answer button | Tap, or reply to the message to type an answer | **Keep and extend** (§4) |
| 9 | "project-plan <project>: N cards (T-…) / Gap: …" | `project-plan` SKILL.md step 5 | Queue under 3 ready rows | 19 (2.7); 14 at night | Nothing | **Cut** to silent (log and PDF) |
| 10 | "⚠️ Supervisor 02:50 UTC: 13 for you, 13 broken" + 15 lines | `supervisor` SKILL.md step 3 | 08:15 and 20:15 IST | 12 (1.7); median 1,282 chars | Read a second copy of the asks; the "Broken" list is agent work | **Merge**: asks are cards, a stopping cause is an alert, the rest is silent. Supervisor keeps checking but stops sending |
| 11 | "pr-watch: <repo>#N is red after one rerun (head …). It needs a fix: gh pr checks …" | `routines/bin/pr-watch:131` (and :92 "gave up", :114) | PR red twice | 12 (1.7); 6 at night | Nothing (it is a shell command) | **Cut**: becomes a tracker row for the builder. "Gave up after 48 h" goes into the digest |
| 12 | "Auto-merge held <repo>#N: … PR body lacks: Spec refs. Fix it with gh pr edit …" | `routines/bin/pr-automerge:157` | Green PR with a bad body | 10 (1.4) | Nothing (agent work) | **Cut**: tracker row for the builder |
| 13 | "NEEDS YOU: 15 waiting, oldest first. Answer in the Claude app: `<project> T-n: ok`…" | `routines/bin/tracker` `cmd_needs --send`, run by `telegram-triage` SKILL.md step 1 | Daily 02:00Z | 7 (1); median 6,157 chars | Scroll a wall of text and type in another app | **Cut**: the digest's "N cards wait" header replaces it |
| 14 | "⚠️ Telegram triage: 3 new tasks…" | `telegram-triage` SKILL.md step 10 | Daily | 7 (1) | Read | **Cut** to silent; its asks become cards |
| 15 | "verify-after-deploy: 2 closed, 2 reopened, 4 waiting, 13 could not run (…ids…)" | `/opt/agent-rules/skills/verify-after-deploy` | Daily 02:45Z | 7 (1) | Nothing | **Cut** to silent; one digest line ("2 fixes failed their live check, back in the queue") |
| 16 | PR review reports | `pr-review` routine | Daily | 4 (0.6) | Nothing | **Cut** to silent |
| 17 | "Daily report, Tuesday 15 December" + PDF | `routines/bin/routine-daily` (19:00 IST timer) | Daily | 2 (started 12-14) | Read the PDF | **Keep**: becomes THE digest (§5) |
| 18 | "Weekly review to 2026-12-14 / per project: PRs merged, rows done, blocked on you" | `routines/bin/routine-weekly` | Monday 01:23Z | 1 | Read | **Keep**: fold into the Sunday digest as a 3-line week block |
| 19 | "Claude accounts on the server — you need to: main: its login ended… send /login main to the bot" | `routines/bin/claude-auth-check:51` | Daily 05:15Z, on a failing or expiring account | 2 (+ the same fact in 8 other messages) | Type `/login main` | **Turn into an alert card** with a [Sign in] button |
| 20 | Runner failure ("supervisor — you need to: nothing unless it repeats…", "recover unsaved work…") | `routines/bin/claude-routine` (`runner:<name>`) | Run did not start or left work behind | 2 | Sometimes act | **Cut** to silent on the first miss; alert only when it repeats (incident, §2) |
| 21 | "oplify-api 00e3d536 died 13:24 UTC, no task back in queue" | `routines/bin/routine-sweep:51`, plus `:95` hooks drift | Dead run | 1 | Nothing (it requeues) | **Cut** to silent |
| 22 | "routine-autodeploy FAILED for … The old install is still running." | `routines/bin/routine-autodeploy:142` (`notify-root.jsonl`) | Installer refused a commit | 0 in window (3 on 12-07 to 12-09) | Nothing (agent-setup work) | **Cut**: tracker row in agent-setup |
| 23 | "DEFAULT TAKEN <project> (no reply in 72h…)" | `routines/bin/tracker:948` | Reversible default auto-taken | 0 in window | Undo | **Turn into a card edit**: the card shows "Took the suggestion after 72 h" (§4) |
| — | Jobs bot product messages (new roles, scoreboard, nightly "roles waiting") | FounderOS `src/jobs` → `founderos.jsonl` | Job sweeps | 93, almost all in the jobs group | Apply / skip | Out of scope: this is the product. Unchanged |

## 2. Target design: four kinds of message

| Kind | What goes in | When | Limits | Sent by |
|---|---|---|---|---|
| **A. Card** | One ask from the five classes (money, send, irreversible, access, personal), or one promotion tap. One card per ask, and one card per **cause** (below) | 07:00–23:00 IST, as soon as asked | At most 5 open; more wait in line and the digest counts them | FounderOS bot (`decision-loop.ts`), fed by `decision-bridge` |
| **B. Alert** | A cause that stops work across projects and only he can fix: GitHub refuses pushes or Actions billing failed, every Claude account signed out, a prod deploy failed, customer-facing prod down. It is a card marked urgent, so it carries buttons | At once, 07:00–23:00 IST. Overnight, only customer-facing prod down; the rest goes out at 07:00 | Skips the 5-card cap and goes first. 1 per cause | Same card path, `urgent: true` |
| **C. Digest** | Count of open cards with one line each, one result line per project, a count of broken things agents are fixing, PDF attached | 19:00 IST daily (the existing `routine-daily` slot). Sunday adds the week block | ≤ 15 lines, ≤ 1,000 chars | `routine-daily` |
| **D. Silent** | Everything else: run reports, verdict detail, plan, triage, verify, PR watch, auto-merge, auto-promotion, sweeps | Never pushed | — | `claude-notify --kind log`: written to `notify-*.jsonl`, read by `telegram-log`, the digest and the PDF |

**Quiet hours.** 23:00–07:00 IST: nothing is sent except a type B alert for customer-facing prod down. Cards already keep these hours (`WAKE_HOUR` and `SLEEP_HOUR` in `decision-cards.ts`). Today's 94 night messages come from senders that do not.

**Batching.** Cards already batch: a burst waits behind the 5-card cap. A digest line never restates an ask; it names the card. Status always batches into the next digest. No sender may send more than 1 message a run.

**Deduplication: one cause = one card.**
- A blocked row can carry a cause key, for example `github-push-refused`, `github-billing:<org>`, `claude-login:<account>` or `aws-access:bh`.
- `decision-bridge` folds every open row with the same cause into one card: "GitHub refuses every push from your account. 6 tasks in 4 projects wait." Done unblocks all of them.
- A second routine that hits the same cause adds its row to the cause, not a message. The card text is edited to show the new count.
- When the cause clears, the card edits itself to "Fixed at 09:12. Work resumed". No new message is sent.
- The existing `card_id` (project + task + blocker + default) stays the key for asks without a cause.

**Budget.** On a normal day: 1 digest + new cards (cap 5) + 0 to 2 alerts, about 8 messages. Measured today: 65.

## 3. Writing format

**Hard rules for every kind. They are enforced in `claude-notify` (lint) and `tracker block` (`card_problem`, which already exists), and both use the same regexes as `decision-bridge`'s `PLAIN`.**

1. Line 1 = project label + the result or the ask. "Job hunt: 2 fixes live." / "BachelorHouse: may I spend …?"
2. Numbers first, as digits: "3 cards wait", "6 tasks stopped".
3. No task ids, PR numbers, SHAs, run ids, branch names, paths, file names, env names or raw URLs. A link is only a URL button with a verb label ("Open GitHub billing").
4. Every ask ends with what happens if he does nothing.
5. Plain, active words. Never "needs founder", "BLOCKED", "PROMOTE=auto", "verdict", "lead", "routine".
6. Lines ≤ 70 characters. Card ≤ 400 characters, alert ≤ 300, digest ≤ 1,000 and 15 lines. Nothing longer than one phone screen.
7. Times in IST. Ages as "2d" or "5h".
8. One emoji at most: ⚠️ for an alert. None elsewhere.
9. An ask lives in its card only. Anywhere else it is a count and a pointer.

**Templates**

```
CARD                                   ALERT (urgent card)
<b>Project</b> · <class>               ⚠️ <b>All projects</b> · access
<ask, 1–2 sentences, ≤ 200 chars>      <what stopped, 1 sentence>
If you do nothing: <consequence>.      <N tasks in M projects wait.>
[buttons, §4]                          If you do nothing: <consequence>.
                                       [Open <place>] [Done] [Not now]

DIGEST (§5)                            SILENT (log line, never sent)
<date> · N cards wait for you          kind=log src=<sender> project=<p> text=<free form>
1. <Project>: <ask in ≤ 6 words> (age)
[Show my N cards]
Shipped today
<Project>: <result in numbers>
Agents are fixing: N (in the PDF)
📎 PDF
```

**Before and after (real messages from the log)**

| # | Before (sent) | After |
|---|---|---|
| 1 | 12-15 00:59Z, 631 chars: "BLOCKED bh-client T-550 - Show listing photos by room … / needs founder / environment: founder-os run: 7b4b… / branch: feat/t550-… PR: #215 / action: PR #215 (Closes T-550) reviewed at d9bb6bd, local checks and bh-client-qa pass; GitHub Actions refuses every job for a failed account payment / spending limit, so pr-automerge cannot merge. pr-watch #215 then=merge is set. / until you answer: … (waits for you: money)" | **BachelorHouse** · money<br>GitHub stopped running BachelorHouse checks: the account payment failed. 2 finished changes wait to go live.<br>If you do nothing: they wait; nothing else breaks.<br>[Open GitHub billing] [Done] [Not now] |
| 2 | 12-16 00:20Z–07:25Z: **16 messages** from agent-setup, LinkedIn, Oplify server, FounderOS app screens and triage, each with its own wording of "confirm your GitHub email", plus 5 "Decision waiting … Open the FounderOS app" fallbacks | One alert, edited as more projects hit it:<br>⚠️ **All projects** · access<br>GitHub refuses every push from your account until its email is confirmed. 6 tasks in 4 projects wait.<br>If you do nothing: no code ships anywhere.<br>[Open GitHub email settings] [Done] [Not now] |
| 3 | 12-15 03:18Z: "pushkarverma3698/FounderOS promotion #1540 is ready and every check is green. PROMOTE=auto: it merges itself, no tap needed. https://github.com/…/pull/1540" (and 24 more like it) | Nothing is sent. The digest says: "Job hunt: 2 fixes live." |
| 4 | 12-15 02:00Z, **6,157 chars**: "NEEDS YOU: 15 waiting, oldest first. Answer in the Claude app: `<project> T-n: ok` takes the default… / founderos-ui T-60 \| 7d \| Repeatable spoken test… \| needs founder: The spoken probe is merged (PR 73)…" ×15 | Digest header: "5 cards wait for you · 10 more in line", then 5 one-line pointers and [Show my 5 cards] |
| 5 | 12-15 01:18Z: "Decision waiting: oplify-messaging-api: PR #445 is stuck (push not opened in 30 min). Open the FounderOS app, Decide tab" | Nothing is sent. A stuck PR is agent work and goes on a builder's tracker row. |
| 6 | 12-15 05:15Z, 324 chars: "Claude accounts on the server — you need to: main: its login ended, so phone sessions on it cannot start; send /login main to the bot; alt: sign-in ends between 2026-12-20 and 2026-12-23; send /login alt … alt2: …" | ⚠️ **Agent setup** · access<br>The main Claude account is signed out. Phone sessions cannot start.<br>If you do nothing: runs use the 2 spare accounts until 20 Dec.<br>[Sign in main] [Not now]<br>(The 20 Dec expiry of the other 2 gets its own card on 17 Dec.) |
| 7 | 12-15 17:30Z, 2,118 chars, 25 lines: "Oplify, 17:30 UTC 12-15 / 1. Finished: yes, ended 12:10 UTC, took 4h 9m. / 2. Merged: 14 … • refresh wipes a live contact's WhatsApp Flow tokens instead : Docker build & image smoke test success; Lint & format success; Tests (real Postgres + Redis) success https://… +9 more / 3. Needs you: 10. 1) Turn on production backups … (51d) …" | Digest line: "Oplify: 14 changes merged, 4 live." The 8 asks that are 51 days old become cards; until then the digest line adds "8 old asks have no card yet". |
| 8 | 12-15 02:51Z, 1,467 chars, 15 lines: "⚠️ Supervisor 02:50 UTC: 13 for you, 13 broken / Needs you (money, send, irreversible, access, personal) / • accounts main + alt2 refused … / Broken (I'm fixing / can't fix) / • oplify-api#445 fix CI … https://… / • timers inactive, not fixed: …" | Nothing is sent. The asks are already cards; "account signed out" is the alert in row 6; the digest says "Agents are fixing: 13". |

## 4. Card UX

**Buttons by ask type** (one button per row; labels ≤ 36 characters, the existing `MAX_LABEL`).

| Ask type | How it is detected | Buttons | If he does nothing |
|---|---|---|---|
| Do this (no "?") | `"?" not in question` (exists) | [Done] [Not now] [My own answer] | Waits; the digest shows its age |
| Choice he may hand back (access or no class) | `?` + options | [Option A] [Option B] (≤ 3, from `tracker block --option`) [You decide] [Not now] [My own answer] | Suggested option taken after 72 h if reversible, else waits |
| Yes/no he may hand back | "May I …?" (`yes_fits`) | [Yes] [No] [You decide] [Not now] | Same as above |
| Money, send, irreversible, personal | `class` in `HIS_ONLY` (exists) | [Option or Yes] [No] [Not now] [My own answer]. **No [You decide].** | Always waits. No default is ever taken. The card says "Nothing happens without you." |
| Promotion | decision-worker | [Promote to prod] [Hold] | Waits; a new commit asks again (exists) |
| Alert (cause) | cause key in the urgent list | [Open <place>] (URL) [Done] [Not now 2 h] | Work stays stopped; the card count rises |

- **Suggestion label.** Today a default over 36 characters shows as "Go with the suggestion", so he has to read the small print to know what it does. Rule: `tracker block` takes `--default-label` (≤ 36 chars) and refuses a card without one.
- **My own answer** (planned). A tap makes the bot send a ForceReply prompt: "Type your answer to: <first 60 chars of the question>". His reply is matched by the prompt's message id. The answer then goes through the existing `handleDecisionReply` path: 500 chars at most, and anything that looks like a secret is refused. The hidden "reply to this message" line in `cardText` goes away.
- **Not now.** Hides the card until 09:00 IST the next day, not 24 h from the tap (a tap at 22:50 should not come back at 22:50). The third Not now adds a [Drop it] button that parks the task.
- **Closed card** (edited in place, no buttons):
  - Answered: `Project` + question shortened to 1 line + "✓ You: <answer> · 14:32 IST" + result ("Saved. Work resumes tonight." / "Not saved: the question changed. The new one is below.").
  - Taken by default: "Took the suggestion after 72 h: <default>. [Undo]" (the Undo button stays for 24 h). This replaces tracker's "DEFAULT TAKEN" text.
  - Settled elsewhere: "Closed: settled in a session at 11:05 IST." (exists, plus the time).
  - Cause fixed: "Fixed at 09:12 IST. 6 tasks resumed."

## 5. Digest UX

```
Wed 16 Dec · 3 cards wait for you
1. All projects: confirm GitHub email (9h)
2. Job hunt: new Apify token (10h)
3. BachelorHouse: AWS key for the move (2d)
[Show my 3 cards]

Shipped today
Job hunt: nothing new; waits on card 2
Oplify: 4 fixes live, 3 on staging
BachelorHouse: nothing; waits on cards 1, 3
LinkedIn: 6 fixes ready; waits on card 1
Agents are fixing: 15 (in the PDF)
📎 Daily-report-2026-12-16.pdf
```

- Open cards come first, oldest first, one line each: project + the ask in ≤ 6 words + age. "+N more in line" when more than 5 wait.
- **Pointing at cards.** In a private chat with a bot, Telegram has (as far as I know; NOT VERIFIED) no tappable link to an older message. So the digest carries one callback button, [Show my N cards]. A tap makes the bot re-send each open card at the bottom of the chat and edit the old copies to "Moved down ↓". This works because `claude-notify` and the decision cards use the same bot (same bot id in `/etc/claude-notify.env` and the FounderOS env, checked 12-16). The jobs bot already receives every callback, so it can handle a `dq:show` payload. `claude-notify --buttons` supports only URL buttons today, so it needs a callback-button mode for this one payload.
- Project lines name the card they wait on and never restate it.
- No-change projects are left out. A project with no run for 26 h gets "did not run" (from the routine-verdict facts).
- Sunday adds 3 lines from `routine-weekly`: merged, done, waiting on you, each compared with last week.

## 6. Implementation list (ordered by founder friction saved)

★ = the 3 highest-value changes.

| # | Change | Repo · file | Saves | Enforced by |
|---|---|---|---|---|
| ★1 | **Silent by default.** `claude-notify --kind alert\|digest\|log`; no kind = `log`: written to `notify-*.jsonl` with `kind`, not sent, prints `logged`. Callers that wait for `sent` (`routine-sweep`, `pr-automerge notify_once`, `routine-verdict send`, `routine-weekly`, `tracker run_notify`, `routine-daily send`) accept `logged` for `log`. The quiet-hours hold for `alert` lives here | claude-agent-setup · `claude-notify`, `test_claude_notify.sh`, the 6 callers | ≈ 50 messages a day (kinds 1, 2, 3, 6, 9–16, 20–22) with one switch. The founderos-ui fallback goes quiet too, because it calls `claude-notify` | Test in `test_claude_notify.sh`; CI |
| ★2 | **One card per cause, and alerts are urgent cards.** Add `tracker block --cause <key>`, a `Cause` column, and `--option` / `--default-label`. `decision-bridge.collect()` groups rows by cause into one card with a count, and its Done unblocks every row. Causes in an urgent list get `urgent: true`. `planCards` sends urgent cards first and past `MAX_OPEN_CARDS`. `claude-auth-check` writes a `claude-login:<account>` block instead of a text line | claude-agent-setup · `routines/bin/tracker` (`cmd_block`, `ask_problem`), `routines/bin/decision-bridge` (`collect`, `make_card`, `card_id`), `routines/bin/claude-auth-check`; FounderOS · `src/gateway/decision-cards.ts` (`DecisionCard.urgent`, `planCards`) | One outage drops from 16 + 5 messages and 6 cards to 1 card. Repeated asks (billing ×21, `msg-test-app` ×20 in 7 days) drop to 1 card each | `tests/unit/gateway/decision-cards.test.ts`; tracker tests in claude-agent-setup |
| ★3 | **One digest that points at cards.** `routine-daily` header becomes §5: it reads `feed.json` for open cards, the routine-verdict facts for project lines and the run ledger for "did not run", and sends with a [Show my N cards] callback button. FounderOS handles `dq:show`: re-send the open cards and edit the old copies. `routine-verdict` stops sending and writes its facts for the digest. `telegram-triage` drops `tracker needs --send`. `supervisor` step 3 writes to the log | claude-agent-setup · `routines/bin/routine-daily`, `routine-verdict` (send → `--kind log`), `claude-notify` (callback button); VPS skills · `telegram-triage/SKILL.md` step 1, `supervisor/SKILL.md` step 3; FounderOS · `decision-loop.ts` | Removes kinds 5, 10 and 13 (≈ 7 a day and the longest texts: 1,000–6,000 chars). One place answers "what waits on me" | Test in `routine-daily` (`--dry-run` output); `decision-loop` unit test |
| 4 | `cmd_block` stops sending the BLOCKED text: the card is the message. A block that cannot be a card is already refused by `card_problem` | claude-agent-setup · `routines/bin/tracker` `cmd_block` (the `run_notify` call) | 8 a day of 6-line id dumps | tracker test |
| 5 | Card buttons per §4: options, [My own answer] as a ForceReply prompt, Not now until 09:00 IST, [Drop it] after the third Not now, closed-card texts with time, [Undo] on taken defaults | FounderOS · `decision-cards.ts` (`cardKeyboard`, `LATER_MS` → next 09:00 IST, `outcomeText`), `decision-loop.ts` (ForceReply handler); claude-agent-setup · `decision-bridge` `make_card`, `tracker:948` (DEFAULT TAKEN → result for the card) | Every ask answerable in 1 tap or 1 typed line, in one chat | decision-cards unit tests |
| 6 | Founder-ledger items (`founder-actions.md`, the 51-day Oplify asks) move to tracker blocked rows with a class and a default, so they get cards; `routine-verdict` stops reading the ledger | claude-agent-setup · `routine-verdict` (ledger read); one-time `tracker block` per item | 8 asks that exist only inside a 2,000-char message | `routine-verdict` test |
| 7 | Run-report step writes `claude-notify --kind log` and never restates an ask (an ask = `tracker block`). The `PROMOTE=tap` "Promotion ready" line is dropped | VPS skills (source in claude-agent-setup) · `project-run`, `bh-morning`, `bh-client`, `project-task`, `project-plan`, `telegram-triage`, `verify-after-deploy`, `agent-audit` SKILL.md "Report" steps | Covered by ★1 if a skill still calls plain `claude-notify`; this makes the intent explicit | `claude-notify` lint (★1) |
| 8 | Push fallback: no Telegram for `decision` (cards exist) or `ci` (agent work) | founderos-ui · `apps/bff/src/push/router.ts` (fallback block, lines 127–142) | 11 a day | `apps/bff/src/push/push.test.ts` |
| 9 | Agent-work notices become tracker rows for the builder, not messages: pr-watch red twice, pr-automerge body held, routine-autodeploy failed, routine-sweep hooks drift. The pr-watch "gave up after 48 h" notice becomes a digest line | claude-agent-setup · `routines/bin/pr-watch` (:92, :114, :131), `pr-automerge` (:157), `routine-autodeploy` (:142), `routine-sweep` (:95) | ≈ 3 a day, and the work reaches someone who can do it | Existing script tests |
| 10 | `decision-worker` auto-promotion line → `--kind log` (the digest shows "live"). "Deploy failed" (:145) becomes an urgent cause card `deploy-failed:<repo>` | claude-agent-setup · `routines/bin/decision-worker` :104, :145, :146 | 3.6 a day | decision-worker test |
| 11 | Format lint: `claude-notify --kind alert\|digest` refuses text that breaks §3 rules 1, 3 and 6, using the shared `PLAIN` regex list (move it to one file that `decision-bridge`, `tracker` and `claude-notify` all read) | claude-agent-setup · new shared regex file + `claude-notify` | Keeps the format from drifting back | `test_claude_notify.sh` |

## 7. Not verified, and guesses

- That Telegram has no tappable link to a message in a private bot chat is my understanding, NOT VERIFIED here. If it is wrong, the digest lines link straight to the cards and [Show my cards] is dropped.
- The "≈ 8 a day" target is a projection from this week's mix, not a measurement.
- The 7-day counts classify the source of `session` messages by the `repo` field and the first line. Task-builder reports (for example `feat-t…` repos) are counted under kind 1.
- I did not read the `bh-task` or `agent-audit` report steps line by line. They are assumed to follow `project-run` step 6.
