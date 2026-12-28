/** /funded (T-138): founder only, one run at a time, shared with the 09:10 cron. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const job = vi.hoisted(() => vi.fn<() => Promise<null>>());
vi.mock("../../../src/jobs/funded-digest.js", async (orig) => ({ ...(await orig<object>()), runFundedDigestJob: job }));
vi.mock("../../../src/infra/screen-log.js", () => ({ noteFounderText: vi.fn(async () => true), installScreenCapture: vi.fn(), screenQuiet: async <T>(fn: () => Promise<T>): Promise<T> => fn() }));

const { registerJobsHandlers } = await import("../../../src/jobs/bot.js");
const { JOBS_CRONS } = await import("../../../src/jobs/scheduler.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");

const OWNER = 6_000_001;
const GROUP = -5_000_001;
type Handler = (ctx: unknown) => Promise<void>;
const commands = new Map<string, Handler>();
const bot = { use: vi.fn(), command: (n: string, h: Handler) => commands.set(n, h), on: vi.fn(), catch: vi.fn() };
registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), allowedChatIds: String(GROUP), ownerUserId: String(OWNER) }));

async function send(from = OWNER, chat = { id: OWNER, type: "private" }): Promise<string> {
  const reply = vi.fn(async (_text: string) => ({ message_id: 1 }));
  await commands.get("funded")?.({ chat, from: { id: from }, reply });
  expect(reply).toHaveBeenCalledTimes(1);
  return reply.mock.calls[0]?.[0] ?? "";
}
const cron = () => JOBS_CRONS.find((c) => c.name === "funded-startups-digest")!.run();

describe("/funded", () => {
  let finish: (v: null) => void;
  beforeEach(() => {
    job.mockReset().mockImplementation(() => new Promise<null>((resolve) => (finish = resolve)));
  });

  it("answers before the job finishes, and a second /funded or the cron starts no second run", async () => {
    expect(await send()).toContain("arrives in a few minutes");
    expect(await send()).toContain("already running");
    await cron();
    expect(job).toHaveBeenCalledTimes(1);
    finish(null);
    await new Promise((r) => setImmediate(r));
    const again = cron();
    expect(job).toHaveBeenCalledTimes(2);
    expect(await send()).toContain("already running");
    finish(null);
    await again;
  });

  it("runs nothing for anyone else, or for the founder in a group", async () => {
    expect(await send(6_000_002, { id: 6_000_002, type: "private" })).toContain("Only the founder");
    expect(await send(OWNER, { id: GROUP, type: "group" })).toContain("Only the founder");
    expect(job).not.toHaveBeenCalled();
  });

  it("can run again after a run that failed", async () => {
    job.mockRejectedValueOnce(new Error("boom"));
    await send();
    await new Promise((r) => setImmediate(r));
    expect(await send()).toContain("arrives in a few minutes");
    finish(null);
    await new Promise((r) => setImmediate(r));
  });
});
