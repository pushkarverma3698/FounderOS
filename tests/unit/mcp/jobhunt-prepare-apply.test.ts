/**
 * jobhunt_prepare_apply (T-27): flag off -> absent; flag on -> one pending request and no send; repeat call is idempotent;
 * the bot-side delivery shows a request once and closes stale ones.
 */
import { describe, it, expect, vi } from "vitest";
import { hubTools } from "../../../src/mcp/hub-server.js";
import { callJobhuntTool, type JobhuntDeps } from "../../../src/mcp/jobhunt-tools.js";
import { requestApply, type ApplyRequestDeps } from "../../../src/tools/jobhunt/apply-request.js";
import { deliverApplyRequests, type DeliveryDeps } from "../../../src/gateway/apply-request-delivery.js";
import type { JobApplication } from "../../../src/db/schema.js";
import type { ApplyRequestRow } from "../../../src/db/apply-request-queries.js";

const ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-01T10:00:00Z");
const row = (o: Partial<JobApplication> = {}): JobApplication =>
  ({ id: ID, profile_id: "pushkar-nl-tech", company: "Acme", title: "Engineer", url: "https://acme.example/1", applied_at: null, skipped_at: null, ...o }) as JobApplication;

/** An in-memory hitl table: the same pending-per-thread rule the real queries have. */
function store() {
  const rows: Array<{ interrupt_id: string; thread: string; expires_at: Date; status: string }> = [];
  const deps: ApplyRequestDeps = {
    now: () => NOW,
    pending: async (t) => rows.find((r) => r.thread === t && r.status === "pending") ?? null,
    create: async (thread, _p, expires_at) => { rows.push({ interrupt_id: `i${rows.length + 1}`, thread, expires_at, status: "pending" }); return `i${rows.length}`; },
    expire: async (id) => { const r = rows.find((x) => x.interrupt_id === id); if (r) r.status = "expired"; },
  };
  return { rows, deps };
}

describe("jobhunt_prepare_apply", () => {
  it("is absent with the flag off and present with it on", () => {
    expect(hubTools("all", false).map((t) => t.name)).not.toContain("jobhunt_prepare_apply");
    expect(hubTools("all", true).map((t) => t.name)).toContain("jobhunt_prepare_apply");
  });

  it("creates exactly one pending request and a repeat call adds none", async () => {
    const s = store();
    const deps: JobhuntDeps = { now: () => NOW, queue: async () => [], shortlist: async () => [], rowById: async () => row(), requestApply: (r) => requestApply(r, s.deps) };
    const first = await callJobhuntTool("jobhunt_prepare_apply", { row_id: ID }, deps);
    const second = await callJobhuntTool("jobhunt_prepare_apply", { row_id: ID }, deps);
    expect(JSON.stringify(first)).toContain("Queued for the founder");
    expect(JSON.stringify(second)).toContain("Already queued");
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]!.thread).toBe(`jobhunt-apply:${ID}`);
  });

  it("refuses an applied or skipped role, a role with no URL, and a bad id; writes nothing", async () => {
    const s = store();
    for (const r of [row({ applied_at: NOW }), row({ skipped_at: NOW }), row({ url: null })]) {
      expect((await requestApply(r, s.deps)).ok).toBe(false);
    }
    const deps: JobhuntDeps = { now: () => NOW, queue: async () => [], shortlist: async () => [], rowById: async () => null, requestApply: (r) => requestApply(r, s.deps) };
    expect((await callJobhuntTool("jobhunt_prepare_apply", { row_id: "nope!" }, deps) as { isError?: boolean }).isError).toBe(true);
    expect(s.rows).toHaveLength(0);
  });

  it("replaces an expired pending request instead of reusing it", async () => {
    const s = store();
    await requestApply(row(), s.deps);
    s.rows[0]!.expires_at = new Date(NOW.getTime() - 1);
    const r = await requestApply(row(), s.deps);
    expect(r).toMatchObject({ ok: true, created: true });
    expect(s.rows.map((x) => x.status)).toEqual(["expired", "pending"]);
  });
});

describe("apply request delivery", () => {
  const req = (o: Partial<ApplyRequestRow> = {}): ApplyRequestRow =>
    ({ interrupt_id: "i1", thread_id: `jobhunt-apply:${ID}`, status: "pending", telegram_msg_id: null, expires_at: new Date(NOW.getTime() + 3_600_000), ...o }) as ApplyRequestRow;
  function deps(o: Partial<DeliveryDeps> = {}) {
    const sent: string[] = [];
    const d: DeliveryDeps = {
      now: () => NOW, undelivered: async () => [req()], pending: async () => [req()], rowById: async () => row(),
      send: async (html) => { sent.push(html); return 77; }, delivered: vi.fn(async () => undefined), expire: vi.fn(async () => undefined), sentIds: new Set<string>(), ...o,
    };
    return { d, sent };
  }

  it("shows a request once with the Auto-Apply button and records the message", async () => {
    const { d, sent } = deps();
    await deliverApplyRequests(d);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Nothing is filled or sent yet");
    expect(d.delivered).toHaveBeenCalledWith("i1", 77);
    expect(d.expire).not.toHaveBeenCalled();
  });

  it("closes a request whose role is applied, and does not show it", async () => {
    const { d, sent } = deps({ rowById: async () => row({ applied_at: NOW }) });
    await deliverApplyRequests(d);
    expect(d.expire).toHaveBeenCalledWith("i1");
    expect(sent).toHaveLength(0);
  });

  it("leaves a request undelivered when the send fails, so the next pass retries", async () => {
    const { d } = deps({ send: async () => { throw new Error("telegram down"); } });
    await deliverApplyRequests(d);
    expect(d.delivered).not.toHaveBeenCalled();
  });
  it("does not re-send a card when recording its message id fails after the send worked", async () => {
    const { d, sent } = deps({ delivered: vi.fn(async () => { throw new Error("db down"); }) });
    await deliverApplyRequests(d);
    await deliverApplyRequests(d);
    expect(sent).toHaveLength(1);
    expect(d.delivered).toHaveBeenCalledTimes(1);
  });
});
