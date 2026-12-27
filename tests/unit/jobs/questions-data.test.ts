import { createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { handleQuestions } from "../../../src/gateway/questions-api.js";
import { labelsFromReason, loadQuestionSources, openQuestionsFor } from "../../../src/gateway/questions-data.js";
import { answerVersion, readAnswerState } from "../../../src/tools/jobhunt/answer-store.js";
import { applyProfilePathFor } from "../../../src/tools/jobhunt/apply-profile.js";

describe("questions-data", () => {
  it("reads the labels out of a lane reason, ignoring the (+N more) tail", () => {
    expect(labelsFromReason("3 required question(s) unanswered: A; B; C (+2 more)")).toEqual(["A", "B", "C"]);
    expect(labelsFromReason("Greenhouse emails a confirmation code at submit; you type it in")).toEqual([]);
  });

  it("prefers the snapshot's required questions (with types) over the clipped reason", async () => {
    const snap = { summary: { unanswered: [{ label: "Full question text", required: true, fieldType: "text" }, { label: "Optional one", required: false, fieldType: "text" }] } };
    const out = await loadQuestionSources(
      "p",
      new Date(0),
      {
        rows: async () => [{ id: "a", company: "Acme", reason: "2 required question(s) unanswered: Full qu…; X" }, { id: "b", company: "Birch", reason: "1 required question(s) unanswered: Only reason" }],
        snapshot: ((id: string) => (id === "a" ? snap : null)) as never,
      },
    );
    expect(out).toEqual([
      { rowId: "a", company: "Acme", label: "Full question text", fieldType: "text" },
      { rowId: "b", company: "Birch", label: "Only reason" },
    ]);
  });

  it("T-123: drops profile-answerable questions and deduplicates remaining needs-founder questions across rows", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fos-qdata-"));
    const prev = process.env["APPLY_PROFILE_PATH"];
    try {
      const profilePath = path.join(dir, "apply-profile.json");
      await fs.writeFile(
        profilePath,
        JSON.stringify({
          first_name: "Test",
          last_name: "Candidate",
          email: "test@example.test",
          phone: "+91 90000 00000",
          answers: {
            location_city: "Mohali",
            location_country: "India",
            work_authorization: "requires-sponsorship",
            notice_period_days: 0,
            auto_consent: true,
          },
        }),
      );
      process.env["APPLY_PROFILE_PATH"] = profilePath;

      const open = await openQuestionsFor("pushkar-nl-tech", new Date("2026-12-22T00:00:00Z"), {
        rows: async () => [
          {
            id: "r1",
            company: "Manychat",
            reason:
              "4 required question(s) unanswered: Do you have EU citizenship?; Do you need Visa sponsorship from your employer in order to move to the Netherlands?; How did you hear about Manychat?; Data Consent",
          },
          {
            id: "r2",
            company: "ClanX",
            reason: "3 required question(s) unanswered: Location; Is your notice period negotiable? *; Current CTC",
          },
          {
            id: "r3",
            company: "OtherCo",
            reason: "2 required question(s) unanswered: Current CTC *; Describe a time you scaled a service",
          },
        ],
        snapshot: () => null,
      });

      expect(open.profileFields).toEqual([]);
      expect(open.questions.map((q) => ({ key: q.key, roles: q.roles }))).toEqual([
        { key: "current ctc", roles: 2 },
        { key: "describe a time you scaled a service", roles: 1 },
        // r2 has no snapshot, so "Location" is untyped (maybe a closed list): it stays until the real control is known.
        { key: "location", roles: 1 },
      ]);
      expect(open.blockedRoles).toBe(2);
    } finally {
      if (prev === undefined) delete process.env["APPLY_PROFILE_PATH"];
      else process.env["APPLY_PROFILE_PATH"] = prev;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("T-123 review: authorized-no-sponsorship EU citizenship and unset-auto_consent Data Consent stay unblockable via /questions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fos-qdata-rev-"));
    const prev = process.env["APPLY_PROFILE_PATH"];
    try {
      const profilePath = path.join(dir, "apply-profile.json");
      await fs.writeFile(
        profilePath,
        JSON.stringify({
          first_name: "Test",
          last_name: "Candidate",
          email: "test@example.test",
          phone: "+31 6 00000000",
          answers: {
            work_authorization: "authorized-no-sponsorship",
          },
        }),
      );
      process.env["APPLY_PROFILE_PATH"] = profilePath;

      const rows = async () => [
        {
          id: "w1",
          company: "Picnic",
          reason: "2 required question(s) unanswered: Do you have EU citizenship?; Data Consent",
        },
      ];
      const before = await openQuestionsFor("pushkar-nl-tech", new Date("2026-12-22T00:00:00Z"), {
        rows,
        snapshot: () => null,
      });
      expect(before.profileFields).toEqual([]);
      expect(before.questions.map((q) => q.key).sort()).toEqual(["data consent", "do you have eu citizenship"]);

      await fs.writeFile(
        profilePath,
        JSON.stringify({
          first_name: "Test",
          last_name: "Candidate",
          email: "test@example.test",
          phone: "+31 6 00000000",
          answers: {
            work_authorization: "authorized-no-sponsorship",
          },
          question_bank: {
            "Do you have EU citizenship?": "No",
            "Data Consent": "Yes",
          },
        }),
      );
      const after = await openQuestionsFor("pushkar-nl-tech", new Date("2026-12-22T00:00:00Z"), {
        rows,
        snapshot: () => null,
      });
      expect(after.profileFields).toEqual([]);
      expect(after.questions).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env["APPLY_PROFILE_PATH"];
      else process.env["APPLY_PROFILE_PATH"] = prev;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("T-123 review: snapshot with unanswered Data Consent checkbox appears in /questions when auto_consent is unset and clears once saved", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fos-qdata-snap-"));
    const prev = process.env["APPLY_PROFILE_PATH"];
    try {
      const profilePath = path.join(dir, "apply-profile.json");
      await fs.writeFile(
        profilePath,
        JSON.stringify({
          first_name: "Test",
          last_name: "Candidate",
          email: "test@example.test",
          phone: "+31 6 00000000",
          answers: { work_authorization: "authorized-no-sponsorship" },
        }),
      );
      process.env["APPLY_PROFILE_PATH"] = profilePath;

      const snap = {
        summary: {
          unanswered: [
            { label: "Data Consent", required: true, fieldType: "checkbox", options: ["Data Consent"] },
          ],
        },
      };
      const deps = {
        rows: async () => [
          { id: "s1", company: "Manychat", reason: "1 required question(s) unanswered: Data Consent" },
          { id: "s2", company: "Picnic", reason: "1 required question(s) unanswered: Data Consent" },
        ],
        snapshot: ((id: string) => (id === "s1" ? snap : null)) as never,
      };

      const before = await openQuestionsFor("pushkar-nl-tech", new Date("2026-12-22T00:00:00Z"), deps);
      expect(before.questions).toEqual([{ label: "Data Consent", key: "data consent", roles: 2, template: false }]);
      expect(before.blockedRoles).toBe(2);

      await fs.writeFile(
        profilePath,
        JSON.stringify({
          first_name: "Test",
          last_name: "Candidate",
          email: "test@example.test",
          phone: "+31 6 00000000",
          answers: { work_authorization: "authorized-no-sponsorship" },
          question_bank: { "Data Consent": "Yes" },
        }),
      );

      const after = await openQuestionsFor("pushkar-nl-tech", new Date("2026-12-22T00:00:00Z"), deps);
      expect(after.questions).toEqual([]);
      expect(after.blockedRoles).toBe(0);
    } finally {
      if (prev === undefined) delete process.env["APPLY_PROFILE_PATH"];
      else process.env["APPLY_PROFILE_PATH"] = prev;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("T-123 review: POST /apply/api/questions accepts EU citizenship (200) and still rejects visa sponsorship (400)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fos-qapi-eu-"));
    const prev = { root: process.env["FOUNDEROS_DATA_ROOT"], prof: process.env["APPLY_PROFILE_PATH"] };
    try {
      process.env["FOUNDEROS_DATA_ROOT"] = dir;
      process.env["APPLY_PROFILE_PATH"] = path.join(dir, "apply-profile.json");
      const now = Date.UTC(2026, 11, 25, 12, 0, 0);
      const bot = "123456:TEST-bot-token";
      await fs.writeFile(applyProfilePathFor("pushkar-nl-tech"), JSON.stringify({ first_name: "Test", last_name: "Candidate", email: "test@example.test", phone: "+31 6 00000000", answers: { work_authorization: "authorized-no-sponsorship" } }));
      const fields: Record<string, string> = { auth_date: String(Math.floor(now / 1000) - 60), user: JSON.stringify({ id: 111, first_name: "T" }) };
      const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
      const init = new URLSearchParams({ ...fields, hash: createHmac("sha256", createHmac("sha256", "WebAppData").update(bot).digest()).update(check).digest("hex") }).toString();
      const call = async (body: unknown) => {
        const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { url: "/apply/api/questions", method: "POST", headers: { "content-type": "application/json", "x-telegram-init-data": init } }) as unknown as IncomingMessage;
        let status = 0; let raw = "";
        const res = { writeHead: (s: number) => { status = s; return res; }, end: (chunk?: string) => { raw += chunk ?? ""; } } as unknown as ServerResponse;
        await handleQuestions(req, res, { now: () => now, env: { JOBS_BOT_TOKEN: bot, JOBHUNT_SENDER_PROFILES: "111=pushkar" }, data: { rows: async () => [], snapshot: () => null } });
        return { status, body: JSON.parse(raw) as Record<string, unknown> };
      };
      const baseVersion = answerVersion((await readAnswerState("pushkar-nl-tech")).state!);
      const ok = await call({ question: "Do you have EU citizenship?", answer: "No", baseVersion });
      expect(ok.status).toBe(200);
      expect((await call({ question: "Do you need Visa sponsorship from your employer in order to move to the Netherlands?", answer: "No", baseVersion })).status).toBe(400);
    } finally {
      if (prev.root === undefined) delete process.env["FOUNDEROS_DATA_ROOT"]; else process.env["FOUNDEROS_DATA_ROOT"] = prev.root;
      if (prev.prof === undefined) delete process.env["APPLY_PROFILE_PATH"]; else process.env["APPLY_PROFILE_PATH"] = prev.prof;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
