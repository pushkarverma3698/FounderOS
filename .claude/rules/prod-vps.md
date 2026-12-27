---
paths:
  - "deploy/**"
  - "scripts/**"
  - ".github/workflows/**"
  - "src/infra/**"
---

# Prod VPS: operating detail

The always-loaded rules (alias, never edit `/opt/founderos`) are in `AGENTS.md`. This file carries the detail.

- `ssh founderos-vps '<cmd>'` resolves to `founderos@95.217.162.12` (host `founder-os`) with key `~/.ssh/founderos_deploy`. `root@` login is denied.
- Passwordless sudo (`/etc/sudoers.d/founderos-nopasswd`): prefix privileged commands with `sudo -n`.
- Layout: project at `/opt/founderos`; `founderos.service` (systemd) runs the bot; `founderos-ollama` and `founderos-postgres` run under docker.
- Review checkouts go in `/opt/review/<repo>`. Run `scripts/telegram-probe.ts` from there, with env from `/opt/founderos/.env`.
- If `ssh founderos-vps` fails on a fresh machine, the operator adds the block from `deploy/ssh-config.founderos-vps.example` and holds the key.
- This is prod with no second gate. Read before you write; verify before destructive commands.
- After merging to `main`, watch the deploy and confirm prod moved: check `systemctl show founderos -p ActiveEnterTimestamp`, not `git rev-parse HEAD`.

## Rollback
- One command: `scripts/rollback-deploy.sh [sha]` (default: the commit before `origin/main`'s head). It checks the sha, then runs `gh workflow run deploy.yml -f ref=<sha>`. `DRY_RUN=1` only prints the command.
- `deploy.yml`'s `ref` input is empty on a normal push deploy. When set it must be a full 40-char sha that is an ancestor of `origin/main` (`scripts/verify-deploy-ref.sh`, checked on the runner for format and again in `deploy/deploy.sh`).
- A rollback lasts until the next push to `main` deploys main's head. Revert or fix forward right after.
- Confirm prod moved: `systemctl show founderos -p ActiveEnterTimestamp`.
- Database migrations are not undone. Roll back only to a sha whose schema the current DB still satisfies.
