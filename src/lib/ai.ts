// AI provider abstraction for WorkHelm Stage 2 (LOCAL STAGING ONLY).
//
// Hard rule: no provider is called unless AI_PROVIDER_ENABLED === "true" AND
// AI_PROVIDER_API_KEY is set. Both are absent by default, so every draft comes
// from the deterministic template composer and is labeled as such. The provider
// path posts a compose request to AI_PROVIDER_BASE_URL (default a local fixture
// on 127.0.0.1:3210, used for testing) and is verified only against that
// fixture; no real external AI service has been called or verified. Nothing in
// this file sends messages; it only composes draft text for manual review.

export type FollowUpDraft = {
  subject: string;
  body: string;
  aiGenerated: boolean;
  label: string;
};

// Brief AI Feature 4 tone choices. "friendly" matches the original composer
// text (existing behavior is unchanged when tone is omitted).
export type MessageTone = "professional" | "friendly" | "direct";
export const MESSAGE_TONES: MessageTone[] = ["professional", "friendly", "direct"];

export function aiProviderEnabled(): boolean {
  return false; // External AI is outside the launch scope.
}

// Posts a compose request to the configured provider endpoint. Tested only
// against the local fixture (127.0.0.1). Throws on any failure so callers
// fail closed: a failed provider call returns an API error, never a silent
// fallback and never an outbound send.
async function callProvider(kind: string, prompt: string): Promise<{ subject: string; body: string }> {
  const baseUrl = process.env.AI_PROVIDER_BASE_URL || "http://127.0.0.1:3210";
  const res = await fetch(`${baseUrl}/v1/draft`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.AI_PROVIDER_API_KEY}`,
    },
    body: JSON.stringify({ kind, prompt }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`AI provider request failed with status ${res.status}`);
  }
  const data = await res.json();
  if (
    !data ||
    typeof data.subject !== "string" ||
    typeof data.body !== "string" ||
    !data.subject.trim() ||
    !data.body.trim()
  ) {
    throw new Error("AI provider returned a malformed draft");
  }
  return { subject: data.subject, body: data.body };
}

const AI_LABEL =
  "AI draft (local fixture provider). Review before sending - nothing sends automatically.";

export type CustomTemplate = {
  subject: string;
  body: string;
  name?: string;
};

// Renders a Templates-page template: {{variable}} placeholders substituted,
// unknown placeholders left intact so the owner sees them in review.
function renderTemplate(
  text: string,
  vars: Record<string, string>
): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, key) =>
    key in vars ? vars[key] : m
  );
}

const CUSTOM_TEMPLATE_LABEL =
  "Custom template draft (from your Templates page; no AI). Review before sending - nothing sends automatically.";

type EstimateFollowUpInput = {
  businessName: string;
  contactFirstName: string;
  estimateTitle: string;
  amount: number | null;
  daysSinceSent: number;
  phone?: string;
  expires?: string;
  customTemplate?: CustomTemplate | null;
  tone?: MessageTone;
};

export async function composeEstimateFollowUp(
  input: EstimateFollowUpInput
): Promise<FollowUpDraft> {
  const { businessName, contactFirstName, estimateTitle, amount, daysSinceSent } =
    input;
  const amountText =
    amount != null ? `$${amount.toLocaleString("en-US")}` : "the quoted amount";

  if (input.customTemplate) {
    const vars = {
      customer_name: contactFirstName,
      business: businessName,
      service: estimateTitle,
      estimate_amount: amountText,
      phone: input.phone ?? "the business contact on your estimate",
      expires: input.expires ?? "the stated expiration date",
    };
    return {
      subject: renderTemplate(input.customTemplate.subject, vars),
      body: renderTemplate(input.customTemplate.body, vars),
      aiGenerated: false,
      label: CUSTOM_TEMPLATE_LABEL,
    };
  }

  if (aiProviderEnabled()) {
    const prompt = `Write a short estimate follow-up message (${input.tone ?? "friendly"} tone) from ${businessName} to ${contactFirstName} about the estimate titled "${estimateTitle}" (${amountText}), sent ${daysSinceSent} day(s) ago. Ask them to reach out with questions. No invented facts, no discounts or offers.`;
    const d = await callProvider("estimate_followup", prompt);
    return { subject: d.subject, body: d.body, aiGenerated: true, label: AI_LABEL };
  }

  const tone = input.tone ?? "friendly";
  let subject = `Following up: ${estimateTitle}`;
  let body: string;
  if (tone === "professional") {
    body = [
      `Dear ${contactFirstName},`,
      ``,
      `I am following up regarding the estimate for ${estimateTitle} (${amountText}). Please let me know if you have any questions or would like to proceed.`,
      ``,
      `If your plans have changed, a quick reply either way is appreciated.`,
      ``,
      `Sincerely,`,
      businessName,
    ].join("\n");
  } else if (tone === "direct") {
    subject = `${estimateTitle} - estimate follow-up`;
    body = [
      `Hi ${contactFirstName},`,
      ``,
      `Quick check: estimate for ${estimateTitle} (${amountText}). Still interested? Reply yes or no and I will take it from there.`,
      ``,
      businessName,
    ].join("\n");
  } else {
    body = [
      `Hi ${contactFirstName},`,
      ``,
      `Just checking in on the estimate for ${estimateTitle} (${amountText}). Happy to answer any questions.`,
      ``,
      `If the timing isn't right, no problem - just let me know either way so I can plan accordingly.`,
      ``,
      `Thanks,`,
      businessName,
    ].join("\n");
  }

  return {
    subject,
    body,
    aiGenerated: false,
    label:
      "Template draft (AI provider not enabled). Review before sending - nothing sends automatically.",
  };
}

type LeadResponseInput = {
  businessName: string;
  leadFirstName: string;
  serviceRequested: string | null;
  customTemplate?: CustomTemplate | null;
  tone?: MessageTone;
};

export async function composeLeadResponse(
  input: LeadResponseInput
): Promise<FollowUpDraft> {
  const { businessName, leadFirstName, serviceRequested } = input;
  if (input.customTemplate) {
    const vars = {
      customer_name: leadFirstName,
      business: businessName,
      service: serviceRequested || "your project",
    };
    return {
      subject: renderTemplate(input.customTemplate.subject, vars),
      body: renderTemplate(input.customTemplate.body, vars),
      aiGenerated: false,
      label: CUSTOM_TEMPLATE_LABEL,
    };
  }
  if (aiProviderEnabled()) {
    const prompt = `Write a short first response (${input.tone ?? "friendly"} tone) from ${businessName} to a new lead named ${leadFirstName} who asked about: ${serviceRequested || "a service"}. Thank them, say you will follow up with details, and invite questions. No invented facts, no pricing, no offers.`;
    const d = await callProvider("lead_response", prompt);
    return { subject: d.subject, body: d.body, aiGenerated: true, label: AI_LABEL };
  }
  const serviceText = serviceRequested
    ? `about ${serviceRequested}`
    : "about your project";
  const tone = input.tone ?? "friendly";
  let subject = `Re: your request${serviceRequested ? ` - ${serviceRequested}` : ""}`;
  let body: string;
  if (tone === "professional") {
    body = [
      `Dear ${leadFirstName},`,
      ``,
      `Thank you for contacting ${businessName} ${serviceText}. To prepare an accurate response, could you share what you need done and your preferred contact method?`,
      ``,
      `We will follow up with details promptly.`,
      ``,
      `Sincerely,`,
      businessName,
    ].join("\n");
  } else if (tone === "direct") {
    subject = `Your request${serviceRequested ? ` - ${serviceRequested}` : ""}`;
    body = [
      `Hi ${leadFirstName},`,
      ``,
      `Got your request ${serviceText}. What do you need done, and what is the best number to reach you?`,
      ``,
      businessName,
    ].join("\n");
  } else {
    body = [
      `Hi ${leadFirstName},`,
      ``,
      `Thanks for reaching out ${serviceText}. Could you share a few details - what you need done and the best way to reach you?`,
      ``,
      `Happy to answer any questions in the meantime.`,
      ``,
      `Thanks,`,
      businessName,
    ].join("\n");
  }
  return {
    subject,
    body,
    aiGenerated: false,
    label:
      "Template draft (AI provider not enabled). Review before sending - nothing sends automatically.",
  };
}

type LeadFollowUpInput = {
  businessName: string;
  leadFirstName: string;
  serviceRequested: string | null;
  stepNumber: number; // 1-based follow-up step
  phone?: string;
  customTemplate?: CustomTemplate | null;
  tone?: MessageTone;
};

// Lead-sequence follow-up (before any estimate is sent). Mirrors
// composeEstimateFollowUp: custom Templates-page template first, provider
// when enabled, deterministic template otherwise.
export async function composeLeadFollowUp(
  input: LeadFollowUpInput
): Promise<FollowUpDraft> {
  const { businessName, leadFirstName, serviceRequested, stepNumber } = input;
  const serviceText = serviceRequested
    ? `about ${serviceRequested}`
    : "about your project";
  if (input.customTemplate) {
    const vars = {
      customer_name: leadFirstName,
      business: businessName,
      service: serviceRequested || "your project",
      phone: input.phone ?? "the business contact you already have",
    };
    return {
      subject: renderTemplate(input.customTemplate.subject, vars),
      body: renderTemplate(input.customTemplate.body, vars),
      aiGenerated: false,
      label: CUSTOM_TEMPLATE_LABEL,
    };
  }
  if (aiProviderEnabled()) {
    const prompt = `Write a short follow-up #${stepNumber} (${input.tone ?? "friendly"} tone) from ${businessName} to a lead named ${leadFirstName} who asked ${serviceText} but has not received an estimate yet. Ask if they still need the work and offer to prepare an estimate. No invented facts, no pricing, no offers.`;
    const d = await callProvider("lead_followup", prompt);
    return { subject: d.subject, body: d.body, aiGenerated: true, label: AI_LABEL };
  }
  const subject =
    stepNumber <= 1
      ? `Still need a hand${serviceRequested ? ` with ${serviceRequested}` : ""}?`
      : `Following up${serviceRequested ? `: ${serviceRequested}` : ""}`;
  const body = [
    `Hi ${leadFirstName},`,
    ``,
    stepNumber <= 1
      ? `${businessName} here - you reached out ${serviceText}. Still interested? I would be glad to put together an estimate.`
      : `Just checking in again ${serviceText}. If you still need the work, reply here and I will get an estimate over to you.`,
    ``,
    `If the timing isn't right, no problem - just let me know either way.`,
    ``,
    `Thanks,`,
    businessName,
  ].join("\n");
  return {
    subject,
    body,
    aiGenerated: false,
    label:
      "Template draft (AI provider not enabled). Review before sending - nothing sends automatically.",
  };
}

// Structured message kinds the assistant can actually draft without an AI
// provider. Freeform "write whatever I say" is NOT supported without a
// provider - the API says so explicitly instead of parroting the instruction
// back as a fake draft.
export type MessageKind =
  | "thank_you"
  | "appointment_confirmation"
  | "appointment_reminder"
  | "estimate_reminder"
  | "payment_reminder"
  | "review_request";
export const MESSAGE_KINDS: MessageKind[] = [
  "thank_you",
  "appointment_confirmation",
  "appointment_reminder",
  "estimate_reminder",
  "payment_reminder",
  "review_request",
];

type GenericMessageInput = {
  businessName: string;
  kind: MessageKind;
  recipientName?: string | null;
  // Optional real details supplied by the owner (e.g. "Friday 2pm",
  // "water heater install", "$1,400"). Never invented.
  detail?: string | null;
  reviewLink?: string | null;
  tone?: MessageTone;
};

export async function composeGenericMessage(
  input: GenericMessageInput
): Promise<FollowUpDraft> {
  const { businessName, kind } = input;
  const tone = input.tone ?? "professional";
  const name = input.recipientName?.trim() || null;
  const detail = input.detail?.trim() || null;
  const hi =
    tone === "professional"
      ? name ? `Dear ${name},` : "Hello,"
      : name ? `Hi ${name},` : "Hi,";
  const bye =
    tone === "professional"
      ? ["Sincerely,", businessName]
      : tone === "direct"
        ? [businessName]
        : ["Thanks,", businessName];
  const questions =
    tone === "direct"
      ? "Reply to confirm."
      : tone === "friendly"
        ? "Any questions, just reply - happy to help!"
        : "Please let me know if you have any questions.";

  let subject: string;
  let core: string[];
  switch (kind) {
    case "thank_you":
      subject = `Thank you${detail ? ` - ${detail}` : ""}`;
      core = [
        `Thank you for choosing ${businessName}${detail ? ` for ${detail}` : ""}. It was a pleasure working with you.`,
      ];
      break;
    case "appointment_confirmation":
      subject = `Appointment confirmed${detail ? ` - ${detail}` : ""}`;
      core = [
        `Confirming your appointment${detail ? ` for ${detail}` : ""} with ${businessName}.`,
        questions,
      ];
      break;
    case "appointment_reminder":
      subject = `Reminder: your appointment${detail ? ` - ${detail}` : ""}`;
      core = [
        `A quick reminder about your appointment${detail ? ` for ${detail}` : ""} with ${businessName}.`,
        questions,
      ];
      break;
    case "estimate_reminder":
      subject = `Following up on your estimate${detail ? ` - ${detail}` : ""}`;
      core = [
        `Just checking in on your estimate${detail ? ` for ${detail}` : ""}.`,
        questions,
      ];
      break;
    case "payment_reminder":
      subject = `Payment reminder${detail ? ` - ${detail}` : ""}`;
      core = [
        `A friendly reminder that payment${detail ? ` for ${detail}` : ""} is due.`,
        questions,
      ];
      break;
    case "review_request":
      subject = `How did we do${name ? `, ${name}` : ""}?`;
      core = [
        `Thank you for choosing ${businessName}${detail ? ` for ${detail}` : ""}. If you have a minute, a quick review helps us a lot${input.reviewLink ? `: ${input.reviewLink}` : " - just reply and we will send the link"}.`,
      ];
      break;
  }

  if (aiProviderEnabled()) {
    const prompt = `Write a short ${kind.replace(/_/g, " ")} message (${tone} tone) from ${businessName}${name ? ` to ${name}` : ""}.${detail ? ` Detail: ${detail}.` : ""} No invented facts, no offers.`;
    const d = await callProvider(kind, prompt);
    return { subject: d.subject, body: d.body, aiGenerated: true, label: AI_LABEL };
  }

  const body = [hi, "", ...core, "", ...bye].join("\n");
  return {
    subject,
    body,
    aiGenerated: false,
    label: `Template draft (no AI provider; kind: ${kind}; tone: ${tone}). Review before sending - nothing sends automatically.`,
  };
}
