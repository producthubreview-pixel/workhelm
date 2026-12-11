import { timingSafeEqual } from "crypto";

export function postmarkReplyConfig() {
  const mailbox = process.env.POSTMARK_INBOUND_MAILBOX?.trim().toLowerCase();
  const secret = process.env.POSTMARK_INBOUND_HOOK_SECRET;
  return mailbox && /^[a-f0-9]{32}$/.test(mailbox) && secret && /^[a-zA-Z0-9_-]{32,128}$/.test(secret)
    ? { mailbox, secret }
    : null;
}

export function verifyPostmarkSecret(header: string | null, secret: string) {
  const incoming = Buffer.from(header ?? "");
  const canonical = Buffer.from(`Basic ${Buffer.from(`workhelm:${secret}`).toString("base64")}`);
  return incoming.length === canonical.length && timingSafeEqual(incoming, canonical);
}

export async function readBoundedText(req: Request, limit: number): Promise<string | null> {
  const len = req.headers.get("content-length");
  if (len && (!/^\d+$/.test(len) || Number(len) > limit)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decode = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decode.decode();
      total += chunk.value.byteLength;
      if (total > limit) { await reader.cancel(); return null; }
      text += decode.decode(chunk.value, { stream: true });
    }
  } catch { await reader.cancel().catch(() => {}); return null; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parsePostmarkReply(payload: unknown, mailbox: string) {
  if (!isRecord(payload) || !isRecord(payload.FromFull) || !/^[a-f0-9]{32}$/.test(mailbox)) return null;
  const recipient = payload.OriginalRecipient;
  if (typeof recipient !== "string") return null;
  const route = /^([a-f0-9]{32})\+([A-Za-z0-9_-]{8,24})@inbound\.postmarkapp\.com$/i.exec(recipient);
  if (!route || route[1].toLowerCase() !== mailbox || payload.MailboxHash !== route[2]) return null;
  const from = payload.FromFull.Email;
  const id = payload.MessageID;
  if (typeof from !== "string" || !/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(from) ||
      typeof id !== "string" || !/^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/.test(id)) return null;
  const text = typeof payload.TextBody === "string" ? payload.TextBody.trim() : "";
  const html = typeof payload.HtmlBody === "string" ? payload.HtmlBody : "";
  // Plain text only; never forward base64 attachments or raw HTML to the contractor.
  const body = text || html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").trim();
  return { token: route[2], from: from.toLowerCase(), id: id.toLowerCase(), subject: typeof payload.Subject === "string" ? payload.Subject : "(no subject)", text: body || "(No reply text; see the receiving inbox.)" };
}
