/**
 * FounderOS hub — jobhunt tools (T-27)
 * ====================================
 * Digest, shortlist, prepare-apply, apply status and hand-offs as MCP tools, so Claude Code and
 * founderos-app read the jobs pipeline without a private API. They call the same db and rule
 * functions the jobs bot and the Mini App queue call (db/apply-queries, db/job-apply-lane-queries,
 * tools/jobhunt/apply-queue); nothing here re-decides what a queue is.
 *
 * Off unless JOBHUNT_MCP_TOOLS=1, and only in hub scope "all" (see hub-server.ts).
 *
 * Nothing here sends or submits. The four reads change nothing. `jobhunt_prepare_apply` writes ONE pending
 * hitl_approvals row (the table src/infra/hitl.ts writes) and stops: the form fill and the send stay in
 * the jobs bot, behind the founder's tap (ADR-018). It does not call hitlGate itself: that wraps
 * LangGraph interrupt(), which only works inside a graph run.
 */

import { getApplicationById, listApplyQueue } from "../db/apply-queries.js";
import { listQueueLaneRows } from "../db/job-apply-lane-queries.js";
import { createInterrupt, getPendingInterrupt } from "../db/queries.js";
import type { JobApplication } from "../db/schema.js";
import { TENANT } from "../core/config.js";
import { countQueue, queueGroupOf, queueTotal, QUEUE_GROUP_TITLE } from "../tools/jobhunt/apply-queue.js";
import { DEFAULT_PROFILE_ID, listProfiles, resolveProfileToken } from "../tools/jobhunt/profile-config.js";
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
    name: "jobhunt_prepare_apply",
    description:
      "Queue one role for the founder's approval: writes a pending approval row and nothing else. It never opens the form, " +
      "fills it or sends anything; the founder approves and the send happens in Telegram.",
    inputSchema: { type: "object", properties: { row_id: ROW_ID, profile: PROFILE }, required: ["row_id"] },
  },
  {
    name: "jobhunt_apply_status",
    description: "Where one role stands: open, applied, skipped, its apply lane, and whether an approval is pending. Read-only.",
    inputSchema: { type: "object", properties: { row_id: ROW_ID }, required: ["row_id"] },
  },
  {
    name: "jobhunt_handoffs",
    description: "Open roles the bot could not finish and handed to the founder (a Mac click or the company's site), with the reason. Read-only.",
    inputSchema: { type: "object", properties: { profile: PROFILE } },
  },
];

const NAMES = new Set(JOBHUNT_TOOLS.map((t) => t.name));
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface JobhuntDeps {
  now: () => Date;
  queue: (profileId: string) => Promise<JobApplication[]>;
  shortlist: (profileId: string) => Promise<JobApplication[]>;
  rowById: (id: string) => Promise<JobApplication | null>;
  pendingFor: (threadId: string) => Promise<{ interrupt_id: string } | null>;
  createApproval: (row: { thread_id: string; callback_data: string; expires_at: Date }) => Promise<string>;
}

const defaultDeps: JobhuntDeps = {
  now: () => new Date(),
  queue: (profileId) => listQueueLaneRows(profileId, new Date()),
  shortlist: (profileId) => listApplyQueue(TENANT, profileId),
  rowById: (id) => getApplicationById(id, TENANT),
  pendingFor: (threadId) => getPendingInterrupt(threadId),
  createApproval: (r) => createInterrupt({ ...r, tenant_id: TENANT, status: "pending" }),
};

/** A profile id from free text, the default when omitted, or an error line. */
function profileFor(raw: unknown): { id: string } | { error: string } {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return { id: DEFAULT_PROFILE_ID };
  const id = resolveProfileToken(token);
  return id ? { id } : { error: `Unknown profile "${token}". Registered: ${listProfiles().map((p) => p.id).join(", ")}.` };
}

const line = (r: JobApplication): string => `${r.company} | ${r.title} | id ${r.id}${r.url ? ` | ${r.url}` : ""}`;
const approvalThread = (rowId: string): string => `jobhunt-apply:${TENANT}:${rowId}`;
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{8,40}$/i.test(v.trim());

function stateOf(r: JobApplication): "applied" | "skipped" | "open" {
  return r.applied_at ? "applied" : r.skipped_at ? "skipped" : "open";
}

async function prepareApply(args: Record<string, unknown>, deps: JobhuntDeps): Promise<McpToolResult> {
  if (!isId(args["row_id"])) return formatError("jobhunt_prepare_apply needs row_id, the id a shortlist line prints.");
  const row = await deps.rowById(args["row_id"].trim());
  if (!row) return formatError(`No role with id ${args["row_id"]}.`);
  const state = stateOf(row);
  if (state !== "open") return formatError(`${row.company} is already ${state}; nothing to approve.`);
  if (!row.url) return formatError(`${row.company} has no application URL on file.`);
  const thread = approvalThread(row.id);
  const existing = await deps.pendingFor(thread);
  if (existing) return formatResult(`Already waiting for the founder's approval (approval ${existing.interrupt_id}): ${line(row)}\nNothing was sent.`);
  const callback = JSON.stringify({ kind: "jobhunt_apply", row_id: row.id, profile_id: row.profile_id, company: row.company, title: row.title, url: row.url });
  const id = await deps.createApproval({ thread_id: thread, callback_data: callback, expires_at: new Date(deps.now().getTime() + APPROVAL_TTL_MS) });
  return formatResult(`Queued for the founder's approval (approval ${id}): ${line(row)}\nNothing was opened, filled or sent. He approves in Telegram.`);
}

/** Runs one jobhunt tool. Returns null for a name that is not one. */
export async function callJobhuntTool(
  name: string,
  args: Record<string, unknown>,
  deps: JobhuntDeps = defaultDeps,
): Promise<McpToolResult | null> {
  if (!NAMES.has(name)) return null;
  try {
    if (name === "jobhunt_prepare_apply") return await prepareApply(args, deps);
    if (name === "jobhunt_apply_status") {
      if (!isId(args["row_id"])) return formatError("jobhunt_apply_status needs row_id.");
      const row = await deps.rowById(args["row_id"].trim());
      if (!row) return formatError(`No role with id ${args["row_id"]}.`);
      const pending = await deps.pendingFor(approvalThread(row.id));
      const group = queueGroupOf(row);
      return formatResult(
        [
          line(row),
          `state: ${stateOf(row)}`,
          `lane: ${row.apply_lane ?? "none"}${row.apply_lane_reason ? ` (${row.apply_lane_reason})` : ""}${group ? `, waiting: ${QUEUE_GROUP_TITLE[group]}` : ""}`,
          `approval: ${pending ? `pending (${pending.interrupt_id})` : "none pending"}`,
        ].join("\n"),
      );
    }
    const profile = profileFor(args["profile"]);
    if ("error" in profile) return formatError(profile.error);
    if (name === "jobhunt_shortlist") {
      const n = Number(args["limit"]);
      const limit = Number.isFinite(n) ? Math.min(50, Math.max(1, Math.floor(n))) : 15;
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
