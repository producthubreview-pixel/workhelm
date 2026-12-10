// Unsubscribe tokens (Phase 1). Stateless HMAC over the contact identity so
// every opt-out link is verifiable without a lookup table, and scoped to one
// contractor's one contact: a token proves nothing about any other contact.
//
// Fail closed: with no AUTH_SECRET configured, no token verifies.

import { createHmac, timingSafeEqual } from "crypto";

export type UnsubscribeTarget = {
  userId: string;
  contactType: "lead" | "customer";
  contactId: string;
};

function secret(): string | null {
  return process.env.AUTH_SECRET || null;
}

function sign(payload: string): string {
  const key = secret();
  if (!key) throw new Error("AUTH_SECRET is not configured");
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function payloadOf(t: UnsubscribeTarget): string {
  return `${t.userId}:${t.contactType}:${t.contactId}`;
}

export function generateUnsubscribeToken(t: UnsubscribeTarget): string {
  return sign(payloadOf(t));
}

export function verifyUnsubscribeToken(
  t: UnsubscribeTarget,
  token: string
): boolean {
  const key = secret();
  if (!key) return false;
  const expected = sign(payloadOf(t));
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function appBaseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXTAUTH_URL ||
    "http://localhost:3000"
  ).replace(/\/$/, "");
}

export function generateUnsubscribeUrl(t: UnsubscribeTarget): string {
  const token = generateUnsubscribeToken(t);
  const q = new URLSearchParams({
    u: t.userId,
    c: t.contactType,
    id: t.contactId,
    t: token,
  });
  return `${appBaseUrl()}/unsubscribe?${q.toString()}`;
}
