"use client";

// Unsubscribe confirmation page (Phase 1). The email link lands here (GET,
// never mutating). The recipient clicks the button, which POSTs to the API;
// only the POST opts them out, so link scanners cannot unsubscribe anyone.

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

function UnsubscribeInner() {
  const params = useSearchParams();
  const [state, setState] = useState<"idle" | "working" | "done" | "error">("idle");
  const u = params.get("u");
  const c = params.get("c");
  const id = params.get("id");
  const t = params.get("t");
  const validShape = !!u && !!id && !!t && (c === "lead" || c === "customer");

  async function confirm() {
    setState("working");
    try {
      const res = await fetch("/api/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ u, c, id, t }),
      });
      setState(res.ok ? "done" : "error");
    } catch {
      setState("error");
    }
  }

  return (
    <main style={{ maxWidth: 480, margin: "80px auto", fontFamily: "sans-serif", padding: "0 16px" }}>
      <h1 style={{ fontSize: 22 }}>Unsubscribe</h1>
      {!validShape && (
        <p>This unsubscribe link is incomplete. Please use the link from your email.</p>
      )}
      {validShape && state === "idle" && (
        <>
          <p>Click below to stop receiving follow-up emails from this business.</p>
          <button
            onClick={confirm}
            style={{
              padding: "10px 20px",
              background: "#7c3aed",
              color: "#fff",
              border: "none",
              borderRadius: 8,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Unsubscribe me
          </button>
        </>
      )}
      {state === "working" && <p>Updating your preference...</p>}
      {state === "done" && (
        <p>You're unsubscribed. This business will no longer send you follow-up emails.</p>
      )}
      {state === "error" && (
        <p>We couldn't process this link. It may be invalid or already used.</p>
      )}
    </main>
  );
}

export default function UnsubscribePage() {
  return (
    <Suspense>
      <UnsubscribeInner />
    </Suspense>
  );
}
