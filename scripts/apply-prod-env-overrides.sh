#!/usr/bin/env bash
# THE single renderer of /opt/founderos/.env from GitHub Actions secrets.
# Called by deploy / stabilize / launch-gate workflows before running deploy
# scripts. deploy.yml must NOT render .env itself — a second inline render is
# how the TELEGRAM_TESTER_SESSION preservation drifted and got clobbered.
#
# Inputs (env vars forwarded by appleboy/ssh-action):
#   PROD_DOTENV          — base64-encoded full .env (required for DATABASE_URL)
#   GOOGLE_GENERATIVE_AI_API_KEY — AI Studio key for image-gen/web-search/gap-scanner
#                          (see src/tools/{image-gen,web-search,gap-scanner}.ts)
#   GCP_VERTEX_SA_KEY    — raw Vertex AI service-account JSON (primary model auth;
#                          once flipped, AGENT_MODEL pins to
#                          google-vertexai:gemini-2.5-flash — Vertex does NOT
#                          support AI Studio's "-latest" rolling aliases, live-
#                          verified 2026-08-29); written to
#                          $APP_DIR/secrets/google-vertex-sa.json
#   GCP_PROJECT_ID       — GCP project id the service account above belongs to
#   OPENROUTER_API_KEY   — free-tier fallback path key
#   LINKEDIN_ACCESS_TOKEN — optional override
#   LINKEDIN_AUTHOR_URN   — optional override
#   SLACK_BOT_TOKEN / SLACK_TEAM_ID — MCP bridge Slack server (optional)
#   MAC_WORKER_TOKEN     — bearer for /apply/mac-worker/* (unset = API answers 404)
#   LANGCHAIN_API_KEY    — LangSmith tracing (optional; sets LANGCHAIN_TRACING_V2=true when present)
set -euo pipefail

OVERRIDES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-/opt/founderos}"
cd "$APP_DIR"

# Runtime values OWNED BY THE BOX, never by the PROD_DOTENV snapshot:
# - TELEGRAM_TESTER_SESSION is written by an on-box re-login; rendering a stale
#   copy makes Telegram revoke the auth key (AUTH_KEY_DUPLICATED) every deploy.
#   The box value always wins.
# - Provisioned keys may postdate the PROD_DOTENV snapshot. The secret wins when
#   it has a NON-EMPTY value; the box value is preserved when the render would
#   otherwise DELETE or BLANK a working key. 2026-07-12: the post-#325 render
#   wiped on-box APIFY_TOKEN + STORAGE_*/AWS_* (S3 went LIVE→MISSING between
#   boots) because they were not listed here.
#   2026-08-01: PERSONAL_CV_DIR/PERSONAL_CV_PATH point at on-box files that only
#   exist on the VPS. Losing them does not fail loudly — every posting simply
#   scores 0 overlap and the ranked brief silently degrades to arbitrary order.
#   2026-09-28: GEMINI_THINKING_LEVEL is the rollback lever for Gemini thinking
#   (src/core/gemini-thinking.ts). Set on the box, it must survive the next deploy.
#   2026-09-29: TELEGRAM_ALLOWED_CHAT_IDS / TELEGRAM_ANSWER_ALL_CHAT_IDS /
#   TELEGRAM_OWNER_USER_ID are chat and user ids (src/gateway/chat-access.ts).
#   The repo is public, so they live on the box, not in git or the snapshot.
#   2026-10-02: JOBHUNT_CHAT_ID (the family jobs group, src/infra/telegram-send.ts) is the same kind of id.
#   Unset, the job lane falls back to the founder's chat, so a wiped value moves every job message back there.
#   AGENT_DISPATCH_BIN makes a filed issue start a job at once through fos-job.socket (src/tools/dispatch-tick.ts);
#   unset on prod until 2026-09-29, so #762 waited for the next 15-minute cron tick.
#   2026-10-06: AGENT_PIPELINE_V2 (coding pipeline switch) and ORACLE_ALLOWED_HOSTS are founder-set on the box;
#   the #941 deploy dropped both. Unset, the pipeline is off.
#   2026-10-16: APPLY_LINK_BASE_URL / APPLY_LINK_SECRET are created on the box (block at the end of this file).
#   The PROD_DOTENV snapshot never carries them, so without this a render would drop the secret and every
#   apply link already sent to the founder would stop verifying.
#   2026-10-05: COMPOSIO_API_KEY stays here only until the founder approves removing the COMPOSIO_* lines
#   from prod .env (Composio code is gone); delete it from this list in the same step.
PRESERVE_IF_MISSING="FIRECRAWL_API_KEY COMPOSIO_API_KEY GMAIL_BACKEND APIFY_TOKEN SCRAPE_BACKEND STORAGE_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY STORAGE_ENDPOINT_URL WEB_GATEWAY_TOKEN GWS_BIN MEM0_API_KEY REDIS_URL GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_LOCATION OFFICE_TURN_TIMEOUT_MS MCP_BRIDGE_ENABLED PERSONAL_CV_DIR PERSONAL_CV_PATH GEMINI_THINKING_LEVEL TELEGRAM_ALLOWED_CHAT_IDS TELEGRAM_ANSWER_ALL_CHAT_IDS TELEGRAM_OWNER_USER_ID JOBHUNT_CHAT_ID AGENT_DISPATCH_BIN AGENT_PIPELINE_V2 ORACLE_ALLOWED_HOSTS APPLY_LINK_BASE_URL APPLY_LINK_SECRET"

if [ -n "${PROD_DOTENV:-}" ]; then
  umask 077
  PRESERVE_SESSION=""
  if [ -f .env ]; then
    PRESERVE_SESSION="$(grep -E '^TELEGRAM_TESTER_SESSION=' .env | head -1 || true)"
  fi
  printf '%s' "$PROD_DOTENV" | base64 -d > .env.tmp
  if grep -q '^DATABASE_URL=' .env.tmp; then
    if [ -n "$PRESERVE_SESSION" ]; then
      grep -v -E '^TELEGRAM_TESTER_SESSION=' .env.tmp > .env.tmp2 || true
      printf '%s\n' "$PRESERVE_SESSION" >> .env.tmp2
      mv .env.tmp2 .env.tmp
      echo "==> Preserved on-box TELEGRAM_TESTER_SESSION across .env render"
    fi
    for key in $PRESERVE_IF_MISSING; do
      # "Missing" = absent OR present-but-empty: an empty snapshot line must not
      # clobber a provisioned box value (GWS_BIN= broke every gws probe with
      # execFile("") on 2026-07-12). Box values must themselves be non-empty.
      if ! grep -qE "^${key}=." .env.tmp && [ -f .env ]; then
        BOX_LINE="$(grep -E "^${key}=." .env | head -1 || true)"
        if [ -n "$BOX_LINE" ]; then
          grep -v -E "^${key}=" .env.tmp > .env.tmp2 || true
          mv .env.tmp2 .env.tmp
          printf '%s\n' "$BOX_LINE" >> .env.tmp
          echo "==> Preserved on-box ${key} (absent/empty in PROD_DOTENV)"
        fi
      fi
    done
    mv .env.tmp .env
    chmod 600 .env
    echo "==> Rendered .env from PROD_DOTENV"
  else
    rm -f .env.tmp
    echo "!! PROD_DOTENV invalid (no DATABASE_URL)" >&2
    exit 1
  fi
else
  echo "==> PROD_DOTENV not set; using existing .env on box"
fi

# Pin production model (same as deploy.yml). 2026-07-11: gemini-2.5-flash
# retired — the Google Generative Language API now 404s it for the founder's
# billing-enabled project ("no longer available to new users", verified live
# against every gemini-2.5-flash* id). gemini-flash-latest is Google's rolling
# alias to the current stable Flash model (resolved to gemini-3.5-flash at
# verification time) and is confirmed live with the current key.
# anthropic:claude-haiku-4-5 is unusable in prod — there is no ANTHROPIC_API_KEY,
# so it 401s on every message. 2026-07-13: gemini-flash-latest (→ gemini-3.5-flash)
# returned persistent 503 "high demand" all afternoon and the free-only fallback
# chain exhausted (429/402) — 14/15 turns died. gemini-3-flash-preview and
# gemini-3.1-flash-lite were live-verified serving + tool-calling on the founder's
# paid key (1K RPM/10K RPD and 4K RPM/150K RPD headroom), so they sit FIRST in the
# chain; FREE OpenRouter models stay as the last resort (founder directive: no
# paid OpenRouter fallback — same-key Gemini fallbacks are covered by paid quota).
# 2026-07-17: a prior edit replaced this chain with gemini-2.5-pro and
# gemini-2-flash — BOTH return 404 on the prod key (live-probed today), leaving
# one working fallback behind two dead ids during an active flash-latest 503
# storm. Restored the policy chain; gemini-3.1-flash-lite sits first because it
# probed 200 in 0.5s while gemini-3-flash-preview probed 200 in 39s (degraded).
# 2026-08-27: BOTH openrouter tail entries (meta-llama/llama-3.3-70b-instruct:free
# AND qwen/qwen3-next-80b-a3b-instruct:free) now 404 — OpenRouter deprecated their
# free tiers ("This model is currently unavailable for free... use this slug
# instead: <paid-id>"). That meant the entire OpenRouter half of the chain was
# dead: if both paid Gemini fallbacks failed (as in the 2026-07-13 503 storm),
# there was nothing left to fall back to. OPENROUTER_API_KEY also has a $0 credit
# balance right now, so only :free-suffixed slugs work at all. Replaced with
# nvidia/nemotron-3-super-120b-a12b:free and minimax/minimax-m2.7:free — both
# live-curl-verified today: 200 response, real tool_calls returned, cost=0. Free
# OpenRouter models rotate/deprecate without notice (this is that failure mode
# recurring) — re-verify with `scripts/probe-openrouter-free-models.ts` before
# trusting this list again.
# 2026-09-17: gemini-flash-latest (→ gemini-3.5-flash) is STILL the 2026-07-13
# failure — live-probed today, 2/2 calls returned 503 "high demand", not a
# one-off. gemini-2.5-flash is fully retired (404: "no longer available to new
# users"; Google's own error names gemini-3.8-flash as the replacement).
# Pinned AGENT_MODEL directly to gemini-3.8-flash instead of the rolling alias —
# live-probed 2/2 success, ~1-2s — so a future Google-side alias move can't
# silently reintroduce the 2026-07-13 storm again. AGENT_FALLBACK_MODELS is
# untouched: gemini-3.1-flash-lite still live-probes 200 today, so the existing
# chain's reasoning above still holds.
# JUDGE_MODEL added: the OpenRouter Nemotron judge crashes (undefined .message
# read on every call). google-genai:gemini-3.1-flash-lite live-probed 200 today
# — same slug already proven in AGENT_FALLBACK_MODELS, distinct from the
# AGENT_MODEL pin above so the judge isn't grading its own drafter's family.
# 2026-10-04: minimax/minimax-m2.7:free is no longer in OpenRouter's model list
# (checked against /api/v1/models) — dropped from the chain. Per-role pools and the
# worker primary come from the measured bench in docs/sessions/2026-10-04-model-pools.md:
# workers + synthesizer on ling-3.0-flash (30x cheaper per call, same valid-args score),
# planner primary UNCHANGED (gemini-3.8-flash is the only 36/36 model). Free models are
# fallbacks only. Planner primary review is due about 2026-10-11 (deepseek-v4.1-flash).
# 2026-10-08: the AI Studio key's prepaid credit ran out (every google-genai call
# returns 402), and the 10-07 chat audit found 2 of 10 founder asks answered right.
# Planner, workers and synthesizer move to Claude Sonnet 5.5 through OpenRouter
# ($2/M in, $10/M out; founder approved the heavy model). The judge moves to
# Gemini 3.6 Flash through OpenRouter, so it is not grading its own family. The
# shared fallback keeps only the free Nemotron slug: the Google-direct slugs are
# dead while the key is unfunded. Per-run caps rise to fit a 20-call read step
# on Sonnet (about 12K tokens a call). Golden set before/after: docs/sessions/2026-10-08-heavy-model-live-run.md.
# 2026-10-08 (AG-050): Sonnet moved the golden set from 53% to 53% at about $0.33 a turn, so
# the defaults go back to cheap models. The AI Studio key still returns 402 (probed at build
# time), so all three go through OpenRouter: planner gemini-3.8-flash, workers ling-3.0-flash,
# judge gemini-3.1-flash-lite (a different model from the drafter). Every fallback list is the
# free Nemotron slug only (founder rule: no paid fallback; tests/unit/agents/model-output-cap.test.ts
# fails on any slug without :free). Every model also carries MODEL_MAX_OUTPUT_TOKENS (default
# 4096, src/core/model-output-cap.ts), so OpenRouter stops reserving a 65K output window.
# 2026-12-25 (T-128): both inclusionai/ling-3.0-flash and nvidia/nemotron-3-super-120b-a12b:free
# are gone from OpenRouter /api/v1/models (404 on every CV tailoring row since 2026-12-23). Worker
# primary moves to a free tool-calling slug and all three fallback lists carry two distinct :free
# slugs from different vendors, verified live on /api/v1/models (check with `pnpm verify:models`).
# No paid fallback (AGENTS.md hard limit 4); paid ling-3.2-flash (~14x costlier) is not used.
grep -v -E '^(AGENT_MODEL|AGENT_FALLBACK_MODELS|JUDGE_MODEL|WORKER_AGENT_MODEL|WORKER_FALLBACK_MODELS|PLANNER_FALLBACK_MODELS|RUN_BUDGET_USD|RUN_BUDGET_TOKENS)=' .env > .env.patched || true
primary_model=openrouter:google/gemini-3.8-flash
worker_model=openrouter:nvidia/nemotron-3.5-lightning:free
fallback_models=openrouter:google/gemma-4-31b-it:free,openrouter:z-ai/glm-5.3:free
# SONNET_TRIAL: uncomment the next line to go back to Sonnet on planner and workers.
# primary_model=openrouter:anthropic/claude-sonnet-5.5; worker_model=openrouter:anthropic/claude-sonnet-5.5
{
  printf '%s\n' "AGENT_MODEL=$primary_model"
  printf '%s\n' "AGENT_FALLBACK_MODELS=$fallback_models"
  printf '%s\n' 'JUDGE_MODEL=openrouter:google/gemini-3.1-flash-lite'
  printf '%s\n' "WORKER_AGENT_MODEL=$worker_model"
  printf '%s\n' "WORKER_FALLBACK_MODELS=$fallback_models"
  printf '%s\n' "PLANNER_FALLBACK_MODELS=$fallback_models"
  printf '%s\n' 'RUN_BUDGET_USD=1.5'
  printf '%s\n' 'RUN_BUDGET_TOKENS=400000'
} >> .env.patched
mv .env.patched .env
chmod 600 .env
echo "==> Patched .env: AGENT_MODEL=$primary_model, WORKER_AGENT_MODEL=$worker_model, JUDGE_MODEL=openrouter:google/gemini-3.1-flash-lite, fallbacks=$fallback_models (free only)"
if [ "${SKIP_OPENROUTER_MODEL_CHECK:-0}" != "1" ] && command -v node >/dev/null 2>&1 && [ -f "$OVERRIDES_DIR/check-openrouter-models.ts" ]; then
  node --import tsx/esm "$OVERRIDES_DIR/check-openrouter-models.ts" "$OVERRIDES_DIR/apply-prod-env-overrides.sh" || \
    echo "!! OpenRouter model check failed (see above); a configured slug may be retired or non-free" >&2
fi

# Pin the job-sweep spend controls. Both were unset in production until
# 2026-08-05, and both defaulted quietly rather than loudly:
#
#   APIFY_PLAN unset  → currentPlan() falls back to "free". Correct for this
#     account today, so the ledger happened to be right — but the moment the plan
#     changes, every cost this system reports is silently wrong, which is exactly
#     what the cost module was written to stop. Pinned so it is a stated fact.
#
#   JOBHUNT_MONTHLY_CAP_USD unset → the sweep had no ceiling it could refuse to
#     cross. Apify is on the FREE plan with a $5 hard platform cap SHARED with the
#     research actors; on 2026-08-06 a single sweep spent $0.997 and produced
#     nothing, taking the cycle to $4.28 of $5. $2 leaves the research tools their
#     share. Raise it here, not on the box — a hand-edited .env is wiped by the
#     next PROD_DOTENV render.
#
#   AUTO_APPLY_SHADOW=on (founder decision 2026-11-14: prepare every role that passes all gates as soon as it is
#     caught). Shadow only: the pass opens and fills forms, routes each to a lane and reports. It never clicks
#     Submit and writes no cover letter, so it costs $0. Set to off here to stop it.
#   APPLY_EVENING_BATCH=on (founder approved 2026-11-15): one 19:00 Europe/Amsterdam message per profile listing the
#     roles still waiting on them (needs-you and hand-off). Sends nothing when nothing waits. Set to off to stop it.
#   AUTO_APPLY_SEND=on (founder asked 2026-11-15: "make it on so that it starts applying automatically"): the
#     server half of auto-send. A row still goes out only when the profile's /autoapply switch is on and
#     canAutoSend passes (no bot check, every answer approved, cap, 30-day company cooldown). Load limits for the
#     4-core VPS: one browser at a time (shadow-apply.ts), AUTO_APPLY_PREPARE_PER_RUN=5 forms per 30-min run,
#     AUTO_APPLY_DAILY_CAP=10 sends per profile per day. Set AUTO_APPLY_SEND=off here to stop every send.
#   SHADOW_RESOLVE_AGGREGATORS=on (T-35): Arbeitnow/Himalayas rows are resolved to the employer's own form before
#     preparing, instead of ending as an "aggregator page" hand-off.
#   AUTO_APPLY_SEND_RESOLVED=on (T-85): a resolved row goes through the same canAutoSend limits as a direct row.
#     canAutoSend also refuses a second send to the same employer posting URL within 30 days, whatever company
#     spelling the row carries (the guard that T-17 lacked). Set to off here to stop sending resolved rows.
#   JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA=1 (T-94, decided 2026-12-15 under the founder's "maximum automation"
#     delegation): a form whose only bot check is an invisible reCAPTCHA Enterprise may auto-send under the same
#     canAutoSend limits. A visible challenge still hands off; no solver is used. Set to 0 here to stop it.
#   JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA=1 (T-116, same policy as T-94): a form whose only bot check is hCaptcha
#     with no visible challenge may auto-send on JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS (*.lever.co,*.recruitee.com)
#     under the same canAutoSend limits. A visible challenge still hands off; no solver is used. Set to 0 here to stop it.
#   JOBHUNT_AUTOSEND_PASSIVE_DATADOME=1 (T-117, same policy as T-94/T-116): a SmartRecruiters form whose only bot check
#     is a non-visible captcha-delivery.com iframe (visibleChallenge=false) may auto-send under the same canAutoSend
#     limits. A visible iframe, interstitial, 403 block page, or unknown visibility still hands off; no solver, no stealth,
#     no fingerprint changes. Set to 0 here to stop it.
grep -v -E '^(APIFY_PLAN|JOBHUNT_MONTHLY_CAP_USD|AUTO_APPLY_SHADOW|APPLY_EVENING_BATCH|AUTO_APPLY_SEND|SHADOW_RESOLVE_AGGREGATORS|AUTO_APPLY_SEND_RESOLVED|AUTO_APPLY_PREPARE_PER_RUN|AUTO_APPLY_DAILY_CAP|JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA|JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA|JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS|JOBHUNT_AUTOSEND_PASSIVE_DATADOME)=' .env > .env.patched || true
{
  printf '%s\n' 'APIFY_PLAN=free'
  printf '%s\n' 'JOBHUNT_MONTHLY_CAP_USD=2.00'
  printf '%s\n' 'AUTO_APPLY_SHADOW=on'
  printf '%s\n' 'APPLY_EVENING_BATCH=on'
  printf '%s\n' 'AUTO_APPLY_SEND=on'
  printf '%s\n' 'SHADOW_RESOLVE_AGGREGATORS=on'
  printf '%s\n' 'AUTO_APPLY_SEND_RESOLVED=on'
  printf '%s\n' 'AUTO_APPLY_PREPARE_PER_RUN=5'
  printf '%s\n' 'AUTO_APPLY_DAILY_CAP=10'
  printf '%s\n' 'JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA=1'
  printf '%s\n' 'JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA=1'
  printf '%s\n' 'JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS=*.lever.co,*.recruitee.com'
  printf '%s\n' 'JOBHUNT_AUTOSEND_PASSIVE_DATADOME=1'
} >> .env.patched
mv .env.patched .env
chmod 600 .env
echo "==> Patched .env: APIFY_PLAN=free, JOBHUNT_MONTHLY_CAP_USD=2.00, AUTO_APPLY_SHADOW=on, APPLY_EVENING_BATCH=on, AUTO_APPLY_SEND=on (5/run, 10/day), SHADOW_RESOLVE_AGGREGATORS=on, AUTO_APPLY_SEND_RESOLVED=on, JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA=1, JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA=1 (*.lever.co,*.recruitee.com), JOBHUNT_AUTOSEND_PASSIVE_DATADOME=1"
# AI Studio key — forwarded from a GitHub secret so a PROD_DOTENV re-render can
# never wipe it. Still required: image-gen/web-search/gap-scanner call
# generativelanguage.googleapis.com directly with this key (not migrated to
# Vertex — see docs/plans/ for the scope boundary).
if [ -n "${GOOGLE_GENERATIVE_AI_API_KEY:-}" ]; then
  grep -v -E '^GOOGLE_GENERATIVE_AI_API_KEY=' .env > .env.patched || true
  printf 'GOOGLE_GENERATIVE_AI_API_KEY=%s\n' "$GOOGLE_GENERATIVE_AI_API_KEY" >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: GOOGLE_GENERATIVE_AI_API_KEY refreshed (image-gen/web-search/gap-scanner)"
fi

# Vertex AI service-account key — primary model auth (google-vertexai:
# provider, src/agents/model.ts). Forwarded from a GitHub secret so a
# PROD_DOTENV re-render can never wipe it (GOOGLE_APPLICATION_CREDENTIALS is
# also in PRESERVE_IF_MISSING above for the same reason — this block is what
# bootstraps it on the FIRST deploy, before there's an on-box value to
# preserve). There is no ambient gcloud/ADC fallback on this box: a missing or
# stale file here means the primary model fails loud with a clear "GOOGLE_
# APPLICATION_CREDENTIALS required" error (src/agents/model.ts buildModel),
# not a silent auth failure at the first real request.
if [ -n "${GCP_VERTEX_SA_KEY:-}" ]; then
  mkdir -p "$APP_DIR/secrets"
  chmod 700 "$APP_DIR/secrets"
  printf '%s' "$GCP_VERTEX_SA_KEY" > "$APP_DIR/secrets/google-vertex-sa.json"
  chmod 600 "$APP_DIR/secrets/google-vertex-sa.json"
  grep -v -E '^GOOGLE_APPLICATION_CREDENTIALS=' .env > .env.patched || true
  printf 'GOOGLE_APPLICATION_CREDENTIALS=%s/secrets/google-vertex-sa.json\n' "$APP_DIR" >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: GOOGLE_APPLICATION_CREDENTIALS refreshed (Vertex AI service account)"
fi
if [ -n "${GCP_PROJECT_ID:-}" ]; then
  grep -v -E '^(GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION)=' .env > .env.patched || true
  {
    printf 'GOOGLE_CLOUD_PROJECT=%s\n' "$GCP_PROJECT_ID"
    printf 'GOOGLE_CLOUD_LOCATION=us-central1\n'
  } >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: GOOGLE_CLOUD_PROJECT=$GCP_PROJECT_ID, GOOGLE_CLOUD_LOCATION=us-central1"
fi

# 2026-10-04: a key copied from the OpenRouter page carried a trailing U+2028 into the secret and
# every call returned 401 ("characters that cannot be sent in an HTTP header"). Keys are
# [A-Za-z0-9_-] only, so anything else is paste debris.
OPENROUTER_API_KEY="$(printf '%s' "${OPENROUTER_API_KEY:-}" | LC_ALL=C tr -cd 'A-Za-z0-9_-')"
if [ -n "${OPENROUTER_API_KEY:-}" ]; then
  grep -v -E '^OPENROUTER_API_KEY=' .env > .env.patched || true
  printf 'OPENROUTER_API_KEY=%s\n' "$OPENROUTER_API_KEY" >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: OPENROUTER_API_KEY refreshed (fallback path)"
fi

# LangSmith tracing — forwarded from a GitHub secret so it never depends on an
# on-box value existing first (unlike PRESERVE_IF_MISSING keys). Boot report
# (src/infra/boot-report.ts) flags this MISSING until both vars are set.
if [ -n "${LANGCHAIN_API_KEY:-}" ]; then
  grep -v -E '^(LANGCHAIN_API_KEY|LANGCHAIN_TRACING_V2)=' .env > .env.patched || true
  {
    printf 'LANGCHAIN_API_KEY=%s\n' "$LANGCHAIN_API_KEY"
    printf 'LANGCHAIN_TRACING_V2=true\n'
  } >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: LANGCHAIN_API_KEY + LANGCHAIN_TRACING_V2=true set (LangSmith tracing)"
fi

# Mac worker bearer (#1324): a GitHub secret, so a deploy never wipes it.
if [ -n "${MAC_WORKER_TOKEN:-}" ]; then
  grep -v -E '^MAC_WORKER_TOKEN=' .env > .env.patched || true
  printf 'MAC_WORKER_TOKEN=%s\n' "$MAC_WORKER_TOKEN" >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: MAC_WORKER_TOKEN set"
fi

# MCP bridge Slack secrets — separate GitHub secrets so they rotate without
# re-encoding the entire PROD_DOTENV blob. Appended only when set.
if [ -n "${SLACK_BOT_TOKEN:-}" ]; then
  grep -v -E '^(SLACK_BOT_TOKEN|SLACK_TEAM_ID)=' .env > .env.patched || true
  {
    printf 'SLACK_BOT_TOKEN=%s\n' "$SLACK_BOT_TOKEN"
    [ -n "${SLACK_TEAM_ID:-}" ] && printf 'SLACK_TEAM_ID=%s\n' "$SLACK_TEAM_ID"
  } >> .env.patched
  mv .env.patched .env
  chmod 600 .env
  echo "==> Patched .env: SLACK_BOT_TOKEN + SLACK_TEAM_ID set"
fi

# LinkedIn direct API — separate secrets so founder can update without re-encoding PROD_DOTENV.
if [ -n "${LINKEDIN_ACCESS_TOKEN:-}" ] || [ -n "${LINKEDIN_AUTHOR_URN:-}" ]; then
  grep -v -E '^(LINKEDIN_ACCESS_TOKEN|LINKEDIN_AUTHOR_URN|LINKEDIN_BACKEND)=' .env > .env.patched || true
  mv .env.patched .env
  if [ -n "${LINKEDIN_ACCESS_TOKEN:-}" ]; then
    printf 'LINKEDIN_ACCESS_TOKEN=%s\n' "$LINKEDIN_ACCESS_TOKEN" >> .env
    echo "==> Patched .env: LINKEDIN_ACCESS_TOKEN set"
  fi
  if [ -n "${LINKEDIN_AUTHOR_URN:-}" ]; then
    printf 'LINKEDIN_AUTHOR_URN=%s\n' "$LINKEDIN_AUTHOR_URN" >> .env
    echo "==> Patched .env: LINKEDIN_AUTHOR_URN set"
  fi
  printf '%s\n' 'LINKEDIN_BACKEND=direct' >> .env
  chmod 600 .env
fi

# Static-site serving defaults — survive every .env re-render so deploy_static_site
# publishes into the nginx-served /var/www tree with a public URL (not 127.0.0.1).
# Only injected when absent, so an explicit PROD_DOTENV value still wins.
if ! grep -q '^STATIC_SITE_PUBLIC_BASE_URL=' .env; then
  printf 'STATIC_SITE_PUBLIC_BASE_URL=http://YOUR_VPS_IP\n' >> .env
  echo "==> Patched .env: STATIC_SITE_PUBLIC_BASE_URL default"
fi
if ! grep -q '^STATIC_SITE_HOME_ROOT=' .env; then
  printf 'STATIC_SITE_HOME_ROOT=/var/www\n' >> .env
  echo "==> Patched .env: STATIC_SITE_HOME_ROOT default"
fi

# Apply link (2026-10-16): the jobs bot serves /apply/<token>, and the founder opens it from a phone over
# public Tailscale Funnel (scripts/infra/apply-link-funnel.sh, run by deploy/deploy.sh).
# Both values are created on the box ONCE and never overwritten: a present, non-empty value always wins
# (a present-but-empty line counts as missing, like PRESERVE_IF_MISSING). Neither failure aborts the render;
# the app refuses to mint links while either value is unset, which is the loud direction.
#   APPLY_LINK_BASE_URL  https://<this node's MagicDNS name>, read from `tailscale status --json`.
#   APPLY_LINK_SECRET    random signing key. It is generated into a variable and appended with printf
#                        (a builtin, so it never reaches argv or a log); the echo line below does not print it.
if ! grep -qE '^APPLY_LINK_BASE_URL=.' .env; then
  if APPLY_LINK_BASE_URL_NEW="$(bash "$OVERRIDES_DIR/infra/apply-link-funnel.sh" --print-base-url)" && [ -n "$APPLY_LINK_BASE_URL_NEW" ]; then
    (umask 077; grep -v -E '^APPLY_LINK_BASE_URL=' .env > .env.patched || true)
    printf 'APPLY_LINK_BASE_URL=%s\n' "$APPLY_LINK_BASE_URL_NEW" >> .env.patched
    mv .env.patched .env
    chmod 600 .env
    echo "==> Patched .env: APPLY_LINK_BASE_URL=$APPLY_LINK_BASE_URL_NEW"
  else
    echo "!! APPLY_LINK_BASE_URL not set (could not read the tailscale DNS name, reason above); apply links stay off" >&2
  fi
  unset APPLY_LINK_BASE_URL_NEW
fi
if ! grep -qE '^APPLY_LINK_SECRET=.' .env; then
  if command -v openssl >/dev/null 2>&1 && APPLY_LINK_SECRET_NEW="$(openssl rand -hex 32)" && [ -n "$APPLY_LINK_SECRET_NEW" ]; then
    (umask 077; grep -v -E '^APPLY_LINK_SECRET=' .env > .env.patched || true)
    printf 'APPLY_LINK_SECRET=%s\n' "$APPLY_LINK_SECRET_NEW" >> .env.patched
    mv .env.patched .env
    chmod 600 .env
    echo "==> Patched .env: APPLY_LINK_SECRET generated (value not shown)"
  else
    echo "!! APPLY_LINK_SECRET not generated (openssl missing or failed); apply links stay off" >&2
  fi
  unset APPLY_LINK_SECRET_NEW
fi
chmod 600 .env
