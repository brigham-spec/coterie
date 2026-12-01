import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { withOrg } from "@/lib/tenant";
import type { EmailExtractionContext, EmailExtraction } from "@/lib/extract-email";

// Action-level integration test for email correspondence (member-profile parity).
// Runs against the real Neon DB, mocking only two external seams: Clerk
// (requireOrgContext) and the Anthropic engine (generateEmailExtraction). Proves
// the extract action grounds the model in THIS company's own name + contacts
// (never another tenant's), that saveEmailMessage lands a manual EmailMessage row
// scoped to THIS tenant (keyed manual:…), and that both writes refuse a foreign
// company id. deleteEmailCorrespondence drops a row RLS-scoped.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const mockCtx = vi.hoisted(() => ({ orgId: "", orgName: "", userId: "", userName: "" }));
vi.mock("@/lib/auth", () => ({
  requireOrgContext: vi.fn(async () => mockCtx),
}));

const genSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/extract-email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extract-email")>();
  return { ...actual, generateEmailExtraction: genSpy };
});

const {
  extractEmailThreadAction,
  saveEmailMessage,
  deleteEmailCorrespondence,
  toggleEmailActionItem,
  updateEmailMessage,
  promoteEmailActionItem,
} = await import("@/app/dashboard/companies/[id]/actions");

const orgA = { id: randomUUID(), name: `TENANT_A_${randomUUID()}` };
const orgB = { id: randomUUID(), name: `TENANT_B_${randomUUID()}` };

// A staff user of orgA — the default owner of a promoted email commitment.
const staffUser = {
  id: randomUUID(),
  clerkId: `clerk_${randomUUID()}`,
  email: `staff_${randomUUID()}@example.com`,
  name: "Staff Member",
};

const companyAId = randomUUID();
const contactAId = randomUUID();
const companyBId = randomUUID();

beforeAll(async () => {
  await prisma.organization.createMany({
    data: [
      { ...orgA, orgType: "edc" },
      { ...orgB, orgType: "chamber" },
    ],
  });
  await prisma.user.create({ data: staffUser });
  await prisma.orgMembership.create({
    data: { orgId: orgA.id, userId: staffUser.id, role: "staff" },
  });

  await withOrg(orgA.id, async (tx) => {
    await tx.company.create({
      data: {
        id: companyAId,
        orgId: orgA.id,
        name: "Acme Mills",
        status: "member",
        industry: "Manufacturing",
        annualValue: 1000,
      },
    });
    await tx.contact.create({
      data: {
        id: contactAId,
        orgId: orgA.id,
        companyId: companyAId,
        name: "Jane Doe",
        isPrimary: true,
      },
    });
  });

  // Org B: its own company — must stay invisible to org A's actions.
  await withOrg(orgB.id, async (tx) => {
    await tx.company.create({
      data: {
        id: companyBId,
        orgId: orgB.id,
        name: "Beta Corp",
        status: "member",
        industry: "Legal",
        annualValue: 1000,
      },
    });
  });

  mockCtx.orgId = orgA.id;
  mockCtx.orgName = orgA.name;
  mockCtx.userId = staffUser.id;
});

afterAll(async () => {
  await prisma.organization.deleteMany({ where: { id: { in: [orgA.id, orgB.id] } } });
  await prisma.user.deleteMany({ where: { id: staffUser.id } });
  await prisma.$disconnect();
});

beforeEach(() => {
  genSpy.mockReset();
});

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

const sample: EmailExtraction = {
  subject: "Kingston site tour follow-up",
  summary: "They confirmed the tour and asked for the PILOT term sheet.",
  projects: "Kingston Mill Redevelopment",
  actionItems: "Send PILOT term sheet; schedule the site tour",
  sentiment: "positive",
  emailDate: "2026-06-30",
  fromName: "Jane Doe",
  fromEmail: "jane@acmemills.example",
};

describe("extractEmailThreadAction", () => {
  test("grounds the model in this company's own name and contacts", async () => {
    genSpy.mockResolvedValue({ message: sample, participants: [] });

    const state = await extractEmailThreadAction(
      { status: "idle" },
      fd({ companyId: companyAId, thread: "From: jane@acmemills.example\nHi" }),
    );
    expect(state).toEqual({ status: "ok", extraction: sample, people: [] });

    expect(genSpy).toHaveBeenCalledTimes(1);
    const context = genSpy.mock.calls[0][0] as EmailExtractionContext;
    expect(context.orgName).toBe("Acme Mills");
    expect(context.contactNames).toEqual(["Jane Doe"]);
  });

  test("rejects an empty thread before calling the model", async () => {
    const state = await extractEmailThreadAction(
      { status: "idle" },
      fd({ companyId: companyAId, thread: "   " }),
    );
    expect(state).toEqual({ status: "error", message: "Paste an email thread first." });
    expect(genSpy).not.toHaveBeenCalled();
  });

  test("surfaces an unreadable thread as a 'could not read' error", async () => {
    genSpy.mockResolvedValue(null);
    const state = await extractEmailThreadAction(
      { status: "idle" },
      fd({ companyId: companyAId, thread: "garbled" }),
    );
    expect(state).toEqual({
      status: "error",
      message: "Could not read that email thread.",
    });
  });

  test("refuses a company id from another tenant (RLS → not found)", async () => {
    const state = await extractEmailThreadAction(
      { status: "idle" },
      fd({ companyId: companyBId, thread: "From: someone\nHi" }),
    );
    expect(state).toEqual({
      status: "error",
      message: "company not found in this organization",
    });
    expect(genSpy).not.toHaveBeenCalled();
  });
});

describe("saveEmailMessage", () => {
  test("lands a manual EmailMessage row scoped to this company", async () => {
    const state = await saveEmailMessage(
      { status: "idle" },
      fd({ companyId: companyAId, extraction: JSON.stringify(sample) }),
    );
    expect(state).toEqual({ status: "saved" });

    const rows = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findMany({ where: { companyId: companyAId } }),
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.subject).toBe("Kingston site tour follow-up");
    expect(row.summary).toBe(sample.summary);
    expect(row.projects).toBe("Kingston Mill Redevelopment");
    expect(row.actionItems).toBe("Send PILOT term sheet; schedule the site tour");
    expect(row.sentiment).toBe("positive");
    expect(row.fromEmail).toBe("jane@acmemills.example");
    // Manual rows are keyed manual:… so the profile card can tag them.
    expect(row.externalKey.startsWith("manual:")).toBe(true);
  });

  test("rejects an extraction with neither subject nor summary", async () => {
    const state = await saveEmailMessage(
      { status: "idle" },
      fd({
        companyId: companyAId,
        extraction: JSON.stringify({ actionItems: "call back" }),
      }),
    );
    expect(state).toEqual({ status: "error", message: "Nothing to save." });
  });

  test("refuses to write to another tenant's company (RLS → not found)", async () => {
    const state = await saveEmailMessage(
      { status: "idle" },
      fd({
        companyId: companyBId,
        extraction: JSON.stringify({ subject: "leaked" }),
      }),
    );
    expect(state).toEqual({
      status: "error",
      message: "company not found in this organization",
    });

    const rows = await withOrg(orgB.id, (tx) =>
      tx.emailMessage.findMany({ where: { companyId: companyBId } }),
    );
    expect(rows).toHaveLength(0);
  });
});

describe("toggleEmailActionItem", () => {
  test("checks and unchecks an item, persisting the index set per tenant", async () => {
    const id = randomUUID();
    await withOrg(orgA.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id,
          orgId: orgA.id,
          companyId: companyAId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Follow-ups",
          actionItems: "Send term sheet; schedule tour; loop in counsel",
          syncedAt: new Date(),
        },
      }),
    );

    // Check item 1, then item 0 — the set is stored sorted.
    let state = await toggleEmailActionItem(
      fd({ id, companyId: companyAId, index: "1", done: "true" }),
    );
    expect(state).toEqual({ status: "saved" });
    state = await toggleEmailActionItem(
      fd({ id, companyId: companyAId, index: "0", done: "true" }),
    );
    expect(state).toEqual({ status: "saved" });

    let row = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.doneActionItems).toEqual([0, 1]);

    // Unchecking item 1 leaves only item 0.
    await toggleEmailActionItem(
      fd({ id, companyId: companyAId, index: "1", done: "false" }),
    );
    row = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.doneActionItems).toEqual([0]);

    // Re-sending the state we already hold is a no-op (still reports saved).
    state = await toggleEmailActionItem(
      fd({ id, companyId: companyAId, index: "0", done: "true" }),
    );
    expect(state).toEqual({ status: "saved" });
    row = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.doneActionItems).toEqual([0]);

    await withOrg(orgA.id, (tx) => tx.emailMessage.deleteMany({ where: { id } }));
  });

  test("rejects a non-integer index without a write", async () => {
    const state = await toggleEmailActionItem(
      fd({ id: randomUUID(), companyId: companyAId, index: "x", done: "true" }),
    );
    expect(state).toEqual({ status: "error", message: "Invalid action item." });
  });

  test("refuses a foreign email id (RLS → not found)", async () => {
    const foreignId = randomUUID();
    await withOrg(orgB.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id: foreignId,
          orgId: orgB.id,
          companyId: companyBId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Beta only",
          actionItems: "secret",
          syncedAt: new Date(),
        },
      }),
    );

    const state = await toggleEmailActionItem(
      fd({ id: foreignId, companyId: companyAId, index: "0", done: "true" }),
    );
    expect(state).toEqual({
      status: "error",
      message: "Email not found in this organization.",
    });

    const row = await withOrg(orgB.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id: foreignId } }),
    );
    expect(row?.doneActionItems).toEqual([]);
  });
});

describe("updateEmailMessage", () => {
  test("edits a saved manual row, re-coercing through the bounds", async () => {
    const id = randomUUID();
    await withOrg(orgA.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id,
          orgId: orgA.id,
          companyId: companyAId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Old subject",
          summary: "Old summary",
          actionItems: "a; b; c",
          doneActionItems: [1],
          syncedAt: new Date(),
        },
      }),
    );

    const state = await updateEmailMessage(
      { status: "idle" },
      fd({
        id,
        companyId: companyAId,
        extraction: JSON.stringify({
          subject: "New subject",
          summary: "New summary",
          projects: "Kingston Mill",
          actionItems: "a; b; c",
          sentiment: "WILD", // not in vocab → collapsed to ""
          fromName: "Jane Doe",
          fromEmail: "jane@acmemills.example",
          emailDate: "2026-07-01",
        }),
      }),
    );
    expect(state).toEqual({ status: "saved" });

    const row = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.subject).toBe("New subject");
    expect(row?.summary).toBe("New summary");
    expect(row?.projects).toBe("Kingston Mill");
    expect(row?.sentiment).toBe(""); // bounds scrubbed the off-vocab value
    // doneActionItems is left untouched by the update.
    expect(row?.doneActionItems).toEqual([1]);

    await withOrg(orgA.id, (tx) => tx.emailMessage.deleteMany({ where: { id } }));
  });

  test("refuses a synced row (manual-only guard, no write)", async () => {
    const id = randomUUID();
    await withOrg(orgA.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id,
          orgId: orgA.id,
          companyId: companyAId,
          externalKey: `thread-${randomUUID()}`,
          subject: "Synced by Zapier",
          syncedAt: new Date(),
        },
      }),
    );

    const state = await updateEmailMessage(
      { status: "idle" },
      fd({
        id,
        companyId: companyAId,
        extraction: JSON.stringify({ subject: "tampered", summary: "x" }),
      }),
    );
    expect(state).toEqual({
      status: "error",
      message: "Email not found in this organization.",
    });

    const row = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.subject).toBe("Synced by Zapier");

    await withOrg(orgA.id, (tx) => tx.emailMessage.deleteMany({ where: { id } }));
  });

  test("refuses a foreign tenant's row (RLS → no-op)", async () => {
    const id = randomUUID();
    await withOrg(orgB.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id,
          orgId: orgB.id,
          companyId: companyBId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Beta only",
          syncedAt: new Date(),
        },
      }),
    );

    const state = await updateEmailMessage(
      { status: "idle" },
      fd({
        id,
        companyId: companyBId,
        extraction: JSON.stringify({ subject: "leaked", summary: "x" }),
      }),
    );
    expect(state).toEqual({
      status: "error",
      message: "Email not found in this organization.",
    });

    const row = await withOrg(orgB.id, (tx) =>
      tx.emailMessage.findUnique({ where: { id } }),
    );
    expect(row?.subject).toBe("Beta only");

    await withOrg(orgB.id, (tx) => tx.emailMessage.deleteMany({ where: { id } }));
  });

  test("rejects an extraction with neither subject nor summary", async () => {
    const state = await updateEmailMessage(
      { status: "idle" },
      fd({
        id: randomUUID(),
        companyId: companyAId,
        extraction: JSON.stringify({ actionItems: "nothing" }),
      }),
    );
    expect(state).toEqual({ status: "error", message: "Nothing to save." });
  });
});

describe("promoteEmailActionItem", () => {
  test("promotes an email follow-up into a tracked we-owe commitment", async () => {
    const emailId = randomUUID();
    await withOrg(orgA.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id: emailId,
          orgId: orgA.id,
          companyId: companyAId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Follow-ups",
          actionItems: "Send the PILOT term sheet",
          syncedAt: new Date(),
        },
      }),
    );

    const state = await promoteEmailActionItem(
      fd({
        emailId,
        companyId: companyAId,
        text: "Send the PILOT term sheet",
      }),
    );
    expect(state).toEqual({ status: "saved" });

    const items = await withOrg(orgA.id, (tx) =>
      tx.actionItem.findMany({ where: { emailMessageId: emailId } }),
    );
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item.text).toBe("Send the PILOT term sheet");
    expect(item.companyId).toBe(companyAId);
    expect(item.status).toBe("open");
    // Defaults to "we owe": owned by the acting staff member, no contact owner.
    expect(item.ownerUserId).toBe(staffUser.id);
    expect(item.ownerContactId).toBeNull();

    await withOrg(orgA.id, async (tx) => {
      await tx.actionItem.deleteMany({ where: { id: item.id } });
      await tx.emailMessage.deleteMany({ where: { id: emailId } });
    });
  });

  test("rejects empty text without a write", async () => {
    const state = await promoteEmailActionItem(
      fd({ emailId: randomUUID(), companyId: companyAId, text: "   " }),
    );
    expect(state).toEqual({ status: "error", message: "Invalid action item." });
  });

  test("refuses a foreign tenant's email (RLS → not found)", async () => {
    const emailId = randomUUID();
    await withOrg(orgB.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id: emailId,
          orgId: orgB.id,
          companyId: companyBId,
          externalKey: `manual:${randomUUID()}`,
          subject: "Beta only",
          actionItems: "secret follow-up",
          syncedAt: new Date(),
        },
      }),
    );

    const state = await promoteEmailActionItem(
      fd({ emailId, companyId: companyBId, text: "secret follow-up" }),
    );
    expect(state).toEqual({
      status: "error",
      message: "Email not found in this organization.",
    });

    const items = await withOrg(orgB.id, (tx) =>
      tx.actionItem.findMany({ where: { emailMessageId: emailId } }),
    );
    expect(items).toHaveLength(0);

    await withOrg(orgB.id, (tx) => tx.emailMessage.deleteMany({ where: { id: emailId } }));
  });
});

describe("deleteEmailCorrespondence", () => {
  test("refuses to delete a synced row (manual-only guard)", async () => {
    const syncedId = randomUUID();
    await withOrg(orgA.id, (tx) =>
      tx.emailMessage.create({
        data: {
          id: syncedId,
          orgId: orgA.id,
          companyId: companyAId,
          externalKey: `thread-${randomUUID()}`,
          subject: "Synced by Zapier",
          syncedAt: new Date(),
        },
      }),
    );

    await deleteEmailCorrespondence(fd({ id: syncedId, companyId: companyAId }));

    const survivors = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findMany({ where: { id: syncedId } }),
    );
    expect(survivors).toHaveLength(1);
  });

  test("removes a manual row scoped to this tenant", async () => {
    const before = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findMany({
        where: { companyId: companyAId, externalKey: { startsWith: "manual:" } },
      }),
    );
    expect(before.length).toBeGreaterThan(0);

    await deleteEmailCorrespondence(fd({ id: before[0].id, companyId: companyAId }));

    const after = await withOrg(orgA.id, (tx) =>
      tx.emailMessage.findMany({ where: { id: before[0].id } }),
    );
    expect(after).toHaveLength(0);
  });
});
