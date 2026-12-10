import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifyUnsubscribeToken } from "@/lib/unsubscribe";

// One-click unsubscribe endpoint (Phase 1). Public: the link arrives by email
// and must work without a session, but it only ever acts on the exact contact
// the HMAC token was minted for - scoped to that contractor's account.
//
// Mutations happen on POST only. GET returns 405 so email link scanners that
// prefetch links can never unsubscribe anyone by accident.
export async function POST(req: NextRequest) {
  // The page posts JSON. Mail providers doing RFC 8058 one-click POST a form
  // body and carry the params in the URL query instead.
  const jsonBody = await req.json().catch(() => null);
  const q = req.nextUrl.searchParams;
  const body = jsonBody ?? { u: q.get("u"), c: q.get("c"), id: q.get("id"), t: q.get("t") };
  const u = body?.u;
  const c = body?.c;
  const id = body?.id;
  const t = body?.t;
  if (
    typeof u !== "string" ||
    typeof id !== "string" ||
    typeof t !== "string" ||
    (c !== "lead" && c !== "customer")
  ) {
    return NextResponse.json({ error: "Invalid unsubscribe request" }, { status: 400 });
  }
  if (!verifyUnsubscribeToken({ userId: u, contactType: c, contactId: id }, t)) {
    return NextResponse.json({ error: "Invalid or expired link" }, { status: 403 });
  }

  const now = new Date();
  const contactLabel = c === "lead" ? "lead" : "customer";
  let leadId: string | null = null;
  let customerId: string | null = null;
  if (c === "lead") {
    // Scope the update to the contractor in the token: a valid token for one
    // account can never touch another account's contact.
    const res = await db.lead.updateMany({
      where: { id, userId: u },
      data: { optedOut: true, optedOutAt: now, optOutSource: "email_link" },
    });
    if (res.count === 0) {
      return NextResponse.json({ error: "Contact not found" }, { status: 404 });
    }
    leadId = id;
  } else {
    const res = await db.customer.updateMany({
      where: { id, userId: u },
      data: { optedOut: true, optedOutAt: now, optOutSource: "email_link" },
    });
    if (res.count === 0) {
      return NextResponse.json({ error: "Contact not found" }, { status: 404 });
    }
    customerId = id;
  }

  // Stop every pending follow-up for this contact (both sequences).
  const cancelled = await db.followUp.updateMany({
    where: {
      userId: u,
      status: "OPEN",
      ...(leadId ? { leadId } : { customerId }),
    },
    data: { status: "CANCELLED", approvedAt: null },
  });

  await db.activityLog.create({
    data: {
      userId: u,
      kind: "UNSUBSCRIBED",
      detail: `A ${contactLabel} unsubscribed via the email link. ${cancelled.count} pending follow-up(s) were cancelled.`,
      leadId,
    },
  });

  return NextResponse.json({ ok: true, cancelled: cancelled.count });
}

export async function GET() {
  return NextResponse.json(
    { error: "Use the unsubscribe button in the email page." },
    { status: 405 }
  );
}
