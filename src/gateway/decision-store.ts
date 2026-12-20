/**
 * FounderOS — decision cards, the files
 * =====================================
 * The bot and the tracker worker run as different users and share one folder, next to the Telegram log:
 *
 *   feed.json    worker → bot   the questions, and what happened to each tap
 *   taps.jsonl   bot → worker   one line per answer; the worker never acts on the same tap id twice
 *   cards.json   bot only       which message shows which question
 *
 * The worker creates the folder (group `users`, setgid). No folder, no cards.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardState, DecisionButton, DecisionCard, DecisionFeed, TapResult } from "./decision-cards.js";

const SHARED_DIR = "/var/log/telegram/decisions";
/** Readable by the worker, which is in the same group. */
const FILE_MODE = 0o640;

/** The shared folder, or null when the worker has not made it. Under vitest only a folder the test names. */
export function decisionDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = env["DECISIONS_DIR"] || (env["VITEST"] ? "" : SHARED_DIR);
  return dir && existsSync(dir) ? dir : null;
}

export interface Tap {
  readonly tapId: string;
  readonly cardId: string;
  /** The button tapped, or null for a typed answer. */
  readonly key: string | null;
  readonly note: string | null;
  readonly ts: string;
}

export const newTapId = (): string => randomBytes(8).toString("hex");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toButton(v: unknown): DecisionButton | null {
  return isRecord(v) && typeof v["key"] === "string" && /^[a-z0-9]{1,8}$/.test(v["key"]) && typeof v["label"] === "string" ? { key: v["key"], label: v["label"] } : null;
}

function toCard(v: unknown): DecisionCard | null {
  if (!isRecord(v) || typeof v["id"] !== "string" || !/^[0-9a-f]{10}$/.test(v["id"]) || !Array.isArray(v["buttons"])) return null;
  const { id, project, label, question, ifNothing } = v;
  if (typeof project !== "string" || typeof label !== "string" || typeof question !== "string" || typeof ifNothing !== "string") return null;
  const buttons = v["buttons"].map(toButton);
  return buttons.some((b) => b === null) ? null : { id, project, label, question, ifNothing, buttons: buttons as DecisionButton[], ...(v["urgent"] === true ? { urgent: true } : {}) };
}

/** Throws on a file that is there and wrong: a bad feed must be loud, never an empty list that closes every card. */
export function parseFeed(raw: string): DecisionFeed {
  const v: unknown = JSON.parse(raw);
  if (!isRecord(v) || typeof v["generatedAt"] !== "number" || !Array.isArray(v["cards"]) || !Array.isArray(v["readProjects"]) || !isRecord(v["results"])) {
    throw new Error("decision feed has the wrong shape");
  }
  const cards = v["cards"].map(toCard);
  if (cards.some((c) => c === null)) throw new Error("decision feed has a card with the wrong shape");
  const results: Record<string, TapResult> = {};
  for (const [tapId, r] of Object.entries(v["results"])) {
    if (isRecord(r) && typeof r["ok"] === "boolean" && typeof r["text"] === "string") results[tapId] = { ok: r["ok"], text: r["text"] };
  }
  return { generatedAt: v["generatedAt"], readProjects: v["readProjects"].filter((p): p is string => typeof p === "string"), cards: cards as DecisionCard[], results };
}

export function readFeed(dir: string): DecisionFeed | null {
  const file = join(dir, "feed.json");
  return existsSync(file) ? parseFeed(readFileSync(file, "utf8")) : null;
}

/** Throws on a damaged file: starting from nothing would send every card again. */
export function readCards(dir: string): CardState {
  const file = join(dir, "cards.json");
  if (!existsSync(file)) return {};
  const v: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(v)) throw new Error("cards.json is not an object");
  return v as unknown as CardState;
}

export function writeCards(dir: string, state: CardState): void {
  const file = join(dir, "cards.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: FILE_MODE });
  renameSync(`${file}.tmp`, file);
}

export function appendTap(dir: string, tap: Tap): void {
  appendFileSync(join(dir, "taps.jsonl"), `${JSON.stringify(tap)}\n`, { mode: FILE_MODE });
}
