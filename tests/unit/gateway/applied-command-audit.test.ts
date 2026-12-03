/** T-43: the /applied command writes a self-reported audit row on real success only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ROW = { id: "11111111-2222-4333-8444-555555555555", company: "Acme", title: "Eng", profile_id: "pushkar-nl-tech", tenant_id: "t" };
const mockAudit = vi.fn(async (_d: unknown) => ({ written: true }));
const mockMark = vi.fn(async (_r: unknown): Promise<{ ok: boolean; already?: boolean }> => ({ ok: true, already: false }));

vi.mock("../../../src/db/queries.js", () => ({ writeAuditEntry: (d: unknown) => mockAudit(d), hasBeenAudited: async () => false }));
vi.mock("../../../src/gateway/jobhunt-buttons.js", async (orig) => ({ ...(await orig<object>()), markRowApplied: (r: unknown) => mockMark(r) }));
vi.mock("../../../src/gateway/jobhunt-row-ref.js", async (orig) => ({ ...(await orig<object>()), resolveRowRef: async () => ({ ok: true, row: ROW }) }));

const { handleApplied } = await import("../../../src/gateway/jobhunt-commands.js");
const ctx = () => ({ match: "1", reply: vi.fn(async () => undefined) });

describe("/applied audit", () => {
  beforeEach(() => {
    mockAudit.mockClear();
    mockMark.mockReset().mockResolvedValue({ ok: true, already: false });
  });

  it("audits a real change with surface command", async () => {
    await handleApplied(ctx() as never);
    expect((mockAudit.mock.calls[0]?.[0] as { payload: { via: string; surface: string } }).payload).toMatchObject({ via: "self-reported", surface: "command" });
  });

  it("audits nothing when the write failed", async () => {
    mockMark.mockResolvedValueOnce({ ok: false });
    await handleApplied(ctx() as never);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
