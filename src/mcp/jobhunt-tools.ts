/**
 * FounderOS hub — jobhunt tools (T-27)
 * ====================================
 * Digest, shortlist, apply status and hand-offs as MCP tools, so Claude Code and
 * founderos-app read the jobs pipeline without a private API. They call the same db and rule
 * functions the jobs bot and the Mini App queue call (db/apply-queries, db/job-apply-lane-queries,
 * tools/jobhunt/apply-queue); nothing here re-decides what a queue is.
 *
 * Off unless JOBHUNT_MCP_TOOLS=1, and only in hub scope "all" (see hub-server.ts).
 *
 * Four tools are reads. jobhunt_prepare_apply writes ONE pending hitl_approvals row and nothing else: it
 * never opens a form or sends. The jobs bot shows the request to the founder, the form fill starts on his
 * tap and the send on his Submit tap (ADR-018; tools/jobhunt/apply-request.ts).
 */

import { getApplicationById, listApplyQueue } from "../db/apply-queries.js";
import { listQueueLaneRows } from "../db/job-apply-lane-queries.js";
import type { JobApplication } from "../db/schema.js";
import { TENANT } from "../core/config.js";
import { countQueue, queueGroupOf, queueTotal, QUEUE_GROUP_TITLE } from "../tools/jobhunt/apply-queue.js";
import { DEFAULT_PROFILE_ID, listProfiles, resolveProfileToken } from "../tools/jobhunt/profile-config.js";
import { requestApply, type ApplyRequestResult } from "../tools/jobhunt/apply-request.js";
import { formatError, formatResult, type McpToolResult } from "./brain-tools.js";

/** Both gates: the flag is on and the caller holds the full token. */
export function jobhuntToolsEnabled(scope: string, env: Record<string, string | undefined> = process.env): boolean {
  return scope === "all" && env["JOBHUNT_MCP_TOOLS"]?.trim() === "1";
}

const PROFILE = { type: "string", description: "Candidate profile id or first name. Omit for the default profile." };
const ROW_ID = { type: "string", description: "The role's id (the uuid a shortlist or hand-off line prints)." };

export const JOBHUNT_TOOLS = [
  {
    name: "jobhunt_digest",
    description: "Counts of open roles waiting on the founder, by group: ready to send, need an answer, need a Mac click, need him on the site. Read-only.",
    inputSchema: { type: "object", properties: { profile: PROFILE } },
  },
  {
    name: "jobhunt_shortlist",
    description: "The ranked apply shortlist (roles the founder has not applied to or skipped), best first. Read-only.",
    inputSchema: { type: "object", properties: { profile: PROFILE, limit: { type: "number", description: "1-50 (default 15)" } } },
  },
  {
    name: "jobhunt_apply_status",
    description: "Where one role stands: open, applied, skipped, its apply lane, and its lane. Read-only.",
    inputSchema: { type: "object", properties: { row_id: ROW_ID }, required: ["row_id"] },
  },
  {
    name: "jobhunt_handoffs",
    description: "Open roles the bot could not finish and handed to the founder (a Mac click or the company's site), with the reason. Read-only.",
    inputSchema: { type: "object", properties: { profile: PROFILE } },
  },
  {
    name: "jobhunt_prepare_apply",
    description:
      "Ask the founder to apply to one role. Queues a request in his Telegram; nothing is filled or sent until he taps Auto-Apply and then Submit. Calling again for the same role does not add a second request.",
    inputSchema: { type: "object", properties: { row_id: ROW_ID }, required: ["row_id"] },
  },
];

const NAMES = new Set(JOBHUNT_TOOLS.map((t) => t.name));

export interface JobhuntDeps {
  now: () => Date;
  queue: (profileId: string) => Promise<JobApplication[]>;
  shortlist: (profileId: string) => Promise<JobApplication[]>;
  rowById: (id: string) => Promise<JobApplication | null>;
  requestApply: (row: JobApplication) => Promise<ApplyRequestResult>;
}

const defaultDeps: JobhuntDeps = {
  now: () => new Date(),
  queue: (profileId) => listQueueLaneRows(profileId, new Date()),
  shortlist: (profileId) => listApplyQueue(TENANT, profileId),
  rowById: (id) => getApplicationById(id, TENANT),
  requestApply: (row) => requestApply(row),
};

/** A profile id from free text, the default when omitted, or an error line. */
function profileFor(raw: unknown): { id: string } | { error: string } {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return { id: DEFAULT_PROFILE_ID };
  const id = resolveProfileToken(token);
  return id ? { id } : { error: `Unknown profile "${token}". Registered: ${listProfiles().map((p) => p.id).join(", ")}.` };
}

const line = (r: JobApplication): string => `${r.company} | ${r.title} | id ${r.id}${r.url ? ` | ${r.url}` : ""}`;
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{8,40}$/i.test(v.trim());

function stateOf(r: JobApplication): "applied" | "skipped" | "open" {
  return r.applied_at ? "applied" : r.skipped_at ? "skipped" : "open";
}

/** Runs one jobhunt tool. Returns null for a name that is not one. */
export async function callJobhuntTool(
  name: string,
  args: Record<string, unknown>,
  deps: JobhuntDeps = defaultDeps,
): Promise<McpToolResult | null> {
  if (!NAMES.has(name)) return null;
  try {
    if (name === "jobhunt_prepare_apply") {
      if (!isId(args["row_id"])) return formatError("jobhunt_prepare_apply needs row_id.");
      const row = await deps.rowById(args["row_id"].trim());
      if (!row) return formatError(`No role with id ${args["row_id"]}.`);
      const r = await deps.requestApply(row);
      if (!r.ok) return formatError(`Not queued: ${r.reason}.`);
      return formatResult(
        `${r.created ? "Queued" : "Already queued"} for the founder: ${row.company} | ${row.title}. ` +
          "Nothing has been filled or sent; he approves in Telegram.",
      );
    }
    if (name === "jobhunt_apply_status") {
      if (!isId(args["row_id"])) return formatError("jobhunt_apply_status needs row_id.");
      const row = await deps.rowById(args["row_id"].trim());
      if (!row) return formatError(`No role with id ${args["row_id"]}.`);
      const group = queueGroupOf(row);
      return formatResult(
        [
          line(row),
          `state: ${stateOf(row)}`,
          `lane: ${row.apply_lane ?? "none"}${row.apply_lane_reason ? ` (${row.apply_lane_reason})` : ""}${group ? `, waiting: ${QUEUE_GROUP_TITLE[group]}` : ""}`,
        ].join("\n"),
      );
    }
    const profile = profileFor(args["profile"]);
    if ("error" in profile) return formatError(profile.error);
    if (name === "jobhunt_shortlist") {
      const n = args["limit"];
      // Only a real number counts: Number(null | "" | false) is 0, which would clamp to 1.
      const limit = typeof n === "number" && Number.isFinite(n) ? Math.min(50, Math.max(1, Math.floor(n))) : 15;
      const rows = (await deps.shortlist(profile.id)).slice(0, limit);
      return formatResult(rows.length ? rows.map((r, i) => `${i + 1}. [${r.brief_section ?? "-"}] ${line(r)}`).join("\n") : "The shortlist is empty.");
    }
    const rows = await deps.queue(profile.id);
    if (name === "jobhunt_handoffs") {
      const held = rows.filter((r) => ["mac", "site"].includes(queueGroupOf(r) ?? ""));
      return formatResult(held.length ? held.map((r) => `${QUEUE_GROUP_TITLE[queueGroupOf(r)!]}: ${line(r)} | reason: ${r.apply_lane_reason ?? "none"}`).join("\n") : "No hand-offs waiting.");
    }
    const c = countQueue(rows);
    return formatResult(
      `${queueTotal(c)} open role(s) waiting on the founder\n` +
        (Object.keys(c) as Array<keyof typeof c>).map((g) => `${QUEUE_GROUP_TITLE[g]}: ${c[g]}`).join("\n"),
    );
  } catch (err) {
    return formatError(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
