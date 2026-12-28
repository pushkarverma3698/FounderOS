/** Files sent from memory (T-145): one as a document, more as an album, and the founder's chat when the group is gone. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ sendDocument: vi.fn(), sendMediaGroup: vi.fn() }));
vi.mock("grammy", () => ({
  Bot: class {
    api = calls;
  },
  InputFile: class {
    constructor(readonly data: Buffer, readonly filename: string) {}
  },
}));

import { env } from "../../../src/core/config.js";
import { sendDocuments } from "../../../src/infra/telegram-send.js";

const GROUP = "-1009876543210";
const file = (name: string) => ({ name, data: Buffer.from("%PDF-") });
beforeEach(() => {
  vi.stubEnv("JOBHUNT_CHAT_ID", GROUP);
  calls.sendDocument.mockReset().mockResolvedValue({});
  calls.sendMediaGroup.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe("sendDocuments", () => {
  it("sends two files as one silent album, in order, under their names", async () => {
    await sendDocuments([file("cv.pdf"), file("letter.pdf")]);
    const [chat, media, options] = calls.sendMediaGroup.mock.calls[0]!;
    expect(chat).toBe(GROUP);
    expect(media).toMatchObject([{ type: "document", media: { filename: "cv.pdf" } }, { type: "document", media: { filename: "letter.pdf" } }]);
    expect(options).toEqual({ disable_notification: true });
    expect(calls.sendDocument).not.toHaveBeenCalled();
  });

  it("sends one file as a document, and nothing for none", async () => {
    await sendDocuments([file("cv.pdf")]);
    await sendDocuments([]);
    expect(calls.sendDocument).toHaveBeenCalledTimes(1);
    expect(calls.sendDocument).toHaveBeenCalledWith(GROUP, expect.objectContaining({ filename: "cv.pdf" }), { disable_notification: true });
    expect(calls.sendMediaGroup).not.toHaveBeenCalled();
  });

  it("uses the founder's chat when the group cannot be reached, and passes any other failure on", async () => {
    calls.sendDocument.mockRejectedValueOnce(Object.assign(new Error("kicked"), { error_code: 403, description: "Forbidden: bot was kicked" }));
    await sendDocuments([file("cv.pdf")]);
    expect(calls.sendDocument.mock.calls.map((c) => c[0])).toEqual([GROUP, env.TELEGRAM_CHAT_ID]);
    calls.sendDocument.mockRejectedValueOnce(new Error("network"));
    await expect(sendDocuments([file("cv.pdf")])).rejects.toThrow("network");
  });
});
