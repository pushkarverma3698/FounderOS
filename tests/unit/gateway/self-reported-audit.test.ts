/**
 * T-43: the founder's own "I applied" (command, button) writes an audit row on real success only, as `self-reported`.
 * The hand-off page path is covered in apply-handoff-routes.test.ts; the machine send paths in apply-submit.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ROW = { id: "11111111-2222-4333-8444-555555555555", company: "Acme", title: "Eng", profile_id: "pushkar-nl-tech", tenant_id: "t" };
const mockAudit = vi.fn(async (_d: unknown) => ({ written: true }));
const mockMark = vi.fn(async (_r: unknown): Promise<{ ok: boolean; already?: boolean }> => ({ ok: true, already: false }));

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/db/queries.js", () => ({ writeAuditEntry: (d: unknown) => mockAudit(d), hasBeenAudited: async () => false }));
vi.mock("../../../src/db/apply-queries.js", () => ({ getApplicationById: async () => ROW }));
vi.mock("../../../src/gateway/jobhunt-buttons.js", async (orig) => ({ ...(await orig<object>()), markRowApplied: (r: unknown) => mockMark(r), markRowSkipped: vi.fn() }));
vi.mock("../../../src/gateway/jobhunt-row-ref.js", async (orig) => ({ ...(await orig<object>()), resolveRowRef: async () => ({ ok: true, row: ROW }) }));
vi.mock("../../../src/gateway/auto-apply.js", () => ({ handleAutoApplyCallback: async () => false }));
vi.mock("../../../src/gateway/autoapply-command.js", () => ({ parseAutoApplyCallback: () => null, handleAutoApplyTap: vi.fn() }));
vi.mock("../../../src/gateway/jobhunt-commands.js", () => ({ draftRow: vi.fn() }));

const { markAppliedSelfReported } = await import("../../../src/gateway/self-reported-audit.js");
const { handleJobCallback } = await import("../../../src/gateway/jobhunt-callbacks.js");

describe("self-reported applied audit", () => {
  beforeEach(() => {
    mockAudit.mockClear();
    mockMark.mockReset().mockResolvedValue({ ok: true, already: false });
  });

  it("writes one apply-submit row with via self-reported when the row changed", async () => {
    await markAppliedSelfReported(ROW as never, "command");
    const d = mockAudit.mock.calls[0]?.[0] as { action: string; idempotency_key: string; payload: Record<string, unknown> };
    expect(d.action).toBe("job_application_submitted");
    expect(d.idempotency_key).toBe(`apply-submit:${ROW.id}`);
    expect(d.payload).toMatchObject({ via: "self-reported", surface: "command" });
  });

  it("writes nothing for a repeat tap or a failed write, and survives an audit failure", async () => {
    mockMark.mockResolvedValueOnce({ ok: true, already: true });
    await markAppliedSelfReported(ROW as never, "button");
    mockMark.mockResolvedValueOnce({ ok: false });
    await markAppliedSelfReported(ROW as never, "button");
    expect(mockAudit).not.toHaveBeenCalled();
    mockAudit.mockRejectedValueOnce(new Error("db down"));
    expect((await markAppliedSelfReported(ROW as never, "button")).ok).toBe(true);
  });

  it("the 'I applied' button path writes the audit row (surface button)", async () => {
    const answerCallbackQuery = vi.fn(async () => undefined);
    const ctx = {
      callbackQuery: { data: `jh:a:${ROW.id}`, message: {} },
      answerCallbackQuery,
      editMessageReplyMarkup: vi.fn(async () => undefined),
      reply: vi.fn(async () => undefined),
    };
    expect(await handleJobCallback(ctx as never)).toBe(true);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect((mockAudit.mock.calls[0]?.[0] as { payload: { surface: string } }).payload.surface).toBe("button");
  });
});
