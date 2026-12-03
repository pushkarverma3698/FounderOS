/**
 * founderos-app decision queue client (T-37)
 * ==========================================
 * POST /decisions with the tenant-bound system token (founderos-app docs/callbacks.md). `(source, external_id)` is
 * the app's idempotency key, so a repeat post returns 200 with the same decision. The token is only ever sent as
 * the Authorization header; it is never logged and never in an error message.
 */

export interface DecisionPost {
  readonly source: string;
  readonly external_id: string;
  readonly title: string;
  readonly reason: string;
  readonly options: readonly string[];
  readonly default_option: string;
  readonly risk_class: "send";
  readonly expires_at: string;
}

export type PostResult = { readonly ok: true; readonly created: boolean } | { readonly ok: false; readonly reason: string };

const TIMEOUT_MS = 8_000;

export async function postDecision(
  cfg: { readonly baseUrl: string; readonly token: string },
  body: DecisionPost,
  fetchFn: typeof fetch = fetch,
): Promise<PostResult> {
  try {
    const res = await fetchFn(`${cfg.baseUrl}/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 201 || res.status === 200) return { ok: true, created: res.status === 201 };
    return { ok: false, reason: `app answered ${res.status}` };
  } catch (err) {
    // allow-failopen: the caller falls back to today's Telegram message, so a hand-off is never lost.
    return { ok: false, reason: `app unreachable (${(err as Error).name})` };
  }
}
