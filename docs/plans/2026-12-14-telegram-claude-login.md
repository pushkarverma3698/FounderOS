# Sign the server's Claude accounts in from Telegram

**Status:** Approved by the founder 2026-12-14 ("build the telegram sign in").

## Problem
Phone sessions (Remote Control) need each account's normal Claude login, which ends about once a month. Renewing it needs a terminal. The 1-year setup-token cannot start Remote Control.

## What he sees (his private chat with the bot only)
1. `/login` lists main, alt and alt2: email, and "signed in until 23 Dec" or "ended". One button per account. `/login main` skips the list.
2. The bot answers with the email to use, a button that opens the sign-in page, and "Paste the code here within 10 minutes".
3. He pastes the code. The bot deletes that message at once and says "Signing in…".
4. The bot says: signed in until <date>, and what happened to the phone sessions. Or one plain sentence saying what went wrong and what to do.
The daily account check says "send /login main here" instead of naming a terminal command.

## Facts checked on the server, 2026-12-14 (Claude 2.1.332)
- `claude auth login --claudeai --email <e>` works over plain pipes, no terminal. Stdout: `…visit:\nhttps://claude.ai/oauth/authorize?…\nPaste code here if prompted > `, then it waits on stdin.
- Code without `#`: prints "That doesn't look like the full code…" and keeps waiting.
- Rejected code: prints "Couldn't log in: …", exit 1. A rejected code leaves an existing `.credentials.json` untouched.
- `claude auth status --json` gives `loggedIn`, `email`, `loginExpiresAt` (exit 1 when signed out). With CLAUDE_CODE_OAUTH_TOKEN set it would describe the token, so unset it.
- Expected email: `oauthAccount.emailAddress`. main uses `/home/claude-agent/.claude.json` and credentials in `/home/claude-agent/.claude/`; altN has both in `/home/claude-agent/.claude-altN/`.
- Credentials: `<config dir>/.credentials.json`, mode 0600, login under the key `claudeAiOauth`. Other keys may exist and must survive.
- founderos.service has NoNewPrivileges, so the bot cannot sudo. Hence a socket.
- claude-agent may run `sudo -n systemctl`. Bot user and claude-agent share the group `users`.

## Socket contract
`/run/claude-login.sock`, systemd socket activation (`Accept=yes`), group `users`, 0660, service runs as claude-agent. Override for tests: `CLAUDE_LOGIN_SOCKET` (bot). One JSON object per line, UTF-8, at most 8 KB a line. One connection is one request.

Request `{"op":"status"}` → `{"event":"status","accounts":[{"profile":"main","email":"…"|null,"loggedIn":false,"loginExpiresAt":null|"ISO"}]}`, then close.

Request `{"op":"login","profile":"main"}` →
- `{"event":"link","url":"https://claude.ai/…","email":"…","expiresInSec":600}`
- client sends `{"op":"code","code":"…"}`
- `{"event":"incomplete"}`: code had no `#`; the attempt stays open, the client may send another
- final, then close: `{"event":"done","loginExpiresAt":"ISO"|null,"restarted":2,"busy":0}` or `{"event":"failed","reason":"<r>"}` with r one of `bad_request`, `busy` (another attempt on this profile), `unavailable` (claude gave no link, or an internal error), `rejected` (code refused), `wrong_account` (signed in as another email), `expired` (10 minutes passed), `not_saved`.
Client closing the connection cancels the attempt and kills the child.

## Server rules
- The login runs in a fresh private temp config dir, never in the live profile. Only after `auth status` there shows `loggedIn` and the expected email (case-insensitive) is `claudeAiOauth` merged into the live `.credentials.json`: write a 0600 sibling, fsync, rename. Temp dir removed on every path, signals included.
- wrong_account: live login untouched, temp login removed (`claude auth logout` in the temp dir, best effort).
- After the write, `auth status` on the live profile must show loggedIn, else `not_saved` and the previous file is put back.
- Restart `claude-remote@<profile>:*`: all of them when the old login had ended; otherwise only those with no session under them (the test in claude-remote-update), counting the others as `busy`. Never touch claude-bgd.
- One attempt per profile (flock). Hard limit 10 minutes, plus systemd RuntimeMaxSec.
- The URL must be https on claude.ai, claude.com or console.anthropic.com. Profile comes only from the fixed list.
- Never log the code, the URL, a token or an email. stderr (journal) gets profile, event and reason.

## Bot rules
- Founder's private chat only: sender and chat must both be the owner. Anywhere else /login answers one line and does nothing.
- One open attempt. A new /login closes the previous one.
- The code check runs before every other text handler, and before any log or noteFounderText. While an attempt is open, a single token of 20+ characters is the code. With none open, a token shaped like a code (`x#y`, both long) is deleted and answered "that sign-in is over, send /login". Other text goes on to the old handlers.
- Delete the code message whether or not it worked. If deletion fails, say so: "delete it yourself".
- Every message of this flow is sent inside screenQuiet. The code, URL and email never reach a log.
- No socket, refused or silent: "The server's sign-in helper is not answering", never a hang.

## Out of scope
Adding accounts, making 1-year tokens, entering his password, changing which email belongs to a profile.
