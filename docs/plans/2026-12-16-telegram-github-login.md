# Sign the server's GitHub CLI in from Telegram

**Status:** Asked for by the founder 2026-12-16 ("add a sign in feature via telegram just like the claude sign in feature"). Pattern: `2026-12-14-telegram-claude-login.md`.

## Problem
On 2026-12-16 from 00:29 UTC every push from the VPS and the laptop failed with `remote: You must verify your email address` (HTTP 403). The tokens were valid, so `gh auth status` showed green while every routine that pushed failed. Nothing told him, and renewing a GitHub login on the server needs a terminal.

This feature does two things:
- `/github` shows whether GitHub really accepts work from the server: the token works and a push would be accepted.
- When the routine account's token is missing or refused, he signs it in from his phone. GitHub's device flow means he types a short code on github.com and pastes nothing back.

It cannot fix an unverified email. Only he can do that on github.com, so `/github` names the exact fix.

## What he sees (his private chat with the bot only)
1. `/github` replies with one line per server account (`claude-agent` runs the routines, `founderos` runs the bot):
   - `claude-agent: pushkarverma3698, pushes OK`
   - or `claude-agent: GitHub refuses pushes: the account email is not verified. Open github.com/settings/emails, tap Resend, then the link in Gmail.`
   - or `claude-agent: not signed in`, with a "Sign in claude-agent" button.
   The button also shows when the account is signed in, labelled "Sign in again".
2. Sign in: the bot sends the 8-character code (`ABCD-1234`, monospace, tap to copy), a button that opens `https://github.com/login/device`, and "Enter the code within 15 minutes".
3. When GitHub confirms: `Signed in as pushkarverma3698. Pushes OK.` Or one plain sentence saying what went wrong and what to do.

## Socket contract
`/run/gh-login.sock`, systemd socket activation (`Accept=yes`), group `users`, 0660. The service runs as `claude-agent` and signs in only `claude-agent`'s gh. The `founderos` account keeps its own token: the bot reads its status in-process, since it runs as that user. Test override: `GH_LOGIN_SOCKET` (bot). One JSON object per line, UTF-8, at most 8 KB a line. One connection carries one request.

Request `{"op":"status"}` → `{"event":"status","accounts":[{"account":"claude-agent","login":"…"|null,"tokenOk":bool,"push":"ok"|"email_unverified"|"denied"|"no_token"|"error"}]}`, then close.

Request `{"op":"login"}` →
- `{"event":"code","userCode":"ABCD-1234","url":"https://github.com/login/device","expiresInSec":900}`
- final, then close: `{"event":"done","login":"pushkarverma3698","push":"ok"|"email_unverified"|…}` or `{"event":"failed","reason":"<r>"}`, where r is `bad_request`, `busy`, `unavailable`, `expired`, `denied` (he refused on GitHub), `wrong_account` (signed in as another GitHub user) or `not_saved`.
Closing the connection from the client cancels the attempt and kills the child.

## Server rules
- Run `gh auth login --hostname github.com --git-protocol https --web --scopes workflow` with `GH_CONFIG_DIR` set to a fresh private temp dir and `GH_TOKEN`/`GITHUB_TOKEN` unset. Read the one-time code from its output (stdout and stderr). Answer its "Press Enter" prompt. Never let it open a browser (`BROWSER=true` or equivalent).
- After it exits 0, `gh api user --jq .login` in the temp dir must equal the expected login, `pushkarverma3698` (a fixed constant). Otherwise `wrong_account`, and the live config stays untouched.
- Install: copy the temp `hosts.yml` over `~claude-agent/.config/gh/hosts.yml` through a 0600 sibling, fsync and rename. Keep the old file. Afterwards `gh auth status` on the live config must pass, or the old file goes back and the answer is `not_saved`. Run `gh auth setup-git` once. Remove the temp dir on every path, signals included.
- Push probe: `git push --dry-run` of HEAD to a ref that does not exist (for example `refs/heads/zz-push-probe`) on a fixed repo (`pushkarverma3698/founderos-tracker`). A dry run still asks the server, so it checks the account email and push rights without writing anything. `You must verify your email address` maps to `email_unverified`; another 403 maps to `denied`.
- One attempt at a time (flock). Hard limit 15 minutes plus systemd `RuntimeMaxSec`.
- Never log the user code, a token or an email. stderr (the journal) gets the account, the event and the reason.
- `claude-auth-check` (daily) adds the same push probe and, when it fails, the line `GitHub: <reason>. Send /github here.`

## Bot rules
- Founder's private chat only: sender and chat must both be the owner. Anywhere else `/github` answers one line and does nothing.
- One open attempt. A new sign-in closes the previous one. A sign-in is not a text-paste flow, so no text handler changes.
- Every message of this flow goes out inside `screenQuiet`.
- If the socket is missing, refuses or stays silent, the bot answers "The server's GitHub sign-in helper is not answering". It never hangs.

## Out of scope
Fixing an unverified email, PATs, changing scopes beyond gh's defaults plus `workflow`, signing in the `founderos` account.
