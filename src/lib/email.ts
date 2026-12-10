import { Resend } from "resend";
import { MessageTemplateCategory } from "@prisma/client";
import { db } from "@/lib/db";
import { DEFAULT_TEMPLATES, fillTemplate } from "@/lib/template-defaults";

// STAGING SAFETY: outbound email is blocked unless EMAIL_OUTBOUND_ENABLED === "true".
// The Resend client is constructed lazily and ONLY when the opt-in is set, so no
// recipient, subject, or body can leave this environment by accident.
const OUTBOUND_EMAIL_ENABLED = process.env.EMAIL_OUTBOUND_ENABLED === "true";
// PRIVATE TEST FAIL-CLOSED: when outbound is enabled, every email is delivered
// ONLY to EMAIL_TEST_RECIPIENT, regardless of the intended recipient. With no
// test recipient configured, nothing sends. A customer address can never
// receive mail from this environment.
const TEST_RECIPIENTS = (process.env.EMAIL_TEST_RECIPIENT ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function isOutboundEmailEnabled(): boolean {
  return OUTBOUND_EMAIL_ENABLED;
}

// MOCK PROVIDER (private staging only): active only when ALL of these hold -
// AUTOMATION_TEST_HOOKS=1, EMAIL_MOCK_PROVIDER=1, and NODE_ENV is not
// "production". A deployed build (Vercel sets NODE_ENV=production) can never
// take this path, and it never constructs the Resend client, so no real
// message can leave through it. It records invocations to /tmp so tests can
// count exact provider calls, and returns a mock provider id so the send
// ledger can be verified end to end.
export function isMockProviderEnabled(): boolean {
  return (
    process.env.AUTOMATION_TEST_HOOKS === "1" &&
    process.env.EMAIL_MOCK_PROVIDER === "1" &&
    process.env.NODE_ENV !== "production"
  );
}

let resendClient: Resend | null = null;
function getResendClient(): Resend | null {
  if (!OUTBOUND_EMAIL_ENABLED || !process.env.RESEND_API_KEY) return null;
  if (!resendClient) resendClient = new Resend(process.env.RESEND_API_KEY);
  return resendClient;
}
const fromAddress = "hello@getworkhelm.com";

interface SendEmailParams {
  to: string;
  subject: string;
  /** Plain text is converted to simple paragraphs for email clients. */
  body?: string;
  /** Use html for system emails such as verification links. */
  html?: string;
  /** Contractor's own email so lead replies reach them instead of hello@. */
  replyTo?: string;
  /** One-click unsubscribe link appended as a footer when provided. */
  unsubscribeUrl?: string;
  /** Provider idempotency key (Resend: 24h dedupe window, payload-checked).
   * One stable key per follow-up draft so a retry of the same dispatch
   * cannot create a second message at the provider. */
  idempotencyKey?: string;
}

// How a dispatch attempt ended:
// - SENT: the provider accepted the message.
// - DEFINITIVE_FAILURE: the provider (or this environment's gate) rejected the
//   request BEFORE acceptance - the message provably never left, so a later
//   retry cannot duplicate a send.
// - UNKNOWN: the outcome cannot be determined (timeout, lost response, rate
//   limit, server fault, or a concurrent/conflicting idempotent request). The
//   message MAY have been accepted - callers must never auto-resend on this.
export type SendOutcome = "SENT" | "DEFINITIVE_FAILURE" | "UNKNOWN";

export interface SendEmailResult {
  ok: boolean;
  /** The provider's accepted-message id, for the durable send ledger. */
  providerId: string | null;
  outcome: SendOutcome;
  /** Short machine-readable failure class, for audit logs. */
  errorClass?: string;
}

// 4xx is NOT uniformly definitive: rate-limit (429) and idempotency-conflict
// (409) classes stay ambiguous because the first request may still be in
// flight. Only pre-acceptance rejection classes are definitive.
function classifyResendError(error: { statusCode?: number | null; name?: string | null }): SendOutcome {
  const code = error.statusCode ?? 0;
  const name = error.name ?? "";
  if (code === 409 || name === "concurrent_idempotent_requests") return "UNKNOWN";
  if (code === 429 || code >= 500 || code === 0) return "UNKNOWN";
  if (code === 400 || code === 401 || code === 403 || code === 404 || code === 422) return "DEFINITIVE_FAILURE";
  return "UNKNOWN";
}

/**
 * RFC 8058 one-click headers. The mailbox provider POSTs to the API URL, which
 * carries the same HMAC-scoped params as the footer link.
 */
export function buildUnsubscribeHeaders(unsubscribeUrl?: string): Record<string, string> | undefined {
  if (!unsubscribeUrl) return undefined;
  try {
    const u = new URL(unsubscribeUrl);
    u.pathname = "/api/unsubscribe";
    return { "List-Unsubscribe": `<${u.toString()}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  } catch {
    return undefined;
  }
}

export async function sendEmailWithId({ to, subject, body, html, replyTo, unsubscribeUrl, idempotencyKey }: SendEmailParams): Promise<SendEmailResult> {
  if (isMockProviderEnabled()) {
    const { appendFileSync, readFileSync, writeFileSync } = await import("fs");
    // Optional deterministic pause inside the mock "provider call", so tests
    // can land a decision while a dispatch is in flight. Opt-in per run via
    // /tmp/p1-pause-send; never active in a deployed build (gate above).
    try {
      const pauseSpec = readFileSync("/tmp/p1-pause-send", "utf8").trim();
      if (pauseSpec === "*" || pauseSpec === to) {
        writeFileSync("/tmp/p1-pause-send-entered", to);
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch { /* no pause file - normal operation */ }
    // Failure injection for tests: /tmp/p1-mock-fail = "<to> <mode>" (or
    // "* <mode>"), consumed on match. "timeout-after-accept": the provider
    // accepts (the invocation IS recorded) but the response is lost, so the
    // caller sees UNKNOWN. "validation": rejected before acceptance (no
    // invocation recorded), so the caller sees DEFINITIVE_FAILURE.
    try {
      const spec = readFileSync("/tmp/p1-mock-fail", "utf8").trim().split(/\s+/);
      if (spec.length === 2 && (spec[0] === "*" || spec[0] === to)) {
        const { unlinkSync } = await import("fs");
        try { unlinkSync("/tmp/p1-mock-fail"); } catch { /* already gone */ }
        if (spec[1] === "timeout-after-accept") {
          const lostId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
          appendFileSync("/tmp/p1-send-log", JSON.stringify({ ts: new Date().toISOString(), to, subject, providerId: lostId, idem: idempotencyKey ?? null, note: "accepted-then-response-lost" }) + "\n");
          return { ok: false, providerId: null, outcome: "UNKNOWN", errorClass: "timeout-after-accept" };
        }
        if (spec[1] === "validation") {
          return { ok: false, providerId: null, outcome: "DEFINITIVE_FAILURE", errorClass: "validation" };
        }
      }
    } catch { /* no injection file - normal operation */ }
    const providerId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    appendFileSync("/tmp/p1-send-log", JSON.stringify({ ts: new Date().toISOString(), to, subject, providerId, idem: idempotencyKey ?? null }) + "\n");
    return { ok: true, providerId, outcome: "SENT" };
  }
  const baseHtml = html || escapeHtml(body || "").split(/\n\s*\n/).map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br />")}</p>`).join("");
  const footer = unsubscribeUrl
    ? `<p style="margin-top:24px;font-size:12px;color:#888">Don't want these emails? <a href="${unsubscribeUrl.replace(/"/g, "&quot;")}">Unsubscribe</a></p>`
    : "";
  const emailHtml = baseHtml + footer;
  const resend = getResendClient();
  if (!resend) {
    console.log("[EMAIL BLOCKED - outbound disabled] Send suppressed");
    // Suppressed by the environment gate: nothing left this environment.
    return { ok: false, providerId: null, outcome: "DEFINITIVE_FAILURE", errorClass: "outbound-disabled-or-key-missing" };
  }

  if (process.env.VERCEL_ENV !== "production" && !TEST_RECIPIENTS.includes(to.trim().toLowerCase())) {
    console.error(
      "[EMAIL BLOCKED] Recipient is outside the approved test scope."
    );
    return { ok: false, providerId: null, outcome: "DEFINITIVE_FAILURE", errorClass: "no-test-recipient" };
  }
  const safeTo = to.replace(/[<>&]/g, "");
  const finalHtml =
    `<div style="max-width:480px;margin:0 auto 12px;padding:8px 12px;background:#fef3c7;color:#92400e;font-family:sans-serif;font-size:13px;border-radius:6px">` +
    `PRIVATE TEST SEND - restricted to approved test recipients. Recipient: ${safeTo}.` +
    `</div>` +
    emailHtml;

  try {
    const { data, error } = await resend.emails.send(
      {
        from: fromAddress,
        to,
        subject,
        html: process.env.VERCEL_ENV === "production" ? emailHtml : finalHtml,
        replyTo: replyTo || undefined,
        headers: buildUnsubscribeHeaders(unsubscribeUrl),
      },
      idempotencyKey ? { idempotencyKey } : undefined
    );

    if (error) {
      console.error("Resend send error:", error.name, error.statusCode);
      return {
        ok: false,
        providerId: null,
        outcome: classifyResendError(error),
        errorClass: error.name ?? `status-${error.statusCode ?? "unknown"}`,
      };
    }

    return { ok: true, providerId: data?.id ?? null, outcome: "SENT" };
  } catch (err) {
    // Network failure or timeout: the request may have reached the provider.
    console.error("Email send failed:", err instanceof Error ? err.name : typeof err);
    return { ok: false, providerId: null, outcome: "UNKNOWN", errorClass: "network-or-timeout" };
  }
}

export async function sendEmail(params: SendEmailParams): Promise<boolean> {
  return (await sendEmailWithId(params)).ok;
}

/**
 * Sends a message-template email (NEW_LEAD, ESTIMATE_SENT, ...) to a lead or
 * customer using the owner's saved template for that category.
 *
 * - Looks up the owner's template for `category`; if none is saved yet it falls
 *   back to the built-in default template.
 * - Returns false (and sends nothing) when the saved template is disabled.
 * - Never throws: callers can fire-and-forget and rely on the boolean result.
 */
export async function sendTemplateEmail(
  category: MessageTemplateCategory,
  recipientEmail: string,
  recipientName: string,
  variables: Record<string, string>,
  userId?: string,
  replyTo?: string
): Promise<boolean> {
  try {
    let template: { subject: string; body: string; enabled?: boolean } | null = null;
    if (userId) {
      const saved = await db.messageTemplate.findFirst({
        where: { userId, category },
        select: { subject: true, body: true, enabled: true },
      });
      if (saved) {
        if (!saved.enabled) {
          console.log(`[EMAIL SKIPPED] Template "${category}" is disabled - no email sent.`);
          return false;
        }
        template = saved;
      }
    }
    if (!template) {
      template = DEFAULT_TEMPLATES.find((item) => item.category === category) ?? null;
    }
    if (!template) {
      console.error(`No template found for category ${category}`);
      return false;
    }

    // The recipient name is always available to templates, even if the caller
    // forgot to pass it in variables.
    const data = { "{{customer_name}}": recipientName, ...variables };

    return await sendEmail({
      to: recipientEmail,
      subject: fillTemplate(template.subject, data),
      body: fillTemplate(template.body, data),
      replyTo,
    });
  } catch (error) {
    // Sanitized: error class only; database error messages can embed values.
    console.error(`Failed to send ${category} template email:`, error instanceof Error ? error.name : typeof error);
    return false;
  }
}

export function verificationEmailHtml(verifyUrl: string): string {
  return `
    <div style="max-width:480px;margin:0 auto;font-family:sans-serif">
      <h1 style="color:#111">Verify your email</h1>
      <p style="color:#333">Welcome to WorkHelm! Please verify your email to get started.</p>
      <a href="${verifyUrl}" style="display:inline-block;padding:12px 24px;background:#7c3aed;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">Verify Email</a>
      <p style="color:#666;font-size:14px;margin-top:24px">This link expires in 24 hours. If you didn't create this account, you can ignore this email.</p>
    </div>
  `;
}

export function resetPasswordEmailHtml(resetUrl: string): string {
  return `
    <div style="max-width:480px;margin:0 auto;font-family:sans-serif">
      <h1 style="color:#111">Reset your password</h1>
      <p style="color:#333">Click the button below to reset your password for your WorkHelm account.</p>
      <a href="${resetUrl}" style="display:inline-block;padding:12px 24px;background:#7c3aed;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">Reset Password</a>
      <p style="color:#666;font-size:14px;margin-top:24px">This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>
    </div>
  `;
}
