import { describe, expect, test } from "vitest";

import {
  buildEmailPrompt,
  fillableFields,
  matchParticipantToContact,
  parseEmailExtraction,
  parseEmailParticipants,
  type EmailExtractionContext,
  type MatchableContact,
  type ThreadParticipant,
} from "@/lib/extract-email";

// Unit coverage for the pure extract-email helpers. Asserts the parser pulls a
// JSON object out of fenced / prose-wrapped output, coerces every field to a
// bounded string, treats the literal "null" as empty, normalises sentiment to the
// teal/red/slate vocabulary, and signals failure (null) when the thread was
// unreadable (no subject AND no summary); and that the prompt embeds the member,
// its contacts, and the exact JSON shape we consume.

const full = JSON.stringify({
  subject: "Kingston site tour follow-up",
  summary: "They confirmed the Sept 12 tour and asked for the IDA PILOT term sheet.",
  projects: "Kingston Mill Redevelopment",
  actionItems: "Send PILOT term sheet; schedule the site tour",
  sentiment: "positive",
  emailDate: "2026-06-30",
  fromName: "Jane Doe",
  fromEmail: "jane@acmemills.example",
});

describe("parseEmailExtraction", () => {
  test("extracts every field from a clean JSON object", () => {
    const e = parseEmailExtraction(full);
    expect(e).not.toBeNull();
    expect(e).toEqual({
      subject: "Kingston site tour follow-up",
      summary:
        "They confirmed the Sept 12 tour and asked for the IDA PILOT term sheet.",
      projects: "Kingston Mill Redevelopment",
      actionItems: "Send PILOT term sheet; schedule the site tour",
      sentiment: "positive",
      emailDate: "2026-06-30",
      fromName: "Jane Doe",
      fromEmail: "jane@acmemills.example",
    });
  });

  test("pulls the object out of a markdown fence with surrounding prose", () => {
    const raw = "Here's what I found:\n```json\n" + full + "\n```\nDone.";
    const e = parseEmailExtraction(raw);
    expect(e).not.toBeNull();
    expect(e!.subject).toBe("Kingston site tour follow-up");
  });

  test("normalises an out-of-vocabulary sentiment to empty", () => {
    const e = parseEmailExtraction(
      JSON.stringify({ subject: "Hi", sentiment: "enthusiastic" }),
    );
    expect(e).not.toBeNull();
    expect(e!.sentiment).toBe("");
  });

  test("keeps positive/neutral/negative sentiment (case-insensitive)", () => {
    expect(parseEmailExtraction(JSON.stringify({ subject: "a", sentiment: "NEGATIVE" }))!.sentiment).toBe("negative");
    expect(parseEmailExtraction(JSON.stringify({ subject: "a", sentiment: "Neutral" }))!.sentiment).toBe("neutral");
  });

  test('treats the literal string "null" as empty', () => {
    const e = parseEmailExtraction(
      JSON.stringify({ subject: "Re: proposal", projects: "null", fromEmail: "null" }),
    );
    expect(e).not.toBeNull();
    expect(e!.projects).toBe("");
    expect(e!.fromEmail).toBe("");
  });

  test("coerces non-string fields to empty strings", () => {
    const e = parseEmailExtraction(
      JSON.stringify({ subject: "Update", projects: 42, actionItems: null }),
    );
    expect(e).not.toBeNull();
    expect(e!.projects).toBe("");
    expect(e!.actionItems).toBe("");
  });

  test("returns null when no JSON object is present", () => {
    expect(parseEmailExtraction("no json here")).toBeNull();
    expect(parseEmailExtraction("")).toBeNull();
  });

  test("returns null when neither subject nor summary is present", () => {
    // Action items alone can't anchor a message — nothing readable came back.
    const e = parseEmailExtraction(
      JSON.stringify({ actionItems: "call them back", sentiment: "positive" }),
    );
    expect(e).toBeNull();
  });

  test("keeps a message with only a summary", () => {
    const e = parseEmailExtraction(
      JSON.stringify({ summary: "Quick note confirming receipt." }),
    );
    expect(e).not.toBeNull();
    expect(e!.summary).toBe("Quick note confirming receipt.");
    expect(e!.subject).toBe("");
  });
});

describe("buildEmailPrompt", () => {
  const context: EmailExtractionContext = {
    orgName: "Acme Mills",
    contactNames: ["Jane Doe", "John Roe"],
  };

  test("embeds the member, its contacts, the thread, and the JSON shape", () => {
    const prompt = buildEmailPrompt(context, "From: jane@acmemills.example\nHi there");
    expect(prompt).toContain("Acme Mills");
    expect(prompt).toContain("Jane Doe, John Roe");
    expect(prompt).toContain("From: jane@acmemills.example");
    expect(prompt).toContain('"actionItems"');
    expect(prompt).toContain('"sentiment"');
  });

  test("falls back to a placeholder when no contacts are on file", () => {
    const prompt = buildEmailPrompt({ ...context, contactNames: [] }, "body");
    expect(prompt).toContain("(none on file)");
  });

  test("truncates a very long thread to keep the request small", () => {
    const long = "x".repeat(7000);
    const prompt = buildEmailPrompt(context, long);
    expect(prompt).toContain("x".repeat(6000));
    expect(prompt).not.toContain("x".repeat(6001));
  });

  test("asks for the participants list", () => {
    const prompt = buildEmailPrompt(context, "body");
    expect(prompt).toContain('"participants"');
  });
});

// The thread extraction now also lists the people on the thread so the operator
// can create a new contact or fill blanks on an existing one. Cover the pure
// pieces: parsing/bounding the participant array, matching a person to a contact,
// and computing the never-overwrite fill set.

function participant(p: Partial<ThreadParticipant>): ThreadParticipant {
  return { name: "", email: "", phone: "", title: "", ...p };
}

describe("parseEmailParticipants", () => {
  test("extracts and lowercases emails, keeps phone/title", () => {
    const raw = JSON.stringify({
      subject: "Hi",
      participants: [
        { name: "Dana Reed", email: "Dana@Acme.com", phone: "555-1212", title: "VP" },
      ],
    });
    expect(parseEmailParticipants(raw)).toEqual([
      { name: "Dana Reed", email: "dana@acme.com", phone: "555-1212", title: "VP" },
    ]);
  });

  test("drops an entry with neither name nor email", () => {
    const raw = JSON.stringify({
      participants: [
        { name: "", email: "", phone: "555", title: "CEO" },
        { name: "Jo", email: "", phone: "", title: "" },
      ],
    });
    expect(parseEmailParticipants(raw)).toEqual([
      { name: "Jo", email: "", phone: "", title: "" },
    ]);
  });

  test("returns [] when there is no participants array", () => {
    expect(parseEmailParticipants(JSON.stringify({ subject: "x" }))).toEqual([]);
    expect(parseEmailParticipants("not json")).toEqual([]);
    expect(parseEmailParticipants(JSON.stringify({ participants: "nope" }))).toEqual([]);
  });

  test("caps the list at 15 people", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `P${i}`, email: "" }));
    expect(parseEmailParticipants(JSON.stringify({ participants: many }))).toHaveLength(15);
  });

  test("bounds each field and defends against the literal 'null'", () => {
    const raw = JSON.stringify({
      participants: [
        { name: "x".repeat(200), email: "null", phone: "y".repeat(100), title: "z".repeat(200) },
      ],
    });
    const [p] = parseEmailParticipants(raw);
    expect(p.name).toHaveLength(120);
    expect(p.email).toBe("");
    expect(p.phone).toHaveLength(40);
    expect(p.title).toHaveLength(120);
  });
});

describe("matchParticipantToContact", () => {
  const contacts: MatchableContact[] = [
    {
      id: "c1",
      name: "Dana Reed",
      email: "dana@acme.com",
      additionalEmails: ["dana.reed@gmail.com"],
      phone: null,
      title: null,
    },
    {
      id: "c2",
      name: "Sam Lee",
      email: null,
      additionalEmails: [],
      phone: "555",
      title: "CFO",
    },
  ];

  test("matches on primary email, case-insensitively", () => {
    expect(matchParticipantToContact(participant({ email: "DANA@acme.com" }), contacts)).toBe("c1");
  });

  test("matches on an additional email", () => {
    expect(
      matchParticipantToContact(participant({ email: "dana.reed@gmail.com" }), contacts),
    ).toBe("c1");
  });

  test("falls back to an exact name match when no email lines up", () => {
    expect(matchParticipantToContact(participant({ name: "sam lee" }), contacts)).toBe("c2");
  });

  test("returns null for a stranger", () => {
    expect(
      matchParticipantToContact(participant({ name: "New Person", email: "new@x.com" }), contacts),
    ).toBeNull();
  });
});

describe("fillableFields", () => {
  test("offers only fields the contact is missing and the person supplies", () => {
    expect(
      fillableFields(
        { email: null, phone: "555", title: "" },
        participant({ email: "d@acme.com", phone: "999", title: "VP" }),
      ),
    ).toEqual({ email: "d@acme.com", title: "VP" });
  });

  test("empty when the contact already has everything the person could fill", () => {
    expect(
      fillableFields(
        { email: "have@x.com", phone: "555", title: "VP" },
        participant({ email: "other@x.com", phone: "999", title: "Chair" }),
      ),
    ).toEqual({});
  });

  test("empty when the person supplies nothing for the blanks", () => {
    expect(
      fillableFields({ email: null, phone: null, title: null }, participant({})),
    ).toEqual({});
  });
});
