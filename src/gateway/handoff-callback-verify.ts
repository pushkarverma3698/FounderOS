/**
 * founderos-app callback signature (T-37)
 * =======================================
 * Contract: founderos-app docs/callbacks.md (PR #14). Signature = hex(HMAC_SHA256(secret, `${timestamp}.${deliveryId}.${rawBody}`))
 * sent as `v1=<hex>`; the timestamp is seconds since epoch and must be within five minutes either way.
 * Pure: no I/O. The compare is constant-time.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const CALLBACK_TOLERANCE_SECONDS = 300;

export interface CallbackHeaders {
  readonly timestamp: string | undefined;
  readonly deliveryId: string | undefined;
  readonly signature: string | undefined;
}

export function signCallback(secret: string, timestamp: string, deliveryId: string, rawBody: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.${rawBody}`).digest("hex")}`;
}

export function verifyCallback(secret: string, h: CallbackHeaders, rawBody: string, nowMs: number): boolean {
  const { timestamp, deliveryId, signature } = h;
  if (!timestamp || !/^\d+$/.test(timestamp) || !deliveryId || !signature || !/^v1=[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > CALLBACK_TOLERANCE_SECONDS) return false;
  const want = createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.${rawBody}`).digest();
  return timingSafeEqual(want, Buffer.from(signature.slice(3), "hex"));
}
