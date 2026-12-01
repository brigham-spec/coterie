import "server-only";

import Anthropic from "@anthropic-ai/sdk";

import { extractJsonObject } from "@/lib/json-extract";
import { normalizeEmail } from "@/lib/new-connections";

// Email-thread extraction engine (member-profile parity, ported from the
// prototype's showEmailPasteForMember, Coterie.html:16686). The operator pastes a
// raw email thread on a company profile; Claude reads it and returns the same
// structured shape the org-level Zapier sync lands in the EmailMessage ledger —
// subject, a short summary, projects/action-items it spotted, sentiment, the
// sender, and the date. Server-only: the prompt, model, and output shape live here
// so the Anthropic key never reaches the browser. The result is EPHEMERAL — the
// operator reviews it, then saveEmailMessage persists ONE EmailMessage row scoped
// to this company (a manual sibling to the synced rows, keyed manual:<uuid>).
//
// This is the manual analog to the background email sync, exactly as manual
// meeting-logging is the analog to the Fireflies sync. The saved EmailMessage is
// still single-company (one row anchored to the profile it was pasted on), but the
// same model pass ALSO lists the people on the thread (participants) so the
// operator can create a new contact or fill blanks on an existing one — the thread
// is often the first place a contact's email/phone/title appears.

// The company the thread was pasted on, plus its contact names, so the model can
// tell who the external sender is and ground the summary in a known relationship.
export type EmailExtractionContext = {
  orgName: string;
  contactNames: string[];
};

// The extracted message. Every field is a string; "" means "nothing found". The
// shape mirrors the EmailMessage columns: `projects` is comma-separated and
// `actionItems` is semicolon-separated so a manual row renders identically to a
// synced one on the Email Intelligence surface.
export type EmailExtraction = {
  subject: string;
  summary: string;
  projects: string;
  actionItems: string;
  sentiment: string;
  emailDate: string;
  fromName: string;
  fromEmail: string;
};

// One person spotted on the thread (to/from/cc + anyone quoted with a signature).
// Every field is a trimmed, bounded string; "" means "not found". phone/title come
// from email signatures when present. The server matches these to existing
// contacts and lets the operator create or fill-in a contact from them.
export type ThreadParticipant = {
  name: string;
  email: string;
  phone: string;
  title: string;
};

// The whole model pass: the saved single-company message PLUS the people list.
export type EmailThreadExtraction = {
  message: EmailExtraction;
  participants: ThreadParticipant[];
};

// Cap how many people we surface from one thread (a long CC list shouldn't flood
// the review panel). The model is told to prioritise the real humans.
const MAX_PARTICIPANTS = 15;

// PURE: coerce any JSON value to a trimmed, bounded string. The model is told to
// use "" for empty, but defends against the literal string "null" too.
function str(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const t = value.trim();
  return t.toLowerCase() === "null" ? "" : t.slice(0, max);
}

// PURE: normalise the model's sentiment to the vocabulary the Email surface tones
// on (positive → teal, negative → red, else slate). Anything else collapses to "".
function sentiment(value: unknown): string {
  const v = str(value, 20).toLowerCase();
  return v === "positive" || v === "negative" || v === "neutral" ? v : "";
}

/// PURE: parse the model's raw completion into a structured message. Pulls the
/// JSON object out of any fence/prose and coerces each field. Returns null when
/// nothing usable came back (no subject AND no summary) so the caller can treat it
/// as "couldn't read this thread".
export function parseEmailExtraction(raw: string): EmailExtraction | null {
  const json = extractJsonObject(raw);
  if (json == null) return null;

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const extraction: EmailExtraction = {
    subject: str(obj.subject, 200),
    summary: str(obj.summary, 1000),
    projects: str(obj.projects, 300),
    actionItems: str(obj.actionItems, 1000),
    sentiment: sentiment(obj.sentiment),
    emailDate: str(obj.emailDate, 40),
    fromName: str(obj.fromName, 120),
    fromEmail: str(obj.fromEmail, 200),
  };

  if (extraction.subject === "" && extraction.summary === "") return null;
  return extraction;
}

/// PURE: pull the `participants` array out of the model's completion. Each entry
/// is coerced + bounded the same way the message fields are, the email is
/// lowercased, and an entry with no name AND no email is dropped (nothing to act
/// on). Returns [] when the model listed nobody. The list is capped so a huge CC
/// list can't flood the review panel.
export function parseEmailParticipants(raw: string): ThreadParticipant[] {
  const json = extractJsonObject(raw);
  if (json == null) return [];

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return [];
    obj = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const raw_list = Array.isArray(obj.participants) ? obj.participants : [];
  const out: ThreadParticipant[] = [];
  for (const entry of raw_list) {
    if (typeof entry !== "object" || entry === null) continue;
    const p = entry as Record<string, unknown>;
    const name = str(p.name, 120);
    const email = str(p.email, 200).toLowerCase();
    if (name === "" && email === "") continue;
    out.push({ name, email, phone: str(p.phone, 40), title: str(p.title, 120) });
    if (out.length >= MAX_PARTICIPANTS) break;
  }
  return out;
}

// A contact as the matcher needs to see it (the subset the action selects).
export type MatchableContact = {
  id: string;
  name: string;
  email: string | null;
  additionalEmails: string[];
  phone: string | null;
  title: string | null;
};

/// PURE: find the existing contact a thread participant refers to. Email is the
/// strong key (primary OR one of the additional emails, case-insensitive); a name
/// match (exact, case-insensitive) is the fallback when the participant carries no
/// email or none lined up. Returns the contact id, or null for a stranger.
export function matchParticipantToContact(
  participant: ThreadParticipant,
  contacts: MatchableContact[],
): string | null {
  const email = normalizeEmail(participant.email);
  if (email !== "") {
    const byEmail = contacts.find(
      (c) =>
        normalizeEmail(c.email) === email ||
        c.additionalEmails.some((e) => normalizeEmail(e) === email),
    );
    if (byEmail != null) return byEmail.id;
  }
  const name = participant.name.trim().toLowerCase();
  if (name !== "") {
    const byName = contacts.find((c) => c.name.trim().toLowerCase() === name);
    if (byName != null) return byName.id;
  }
  return null;
}

/// PURE: the fields a participant can fill on an existing contact WITHOUT
/// overwriting anything (founder: "fill only blanks"). A field is offered only
/// when the contact's value is empty AND the participant has a value for it. An
/// empty object means there is nothing to add (the row shows "Already a contact").
export function fillableFields(
  contact: Pick<MatchableContact, "email" | "phone" | "title">,
  participant: ThreadParticipant,
): { email?: string; phone?: string; title?: string } {
  const fill: { email?: string; phone?: string; title?: string } = {};
  if ((contact.email ?? "").trim() === "" && participant.email !== "")
    fill.email = participant.email;
  if ((contact.phone ?? "").trim() === "" && participant.phone !== "")
    fill.phone = participant.phone;
  if ((contact.title ?? "").trim() === "" && participant.title !== "")
    fill.title = participant.title;
  return fill;
}

/// PURE: the user prompt handed to the model. Gives the member and its contacts as
/// context (so the model can name the external sender), then asks for the exact
/// JSON we consume. The thread body is bounded to keep the request small.
export function buildEmailPrompt(
  context: EmailExtractionContext,
  thread: string,
): string {
  const contacts = context.contactNames.filter(Boolean).slice(0, 8).join(", ");
  return `Read this email thread for the member profile of ${context.orgName} and extract structured relationship intelligence.

Known contacts at this member: ${contacts || "(none on file)"}

Focus on the MOST RECENT message for current status. Quote real project names, dates, and follow-ups. Prefer "" over inventing anything.

Return ONLY a valid JSON object (no markdown, no prose):
{"subject":"thread subject, strip RE:/FW: prefixes","summary":"2-3 sentence summary of where things stand. \\"\\" if unreadable","projects":"comma-separated project or deal names mentioned. \\"\\" if none","actionItems":"semicolon-separated follow-ups or next steps. \\"\\" if none","sentiment":"positive, neutral, or negative — the member's tone. \\"\\" if unclear","emailDate":"date of the most recent message, YYYY-MM-DD. \\"\\" if not stated","fromName":"name of the external sender. \\"\\" if unclear","fromEmail":"email address of the external sender. \\"\\" if not present","participants":[{"name":"person's full name","email":"their email address","phone":"phone from their signature. \\"\\" if none","title":"job title/role from their signature. \\"\\" if none"}]}

For "participants", list EVERY person on the thread (senders, To, and Cc) plus anyone quoted with a signature block. Use "" for any field you can't see. Only include a phone or title if it appears explicitly (e.g. in a signature) — never guess one.

EMAIL THREAD:
${thread.slice(0, 6000)}`;
}

const SYSTEM_PROMPT = `You analyse a pasted email thread for a relationship network. Return ONLY a single JSON object with the requested keys. Extract only information explicitly present in the thread — never invent, infer, or hallucinate. An empty string is always better than invented content.`;

/// Extract structured intelligence from a pasted email thread: the single-company
/// message PLUS the people on the thread. Ephemeral — nothing is stored; the
/// operator reviews, then saves the message / acts on the people. Returns null
/// when the model gives nothing usable for the message (no subject AND no
/// summary); participants ride along on that same pass.
export async function generateEmailExtraction(
  context: EmailExtractionContext,
  thread: string,
): Promise<EmailThreadExtraction | null> {
  const client = new Anthropic();
  const response = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 1500,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: buildEmailPrompt(context, thread) }],
  });

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  const message = parseEmailExtraction(text);
  if (message == null) return null;
  return { message, participants: parseEmailParticipants(text) };
}
