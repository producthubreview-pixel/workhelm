import { Resend } from "resend";
import { MessageTemplateCategory } from "@prisma/client";
import { db } from "@/lib/db";
import { DEFAULT_TEMPLATES, fillTemplate } from "@/lib/template-defaults";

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
}

export async function sendEmail({ to, subject, body, html, replyTo }: SendEmailParams): Promise<boolean> {
  const emailHtml = html || (body || "").split(/\n\s*\n/).map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br />")}</p>`).join("");
  // Outbound gate: the EMAIL_OUTBOUND_ENABLED switch now actually works.
  // Anything other than the exact string "true" blocks every send and
  // returns false: a blocked send must NOT be treated as delivered, so
  // follow-ups stay PENDING instead of being marked COMPLETED.
  // Production must set EMAIL_OUTBOUND_ENABLED=true at deploy time.
  // Logs never include recipients, subjects, bodies or key material.
  if (process.env.EMAIL_OUTBOUND_ENABLED !== "true") {
    console.log("[EMAIL DISABLED BY SWITCH] Outbound email blocked by EMAIL_OUTBOUND_ENABLED.");
    return false;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log("[EMAIL DISABLED] Outbound email blocked: RESEND_API_KEY is not set.");
    return false;
  }

  try {
    // The Resend client is created only after both gates pass, so Preview
    // runs normally with no RESEND_API_KEY present.
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: fromAddress,
      to,
      subject,
      html: emailHtml,
      replyTo: replyTo || undefined,
    });

    if (error) {
      // Sanitized: name + status code only. The full error object can echo
      // request data (for example a rejected recipient address), so it is
      // never logged.
      console.error("Resend send error:", JSON.stringify({ name: error?.name ?? null, statusCode: error?.statusCode ?? null }));
      return false;
    }

    return true;
  } catch (err) {
    // Sanitized: error class only, never the message or object.
    console.error("Email send failed:", err instanceof Error ? err.name : typeof err);
    return false;
  }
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
