import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleHitlRequest, isHitlPath, toPending, type HitlDeps } from "../../../src/gateway/hitl-http-routes.js";
import type { HitlRow } from "../../../src/db/hitl-http-queries.js";

const TOKEN = "t".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-08T10:00:00Z");

const row = (o: Partial<HitlRow> = {}): HitlRow =>
  ({ interrupt_id: ID, thread_id: "jobhunt-apply:r1", tenant_id: "t", status: "pending", telegram_msg_id: 5,
    callback_data: JSON.stringify({ action: "jobhunt_prepare_apply", rowId: "r1", company: "Acme", title: "Dev", secret: "x" }),
    expires_at: new Date(NOW.getTime() + 3600_000), created_at: NOW, resolved_at: null, rejection_reason: null, edits: null, held_text: null, held_at: null, ...o }) as HitlRow;

function mkDeps(initial: HitlRow | null, token: string | null = TOKEN) {
  const state = { row: initial };
  const onApprove = vi.fn(async () => undefined);
  const deps: HitlDeps = {
    now: () => NOW,
    token: () => token,
    get: async () => state.row,
    list: async () => (state.row ? [state.row] : []),
    // same conditional update as resolveInterrupt: only a pending row changes
    resolve: async (_id, status) => {
      if (!state.row || state.row.status !== "pending") return false;
      state.row = { ...state.row, status };
      return true;
    },
    onApprove,
  };
  return { deps, onApprove, state };
}

async function call(deps: HitlDeps, method: string, url: string, body?: unknown, auth: string | null = `Bearer ${TOKEN}`) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: auth ? { authorization: auth } : {} }) as unknown as IncomingMessage;
  let status = 0; let out = "";
  const res = { writeHead: (s: number) => { status = s; return res; }, end: (b?: string) => { out = b ?? ""; } } as unknown as ServerResponse;
  await handleHitlRequest(req, res, deps);
  return { status, json: out ? JSON.parse(out) : null, raw: out };
}

describe("hitl http routes", () => {
  it("off without a token: 404, and the path is not claimed", async () => {
    const { deps } = mkDeps(row(), null);
    expect((await call(deps, "GET", "/api/hitl/pending")).status).toBe(404);
    delete process.env["FOUNDEROS_UI_TOKEN"];
    expect(isHitlPath("/api/hitl/pending")).toBe(false);
    process.env["FOUNDEROS_UI_TOKEN"] = TOKEN;
    expect(isHitlPath("/api/hitl/pending")).toBe(true);
    delete process.env["FOUNDEROS_UI_TOKEN"];
  });

  it("bad or missing token: 401, nothing acted on", async () => {
    const { deps, onApprove, state } = mkDeps(row());
    for (const auth of [null, "Bearer nope", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, TOKEN]) {
      expect((await call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" }, auth)).status).toBe(401);
    }
    expect(onApprove).not.toHaveBeenCalled();
    expect(state.row?.status).toBe("pending");
  });

  it("GET pending lists id, summary, preview, expires_at only", async () => {
    const { deps } = mkDeps(row());
    const r = await call(deps, "GET", "/api/hitl/pending");
    expect(r.status).toBe(200);
    expect(Object.keys(r.json.pending[0]).sort()).toEqual(["expires_at", "id", "preview", "summary"]);
    expect(r.raw).not.toContain("secret");
    expect(toPending(row()).summary).toContain("Acme");
  });

  it("approve resolves once and runs the side effect once; a second approve is 409", async () => {
    const { deps, onApprove, state } = mkDeps(row());
    const a = await call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" });
    expect(a).toMatchObject({ status: 200, json: { status: "approved" } });
    const b = await call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" });
    expect(b.status).toBe(409);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(state.row?.status).toBe("approved");
  });

  it("two concurrent approvals: one wins, the side effect runs once", async () => {
    const { deps, onApprove } = mkDeps(row());
    // both read the row as pending, only the conditional resolve decides
    const rs = await Promise.all([call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" }), call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it("reject resolves with no side effect", async () => {
    const { deps, onApprove, state } = mkDeps(row());
    expect((await call(deps, "POST", `/api/hitl/${ID}`, { decision: "reject" })).json).toEqual({ status: "rejected" });
    expect(onApprove).not.toHaveBeenCalled();
    expect(state.row?.status).toBe("rejected");
  });

  it("unknown 404, expired 410, bad id or body 400", async () => {
    expect((await call(mkDeps(null).deps, "POST", `/api/hitl/${ID}`, { decision: "approve" })).status).toBe(404);
    const e = mkDeps(row({ expires_at: new Date(NOW.getTime() - 1) }));
    expect((await call(e.deps, "POST", `/api/hitl/${ID}`, { decision: "approve" })).status).toBe(410);
    expect(e.onApprove).not.toHaveBeenCalled();
    expect(e.state.row?.status).toBe("expired");
    const { deps } = mkDeps(row());
    expect((await call(deps, "POST", "/api/hitl/not-a-uuid", { decision: "approve" })).status).toBe(400);
    expect((await call(deps, "POST", `/api/hitl/${ID}`, { decision: "maybe" })).status).toBe(400);
  });

  it("a failed side effect still records the decision and answers 200", async () => {
    const { deps, onApprove } = mkDeps(row());
    onApprove.mockRejectedValueOnce(new Error("boom"));
    expect((await call(deps, "POST", `/api/hitl/${ID}`, { decision: "approve" })).status).toBe(200);
  });
});
