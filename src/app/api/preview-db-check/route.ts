import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

// TEMPORARY Phase 5 diagnostic - PREVIEW ONLY. Remove before any production merge.
// GET /api/preview-db-check with header x-preview-diag-token matching the
// Preview-scoped PREVIEW_DIAG_TOKEN env var. Returns ONLY the runtime database
// name (from the live connection) and the DATABASE_URL hostname (never the
// username, password or full string). 404 for anything else.
export const dynamic = "force-dynamic";
export const revalidate = 0;

function noStore(res: NextResponse): NextResponse {
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function GET(req: NextRequest) {
  if (process.env.VERCEL_ENV !== "preview") {
    return noStore(NextResponse.json({ error: "Not found" }, { status: 404 }));
  }
  const expected = process.env.PREVIEW_DIAG_TOKEN;
  const provided = req.headers.get("x-preview-diag-token");
  if (!expected || !provided || provided !== expected) {
    return noStore(NextResponse.json({ error: "Not found" }, { status: 404 }));
  }
  try {
    const rows = await db.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    let host = "unknown";
    try {
      host = new URL(process.env.DATABASE_URL || "").hostname || "unknown";
    } catch {
      host = "unparseable";
    }
    return noStore(
      NextResponse.json({
        ok: true,
        vercelEnv: process.env.VERCEL_ENV,
        database: rows[0]?.db ?? "unknown",
        host,
        pooled: host.includes("-pooler"),
        checkedAt: new Date().toISOString(),
      })
    );
  } catch {
    return noStore(NextResponse.json({ ok: false }, { status: 500 }));
  }
}
