/**
 * Code relay (T-30) — the pure parts: extract a one-time login code, refuse sensitive
 * services, and hold codes in memory so each is used once and expires.
 * Nothing here logs, writes to disk or touches the network. A code is a secret: it lives
 * only in these Maps and in the one tool result that hands it to the caller.
 */

import { createHash } from "node:crypto";

/** Longest a code stays usable, whatever the caller asks for. */
export const MAX_CODE_AGE_MS = 10 * 60_000;

/** The first 4-8 digit code near a code word ("code", "OTP", "verification", "passcode"). */
export function extractCode(text: string): string | null {
  const t = text.replace(/\s+/g, " ");
  const after = /(?:code|otp|passcode|verification|pin)\b[^\d]{0,40}?(\d{3}[- ]?\d{3,5}|\d{4,8})\b/i.exec(t);
  const before = /\b(\d{3}[- ]?\d{3,5}|\d{4,8})\b\s*(?:is|as)\s+(?:your|the)\b/i.exec(t);
  const raw = after?.[1] ?? before?.[1];
  if (!raw) return null;
  const digits = raw.replace(/[- ]/g, "");
  return digits.length >= 4 && digits.length <= 8 ? digits : null;
}

/** Service names refused outright (matched as words in the service, sender or message text). */
const DENIED_WORDS = [
  "bank", "banking", "upi", "paytm", "phonepe", "gpay", "google pay", "bhim", "razorpay", "paypal", "wise", "revolut", "venmo",
  "wallet", "hdfc", "icici", "sbi", "axis", "kotak", "idfc", "yes bank", "cred", "zerodha", "groww",
  "aadhaar", "uidai", "digilocker", "umang", "income tax", "incometax", "gst", "epfo", "irctc", "passport", "digid", "belastingdienst",
  "google", "gmail", "youtube", "anthropic", "claude",
];

/** Sender domains refused, as a suffix of the domain, plus any domain label containing "bank". */
const DENIED_DOMAINS = [
  "google.com", "gmail.com", "googlemail.com", "youtube.com", "anthropic.com", "claude.ai", "claude.com",
  "paytm.com", "phonepe.com", "paypal.com", "razorpay.com", "wise.com", "revolut.com", "venmo.com",
  "gov", "gov.in", "nic.in", "gov.uk", "overheid.nl", "uidai.gov.in", "digilocker.gov.in",
];

const wordRe = (w: string) => new RegExp(`(^|[^a-z0-9])${w.replace(/ /g, "[ _-]?")}($|[^a-z0-9])`, "i");
const DENIED_WORD_RES = DENIED_WORDS.map(wordRe);

/** The domain of a From header ("Name <a@b.com>", "a@b.com" or a bare domain), lower-case. */
export function senderDomain(from: string): string {
  const m = /@([a-z0-9.-]+)/i.exec(from);
  return (m?.[1] ?? from.trim()).toLowerCase().replace(/[>\s].*$/, "");
}

function domainDenied(domain: string): boolean {
  if (!domain) return false;
  if (domain.split(".").some((label) => label.includes("bank"))) return true;
  return DENIED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/** Payment or transaction wording: such a message is never relayed, whatever the sender. */
const PAYMENT_MARKER_RE = /₹|\bRs\.?\s*\d|\bINR\b|\ba\/c\b|\btxn\b|\btransaction\b|\bdebit(?:ed)?\b|\bcard ending\b|\bcredit card\b|\bnet\s?banking\b|\bbeneficiary\b|\bmandate\b|\bautopay\b/i;

/** Why a request or message is refused, or null when it may pass. Checks service name AND sender domain. */
export function denyReason(service: string, sender = "", text = ""): string | null {
  const names = `${service} ${sender}`;
  if (DENIED_WORD_RES.some((re) => re.test(names))) return "service on the deny list (bank, UPI, wallet, government, Google or Anthropic account)";
  if (domainDenied(senderDomain(sender)) || domainDenied(service.trim().toLowerCase())) return "sender domain on the deny list";
  if (text && DENIED_WORD_RES.some((re) => re.test(text.slice(0, 400)))) return "message names a service on the deny list";
  if (text && PAYMENT_MARKER_RE.test(text)) return "message looks like a payment or transaction code";
  return null;
}

export interface HeldCode {
  source: "gmail" | "phone";
  code: string;
  receivedAt: number;
  /** Lower-case text the code came with, used to match the service. */
  context: string;
}

const fingerprint = (c: string) => createHash("sha256").update(c).digest("hex");

/** In-memory single-use ledger: remembers which codes were handed out, until they would have expired anyway. */
export class UsedCodes {
  private readonly used = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  has(code: string): boolean {
    this.sweep();
    return this.used.has(fingerprint(code));
  }
  mark(code: string): void {
    this.used.set(fingerprint(code), this.now() + MAX_CODE_AGE_MS);
  }
  /** Atomic check-and-set (no await between): true for exactly one caller until `release`. */
  reserve(code: string): boolean {
    if (this.has(code)) return false;
    this.mark(code);
    return true;
  }
  /** Gives a reserved code back after a failed hand-out. */
  release(code: string): void {
    this.used.delete(fingerprint(code));
  }
  private sweep(): void {
    const t = this.now();
    for (const [k, until] of this.used) if (until <= t) this.used.delete(k);
  }
}

/** Phone-pushed messages waiting for a caller. Memory only; newest wins; expired entries are dropped. */
export class PhoneInbox {
  private items: HeldCode[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  /** Stores the code in `text`; false when the text has none. Applies the deny list at intake. */
  push(text: string): boolean | "denied" {
    if (denyReason("", "", text)) return "denied";
    const code = extractCode(text);
    if (!code) return false;
    this.prune();
    this.items.push({ source: "phone", code, receivedAt: this.now(), context: text.toLowerCase() });
    this.items = this.items.slice(-20);
    return true;
  }

  /** Newest unexpired code whose text mentions `service`, newer than `maxAgeMs`. */
  find(service: string, maxAgeMs: number, used: UsedCodes): HeldCode | null {
    this.prune();
    const want = service.trim().toLowerCase();
    const cutoff = this.now() - Math.min(maxAgeMs, MAX_CODE_AGE_MS);
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i]!;
      if (it.receivedAt >= cutoff && it.context.includes(want) && !used.has(it.code)) return it;
    }
    return null;
  }

  /** Drops the code once handed out. */
  remove(code: string): void {
    this.items = this.items.filter((i) => i.code !== code);
  }

  private prune(): void {
    const cutoff = this.now() - MAX_CODE_AGE_MS;
    this.items = this.items.filter((i) => i.receivedAt >= cutoff);
  }
}
