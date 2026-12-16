"use server";

import { randomUUID } from "node:crypto";

import Anthropic from "@anthropic-ai/sdk";
import { del } from "@vercel/blob";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { requireAdmin, requireOrgContext } from "@/lib/auth";
import { isVercelBlobUrl } from "@/lib/blob-url";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { withOrg } from "@/lib/tenant";
import { softDeleteCompany } from "@/lib/soft-delete";
import { getCredential } from "@/lib/integrations";
import {
  getTranscript,
  listTranscripts,
  type FirefliesTranscript,
} from "@/lib/fireflies";
import { reconcileTranscripts } from "@/lib/fireflies-reconcile";
import {
  normalizeEmail,
  extractDomain,
  isGenericDomain,
} from "@/lib/new-connections";
import { AiRateLimitError, enforceAiRateLimit } from "@/lib/ai-rate-limit";
import { isIntroStage } from "@/lib/intro-stages";
import { isDismissalActive, isIntroDismissReason } from "@/lib/intro-dismissal";
import { getStageDef, TERMINAL_STAGES } from "@/lib/project-stages";
import { NETWORK_STATUSES, isCompanyStatus } from "@/lib/company-statuses";
import { autoAssignTier, readMemberTierDefs } from "@/lib/member-tiers";
import { COMMITMENT_STATUSES } from "@/lib/commitments";
import { isProposalStatus } from "@/lib/proposal-statuses";
import { isValueKind } from "@/lib/value-kinds";
import { optionalDate, optionalUrl, assertHttpUrl } from "@/lib/form-fields";
import { ORG_TAG_KEYS } from "@/lib/tags";
import { ACTIVITY_STATUS_CHANGED } from "@/lib/activity";
import { generateCompanyBrief } from "@/lib/anthropic";
import {
  generateMeetingPrep,
  type PrepValueSnapshot,
  type MeetingPrepBrief,
} from "@/lib/meeting-prep";
import { summarizeValueDelivered } from "@/lib/value-delivered";
import {
  loadMeetingBriefData,
  briefCommitments,
  briefValueEntries,
  briefCandidates,
  buildMeetingPrepInput,
} from "@/lib/meeting-brief-data";
import {
  generateProfileEnrichment,
  type EnrichMeeting,
  type ProfileEnrichment,
} from "@/lib/enrich-meetings";
import {
  generateWebEnrichment,
  type WebContact,
  type WebEnrichment,
} from "@/lib/enrich-web";
import {
  generateDocumentIntel,
  type DocumentIntel,
} from "@/lib/analyze-document";
import {
  generateSecondaryProfile,
  type SecondaryProfile,
} from "@/lib/secondary-profile";
import {
  generateEmailExtraction,
  parseEmailExtraction,
  matchParticipantToContact,
  fillableFields,
  type EmailExtraction,
  type MatchableContact,
  type ThreadParticipant,
} from "@/lib/extract-email";
import {
  generateWhyJoinPitch,
  type PitchMember,
  type WhyJoinPitch,
} from "@/lib/why-join";
import {
  generatePartnerSynthesis,
  type PartnerSynthesis,
} from "@/lib/partner-synth";
import {
  applyIntroAsk,
  eligibleCandidateIds,
  generateIntroSuggestions,
  type IntroSuggestion,
} from "@/lib/intro-engine";
import {
  asksMapFromRows,
  introProfileInclude,
  toIntroProfile,
} from "@/lib/intro-profile";
import {
  revalidateActionItemSurfaces,
  revalidateIntroSurfaces,
} from "@/lib/revalidate";
import {
  buildMeetingIntelContext,
  meetingIntelCutoff,
  MEETING_INTEL_MAX,
} from "@/lib/meeting-intel";

// AI company brief (build item 5). The company is re-loaded withOrg-scoped from
// the id in the form (never trusting a client-passed payload), so a foreign id
// resolves null → we never brief another tenant's company. The Anthropic call
// happens server-side in @/lib/anthropic; the key never reaches the browser.
//
// This is a useActionState action: it returns state rather than throwing, so
// model/network failures render inline instead of tripping the error boundary.
// Nothing is persisted — the brief is ephemeral (no schema field for it yet).

export type BriefState =
  | { status: "idle" }
  | { status: "ok"; brief: string }
  | { status: "error"; message: string };

export async function generateBrief(
  _prev: BriefState,
  formData: FormData,
): Promise<BriefState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId } = await requireOrgContext();

  const company = await withOrg(orgId, (tx) =>
    tx.company.findUnique({
      where: { id: companyId },
      include: {
        contacts: { orderBy: { name: "asc" }, select: { name: true, title: true } },
        projectLinks: {
          orderBy: { role: "asc" },
          include: { project: { select: { name: true, stage: true } } },
        },
      },
    }),
  );

  if (company == null)
    return { status: "error", message: "company not found in this organization" };

  try {
    await enforceAiRateLimit(orgId);
    const brief = await generateCompanyBrief({
      name: company.name,
      status: company.status,
      industry: company.industry,
      tier: company.tier,
      annualValue:
        company.annualValue == null ? null : String(company.annualValue),
      temperature: company.temperature,
      source: company.source,
      emailDomain: company.emailDomain,
      website: company.website,
      notes: company.notes,
      contacts: company.contacts.map((c) => ({ name: c.name, title: c.title })),
      projects: company.projectLinks.map((l) => ({
        name: l.project.name,
        stage: l.project.stage,
        role: l.role,
      })),
    });
    return { status: "ok", brief };
  } catch (err) {
    // Surface a friendly message; log the real cause server-side for triage.
    console.error("brief generation failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not generate a brief. Try again." };
  }
}

// Per-member intro suggestions (slice 11.4b). The focus company and the candidate
// pool are re-loaded withOrg-scoped from the id in the form (never trusting a
// client payload), so a foreign id resolves null and no other tenant's network is
// scanned. Companies already introduced to the focus (via any contact pair) are
// excluded before the model sees the pool. Ephemeral — nothing is persisted.
// The profile shaping (introProfileInclude / toIntroProfile) is shared with the
// dashboard's proactive scan via @/lib/intro-profile.

export type IntroSuggestState =
  | { status: "idle" }
  | {
      status: "ok";
      suggestions: IntroSuggestion[];
      // Whether recent meeting summaries grounded the prompt (item 14) — drives
      // the "meeting intelligence active" badge in the engine UI.
      meetingIntelligenceActive: boolean;
    }
  | { status: "error"; message: string };

export async function suggestIntros(
  _prev: IntroSuggestState,
  formData: FormData,
): Promise<IntroSuggestState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  // Directed-ask mode (improvement #1): an optional free-text need to score the
  // network against instead of only the focus's static profile. Blank → the
  // ordinary per-member scan.
  const ask = String(formData.get("ask") ?? "").trim();

  const { orgId } = await requireOrgContext();

  const data = await withOrg(orgId, async (tx) => {
    const focus = await tx.company.findUnique({
      where: { id: companyId },
      include: introProfileInclude,
    });
    if (focus == null) return null;

    const companies = await tx.company.findMany({
      include: introProfileInclude,
    });
    const intros = await tx.introduction.findMany({
      select: {
        partyA: { select: { companyId: true } },
        partyB: { select: { companyId: true } },
      },
    });
    // Durable dismissals touching the focus, either orientation (slice 11.4c) —
    // a pairing the user has waved off should not resurface on the next scan.
    const dismissals = await tx.introDismissal.findMany({
      where: {
        OR: [{ focusCompanyId: companyId }, { candidateCompanyId: companyId }],
      },
      select: {
        focusCompanyId: true,
        candidateCompanyId: true,
        reason: true,
        updatedAt: true,
      },
    });

    // Recent meetings the focus's people attended, freshest first (item 14) —
    // the freshest signal of what the focus needs right now, grounding the
    // prompt beyond the static profile. Scoped to this company's contacts.
    const focusContacts = await tx.contact.findMany({
      where: { companyId },
      select: { id: true },
    });
    const contactIds = focusContacts.map((c) => c.id);
    const attendances = contactIds.length
      ? await tx.meetingAttendee.findMany({
          where: { contactId: { in: contactIds } },
          select: { meetingId: true },
        })
      : [];
    const meetingIds = [...new Set(attendances.map((a) => a.meetingId))];
    const recentMeetings = meetingIds.length
      ? await tx.meeting.findMany({
          where: { id: { in: meetingIds }, heldAt: { gte: meetingIntelCutoff() } },
          orderBy: { heldAt: "desc" },
          take: MEETING_INTEL_MAX,
          select: { title: true, heldAt: true, summary: true },
        })
      : [];

    // Open action-item asks across the org (improvement #1), attributed to the
    // company each concerns — an open commitment is the most concrete current
    // signal of what a company needs now, folded into every profile below.
    const askRows = await tx.actionItem.findMany({
      where: { status: "open" },
      select: {
        text: true,
        companyId: true,
        ownerContact: { select: { companyId: true } },
      },
    });

    // Companies already collaborating with the focus on a shared project
    // (improvement #5) — they plainly know each other, so they are excluded from
    // the candidate pool rather than surfaced as a new introduction.
    const focusProjectIds = focus.projectLinks.map((l) => l.projectId);
    const projectCollaborators = focusProjectIds.length
      ? await tx.projectLink.findMany({
          where: { projectId: { in: focusProjectIds } },
          select: { companyId: true },
        })
      : [];

    return {
      focus,
      companies,
      intros,
      dismissals,
      recentMeetings,
      askRows,
      projectCollaborators,
    };
  });

  if (data == null)
    return { status: "error", message: "company not found in this organization" };

  // Companies excluded from the pool: already introduced to the focus (either
  // direction, any contact pair) OR dismissed against it (either orientation).
  const excluded = new Set<string>();
  for (const i of data.intros) {
    if (i.partyA.companyId === companyId) excluded.add(i.partyB.companyId);
    if (i.partyB.companyId === companyId) excluded.add(i.partyA.companyId);
  }
  const now = new Date();
  for (const d of data.dismissals) {
    // Reason-aware (improvement #5): a lapsed wrong_timing dismissal no longer
    // suppresses its pair, so a fit we waved off as premature can resurface.
    if (!isDismissalActive(d.reason, d.updatedAt, now)) continue;
    if (d.focusCompanyId === companyId) excluded.add(d.candidateCompanyId);
    if (d.candidateCompanyId === companyId) excluded.add(d.focusCompanyId);
  }
  // Already-collaborating companies (improvement #5): anyone sharing a project
  // with the focus already knows it, so drop them from the pool (the focus's own
  // id here is harmless — eligibleCandidateIds removes it anyway).
  for (const l of data.projectCollaborators)
    if (l.companyId) excluded.add(l.companyId);

  const eligible = new Set(
    eligibleCandidateIds(
      companyId,
      data.companies.map((c) => c.id),
      excluded,
    ),
  );
  const asksMap = asksMapFromRows(data.askRows);
  const candidates = data.companies
    .filter((c) => eligible.has(c.id))
    .map((c) => toIntroProfile(c, asksMap.get(c.id) ?? []));

  // All these meetings belong to the focus, so no per-line "re:" attribution.
  const meetingContext = buildMeetingIntelContext(
    data.recentMeetings.map((m) => ({
      title: m.title,
      heldAt: m.heldAt,
      summary: m.summary,
      companyNames: [],
    })),
  );

  try {
    await enforceAiRateLimit(orgId);
    const suggestions = await generateIntroSuggestions(
      applyIntroAsk(
        toIntroProfile(data.focus, asksMap.get(companyId) ?? []),
        ask,
      ),
      candidates,
      meetingContext,
    );
    const meetingIntelligenceActive = meetingContext !== "";
    // Persist the STANDING scan so the profile card hydrates from cache on
    // revisit instead of re-firing this paid scan every load — a fresh withOrg
    // pass (the AI call can't be held inside a transaction), mirroring
    // scanNetworkIntros. A directed ask is ad-hoc and must NOT overwrite that
    // standing cache, so it is skipped when an ask is present.
    if (ask === "") {
      const generatedAt = new Date();
      await withOrg(orgId, (tx) =>
        tx.introSuggestionCache.upsert({
          where: { orgId_focusCompanyId: { orgId, focusCompanyId: companyId } },
          create: {
            orgId,
            focusCompanyId: companyId,
            suggestions,
            meetingIntelligenceActive,
            generatedAt,
          },
          update: { suggestions, meetingIntelligenceActive, generatedAt },
        }),
      );
    }
    return {
      status: "ok",
      suggestions,
      meetingIntelligenceActive,
    };
  } catch (err) {
    console.error("intro suggestions failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not generate suggestions. Try again." };
  }
}

// Persist a "don't suggest this pairing again" decision (slice 11.4c). The pair is
// stored directionally (focus → candidate); suggestIntros excludes either
// orientation on the next scan. Both companies are re-verified withOrg-scoped
// (RLS → a foreign id resolves null → refused) before writing, and the write is an
// idempotent upsert on the unique pair so re-dismissing is a no-op. The optional
// reason records WHY (intro-dismissal taxonomy); an out-of-vocabulary/forged value
// falls back to "not_relevant" at this write boundary.
export async function dismissIntro(
  focusCompanyId: string,
  candidateCompanyId: string,
  reason?: string,
): Promise<void> {
  const focus = String(focusCompanyId ?? "").trim();
  const candidate = String(candidateCompanyId ?? "").trim();
  if (!focus || !candidate || focus === candidate) return;

  const r = reason && isIntroDismissReason(reason) ? reason : "not_relevant";

  const { orgId } = await requireOrgContext();

  await withOrg(orgId, async (tx) => {
    // Sequential: one pooled connection per tx, so no concurrent queries.
    const f = await tx.company.findUnique({ where: { id: focus }, select: { id: true } });
    const c = await tx.company.findUnique({ where: { id: candidate }, select: { id: true } });
    if (!f || !c) throw new Error("company not found in this organization");

    await tx.introDismissal.upsert({
      where: {
        orgId_focusCompanyId_candidateCompanyId: {
          orgId,
          focusCompanyId: focus,
          candidateCompanyId: candidate,
        },
      },
      create: {
        orgId,
        focusCompanyId: focus,
        candidateCompanyId: candidate,
        reason: r,
      },
      update: { reason: r },
    });
  });
}

// Pre-meeting brief (gap-audit cluster A). The company is re-loaded withOrg-scoped
// from the id in the form (never a client payload), so a foreign id resolves null
// and no other tenant's relationship is prepped. Around it we gather everything the
// user needs to walk in oriented: the meetings this company's people attended, the
// still-open commitments on those meetings, recent coverage, a value-delivered
// snapshot, and the network companies it could be introduced to. The Anthropic call
// runs server-side in @/lib/meeting-prep; the key never reaches the browser.
//
// INTEGRITY: the model writes only the connective narrative + intro rationales. The
// concrete fact sections below (last meeting, open action items, news, value) are
// carried VERBATIM from the DB in `sections` and rendered by the client, never
// paraphrased by the model. Every recommended intro companyId is validated against
// the candidate pool inside generateMeetingPrep, so a hallucinated target is dropped.
//
// Ephemeral: nothing is persisted (no schema field for it) — regenerated on demand.

// The verbatim fact sections rendered alongside the narrative. All fields are
// DB-sourced (dates are ISO strings so the state stays serializable); the client
// renders them literally, so no fact here is ever the model's paraphrase.
export type PrepSections = {
  lastMeeting: { title: string; heldAt: string } | null;
  actionItems: { text: string; owedBy: "us" | "them" }[];
  news: { headline: string; url: string | null; capturedAt: string }[];
  value: PrepValueSnapshot;
};

export type MeetingPrepState =
  | { status: "idle" }
  | { status: "ok"; brief: MeetingPrepBrief; sections: PrepSections }
  | { status: "error"; message: string };

export async function generateMeetingPrepAction(
  _prev: MeetingPrepState,
  formData: FormData,
): Promise<MeetingPrepState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId, userName } = await requireOrgContext();

  const data = await withOrg(orgId, (tx) =>
    loadMeetingBriefData(tx, companyId),
  );

  if (data == null)
    return { status: "error", message: "company not found in this organization" };

  const commitments = briefCommitments(data);

  // Value snapshot: the manual ledger folded together with derived network value
  // (the same computation the profile card does), summarized to the totals the
  // brief reminds the company of.
  const { totalAmount, entryCount, monetaryCount } = summarizeValueDelivered(
    briefValueEntries(data, companyId),
  );
  const valueSnapshot: PrepValueSnapshot = {
    totalAmount,
    entryCount,
    monetaryCount,
  };

  const candidates = briefCandidates(data, companyId);

  const sections: PrepSections = {
    lastMeeting: data.recentMeetings[0]
      ? {
          title: data.recentMeetings[0].title,
          heldAt: data.recentMeetings[0].heldAt.toISOString().slice(0, 10),
        }
      : null,
    actionItems: commitments,
    news: data.newsItems.map((n) => ({
      headline: n.headline,
      url: n.url,
      capturedAt: n.capturedAt.toISOString().slice(0, 10),
    })),
    value: valueSnapshot,
  };

  try {
    await enforceAiRateLimit(orgId);
    const brief = await generateMeetingPrep(
      buildMeetingPrepInput(data, {
        userName,
        commitments,
        valueSnapshot,
        candidates,
      }),
    );
    return { status: "ok", brief, sections };
  } catch (err) {
    console.error("meeting prep failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not prepare a brief. Try again." };
  }
}

// Confirm a pending intro-advance detection from a company profile (gap-audit
// cluster A). The proposal is only evidence a meeting happened; the stage never
// moves until a human confirms here. The introduction is re-loaded withOrg-scoped
// from the id in the form (RLS → a foreign id resolves null → refused), and only
// its status advances — an existing outcome note is left untouched (unlike the
// ledger's updateIntroduction). Both the ledger and this company page are
// revalidated so the pending count and lists refresh.
export async function confirmIntroAdvance(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const introId = String(formData.get("introId") ?? "").trim();
  const status = String(formData.get("status") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!introId || !status)
    throw new Error("introduction and status are required");
  if (!isIntroStage(status)) throw new Error("invalid introduction status");

  await withOrg(orgId, async (tx) => {
    const intro = await tx.introduction.findUnique({ where: { id: introId } });
    if (!intro) throw new Error("introduction not found in this organization");

    await tx.introduction.update({ where: { id: introId }, data: { status } });
  });

  revalidateIntroSurfaces(companyId);
}

// Why-join membership pitch (gap-audit cluster E). Written for a prospect: the
// prospect and the network it would be joining are re-loaded withOrg-scoped from
// the id in the form (never a client payload), so a foreign id resolves null and
// no other tenant's network is pitched. The grounding — current members to
// introduce, the sector's representation, and active-project opportunities — is
// assembled here so the engine cites real members and projects by name. The
// Anthropic call runs server-side in @/lib/why-join; the key never reaches the
// browser. Ephemeral: nothing is persisted.

export type WhyJoinState =
  | { status: "idle" }
  | { status: "ok"; pitch: WhyJoinPitch }
  | { status: "error"; message: string };

export async function generateWhyJoin(
  _prev: WhyJoinState,
  formData: FormData,
): Promise<WhyJoinState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId, orgName, userName } = await requireOrgContext();

  const data = await withOrg(orgId, async (tx) => {
    const prospect = await tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        industry: true,
        lookingFor: true,
        canOffer: true,
        notes: true,
        contacts: {
          where: { isPrimary: true },
          take: 1,
          select: { name: true },
        },
      },
    });
    if (prospect == null) return null;

    // Current network members the prospect could be introduced to on day one.
    const members = await tx.company.findMany({
      where: {
        status: { in: [...NETWORK_STATUSES] },
        id: { not: companyId },
      },
      orderBy: { name: "asc" },
      take: 40,
      select: {
        name: true,
        industry: true,
        lookingFor: true,
        canOffer: true,
        contacts: {
          where: { isPrimary: true },
          take: 1,
          select: { name: true },
        },
      },
    });

    // Active projects → open-opportunity descriptors for the prospect's expertise.
    const projects = await tx.project.findMany({
      where: { stage: { notIn: [...TERMINAL_STAGES] } },
      orderBy: { updatedAt: "desc" },
      take: 12,
      select: { name: true, stage: true, type: true },
    });

    return { prospect, members, projects };
  });

  if (data == null)
    return { status: "error", message: "company not found in this organization" };

  const memberCount = data.members.length;
  const sameSector = data.prospect.industry
    ? data.members.filter((m) => m.industry === data.prospect.industry).length
    : 0;
  const industryPresence = data.prospect.industry
    ? `${sameSector} of ${memberCount} members work in ${data.prospect.industry}`
    : "sector not specified on this prospect";

  const openRoles = data.projects.map(
    (p) =>
      `${p.name} (${getStageDef(p.stage).label}${p.type ? `, ${p.type}` : ""})`,
  );

  const members: PitchMember[] = data.members.map((m) => ({
    // Prefer the primary contact as the named person; the company is their org.
    name: m.contacts[0]?.name ?? m.name,
    org: m.contacts[0] ? m.name : null,
    industry: m.industry,
    seeking: m.lookingFor,
    brings: m.canOffer,
  }));

  try {
    await enforceAiRateLimit(orgId);
    const pitch = await generateWhyJoinPitch({
      orgName,
      host: userName,
      prospect: {
        name: data.prospect.name,
        org: data.prospect.name,
        industry: data.prospect.industry,
        seeking: data.prospect.lookingFor,
        brings: data.prospect.canOffer,
        notes: data.prospect.notes,
      },
      memberCount,
      industryPresence,
      openRoles,
      members,
    });
    if (pitch == null)
      return { status: "error", message: "Could not write a pitch. Try again." };
    return { status: "ok", pitch };
  } catch (err) {
    console.error("why-join pitch failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not write a pitch. Try again." };
  }
}

// Enrich-from-meetings (gap-audit cluster E). The company is re-loaded
// withOrg-scoped from the id in the form (never a client payload), so a foreign
// id resolves null and no other tenant's meetings are read. Around it we gather
// the meetings this company's contacts attended (freshest first) and the open +
// closed action items on those meetings — the evidence the enrichment is drawn
// from. The Anthropic call runs server-side in @/lib/enrich-meetings; the key
// never reaches the browser. Ephemeral: the result is only proposed here —
// nothing is written until the operator applies selected fields below.

export type EnrichMeetingsState =
  | { status: "idle" }
  | { status: "ok"; enrichment: ProfileEnrichment }
  | { status: "error"; message: string };

const ENRICH_MEETING_TAKE = 6;
const ENRICH_ACTION_ITEM_TAKE = 3;

export async function enrichFromMeetingsAction(
  _prev: EnrichMeetingsState,
  formData: FormData,
): Promise<EnrichMeetingsState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId } = await requireOrgContext();

  const data = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        industry: true,
        lookingFor: true,
        canOffer: true,
        contacts: {
          where: { isPrimary: true },
          take: 1,
          select: { name: true },
        },
      },
    });
    if (company == null) return null;

    // Every contact at this company, then the meetings they attended — scoped to
    // this relationship so the enrichment is grounded in this member only.
    const contacts = await tx.contact.findMany({
      where: { companyId },
      select: { id: true },
    });
    const contactIds = contacts.map((c) => c.id);
    const attendances = contactIds.length
      ? await tx.meetingAttendee.findMany({
          where: { contactId: { in: contactIds } },
          select: { meetingId: true },
        })
      : [];
    const meetingIds = [...new Set(attendances.map((a) => a.meetingId))];

    const meetings = meetingIds.length
      ? await tx.meeting.findMany({
          where: { id: { in: meetingIds } },
          orderBy: { heldAt: "desc" },
          take: ENRICH_MEETING_TAKE,
          select: { id: true, title: true, heldAt: true, summary: true },
        })
      : [];

    // The action items recorded on those meetings, folded back onto each meeting
    // as extra evidence. A few per meeting keeps the prompt bounded.
    const items = meetings.length
      ? await tx.actionItem.findMany({
          where: { meetingId: { in: meetings.map((m) => m.id) } },
          orderBy: { createdAt: "desc" },
          select: { meetingId: true, text: true },
        })
      : [];

    return { company, meetings, items };
  });

  if (data == null)
    return { status: "error", message: "company not found in this organization" };
  if (data.meetings.length === 0)
    return { status: "error", message: "No synced meetings found for this member yet." };

  const itemsByMeeting = new Map<string, string[]>();
  for (const it of data.items) {
    if (it.meetingId == null) continue;
    const list = itemsByMeeting.get(it.meetingId) ?? [];
    if (list.length < ENRICH_ACTION_ITEM_TAKE) list.push(it.text);
    itemsByMeeting.set(it.meetingId, list);
  }

  const meetings: EnrichMeeting[] = data.meetings.map((m) => ({
    date: m.heldAt.toISOString().slice(0, 10),
    title: m.title,
    summary: m.summary ?? "",
    actionItems: itemsByMeeting.get(m.id) ?? [],
  }));

  try {
    await enforceAiRateLimit(orgId);
    const enrichment = await generateProfileEnrichment(
      {
        orgName: data.company.name,
        contactName: data.company.contacts[0]?.name ?? "",
        industry: data.company.industry,
        lookingFor: data.company.lookingFor ?? "",
        canOffer: data.company.canOffer ?? "",
      },
      meetings,
    );
    if (enrichment == null)
      return {
        status: "error",
        message: "No new profile details found in recent meetings.",
      };
    return { status: "ok", enrichment };
  } catch (err) {
    console.error("meeting enrichment failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not enrich from meetings. Try again." };
  }
}

// Apply the operator's selected enrichment fields to the company row (gap-audit
// cluster E). The client posts a hidden JSON payload of ONLY the fields the
// operator checked; we coerce it defensively, re-verify the company inside
// withOrg (RLS → a foreign id resolves null → refused), and write only the
// provided scalars. `notesAppend` is appended (never overwrites) to the existing
// notes with a dated "[Meetings]" header so the provenance is visible. Returns
// the number of fields applied so the UI can confirm.

export type ApplyEnrichmentState =
  | { status: "idle" }
  | { status: "applied"; count: number }
  | { status: "error"; message: string };

type EnrichmentSelection = {
  lookingFor?: string;
  canOffer?: string;
  industry?: string;
  notesAppend?: string;
};

// PURE: read the client's selection payload, keeping only non-empty string
// values for the four writable fields. Anything malformed collapses to {}.
function readEnrichmentSelection(raw: string): EnrichmentSelection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const obj = parsed as Record<string, unknown>;
  const pick = (v: unknown, max: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t === "" ? undefined : t.slice(0, max);
  };
  const selection: EnrichmentSelection = {};
  const lookingFor = pick(obj.lookingFor, 200);
  const canOffer = pick(obj.canOffer, 200);
  const industry = pick(obj.industry, 80);
  const notesAppend = pick(obj.notesAppend, 500);
  if (lookingFor !== undefined) selection.lookingFor = lookingFor;
  if (canOffer !== undefined) selection.canOffer = canOffer;
  if (industry !== undefined) selection.industry = industry;
  if (notesAppend !== undefined) selection.notesAppend = notesAppend;
  return selection;
}

export async function applyMeetingEnrichment(
  _prev: ApplyEnrichmentState,
  formData: FormData,
): Promise<ApplyEnrichmentState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const selection = readEnrichmentSelection(
    String(formData.get("enrichment") ?? ""),
  );
  const count =
    (selection.lookingFor !== undefined ? 1 : 0) +
    (selection.canOffer !== undefined ? 1 : 0) +
    (selection.industry !== undefined ? 1 : 0) +
    (selection.notesAppend !== undefined ? 1 : 0);
  if (count === 0)
    return { status: "error", message: "Nothing selected to apply." };

  const { orgId } = await requireOrgContext();

  const applied = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { notes: true },
    });
    if (company == null) return false;

    const data: {
      lookingFor?: string;
      canOffer?: string;
      industry?: string;
      notes?: string;
    } = {};
    if (selection.lookingFor !== undefined) data.lookingFor = selection.lookingFor;
    if (selection.canOffer !== undefined) data.canOffer = selection.canOffer;
    if (selection.industry !== undefined) data.industry = selection.industry;
    if (selection.notesAppend !== undefined) {
      const stamp = new Date().toISOString().slice(0, 10);
      const header = `[Meetings, ${stamp}]: ${selection.notesAppend}`;
      data.notes = company.notes ? `${company.notes}\n\n${header}` : header;
    }

    await tx.company.update({ where: { id: companyId }, data });
    return true;
  });

  if (!applied)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard");
  return { status: "applied", count };
}

// Enrich-from-web (gap-audit cluster E), sibling to enrich-from-meetings. The
// company is re-loaded withOrg-scoped from the id in the form (never a client
// payload), so a foreign id resolves null and no other tenant is read. Its
// current field values + public URLs ground a live web search in @/lib/enrich-web;
// the Anthropic key never reaches the browser. Ephemeral: the result is only
// proposed here — nothing is written until the operator applies selected fields.

export type EnrichWebState =
  | { status: "idle" }
  | { status: "ok"; enrichment: WebEnrichment }
  | { status: "error"; message: string };

export async function enrichFromWebAction(
  _prev: EnrichWebState,
  formData: FormData,
): Promise<EnrichWebState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId } = await requireOrgContext();

  const company = await withOrg(orgId, (tx) =>
    tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        industry: true,
        counties: true,
        website: true,
        dealSize: true,
        lookingFor: true,
        canOffer: true,
        agencyContacts: true,
        contacts: {
          orderBy: { isPrimary: "desc" },
          select: { name: true, isPrimary: true },
        },
      },
    }),
  );

  if (company == null)
    return { status: "error", message: "company not found in this organization" };

  try {
    await enforceAiRateLimit(orgId);
    const enrichment = await generateWebEnrichment({
      orgName: company.name,
      companyName: company.name,
      contactName: company.contacts.find((c) => c.isPrimary)?.name ?? "",
      industry: company.industry,
      counties: company.counties,
      website: company.website,
      lookingFor: company.lookingFor ?? "",
      canOffer: company.canOffer ?? "",
      dealSize: company.dealSize ?? "",
      agencyContacts: company.agencyContacts ?? "",
      existingContacts: company.contacts.map((c) => c.name),
    });
    if (enrichment == null)
      return {
        status: "error",
        message: "No new profile details found on the web.",
      };
    return { status: "ok", enrichment };
  } catch (err) {
    console.error("web enrichment failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not enrich from the web. Try again." };
  }
}

// Apply the operator's selected web-enrichment fields to the company row. The
// client posts a hidden JSON payload of ONLY the fields the operator checked; we
// coerce it defensively, re-verify the company inside withOrg (RLS → a foreign id
// resolves null → refused), and write only the provided scalars. `counties` is
// split on commas into the String[] column; `notesAppend` is appended (never
// overwrites) with a dated "[Web]" header so the provenance is visible.

export type ApplyWebEnrichmentState =
  | { status: "idle" }
  | { status: "applied"; count: number }
  | { status: "error"; message: string };

type WebEnrichmentSelection = {
  lookingFor?: string;
  canOffer?: string;
  industry?: string;
  counties?: string;
  dealSize?: string;
  agencyContacts?: string;
  notesAppend?: string;
  contacts?: WebContact[];
};

// PURE: read the client's selection payload, keeping only non-empty string values
// for the writable fields. Anything malformed collapses to {}.
function readWebEnrichmentSelection(raw: string): WebEnrichmentSelection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const obj = parsed as Record<string, unknown>;
  const pick = (v: unknown, max: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t === "" ? undefined : t.slice(0, max);
  };
  const selection: WebEnrichmentSelection = {};
  const lookingFor = pick(obj.lookingFor, 200);
  const canOffer = pick(obj.canOffer, 200);
  const industry = pick(obj.industry, 80);
  const counties = pick(obj.counties, 200);
  const dealSize = pick(obj.dealSize, 100);
  const agencyContacts = pick(obj.agencyContacts, 300);
  const notesAppend = pick(obj.notesAppend, 500);
  if (lookingFor !== undefined) selection.lookingFor = lookingFor;
  if (canOffer !== undefined) selection.canOffer = canOffer;
  if (industry !== undefined) selection.industry = industry;
  if (counties !== undefined) selection.counties = counties;
  if (dealSize !== undefined) selection.dealSize = dealSize;
  if (agencyContacts !== undefined) selection.agencyContacts = agencyContacts;
  if (notesAppend !== undefined) selection.notesAppend = notesAppend;

  // Proposed contacts to create — coerced defensively (name required, bounded)
  // just like the scalar fields, since this payload is client-supplied.
  if (Array.isArray(obj.contacts)) {
    const contacts: WebContact[] = [];
    for (const entry of obj.contacts) {
      if (typeof entry !== "object" || entry === null) continue;
      const e = entry as Record<string, unknown>;
      const name = pick(e.name, 120);
      if (name === undefined) continue;
      contacts.push({
        name,
        title: pick(e.title, 120) ?? "",
        email: pick(e.email, 200) ?? "",
        phone: pick(e.phone, 40) ?? "",
      });
    }
    if (contacts.length > 0) selection.contacts = contacts;
  }
  return selection;
}

export async function applyWebEnrichment(
  _prev: ApplyWebEnrichmentState,
  formData: FormData,
): Promise<ApplyWebEnrichmentState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const selection = readWebEnrichmentSelection(
    String(formData.get("enrichment") ?? ""),
  );
  const proposedContacts = selection.contacts ?? [];
  const scalarKeys = Object.keys(selection).filter((k) => k !== "contacts");
  if (scalarKeys.length === 0 && proposedContacts.length === 0)
    return { status: "error", message: "Nothing selected to apply." };

  const { orgId } = await requireOrgContext();

  const applied = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: {
        notes: true,
        contacts: { select: { name: true, email: true } },
      },
    });
    if (company == null) return null;

    const data: {
      lookingFor?: string;
      canOffer?: string;
      industry?: string;
      counties?: string[];
      dealSize?: string;
      agencyContacts?: string;
      notes?: string;
    } = {};
    if (selection.lookingFor !== undefined) data.lookingFor = selection.lookingFor;
    if (selection.canOffer !== undefined) data.canOffer = selection.canOffer;
    if (selection.industry !== undefined) data.industry = selection.industry;
    if (selection.counties !== undefined)
      data.counties = selection.counties
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    if (selection.dealSize !== undefined) data.dealSize = selection.dealSize;
    if (selection.agencyContacts !== undefined)
      data.agencyContacts = selection.agencyContacts;
    if (selection.notesAppend !== undefined) {
      const stamp = new Date().toISOString().slice(0, 10);
      const header = `[Web, ${stamp}]: ${selection.notesAppend}`;
      data.notes = company.notes ? `${company.notes}\n\n${header}` : header;
    }

    if (Object.keys(data).length > 0)
      await tx.company.update({ where: { id: companyId }, data });

    // Collect each proposed contact, skipping any that duplicate a name (or
    // email) already on this company or earlier in the batch — a re-search
    // shouldn't spawn duplicate rows — then create the survivors in one write.
    const seenNames = new Set(
      company.contacts.map((c) => c.name.trim().toLowerCase()),
    );
    const seenEmails = new Set(
      company.contacts.map((c) => normalizeEmail(c.email)).filter((e) => e !== ""),
    );
    const toCreate: {
      orgId: string;
      companyId: string;
      name: string;
      title: string | null;
      email: string | null;
      phone: string | null;
    }[] = [];
    for (const c of proposedContacts) {
      const nameKey = c.name.trim().toLowerCase();
      const emailKey = normalizeEmail(c.email);
      if (seenNames.has(nameKey)) continue;
      if (emailKey !== "" && seenEmails.has(emailKey)) continue;
      toCreate.push({
        orgId,
        companyId,
        name: c.name,
        title: c.title || null,
        email: c.email || null,
        phone: c.phone || null,
      });
      seenNames.add(nameKey);
      if (emailKey !== "") seenEmails.add(emailKey);
    }
    if (toCreate.length > 0) await tx.contact.createMany({ data: toCreate });

    return scalarKeys.length + toCreate.length;
  });

  if (applied == null)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard/contacts");
  revalidatePath("/dashboard");
  return { status: "applied", count: applied };
}

// Analyze-document (gap-audit cluster E). The operator uploads a PDF — an
// offering memo, pitch deck, or investment summary — and we read the profile
// intelligence out of it. The browser uploads the file DIRECTLY to Vercel Blob
// (see /api/documents/upload) and posts only the resulting blob URL here, which
// sidesteps the ~4.5MB serverless request-body ceiling that was rejecting real
// decks before the action could run. We SSRF-guard the URL (must be the Vercel
// Blob public host), fetch the bytes, and send them to Anthropic as a document
// block in @/lib/analyze-document; the key never reaches the browser. The company
// is re-loaded withOrg-scoped from the id in the form (never a client payload),
// so a foreign id resolves null and no other tenant's profile is touched.
// Ephemeral: the blob is DELETED after reading and the result is only proposed
// here — nothing is written until the operator applies selected fields below.

export type AnalyzeDocumentState =
  | { status: "idle" }
  | { status: "ok"; intel: DocumentIntel; fileName: string }
  | { status: "error"; message: string };

const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20MB, matching the prototype's cap.

export async function analyzeDocumentAction(
  _prev: AnalyzeDocumentState,
  formData: FormData,
): Promise<AnalyzeDocumentState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const blobUrl = String(formData.get("blobUrl") ?? "").trim();
  if (!isVercelBlobUrl(blobUrl))
    return { status: "error", message: "Upload failed. Try again." };
  const fileName =
    String(formData.get("fileName") ?? "").trim().slice(0, 200) ||
    "document.pdf";

  const { orgId } = await requireOrgContext();

  const company = await withOrg(orgId, (tx) =>
    tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        industry: true,
        lookingFor: true,
        canOffer: true,
        counties: true,
        dealSize: true,
        agencyContacts: true,
        contacts: { where: { isPrimary: true }, take: 1, select: { name: true } },
      },
    }),
  );
  if (company == null)
    return { status: "error", message: "company not found in this organization" };

  try {
    const res = await fetch(blobUrl);
    if (!res.ok) throw new Error(`blob fetch failed: ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength === 0)
      return { status: "error", message: "Choose a PDF to analyze." };
    if (bytes.byteLength > MAX_PDF_BYTES)
      return { status: "error", message: "That file is too large (20MB max)." };
    const base64Pdf = bytes.toString("base64");

    await enforceAiRateLimit(orgId);
    const intel = await generateDocumentIntel(
      {
        fileName,
        orgName: company.name,
        contactName: company.contacts[0]?.name ?? "",
        industry: company.industry,
        lookingFor: company.lookingFor ?? "",
        canOffer: company.canOffer ?? "",
        counties: company.counties.join(", "),
        dealSize: company.dealSize ?? "",
        agencyContacts: company.agencyContacts ?? "",
      },
      base64Pdf,
    );
    if (intel == null)
      return {
        status: "error",
        message: "No structured data found in this document.",
      };
    return { status: "ok", intel, fileName };
  } catch (err) {
    console.error("analyze document failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not analyze the document. Try again." };
  } finally {
    // The upload is single-use — drop the blob whether or not analysis
    // succeeded so nothing lingers in storage.
    void del(blobUrl).catch((err) => {
      console.error("analyze document blob cleanup failed", err);
    });
  }
}

// Apply the operator's selected document-intel fields to the company row AND
// persist a CompanyDocument record (file name + one-line summary) so the analysis
// stays visible after a refresh. The client posts a hidden JSON payload of ONLY
// the checked fields plus the source file name and summary; we coerce it
// defensively, re-verify the company inside withOrg (RLS → a foreign id resolves
// null → refused), write only the provided scalars, and record the document.
// Saving the document is allowed even when no fields are checked (the summary
// alone is worth keeping). `counties` is split into the array column;
// `notesAppend` is appended (never overwrites) with a dated "[Document]" header.

export type ApplyDocumentIntelState =
  | { status: "idle" }
  | { status: "applied"; count: number }
  | { status: "error"; message: string };

type DocumentIntelSelection = {
  lookingFor?: string;
  canOffer?: string;
  counties?: string;
  dealSize?: string;
  agencyContacts?: string;
  notesAppend?: string;
};

// PURE: read the client's selection payload, keeping only non-empty string values
// for the writable fields. Anything malformed collapses to {}.
function readDocumentIntelSelection(raw: string): DocumentIntelSelection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const obj = parsed as Record<string, unknown>;
  const pick = (v: unknown, max: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t === "" ? undefined : t.slice(0, max);
  };
  const selection: DocumentIntelSelection = {};
  const lookingFor = pick(obj.lookingFor, 200);
  const canOffer = pick(obj.canOffer, 200);
  const counties = pick(obj.counties, 200);
  const dealSize = pick(obj.dealSize, 120);
  const agencyContacts = pick(obj.agencyContacts, 200);
  const notesAppend = pick(obj.notesAppend, 500);
  if (lookingFor !== undefined) selection.lookingFor = lookingFor;
  if (canOffer !== undefined) selection.canOffer = canOffer;
  if (counties !== undefined) selection.counties = counties;
  if (dealSize !== undefined) selection.dealSize = dealSize;
  if (agencyContacts !== undefined) selection.agencyContacts = agencyContacts;
  if (notesAppend !== undefined) selection.notesAppend = notesAppend;
  return selection;
}

export async function applyDocumentIntel(
  _prev: ApplyDocumentIntelState,
  formData: FormData,
): Promise<ApplyDocumentIntelState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const selection = readDocumentIntelSelection(
    String(formData.get("intel") ?? ""),
  );
  const fileName = String(formData.get("fileName") ?? "").trim().slice(0, 200);
  const docSummary = String(formData.get("docSummary") ?? "").trim().slice(0, 300);
  const count = Object.keys(selection).length;
  // Either a document to record or a field to apply — otherwise nothing to do.
  if (count === 0 && fileName === "")
    return { status: "error", message: "Nothing to save." };

  const { orgId } = await requireOrgContext();

  const applied = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { notes: true },
    });
    if (company == null) return false;

    const data: {
      lookingFor?: string;
      canOffer?: string;
      counties?: string[];
      dealSize?: string;
      agencyContacts?: string;
      notes?: string;
    } = {};
    if (selection.lookingFor !== undefined) data.lookingFor = selection.lookingFor;
    if (selection.canOffer !== undefined) data.canOffer = selection.canOffer;
    if (selection.counties !== undefined)
      data.counties = selection.counties
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c !== "");
    if (selection.dealSize !== undefined) data.dealSize = selection.dealSize;
    if (selection.agencyContacts !== undefined)
      data.agencyContacts = selection.agencyContacts;
    if (selection.notesAppend !== undefined) {
      const stamp = new Date().toISOString().slice(0, 10);
      const label = fileName ? `Document: ${fileName}, ${stamp}` : `Document, ${stamp}`;
      const header = `[${label}]: ${selection.notesAppend}`;
      data.notes = company.notes ? `${company.notes}\n\n${header}` : header;
    }

    if (count > 0) await tx.company.update({ where: { id: companyId }, data });
    // Keep the analysis visible: persist the file name + one-line summary.
    if (fileName !== "")
      await tx.companyDocument.create({
        data: { orgId, companyId, fileName, summary: docSummary },
      });
    return true;
  });

  if (!applied)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard");
  return { status: "applied", count };
}

// Delete one persisted company document by row id. Re-scoped inside withOrg via
// deleteMany({ id }) so a foreign id is an RLS 0-row no-op (never touches another
// tenant's document).
export async function deleteCompanyDocument(formData: FormData): Promise<void> {
  const documentId = String(formData.get("documentId") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!documentId || !companyId) return;
  const { orgId } = await requireOrgContext();
  await withOrg(orgId, (tx) =>
    tx.companyDocument.deleteMany({ where: { id: documentId } }),
  );
  revalidatePath(`/dashboard/companies/${companyId}`);
}

// ── Email correspondence (member-profile parity) ────────────────────────────
// The manual analog to the org-level Zapier email sync: paste a thread on a
// company profile and Claude extracts the same EmailMessage shape the sync lands.
// extractEmailThreadAction is the AI seam (ephemeral review); saveEmailMessage
// persists ONE row keyed manual:<uuid> scoped to this company; deleteEmail
// Correspondence drops one. Both writes re-verify the company inside withOrg, so a
// forged/foreign id resolves null and RLS refuses.

// One person the model found on the thread, annotated server-side with whether
// they are already a contact (and, if so, which blank fields this thread can fill
// without overwriting anything). Drives the "People on this thread" review step.
export type ThreadPerson = {
  participant: ThreadParticipant;
  contactId: string | null;
  contactName: string | null;
  // True when the matched contact has a blank email/phone/title this person can
  // fill ("fill only blanks"). False for a stranger (nothing matched) or a
  // contact that already has every field. The client only needs the flag — the
  // fill action re-derives the exact blanks from the live row (source of truth).
  fillable: boolean;
};

export type ExtractEmailState =
  | { status: "idle" }
  | { status: "ok"; extraction: EmailExtraction; people: ThreadPerson[] }
  | { status: "error"; message: string };

const MAX_EMAIL_CHARS = 20000;

export async function extractEmailThreadAction(
  _prev: ExtractEmailState,
  formData: FormData,
): Promise<ExtractEmailState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const thread = String(formData.get("thread") ?? "").trim();
  if (thread === "")
    return { status: "error", message: "Paste an email thread first." };

  const { orgId } = await requireOrgContext();

  // Two independent reads on separate connections (so NOT inside one withOrg tx):
  //  - the company + the matchable fields of ALL its contacts (email keys +
  //    phone/title, to decide what's blank), withOrg-scoped so a foreign id → null;
  //  - the org's own staff emails — a staffer on the thread is NOT a contact to
  //    create, so they're dropped from the people list (founder: "everyone except
  //    your own staff"). org_memberships/users carry no RLS, so read via bare prisma.
  const [company, staffRows] = await Promise.all([
    withOrg(orgId, (tx) =>
      tx.company.findUnique({
        where: { id: companyId },
        select: {
          name: true,
          contacts: {
            select: {
              id: true,
              name: true,
              email: true,
              additionalEmails: true,
              phone: true,
              title: true,
            },
          },
        },
      }),
    ),
    prisma.orgMembership.findMany({
      where: { orgId },
      select: { user: { select: { email: true } } },
    }),
  ]);
  if (company == null)
    return { status: "error", message: "company not found in this organization" };

  const staffEmails = new Set(
    staffRows.map((r) => normalizeEmail(r.user.email)).filter((e) => e !== ""),
  );

  try {
    await enforceAiRateLimit(orgId);
    const extraction = await generateEmailExtraction(
      { orgName: company.name, contactNames: company.contacts.map((c) => c.name) },
      thread.slice(0, MAX_EMAIL_CHARS),
    );
    if (extraction == null)
      return { status: "error", message: "Could not read that email thread." };

    const people = annotateThreadPeople(
      extraction.participants,
      company.contacts,
      staffEmails,
    );
    return { status: "ok", extraction: extraction.message, people };
  } catch (err) {
    console.error("email extraction failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not read that email thread. Try again." };
  }
}

// PURE: turn the model's participant list into annotated review rows — drop the
// org's own staff, de-dupe repeat appearances (same email, or same name when no
// email), match each to an existing contact, and flag whether a match has a blank
// this person can fill. A contact already matched once is passed over so two
// people don't both claim it.
function annotateThreadPeople(
  participants: ThreadParticipant[],
  contacts: MatchableContact[],
  staffEmails: Set<string>,
): ThreadPerson[] {
  const people: ThreadPerson[] = [];
  const seen = new Set<string>();
  const claimed = new Set<string>();
  for (const participant of participants) {
    const email = normalizeEmail(participant.email);
    if (email !== "" && staffEmails.has(email)) continue;
    const key = email !== "" ? email : participant.name.trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);

    const contactId = matchParticipantToContact(participant, contacts);
    const contact =
      contactId != null ? contacts.find((c) => c.id === contactId) : undefined;
    // Only offer to fill a contact we haven't already handed to an earlier
    // participant on this thread.
    const fillable =
      contact != null &&
      !claimed.has(contact.id) &&
      Object.keys(fillableFields(contact, participant)).length > 0;
    if (contact != null) claimed.add(contact.id);

    people.push({
      participant,
      contactId: contact?.id ?? null,
      contactName: contact?.name ?? null,
      fillable,
    });
  }
  return people;
}

export type ThreadContactState =
  | { status: "idle" }
  | { status: "created" }
  | { status: "updated" }
  | { status: "error"; message: string };

// Create a new contact for this company from a person on the thread (name +
// whatever email/phone/title the model found). Mirrors createContact's parent
// lookup inside withOrg so a foreign companyId is refused by RLS.
export async function createContactFromThread(
  _prev: ThreadContactState,
  formData: FormData,
): Promise<ThreadContactState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };
  if (!name) return { status: "error", message: "A name is required." };

  const email = String(formData.get("email") ?? "").trim() || null;
  const phone = String(formData.get("phone") ?? "").trim() || null;
  const title = String(formData.get("title") ?? "").trim() || null;

  const { orgId } = await requireOrgContext();

  const created = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;
    await tx.contact.create({
      data: { orgId, companyId, name, email, phone, title },
    });
    return true;
  });

  if (!created)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/contacts");
  return { status: "created" };
}

// Fill ONLY the blank email/phone/title of an existing contact from a thread
// person (founder: "fill only blanks" — never overwrite). The client sends only
// the fields it offered, but we re-check against the live row inside withOrg so a
// value filled since the extraction isn't clobbered, and RLS scopes the id.
export async function fillContactFromThread(
  _prev: ThreadContactState,
  formData: FormData,
): Promise<ThreadContactState> {
  const contactId = String(formData.get("contactId") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!contactId || !companyId)
    return { status: "error", message: "missing contact" };

  const participant: ThreadParticipant = {
    name: "",
    email: String(formData.get("email") ?? "").trim(),
    phone: String(formData.get("phone") ?? "").trim(),
    title: String(formData.get("title") ?? "").trim(),
  };

  const { orgId } = await requireOrgContext();

  const outcome = await withOrg(orgId, async (tx) => {
    const contact = await tx.contact.findUnique({
      where: { id: contactId },
      select: { email: true, phone: true, title: true },
    });
    if (contact == null) return "missing" as const;
    const fill = fillableFields(contact, participant);
    if (Object.keys(fill).length === 0) return "noop" as const;
    await tx.contact.update({ where: { id: contactId }, data: fill });
    return "filled" as const;
  });

  if (outcome === "missing")
    return { status: "error", message: "contact not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/contacts");
  revalidatePath(`/dashboard/contacts/${contactId}`);
  return { status: "updated" };
}

export type SaveEmailMessageState =
  | { status: "idle" }
  | { status: "saved" }
  | { status: "error"; message: string };

export async function saveEmailMessage(
  _prev: SaveEmailMessageState,
  formData: FormData,
): Promise<SaveEmailMessageState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  // Re-coerce the client's reviewed payload through the same parser the model
  // output went through — so the bounds and the sentiment vocab are enforced once.
  // parseEmailExtraction returns null when there's no subject AND no summary,
  // which is exactly the "nothing worth saving" case.
  const extraction = parseEmailExtraction(String(formData.get("extraction") ?? ""));
  if (extraction == null)
    return { status: "error", message: "Nothing to save." };

  const { orgId } = await requireOrgContext();

  const saved = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;

    await tx.emailMessage.create({
      data: {
        orgId,
        companyId,
        externalKey: `manual:${randomUUID()}`,
        fromName: extraction.fromName,
        fromEmail: extraction.fromEmail,
        subject: extraction.subject,
        summary: extraction.summary,
        projects: extraction.projects,
        actionItems: extraction.actionItems,
        sentiment: extraction.sentiment,
        emailDate: extraction.emailDate,
        syncedAt: new Date(),
      },
    });
    return true;
  });

  if (!saved)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/email");
  return { status: "saved" };
}

// Edit a saved manual email row (user: "I should be able to edit the extracted
// email highlights"). Mirrors saveEmailMessage's re-coerce, plus the manual-row
// guard from deleteEmailCorrespondence: only manual: rows match, so synced rows
// (owned by the org Zapier sync, which rewrites their highlights each re-sync)
// and foreign ids resolve to a 0-row no-op under RLS. doneActionItems/syncedAt
// are deliberately left untouched.
export async function updateEmailMessage(
  _prev: SaveEmailMessageState,
  formData: FormData,
): Promise<SaveEmailMessageState> {
  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!id || !companyId) return { status: "error", message: "missing email" };

  const extraction = parseEmailExtraction(String(formData.get("extraction") ?? ""));
  if (extraction == null) return { status: "error", message: "Nothing to save." };

  const { orgId } = await requireOrgContext();

  const { count } = await withOrg(orgId, (tx) =>
    tx.emailMessage.updateMany({
      where: { id, externalKey: { startsWith: "manual:" } },
      data: {
        fromName: extraction.fromName,
        fromEmail: extraction.fromEmail,
        subject: extraction.subject,
        summary: extraction.summary,
        projects: extraction.projects,
        actionItems: extraction.actionItems,
        sentiment: extraction.sentiment,
        emailDate: extraction.emailDate,
      },
    }),
  );

  if (count === 0)
    return { status: "error", message: "Email not found in this organization." };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/email");
  return { status: "saved" };
}

export type ToggleEmailItemState =
  | { status: "saved" }
  | { status: "error"; message: string };

// Check/uncheck one email action item (Email item 9). The checked set is stored
// as indices into the parsed actionItems list on the row; a read-modify-write
// inside one withOrg tx toggles the index (findUnique returns null for a foreign
// id, so RLS refuses). Mirrors the prototype's EMAIL_CHECKS_KEY, but persisted
// per-tenant instead of in localStorage. Only the company profile renders this
// state, so only that path is revalidated (the org inbox shows a bare count).
export async function toggleEmailActionItem(
  formData: FormData,
): Promise<ToggleEmailItemState> {
  const { orgId } = await requireOrgContext();
  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const index = Number(formData.get("index"));
  const done = formData.get("done") === "true";
  if (id === "" || !Number.isInteger(index) || index < 0)
    return { status: "error", message: "Invalid action item." };

  const result = await withOrg(orgId, async (tx) => {
    const row = await tx.emailMessage.findUnique({
      where: { id },
      select: { doneActionItems: true },
    });
    if (row == null) return "not-found" as const;
    // A double-click or stale render can re-send the state we already hold; skip
    // the write (and the revalidation) when nothing actually changes.
    if (row.doneActionItems.includes(index) === done) return "unchanged" as const;
    const set = new Set(row.doneActionItems);
    if (done) set.add(index);
    else set.delete(index);
    await tx.emailMessage.update({
      where: { id },
      data: { doneActionItems: [...set].sort((a, b) => a - b) },
    });
    return "updated" as const;
  });

  if (result === "not-found")
    return { status: "error", message: "Email not found in this organization." };
  if (result === "updated" && companyId !== "")
    revalidatePath(`/dashboard/companies/${companyId}`);
  return { status: "saved" };
}

// Promote one free-text email follow-up into a tracked commitment (ActionItem)
// for this company — the aggregated commitments list then owns it (status, due
// date, reassignment) instead of it living only as an un-tracked email bullet.
// Defaults to "we owe", owned by the acting staff member (reassignable later via
// the card). emailMessageId remembers the source so the profile labels it "from
// email". The email row/bullet is untouched; the UI shows "Added" afterward by
// matching the promoted text. withOrg scopes the writes; the email must belong to
// THIS org + company, so a forged/foreign id resolves nothing and is refused.
export async function promoteEmailActionItem(
  formData: FormData,
): Promise<ToggleEmailItemState> {
  const { orgId, userId } = await requireOrgContext();
  const emailId = String(formData.get("emailId") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const text = String(formData.get("text") ?? "")
    .trim()
    .slice(0, 500);
  if (emailId === "" || companyId === "" || text === "")
    return { status: "error", message: "Invalid action item." };

  const result = await withOrg(orgId, async (tx) => {
    // The email must belong to this org (RLS) AND this company — a foreign or
    // cross-company id resolves null, so the promote is refused.
    const email = await tx.emailMessage.findFirst({
      where: { id: emailId, companyId },
      select: { id: true },
    });
    if (email == null) return "not-found" as const;
    await tx.actionItem.create({
      data: {
        orgId,
        companyId,
        emailMessageId: emailId,
        text,
        status: "open",
        ownerUserId: userId,
      },
    });
    return "created" as const;
  });

  if (result === "not-found")
    return { status: "error", message: "Email not found in this organization." };
  revalidateActionItemSurfaces();
  return { status: "saved" };
}

export async function deleteEmailCorrespondence(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (id === "" || companyId === "") throw new Error("email required");

  // Only manual (pasted) rows are removable from the profile — synced rows carry
  // no manual: key so they match no row here (mirrors deleteMeeting's firefliesId
  // guard). Their source of truth is the org-level Zapier sync.
  await withOrg(orgId, (tx) =>
    tx.emailMessage.deleteMany({
      where: { id, externalKey: { startsWith: "manual:" } },
    }),
  );
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/email");
}

// ── P1: editable profile + lifecycle ────────────────────────────────────────
// The company detail page is otherwise read-only; these two actions make the
// Details card editable and drive the prospect → member → former lifecycle.
// Both re-load the company inside withOrg, so a forged/foreign id resolves null
// and RLS refuses the write. Every status transition is recorded as an Activity
// so the relationship timeline reflects the lifecycle (mirrors the prototype's
// statusHistory). org_id and the acting user are stamped from the resolved
// context, never from client input.

function optionalText(formData: FormData, key: string): string | null {
  const v = String(formData.get(key) ?? "").trim();
  return v === "" ? null : v;
}

function optionalInt(formData: FormData, key: string): number | null {
  const v = String(formData.get(key) ?? "").trim();
  if (v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
  return Math.trunc(n);
}

export async function updateCompany(formData: FormData): Promise<void> {
  const { orgId, userId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const status = String(formData.get("status") ?? "").trim();
  if (!isCompanyStatus(status)) throw new Error("invalid company status");

  const industry = String(formData.get("industry") ?? "").trim();
  if (!industry) throw new Error("industry is required");

  // annualValue is a Decimal column, so it bypasses optionalInt (which truncates
  // to an integer): keep the raw string and let Prisma coerce, defaulting empty
  // to "0" since the column is non-null.
  const annualValueRaw = String(formData.get("annualValue") ?? "").trim();
  const annualValue = annualValueRaw === "" ? "0" : annualValueRaw;
  if (Number.isNaN(Number(annualValue)) || Number(annualValue) < 0)
    throw new Error("annualValue must be a non-negative number");

  const temperature = optionalInt(formData, "temperature");
  if (temperature !== null && (temperature < 0 || temperature > 100))
    throw new Error("temperature must be between 0 and 100");

  // counties: comma-separated free text → trimmed, de-duped list (prototype UX).
  const counties = [
    ...new Set(
      String(formData.get("counties") ?? "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean),
    ),
  ];

  // networkTags: checkbox group → only known org-tag keys survive.
  const networkTags = formData
    .getAll("networkTags")
    .map((t) => String(t))
    .filter((t) => ORG_TAG_KEYS.has(t));

  // ownerUserId: the account owner (this org's staff member responsible for the
  // relationship). Blank clears it; a set value must be a member of THIS org.
  // org_memberships carry no RLS, so scope the check explicitly by (org, user) —
  // this refuses assigning a company to another tenant's user.
  const ownerUserId = optionalText(formData, "ownerUserId");
  if (ownerUserId !== null) {
    const membership = await prisma.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId: ownerUserId } },
      select: { userId: true },
    });
    if (membership == null)
      throw new Error("owner is not a member of this organization");
  }

  // likelihood: prospect conviction 1–5 (mirrors the DB CHECK). Blank clears it.
  const likelihood = optionalInt(formData, "likelihood");
  if (likelihood !== null && (likelihood < 1 || likelihood > 5))
    throw new Error("likelihood must be between 1 and 5");

  // Referral source: either an in-network company (referredById, re-checked
  // in-org inside withOrg since the self-FK bypasses RLS) or a free-text external
  // name — never both, so a picked in-network referrer wins and clears the text.
  const referredById = optionalText(formData, "referredById");
  const referredByExternal =
    referredById !== null ? null : optionalText(formData, "referredByExternal");
  if (referredById === companyId)
    throw new Error("a company cannot refer itself");

  const consulting = optionalText(formData, "consulting");

  // tier: the org's own member-standing label. When unlocked (the default) a
  // member's tier is auto-assigned from annualValue against the org's configured
  // sliding thresholds; locking it (or any non-member status) falls back to the
  // hand-picked value. organizations carries no RLS, so read settings as a plain
  // query scoped by orgId.
  const tierLocked = formData.get("tierLocked") != null;
  const tierDefs = readMemberTierDefs(
    (
      await prisma.organization.findUnique({
        where: { id: orgId },
        select: { settings: true },
      })
    )?.settings,
  );
  const tierLabels = tierDefs.map((t) => t.label);
  const autoTierEligible = !tierLocked && status === "member";
  const manualTier = optionalText(formData, "tier");
  const tier = autoTierEligible
    ? autoAssignTier(Number(annualValue), tierDefs)
    : manualTier;

  const data = {
    status,
    industry,
    annualValue,
    tier,
    tierLocked,
    likelihood,
    referredById,
    referredByExternal,
    consulting,
    temperature,
    website: optionalText(formData, "website"),
    linkedin: optionalText(formData, "linkedin"),
    mailingAddress: optionalText(formData, "mailingAddress"),
    emailDomain: optionalText(formData, "emailDomain"),
    source: optionalText(formData, "source"),
    memberSince: optionalInt(formData, "memberSince"),
    dealSize: optionalText(formData, "dealSize"),
    lookingFor: optionalText(formData, "lookingFor"),
    canOffer: optionalText(formData, "canOffer"),
    agencyContacts: optionalText(formData, "agencyContacts"),
    venue: optionalText(formData, "venue"),
    notes: String(formData.get("notes") ?? "").trim(),
    counties,
    networkTags,
    ownerUserId,
  };

  const ok = await withOrg(orgId, async (tx) => {
    const current = await tx.company.findUnique({
      where: { id: companyId },
      select: { status: true, tier: true },
    });
    if (current == null) return false;

    // Auto-assignment returns null when no ranked tier qualifies — every tier is
    // unranked, or annualValue clears none of the thresholds. Keep the member's
    // existing tier in that case rather than blanking it, so an unrelated save
    // (or an org that hasn't set thresholds yet) can't erase a hand-set standing.
    const resolvedTier =
      autoTierEligible && tier === null ? current.tier : tier;

    // A hand-picked tier must be configured, or the row's existing value
    // (unchanged) — a since-removed tier survives an unrelated save. Auto-assigned
    // tiers come straight from the configured defs, so they need no check.
    if (
      !autoTierEligible &&
      tier !== null &&
      tier !== current.tier &&
      !tierLabels.includes(tier)
    )
      throw new Error("tier is not configured for this organization");

    // referredById must name a company in THIS org (the self-FK bypasses RLS).
    if (referredById !== null) {
      const referrer = await tx.company.findUnique({
        where: { id: referredById },
        select: { id: true },
      });
      if (referrer == null)
        throw new Error("referrer is not a company in this organization");
    }

    await tx.company.update({
      where: { id: companyId },
      data: { ...data, tier: resolvedTier },
    });

    if (current.status !== status) {
      await tx.activity.create({
        data: {
          orgId,
          companyId,
          actorUserId: userId,
          type: ACTIVITY_STATUS_CHANGED,
          payload: { from: current.status, to: status },
          occurredAt: new Date(),
        },
      });
    }
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard");
}

// ── P3: membership proposals ledger ─────────────────────────────────────────
// The profile's Proposals card logs and tracks membership offers. Each write
// re-loads the parent company (create) or the proposal itself (update/delete)
// inside withOrg — a foreign id resolves null under RLS and the write is refused.
// Winning a proposal nudges a prospect into membership (mirrors the prototype),
// journaled as a status_changed Activity so the timeline reflects the close.

function revalidateProposal(companyId: string): void {
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/revenue");
  revalidatePath("/dashboard/proposals");
  revalidatePath("/dashboard");
}

// Optional decimal money field → string (Prisma coerces) or null.
function optionalAmount(formData: FormData, key: string): string | null {
  const v = String(formData.get(key) ?? "").trim();
  if (v === "") return null;
  if (Number.isNaN(Number(v))) throw new Error(`${key} must be a number`);
  return v;
}

export async function createProposal(formData: FormData): Promise<void> {
  const { orgId, userId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const tier = String(formData.get("tier") ?? "").trim();
  if (!tier) throw new Error("tier is required");

  const status = String(formData.get("status") ?? "draft").trim() || "draft";
  if (!isProposalStatus(status)) throw new Error("invalid proposal status");

  const amount = optionalAmount(formData, "amount");
  const sentOn = optionalDate(formData, "sentOn");
  const driveUrl = optionalUrl(formData, "driveUrl");
  const notes = String(formData.get("notes") ?? "").trim();

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;

    await tx.membershipProposal.create({
      data: {
        orgId,
        companyId,
        tier,
        amount,
        status,
        sentOn,
        driveUrl,
        notes,
        ownerUserId: userId,
      },
    });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidateProposal(companyId);
}

// Move a proposal along the pipeline. Any status change also stamps
// lastFollowUpAt so the follow-up nudge treats it as freshly touched. Winning a
// proposal converts a prospect company to member (journaled) and stamps the new
// member's standing at the proposed tier/amount — mirroring the prototype's
// convert flow (Coterie.html:6788, which sets both st and v). A member/partner/
// former company is left as-is.
export async function updateProposalStatus(formData: FormData): Promise<void> {
  const { orgId, userId } = await requireOrgContext();

  const proposalId = String(formData.get("proposalId") ?? "").trim();
  if (!proposalId) throw new Error("missing proposal");

  const status = String(formData.get("status") ?? "").trim();
  if (!isProposalStatus(status)) throw new Error("invalid proposal status");

  const companyId = await withOrg(orgId, async (tx) => {
    const proposal = await tx.membershipProposal.findUnique({
      where: { id: proposalId },
      select: { companyId: true, tier: true, amount: true },
    });
    if (proposal == null) return null;

    await tx.membershipProposal.update({
      where: { id: proposalId },
      data: { status, lastFollowUpAt: new Date() },
    });

    // Winning nudges a prospect into membership, journaled like the lifecycle
    // shortcut so the relationship timeline reflects the close. The new member
    // inherits the proposal's tier (and amount, when the proposal carried one).
    if (status === "won") {
      const company = await tx.company.findUnique({
        where: { id: proposal.companyId },
        select: { status: true },
      });
      if (company != null && company.status === "prospect") {
        await tx.company.update({
          where: { id: proposal.companyId },
          data: {
            status: "member",
            tier: proposal.tier,
            // The proposal's amount is optional; leave annualValue untouched when
            // the proposal never named a figure.
            ...(proposal.amount != null
              ? { annualValue: proposal.amount }
              : {}),
          },
        });
        await tx.activity.create({
          data: {
            orgId,
            companyId: proposal.companyId,
            actorUserId: userId,
            type: ACTIVITY_STATUS_CHANGED,
            payload: { from: "prospect", to: "member" },
            occurredAt: new Date(),
          },
        });
      }
    }
    return proposal.companyId;
  });

  if (companyId == null)
    throw new Error("proposal not found in this organization");
  revalidateProposal(companyId);
}

export async function deleteProposal(formData: FormData): Promise<void> {
  const { orgId } = await requireAdmin();

  const proposalId = String(formData.get("proposalId") ?? "").trim();
  if (!proposalId) throw new Error("missing proposal");

  const companyId = await withOrg(orgId, async (tx) => {
    const proposal = await tx.membershipProposal.findUnique({
      where: { id: proposalId },
      select: { companyId: true },
    });
    if (proposal == null) return null;
    await tx.membershipProposal.delete({ where: { id: proposalId } });
    return proposal.companyId;
  });

  if (companyId == null)
    throw new Error("proposal not found in this organization");
  revalidateProposal(companyId);
}

// Record a follow-up touch WITHOUT advancing the status — the proposals tracker's
// standalone "Log follow-up" button. Stamps lastFollowUpAt to now so the nudge and
// the tracker's urgency clock reset. RLS scopes the load; a foreign id is refused.
export async function logProposalFollowUp(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const proposalId = String(formData.get("proposalId") ?? "").trim();
  if (!proposalId) throw new Error("missing proposal");

  const companyId = await withOrg(orgId, async (tx) => {
    const proposal = await tx.membershipProposal.findUnique({
      where: { id: proposalId },
      select: { companyId: true },
    });
    if (proposal == null) return null;
    await tx.membershipProposal.update({
      where: { id: proposalId },
      data: { lastFollowUpAt: new Date() },
    });
    return proposal.companyId;
  });

  if (companyId == null)
    throw new Error("proposal not found in this organization");
  revalidateProposal(companyId);
}

// ── P4: per-company Value Delivered ledger ──────────────────────────────────
// The profile's Value Delivered card records concrete wins the network delivered
// to a member — an intro that bore fruit, a grant, a service — with the outcome
// and derived dollar value. Each write re-loads the parent company (and, when
// linked, the introduction) inside withOrg — a foreign id resolves null under RLS
// and the write is refused. Feeds the per-member drill-down of value created; the
// org-wide rollup lives on the Value Created page (revalidated alongside).

function revalidateValue(companyId: string): void {
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/value-created");
  revalidatePath("/dashboard");
}

export async function logValueDelivered(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const kind = String(formData.get("kind") ?? "other").trim() || "other";
  if (!isValueKind(kind)) throw new Error("invalid value kind");

  const summary = String(formData.get("summary") ?? "").trim();
  if (!summary) throw new Error("summary is required");

  const amount = optionalAmount(formData, "amount");
  const outcome = String(formData.get("outcome") ?? "").trim();
  // Default to today when no date is given — a logged win happened now.
  const occurredAt = optionalDate(formData, "occurredAt") ?? new Date();
  const introductionId = optionalText(formData, "introductionId");

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;

    // A linked intro must be visible in this tenant (RLS) — a foreign id is
    // refused rather than silently stored as a dangling reference.
    if (introductionId !== null) {
      const intro = await tx.introduction.findUnique({
        where: { id: introductionId },
        select: { id: true },
      });
      if (intro == null) return false;
    }

    await tx.valueDelivered.create({
      data: {
        orgId,
        companyId,
        kind,
        introductionId,
        amount,
        summary,
        outcome,
        occurredAt,
      },
    });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidateValue(companyId);
}

export async function deleteValueDelivered(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const valueId = String(formData.get("valueId") ?? "").trim();
  if (!valueId) throw new Error("missing value entry");

  const companyId = await withOrg(orgId, async (tx) => {
    const entry = await tx.valueDelivered.findUnique({
      where: { id: valueId },
      select: { companyId: true },
    });
    if (entry == null) return null;
    await tx.valueDelivered.delete({ where: { id: valueId } });
    return entry.companyId;
  });

  if (companyId == null)
    throw new Error("value entry not found in this organization");
  revalidateValue(companyId);
}

// ── P5: additional companies / affiliations ─────────────────────────────────
// The other hats a member wears — a separate business line with its own offer/
// need profile. Flat text sub-records of the member. Each write re-loads the
// parent company (create) or the affiliation itself (update/delete) inside
// withOrg — a foreign id resolves null under RLS and the write is refused.

function revalidateAffiliation(companyId: string): void {
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard");
}

// The flat text fields the affiliation editor writes (all optional, default "").
function readAffiliationFields(formData: FormData) {
  const str = (key: string) => String(formData.get(key) ?? "").trim();
  return {
    role: str("role"),
    industry: str("industry"),
    website: assertHttpUrl(str("website"), "website"),
    linkedin: assertHttpUrl(str("linkedin"), "LinkedIn"),
    canOffer: str("canOffer"),
    lookingFor: str("lookingFor"),
    counties: str("counties"),
    dealSize: str("dealSize"),
  };
}

// Resolve the optional person this affiliation names. The contact must be one
// of the member company's own contacts (same company + org) — a foreign or
// stale id resolves to null and the link is simply dropped. Pass the id already
// read from the form plus the tx so the lookup shares the org-scoped connection.
async function resolveAffiliationContactId(
  tx: Prisma.TransactionClient,
  formData: FormData,
  companyId: string,
  orgId: string,
): Promise<string | null> {
  const contactId = String(formData.get("contactId") ?? "").trim();
  if (!contactId) return null;
  const contact = await tx.contact.findFirst({
    where: { id: contactId, companyId, orgId },
    select: { id: true },
  });
  return contact?.id ?? null;
}

export async function addAffiliation(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const name = String(formData.get("name") ?? "").trim();
  if (!name) throw new Error("affiliated company is required");

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;

    const contactId = await resolveAffiliationContactId(
      tx,
      formData,
      companyId,
      orgId,
    );
    await tx.affiliation.create({
      data: {
        orgId,
        companyId,
        name,
        contactId,
        ...readAffiliationFields(formData),
      },
    });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidateAffiliation(companyId);
}

export async function updateAffiliation(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const affiliationId = String(formData.get("affiliationId") ?? "").trim();
  if (!affiliationId) throw new Error("missing affiliation");

  const name = String(formData.get("name") ?? "").trim();
  if (!name) throw new Error("affiliated company is required");

  const companyId = await withOrg(orgId, async (tx) => {
    const existing = await tx.affiliation.findUnique({
      where: { id: affiliationId },
      select: { companyId: true },
    });
    if (existing == null) return null;

    const contactId = await resolveAffiliationContactId(
      tx,
      formData,
      existing.companyId,
      orgId,
    );
    await tx.affiliation.update({
      where: { id: affiliationId },
      data: { name, contactId, ...readAffiliationFields(formData) },
    });
    return existing.companyId;
  });

  if (companyId == null)
    throw new Error("affiliation not found in this organization");
  revalidateAffiliation(companyId);
}

export async function deleteAffiliation(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const affiliationId = String(formData.get("affiliationId") ?? "").trim();
  if (!affiliationId) throw new Error("missing affiliation");

  const companyId = await withOrg(orgId, async (tx) => {
    const existing = await tx.affiliation.findUnique({
      where: { id: affiliationId },
      select: { companyId: true },
    });
    if (existing == null) return null;
    await tx.affiliation.delete({ where: { id: affiliationId } });
    return existing.companyId;
  });

  if (companyId == null)
    throw new Error("affiliation not found in this organization");
  revalidateAffiliation(companyId);
}

// ── Secondary profile ───────────────────────────────────────────────────────
// Additional business lines / capabilities synthesized from a member's
// affiliations + uploaded-document summaries, surfaced as its own section and
// fed into the intro engine as SUPPORTING signal (weighted below the primary
// profile). Mirrors the enrich-web review-then-apply shape: `enrichSecondaryProfile`
// proposes (ephemeral, AI runs OUTSIDE the tx), `applySecondaryProfile` writes only
// the selected fields, and `updateSecondaryProfile` is a plain manual edit so the
// section is hand-editable too.

export type SecondaryProfileState =
  | { status: "idle" }
  | { status: "ok"; proposal: SecondaryProfile }
  | { status: "error"; message: string };

export async function enrichSecondaryProfile(
  _prev: SecondaryProfileState,
  formData: FormData,
): Promise<SecondaryProfileState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId, orgName } = await requireOrgContext();

  const company = await withOrg(orgId, async (tx) => {
    const c = await tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        industry: true,
        lookingFor: true,
        canOffer: true,
      },
    });
    if (c == null) return null;
    const affiliations = await tx.affiliation.findMany({
      where: { companyId },
      orderBy: { createdAt: "asc" },
      select: {
        name: true,
        role: true,
        industry: true,
        canOffer: true,
        lookingFor: true,
      },
    });
    const documents = await tx.companyDocument.findMany({
      where: { companyId },
      orderBy: { createdAt: "desc" },
      select: { summary: true },
    });
    return { c, affiliations, documents };
  });

  if (company == null)
    return { status: "error", message: "company not found in this organization" };

  if (company.affiliations.length === 0 && company.documents.length === 0)
    return {
      status: "error",
      message:
        "Add affiliations or analyze a document first — the secondary profile is built from those.",
    };

  try {
    await enforceAiRateLimit(orgId);
    const proposal = await generateSecondaryProfile({
      orgName,
      companyName: company.c.name,
      primaryIndustry: company.c.industry,
      primaryLookingFor: company.c.lookingFor ?? "",
      primaryCanOffer: company.c.canOffer ?? "",
      affiliations: company.affiliations,
      documentSummaries: company.documents
        .map((d) => d.summary)
        .filter((s) => s.trim() !== ""),
    });
    if (proposal == null)
      return {
        status: "error",
        message: "Nothing additional found in the affiliations or documents.",
      };
    return { status: "ok", proposal };
  } catch (err) {
    console.error("secondary profile synthesis failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return {
      status: "error",
      message: "Could not synthesize the secondary profile. Try again.",
    };
  }
}

export type ApplySecondaryProfileState =
  | { status: "idle" }
  | { status: "applied"; count: number }
  | { status: "error"; message: string };

type SecondaryProfileSelection = {
  secondaryIndustry?: string;
  secondaryCanOffer?: string;
  secondaryLookingFor?: string;
};

// PURE: read the client's selection payload, keeping only non-empty string values
// for the three secondary fields. Anything malformed collapses to {}.
function readSecondaryProfileSelection(raw: string): SecondaryProfileSelection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const obj = parsed as Record<string, unknown>;
  const pick = (v: unknown, max: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t === "" ? undefined : t.slice(0, max);
  };
  const selection: SecondaryProfileSelection = {};
  const industry = pick(obj.secondaryIndustry, 120);
  const canOffer = pick(obj.secondaryCanOffer, 300);
  const lookingFor = pick(obj.secondaryLookingFor, 300);
  if (industry !== undefined) selection.secondaryIndustry = industry;
  if (canOffer !== undefined) selection.secondaryCanOffer = canOffer;
  if (lookingFor !== undefined) selection.secondaryLookingFor = lookingFor;
  return selection;
}

export async function applySecondaryProfile(
  _prev: ApplySecondaryProfileState,
  formData: FormData,
): Promise<ApplySecondaryProfileState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const selection = readSecondaryProfileSelection(
    String(formData.get("proposal") ?? ""),
  );
  const keys = Object.keys(selection);
  if (keys.length === 0)
    return { status: "error", message: "Nothing selected to apply." };

  const { orgId } = await requireOrgContext();

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;
    await tx.company.update({ where: { id: companyId }, data: selection });
    return true;
  });

  if (!ok)
    return { status: "error", message: "company not found in this organization" };

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard");
  return { status: "applied", count: keys.length };
}

// Plain manual edit of the three secondary fields (so the section is hand-editable
// like the details card). Empty inputs clear the respective field.
export async function updateSecondaryProfile(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const str = (key: string, max: number) =>
    String(formData.get(key) ?? "").trim().slice(0, max);
  const data = {
    secondaryIndustry: str("secondaryIndustry", 120),
    secondaryCanOffer: str("secondaryCanOffer", 300),
    secondaryLookingFor: str("secondaryLookingFor", 300),
  };

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;
    await tx.company.update({ where: { id: companyId }, data });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard");
}

// ── P6a: partnership section (strategic_partner companies only) ─────────────
// A strategic partner's profile carries a small partnership block: category,
// relationship/role, a who-they-are/why-strategic summary, and what we're
// collaborating on. `updatePartnership` saves the form; `synthesizePartner`
// runs the web-research AI to draft the summary/category/collaboration (the
// operator then reviews and saves via the same form). Both re-verify the
// company inside withOrg so a foreign id is refused by RLS.

// Save the partnership fields. Guarded to strategic_partner companies — the card
// only renders for them, and re-checking here keeps the block from leaking onto
// a non-partner via a hand-forged post.
export async function updatePartnership(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const str = (key: string, max: number) =>
    String(formData.get(key) ?? "").trim().slice(0, max);
  const data = {
    website: optionalText(formData, "website"),
    partnerCategory: str("partnerCategory", 60),
    partnerRelationship: str("partnerRelationship", 2000),
    partnerSummary: str("partnerSummary", 2000),
    collaborationNotes: str("collaborationNotes", 2000),
  };

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { status: true },
    });
    if (company == null) return false;
    if (company.status !== "strategic_partner")
      throw new Error("partnership details apply only to strategic partners");
    await tx.company.update({ where: { id: companyId }, data });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard");
}

export type PartnerSynthState =
  | { status: "idle" }
  | { status: "ok"; synthesis: PartnerSynthesis }
  | { status: "error"; message: string };

// Research the partner and return a draft brief for the operator to review. Like
// the other useActionState AI seams it returns state rather than throwing, so a
// model/network failure renders inline. Nothing is persisted here.
export async function synthesizePartner(
  _prev: PartnerSynthState,
  formData: FormData,
): Promise<PartnerSynthState> {
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const { orgId, orgName } = await requireOrgContext();

  const company = await withOrg(orgId, (tx) =>
    tx.company.findUnique({
      where: { id: companyId },
      select: {
        name: true,
        status: true,
        website: true,
        partnerRelationship: true,
        industry: true,
        contacts: {
          where: { isPrimary: true },
          take: 1,
          select: { name: true },
        },
      },
    }),
  );

  if (company == null)
    return { status: "error", message: "company not found in this organization" };
  if (company.status !== "strategic_partner")
    return {
      status: "error",
      message: "partnership synthesis applies only to strategic partners",
    };

  // The form may hand over freshly-typed website/relationship values the operator
  // hasn't saved yet; fall back to what's on the row (relationship falls back to
  // the industry, mirroring the prototype).
  const website = String(formData.get("website") ?? "").trim() || (company.website ?? "");
  const relationship =
    String(formData.get("partnerRelationship") ?? "").trim() ||
    company.partnerRelationship ||
    company.industry;
  if (!website && !relationship)
    return {
      status: "error",
      message: "Add a website or relationship note first, then synthesize.",
    };

  try {
    await enforceAiRateLimit(orgId);
    const synthesis = await generatePartnerSynthesis({
      orgName,
      companyName: company.name,
      contactName: company.contacts[0]?.name ?? "",
      relationship,
      website,
    });
    if (synthesis == null)
      return { status: "error", message: "Could not synthesize a brief. Try again." };
    return { status: "ok", synthesis };
  } catch (err) {
    console.error("partner synthesis failed", err);
    if (err instanceof AiRateLimitError)
      return { status: "error", message: err.message };
    if (err instanceof Anthropic.AuthenticationError)
      return { status: "error", message: "AI is not configured. Check the API key." };
    if (err instanceof Anthropic.RateLimitError)
      return { status: "error", message: "AI is busy right now. Try again shortly." };
    return { status: "error", message: "Could not synthesize a brief. Try again." };
  }
}

// ── P6b: Their Network — key relationships (strategic_partner companies only) ─
// The key external contacts a partner can connect the network with. Flat text
// sub-records of the owning partner, each optionally linked to a network company (or
// promoted into one as a fresh prospect). Every write re-loads the parent partner
// (create) or the relationship itself (update/delete/link) inside withOrg — a
// foreign id resolves null under RLS and the write is refused.

function revalidateKeyRel(companyId: string): void {
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard");
}

// The flat text fields the Their-Network editor writes (all optional, default "").
function readKeyRelFields(formData: FormData) {
  const str = (key: string) => String(formData.get(key) ?? "").trim().slice(0, 500);
  return {
    title: str("title"),
    org: str("org"),
    relevance: str("relevance"),
    email: str("email"),
    phone: str("phone"),
  };
}

export async function addKeyRelationship(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const name = String(formData.get("name") ?? "").trim().slice(0, 200);
  if (!name) throw new Error("contact name is required");

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { status: true },
    });
    if (company == null) return false;
    if (company.status !== "strategic_partner")
      throw new Error("key relationships apply only to strategic partners");
    await tx.keyRelationship.create({
      data: { orgId, companyId, name, ...readKeyRelFields(formData) },
    });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");
  revalidateKeyRel(companyId);
}

export async function updateKeyRelationship(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const relationshipId = String(formData.get("relationshipId") ?? "").trim();
  if (!relationshipId) throw new Error("missing relationship");

  const name = String(formData.get("name") ?? "").trim().slice(0, 200);
  if (!name) throw new Error("contact name is required");

  const companyId = await withOrg(orgId, async (tx) => {
    const existing = await tx.keyRelationship.findUnique({
      where: { id: relationshipId },
      select: { companyId: true },
    });
    if (existing == null) return null;
    await tx.keyRelationship.update({
      where: { id: relationshipId },
      data: { name, ...readKeyRelFields(formData) },
    });
    return existing.companyId;
  });

  if (companyId == null)
    throw new Error("relationship not found in this organization");
  revalidateKeyRel(companyId);
}

export async function deleteKeyRelationship(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const relationshipId = String(formData.get("relationshipId") ?? "").trim();
  if (!relationshipId) throw new Error("missing relationship");

  const companyId = await withOrg(orgId, async (tx) => {
    const existing = await tx.keyRelationship.findUnique({
      where: { id: relationshipId },
      select: { companyId: true },
    });
    if (existing == null) return null;
    await tx.keyRelationship.delete({ where: { id: relationshipId } });
    return existing.companyId;
  });

  if (companyId == null)
    throw new Error("relationship not found in this organization");
  revalidateKeyRel(companyId);
}

// Link a relationship to an existing network company. Both the relationship and the
// target company are re-verified inside withOrg, so a foreign id on either side
// resolves null under RLS and the link is refused (same-org enforced). A blank
// linkedCompanyId clears the link.
export async function linkKeyRelationship(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const relationshipId = String(formData.get("relationshipId") ?? "").trim();
  if (!relationshipId) throw new Error("missing relationship");

  const linkedCompanyId = String(formData.get("linkedCompanyId") ?? "").trim();

  const companyId = await withOrg(orgId, async (tx) => {
    const existing = await tx.keyRelationship.findUnique({
      where: { id: relationshipId },
      select: { companyId: true },
    });
    if (existing == null) return null;

    if (linkedCompanyId !== "") {
      const target = await tx.company.findUnique({
        where: { id: linkedCompanyId },
        select: { id: true },
      });
      if (target == null)
        throw new Error("linked company not found in this organization");
    }

    await tx.keyRelationship.update({
      where: { id: relationshipId },
      data: { linkedCompanyId: linkedCompanyId === "" ? null : linkedCompanyId },
    });
    return existing.companyId;
  });

  if (companyId == null)
    throw new Error("relationship not found in this organization");
  revalidateKeyRel(companyId);
}

// Promote a relationship into the network as a fresh prospect company (+ primary
// contact), then link it back. Mirrors the prototype's "+ Add to network". The new
// company's name is the contact's org (falling back to their own name); the
// person becomes the primary contact. All inside one withOrg tx.
export async function addRelationshipAsProspect(
  formData: FormData,
): Promise<void> {
  const { orgId } = await requireOrgContext();

  const relationshipId = String(formData.get("relationshipId") ?? "").trim();
  if (!relationshipId) throw new Error("missing relationship");

  const companyId = await withOrg(orgId, async (tx) => {
    const rel = await tx.keyRelationship.findUnique({
      where: { id: relationshipId },
      select: {
        companyId: true,
        name: true,
        title: true,
        org: true,
        email: true,
        phone: true,
        relevance: true,
        linkedCompanyId: true,
      },
    });
    if (rel == null) return null;
    if (!rel.name.trim())
      throw new Error("add a contact name before adding to the network");
    if (rel.linkedCompanyId != null)
      throw new Error("this relationship is already linked to a company");

    const partner = await tx.company.findUnique({
      where: { id: rel.companyId },
      select: { name: true },
    });
    const partnerName = partner?.name.trim() ?? "";
    const relevanceSuffix = rel.relevance ? ` — ${rel.relevance}` : "";
    const note = partnerName
      ? `From partner network: ${partnerName}${relevanceSuffix}`
      : `From partner network${relevanceSuffix}`;

    const prospect = await tx.company.create({
      data: {
        orgId,
        name: rel.org.trim() || rel.name.trim(),
        status: "prospect",
        industry: "",
        annualValue: "0",
        notes: note,
        contacts: {
          create: {
            orgId,
            name: rel.name.trim(),
            title: rel.title || null,
            email: rel.email || null,
            phone: rel.phone || null,
            isPrimary: true,
          },
        },
      },
      select: { id: true },
    });

    await tx.keyRelationship.update({
      where: { id: relationshipId },
      data: { linkedCompanyId: prospect.id },
    });
    return rel.companyId;
  });

  if (companyId == null)
    throw new Error("relationship not found in this organization");
  revalidateKeyRel(companyId);
  revalidatePath("/dashboard/companies");
}

// Lifecycle shortcut — the Convert / Archive / Restore buttons. A no-op status
// (already there) still returns ok so the button is idempotent; only a real
// transition writes the Activity.
export async function changeCompanyStatus(formData: FormData): Promise<void> {
  const { orgId, userId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  const status = String(formData.get("status") ?? "").trim();
  if (!isCompanyStatus(status)) throw new Error("invalid company status");

  const ok = await withOrg(orgId, async (tx) => {
    const current = await tx.company.findUnique({
      where: { id: companyId },
      select: { status: true },
    });
    if (current == null) return false;
    if (current.status === status) return true;

    await tx.company.update({ where: { id: companyId }, data: { status } });
    await tx.activity.create({
      data: {
        orgId,
        companyId,
        actorUserId: userId,
        type: ACTIVITY_STATUS_CHANGED,
        payload: { from: current.status, to: status },
        occurredAt: new Date(),
      },
    });
    return true;
  });

  if (!ok) throw new Error("company not found in this organization");

  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard");
}

// Permanent, irreversible delete of a company and everything hanging off it
// (Members 22). Distinct from Archive (a status change that keeps the record) —
// this tears the row out. Almost every dependent (contacts, meetings-attendance,
// invoices, news, activity, notes, value, proposals, project links) is wired ON
// DELETE CASCADE / SET NULL, so a single company delete cleans them up. Two
// dependents that hang off the firm's *contacts* need clearing first inside the
// same tx, though:
//   - Introductions reference party contacts through a RESTRICT foreign key,
//     which would block the contact cascade outright.
//   - Action items owned by a contact carry an owner_contact_id SET NULL FK, but
//     action_items also has a CHECK that exactly one owner (user XOR contact) is
//     set. A contact-owned item with no user owner (e.g. a meeting-derived "they
//     owe") would be SET NULL'd to *no* owner by the cascade, violating that
//     CHECK and aborting the whole transaction. So we delete the firm's
//     contacts' action items up front rather than let the cascade null them.
// The confirm gate lives in the UI; here we only re-check the company is ours
// (RLS) before deleting.
export async function deleteCompany(formData: FormData): Promise<void> {
  const { orgId, userId } = await requireAdmin();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) throw new Error("missing company");

  // Snapshot the company's full subgraph into deleted_records (recoverable),
  // then hard-delete. softDeleteCompany clears the RESTRICT introductions and
  // contact-owned action items before the company cascade, and returns false
  // when the id isn't visible in this org (RLS not-found guard).
  const ok = await withOrg(orgId, (tx) => softDeleteCompany(tx, companyId, userId));

  if (!ok) throw new Error("company not found in this organization");

  revalidatePath("/dashboard/companies");
  revalidatePath("/dashboard");
  // The profile no longer exists — send the user back to the directory.
  redirect("/dashboard/companies");
}

// ── Commitments (interactive action items on the company profile) ───────────
// Ports the prototype's per-member Action Items section. A commitment carries a
// direction: "we owe" (owned by org staff -> ownerUserId) or "they owe" (owned
// by a contact of THIS company -> ownerContactId). The action_items owner-XOR
// CHECK means exactly one owner column is set, never both/neither — so we map
// direction to the correct column and re-validate the owner server-side (the
// client is never trusted). company_id anchors the row to the profile so a
// manual "we owe" item (staff owner, no meeting/project) still surfaces here.
// All writes run withOrg so RLS scopes them; a foreign id matches no row.

export async function addCommitment(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  const text = String(formData.get("text") ?? "")
    .trim()
    .slice(0, 500);
  const direction = String(formData.get("direction") ?? "").trim();
  const ownerId = String(formData.get("ownerId") ?? "").trim();
  const projectId = optionalText(formData, "projectId");
  const dueDate = optionalDate(formData, "dueDate");

  if (!companyId) throw new Error("missing company");
  if (!text) throw new Error("a commitment is required");
  if (direction !== "we_owe" && direction !== "they_owe")
    throw new Error("invalid direction");
  if (!ownerId) throw new Error("an owner is required");

  await withOrg(orgId, async (tx) => {
    // Re-verify the company belongs to THIS org before anchoring a row to it —
    // action_items.company_id's composite FK enforces same-org at the DB, but a
    // foreign id would simply match no company row, so we refuse early.
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (!company) throw new Error("company not found in this organization");

    let ownerUserId: string | null = null;
    let ownerContactId: string | null = null;
    if (direction === "we_owe") {
      // org_memberships carry no RLS — scope explicitly by org+user.
      const member = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId: ownerId } },
        select: { userId: true },
      });
      if (!member) throw new Error("owner is not a member of this organization");
      ownerUserId = ownerId;
    } else {
      const contact = await tx.contact.findFirst({
        where: { id: ownerId, companyId },
        select: { id: true },
      });
      if (!contact) throw new Error("contact not found on this company");
      ownerContactId = ownerId;
    }

    if (projectId) {
      const project = await tx.project.findUnique({
        where: { id: projectId },
        select: { id: true },
      });
      if (!project) throw new Error("project not found in this organization");
    }

    await tx.actionItem.create({
      data: {
        orgId,
        companyId,
        text,
        status: "open",
        dueDate,
        projectId,
        ownerUserId,
        ownerContactId,
      },
    });
  });

  revalidateActionItemSurfaces();
}

export async function updateCommitmentStatus(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const status = String(formData.get("status") ?? "").trim();
  if (!id || !companyId) throw new Error("commitment and company are required");
  if (!(COMMITMENT_STATUSES as string[]).includes(status))
    throw new Error("invalid status");

  await withOrg(orgId, (tx) =>
    tx.actionItem.updateMany({ where: { id }, data: { status } }),
  );
  revalidateActionItemSurfaces();
}

export async function editCommitment(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const text = String(formData.get("text") ?? "")
    .trim()
    .slice(0, 500);
  const dueDate = optionalDate(formData, "dueDate");
  if (!id || !companyId) throw new Error("commitment and company are required");
  if (!text) throw new Error("a commitment is required");

  await withOrg(orgId, (tx) =>
    tx.actionItem.updateMany({ where: { id }, data: { text, dueDate } }),
  );
  revalidateActionItemSurfaces();
}

export async function deleteCommitment(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!id || !companyId) throw new Error("commitment and company are required");

  await withOrg(orgId, (tx) => tx.actionItem.deleteMany({ where: { id } }));
  revalidateActionItemSurfaces();
}

// Reassign an open commitment's owner (parity: prototype owner chip → reassign,
// Coterie.html:5878). Swaps the owner-XOR column in place: "we owe" hands it to a
// staff member, "they owe" to one of THIS company's contacts. The item stays
// anchored to this company — only who owns it changes — so a they-owe row never
// ends up owned by a contact of some other firm. Same owner validation as
// addCommitment so a crafted ownerId can't slip past the picker.
export async function reassignCommitment(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const direction = String(formData.get("direction") ?? "").trim();
  const ownerId = String(formData.get("ownerId") ?? "").trim();

  if (!id || !companyId) throw new Error("commitment and company are required");
  if (direction !== "we_owe" && direction !== "they_owe")
    throw new Error("invalid direction");
  if (!ownerId) throw new Error("an owner is required");

  const found = await withOrg(orgId, async (tx) => {
    let ownerUserId: string | null = null;
    let ownerContactId: string | null = null;
    if (direction === "we_owe") {
      // org_memberships carry no RLS — scope explicitly by org+user.
      const member = await prisma.orgMembership.findUnique({
        where: { orgId_userId: { orgId, userId: ownerId } },
        select: { userId: true },
      });
      if (!member) throw new Error("owner is not a member of this organization");
      ownerUserId = ownerId;
    } else {
      const contact = await tx.contact.findFirst({
        where: { id: ownerId, companyId },
        select: { id: true },
      });
      if (!contact) throw new Error("contact not found on this company");
      ownerContactId = ownerId;
    }

    // Scope the write to this company (RLS scopes it to the org) — a foreign or
    // cross-company id matches nothing, count is 0, and the reassign is refused.
    const res = await tx.actionItem.updateMany({
      where: { id, companyId },
      data: { ownerUserId, ownerContactId },
    });
    return res.count > 0;
  });

  if (!found) throw new Error("commitment not found on this company");
  revalidateActionItemSurfaces();
}

// Move an open commitment to a different company (parity: prototype "Move to
// member", Coterie.html:6133). Only a "we owe" item moves: its staff owner
// isn't company-bound, so the item simply re-anchors to the target firm. A
// "they owe" item is owed by a specific contact of THIS company and can't move
// without orphaning that owner — reassign it to staff first (reassignCommitment).
// The write is scoped to {id, companyId, ownerUserId not null}, so a they-owe
// item, a foreign id, or a cross-company id matches nothing and the move is
// refused. revalidateActionItemSurfaces busts every company profile (page
// variant), so both the source and destination profiles refresh.
export async function moveCommitment(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  const targetCompanyId = String(formData.get("targetCompanyId") ?? "").trim();

  if (!id || !companyId) throw new Error("commitment and company are required");
  if (!targetCompanyId) throw new Error("a destination company is required");
  if (targetCompanyId === companyId) throw new Error("pick a different company");

  const moved = await withOrg(orgId, async (tx) => {
    // RLS scopes the lookup to the org — a foreign target id resolves null.
    const target = await tx.company.findFirst({
      where: { id: targetCompanyId },
      select: { id: true },
    });
    if (!target)
      throw new Error("destination company not found in this organization");

    const res = await tx.actionItem.updateMany({
      where: { id, companyId, ownerUserId: { not: null } },
      data: { companyId: targetCompanyId },
    });
    return res.count > 0;
  });

  if (!moved) throw new Error("commitment not found on this company");
  revalidateActionItemSurfaces();
}

// ── Meetings (manual logging on the company profile) ────────────────────────
// Ports the prototype's "Log Meeting" — a staff-recorded meeting the profile
// otherwise couldn't create (production meetings come from the org-level
// Fireflies sync). A meeting has no company column; it surfaces on a profile
// through its attendees, so a manual meeting must link at least one contact OF
// THIS COMPANY. Attendee rows are written confirmed (matchMethod "manual",
// confidence 1) — a human chose them, so there's nothing to review. Removal is
// limited to manual meetings (firefliesId null); a synced meeting would just
// reappear on the next sync. All writes run withOrg so RLS scopes them.

function revalidateMeeting(companyId: string): void {
  revalidatePath(`/dashboard/companies/${companyId}`);
  revalidatePath("/dashboard/meetings");
  revalidatePath("/dashboard");
}

// Validation and RLS refusals are returned, not thrown: the form invokes this
// directly (not via useActionState) and shows the message inline, so a bad
// submit — e.g. zero attendees, which the checkboxes can't enforce — surfaces a
// field error instead of an unhandled server-action error that crashes the page.
export type LogMeetingState =
  | { status: "saved" }
  | { status: "error"; message: string };

export async function logMeeting(formData: FormData): Promise<LogMeetingState> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  const title = String(formData.get("title") ?? "")
    .trim()
    .slice(0, 300);
  const summary = optionalText(formData, "summary");
  const heldAt = optionalDate(formData, "heldAt") ?? new Date();
  // Duration (minutes) + location are optional (item 11). A blank or non-positive
  // duration stays null rather than persisting garbage; cap at a day's worth.
  const durationRaw = Number.parseInt(
    String(formData.get("durationMinutes") ?? "").trim(),
    10,
  );
  const durationMinutes =
    Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.min(durationRaw, 1440)
      : null;
  const location = optionalText(formData, "location");
  const attendeeIds = formData
    .getAll("attendeeIds")
    .map((v) => String(v).trim())
    .filter(Boolean);

  if (!companyId) return { status: "error", message: "missing company" };
  if (!title) return { status: "error", message: "A meeting title is required." };
  if (attendeeIds.length === 0)
    return { status: "error", message: "Select at least one attendee." };

  const error = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (!company) return "company not found in this organization";

    // Every attendee must be a contact OF THIS COMPANY — otherwise the meeting
    // could link a foreign contact (a cross-profile leak). Resolve against this
    // company's contacts and refuse if any id doesn't belong.
    const contacts = await tx.contact.findMany({
      where: { id: { in: attendeeIds }, companyId },
      select: { id: true },
    });
    if (contacts.length !== attendeeIds.length)
      return "An attendee is not a contact on this company.";

    await tx.meeting.create({
      data: {
        orgId,
        title,
        heldAt,
        summary,
        durationMinutes,
        location,
        attendees: {
          // orgId is inherited from the parent meeting's composite relation —
          // Prisma fills it, so the nested create must not (and cannot) set it.
          create: contacts.map((c) => ({
            contactId: c.id,
            matchMethod: "manual",
            confidence: 1,
            confirmed: true,
          })),
        },
      },
    });
    return null;
  });

  if (error) return { status: "error", message: error };

  revalidateMeeting(companyId);
  return { status: "saved" };
}

export async function deleteMeeting(formData: FormData): Promise<void> {
  const { orgId } = await requireAdmin();

  const id = String(formData.get("id") ?? "").trim();
  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!id || !companyId) throw new Error("meeting and company are required");

  // Only manual meetings are removable here — deleteMany scoped to firefliesId
  // null (and RLS to the org) means a synced meeting id simply matches no row.
  await withOrg(orgId, (tx) =>
    tx.meeting.deleteMany({ where: { id, firefliesId: null } }),
  );
  revalidateMeeting(companyId);
}

// Pull the Fireflies transcript id out of whatever the user pasted: a bare id,
// or a share link like https://app.fireflies.ai/view/<slug>::<id>. Take the tail
// after the last "::" (the id in a titled URL), then the last path segment — a
// bare id survives both untouched.
function parseFirefliesId(raw: string): string {
  const s = raw.trim();
  const afterColons = s.includes("::") ? s.slice(s.lastIndexOf("::") + 2) : s;
  return afterColons.slice(afterColons.lastIndexOf("/") + 1).trim();
}

export type ImportFirefliesState =
  | { status: "saved"; message: string }
  | { status: "error"; message: string };

// Paste-a-Fireflies-ID import on the company profile (Members audit item 7).
// Fetches ONE transcript by id and runs it through the shared reconcile — the
// same idempotent path as the org-wide sync, so a re-import updates in place
// rather than duplicating. The meeting surfaces on this profile through its
// matched attendees (reconcile matches network-wide by email/name/domain; it
// never force-links to this company), so we report whether an attendee actually
// resolved to a contact here — otherwise the import "succeeds" but nothing shows.
// Validation and connection errors are returned (not thrown) for inline display.
export async function importFirefliesTranscript(
  formData: FormData,
): Promise<ImportFirefliesState> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  const transcriptId = parseFirefliesId(String(formData.get("transcriptId") ?? ""));

  if (!companyId) return { status: "error", message: "missing company" };
  if (!transcriptId)
    return { status: "error", message: "Paste a Fireflies transcript ID or link." };

  const credential = await getCredential(orgId, "fireflies");
  if (credential == null)
    return {
      status: "error",
      message: "Connect Fireflies on the Meetings page first.",
    };

  let transcript: FirefliesTranscript | null;
  try {
    transcript = await getTranscript(credential.accessToken, transcriptId);
  } catch {
    return {
      status: "error",
      message: "Couldn't reach Fireflies — check the ID and your connection.",
    };
  }
  if (transcript == null)
    return { status: "error", message: "No Fireflies transcript with that ID." };
  const found = transcript;

  await reconcileTranscripts(orgId, [found]);

  // Did any attendee match a contact of THIS company? If not, the meeting was
  // imported but won't appear on this profile — say so rather than imply it did.
  const showsHere = await withOrg(orgId, async (tx) => {
    const attendee = await tx.meetingAttendee.findFirst({
      where: {
        meeting: { firefliesId: found.id },
        contact: { companyId },
      },
      select: { contactId: true },
    });
    return attendee != null;
  });

  revalidateMeeting(companyId);
  return {
    status: "saved",
    message: showsHere
      ? "Meeting imported from Fireflies."
      : "Imported, but no attendee matched a contact on this company yet.",
  };
}

// "Load from Fireflies" on the company profile (Members audit item 8). Pulls the
// recent transcripts Fireflies returns and reconciles only those RELEVANT to this
// company — a transcript whose attendees include an email matching one of this
// company's contacts, or sharing the company's (non-generic) email domain. The
// filter is just the scope: the shared reconcile still does the precise, network-
// wide attendee matching, on the same idempotent path as the paste-an-id import
// and the org-wide sync, so re-loading updates in place. It reaches only the
// recent window Fireflies lists; an older one-off meeting is covered by the
// paste-an-id import above.
export async function loadFirefliesForCompany(
  formData: FormData,
): Promise<ImportFirefliesState> {
  const { orgId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const credential = await getCredential(orgId, "fireflies");
  if (credential == null)
    return {
      status: "error",
      message: "Connect Fireflies on the Meetings page first.",
    };

  // This company's matchable signals: its contacts' emails and its email domain.
  // Sequential reads — one pooled connection per withOrg tx.
  const { emails, domain } = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { emailDomain: true },
    });
    const contacts = await tx.contact.findMany({
      where: { companyId },
      select: { email: true },
    });
    return {
      emails: new Set(
        contacts.map((c) => normalizeEmail(c.email)).filter((e) => e !== ""),
      ),
      // Normalize exactly as attendee-match compares emailDomain (lower/trim, no
      // "@") so the pre-filter and the reconcile agree on what "same domain" means.
      domain: normalizeEmail(company?.emailDomain),
    };
  });

  let transcripts: FirefliesTranscript[];
  try {
    transcripts = await listTranscripts(credential.accessToken, 50);
  } catch {
    return {
      status: "error",
      message: "Couldn't reach Fireflies — check your connection and try again.",
    };
  }

  const relevant = transcripts.filter((t) =>
    (t.meeting_attendees ?? []).some((a) => {
      const email = normalizeEmail(a.email);
      if (email === "") return false;
      if (emails.has(email)) return true;
      const d = extractDomain(email);
      return d !== "" && !isGenericDomain(d) && d === domain;
    }),
  );

  if (relevant.length === 0)
    return {
      status: "saved",
      message: "No recent Fireflies meetings mention this company yet.",
    };

  await reconcileTranscripts(orgId, relevant);

  // How many of the loaded meetings actually surface here — i.e. an attendee
  // resolved to a contact of THIS company (a domain-only hit may import a meeting
  // without linking any specific contact)?
  const firefliesIds = relevant.map((t) => t.id);
  const showing = await withOrg(orgId, (tx) =>
    tx.meetingAttendee.findMany({
      where: {
        meeting: { firefliesId: { in: firefliesIds } },
        contact: { companyId },
      },
      select: { meetingId: true },
      distinct: ["meetingId"],
    }),
  );

  revalidateMeeting(companyId);
  const loaded = relevant.length;
  return {
    status: "saved",
    message:
      showing.length > 0
        ? `Loaded ${showing.length} meeting${showing.length === 1 ? "" : "s"} from Fireflies.`
        : `Loaded ${loaded} related meeting${loaded === 1 ? "" : "s"}, but none matched a contact here yet.`,
  };
}

// ── S8c: manual relationship notes (Members audit item 24) ──────────────────
// Free-text touchpoints a user records against a company, merged into the
// relationship timeline. The one editable/deletable timeline source. Each write
// re-loads the parent company (add) or the note itself (edit/delete) inside
// withOrg — a foreign id resolves null under RLS and the write is refused. Errors
// are returned (not thrown) so the inline add/edit forms surface them as a field
// message instead of crashing the profile. The timeline lives only on the
// profile, so a single-path revalidate suffices.

export type NoteState =
  | { status: "saved" }
  | { status: "error"; message: string };

export async function addNote(formData: FormData): Promise<NoteState> {
  const { orgId, userId } = await requireOrgContext();

  const companyId = String(formData.get("companyId") ?? "").trim();
  if (!companyId) return { status: "error", message: "missing company" };

  const body = String(formData.get("body") ?? "").trim();
  if (!body) return { status: "error", message: "A note can't be empty." };

  // Default to now when no date is given — a logged touchpoint happened today.
  const occurredAt = optionalDate(formData, "occurredAt") ?? new Date();

  const ok = await withOrg(orgId, async (tx) => {
    const company = await tx.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (company == null) return false;
    await tx.note.create({
      data: { orgId, companyId, actorUserId: userId, body, occurredAt },
    });
    // A logged touchpoint (call, email, chat) freshens the company's
    // last-contact clock that powers the companies list + dashboard "Needs a
    // Call" card. Forward-only — a backdated note must never roll the clock
    // backwards past a more recent touch.
    await tx.company.updateMany({
      where: {
        id: companyId,
        OR: [{ lastContactAt: null }, { lastContactAt: { lt: occurredAt } }],
      },
      data: { lastContactAt: occurredAt },
    });
    return true;
  });

  if (!ok)
    return { status: "error", message: "company not found in this organization" };
  revalidatePath(`/dashboard/companies/${companyId}`);
  return { status: "saved" };
}

export async function editNote(formData: FormData): Promise<NoteState> {
  const { orgId } = await requireOrgContext();

  const noteId = String(formData.get("noteId") ?? "").trim();
  if (!noteId) return { status: "error", message: "missing note" };

  const body = String(formData.get("body") ?? "").trim();
  if (!body) return { status: "error", message: "A note can't be empty." };

  const occurredAt = optionalDate(formData, "occurredAt");

  const companyId = await withOrg(orgId, async (tx) => {
    const note = await tx.note.findUnique({
      where: { id: noteId },
      select: { companyId: true },
    });
    if (note == null) return null;
    await tx.note.update({
      where: { id: noteId },
      // Keep the original date when the form leaves it blank.
      data: occurredAt ? { body, occurredAt } : { body },
    });
    return note.companyId;
  });

  if (companyId == null)
    return { status: "error", message: "note not found in this organization" };
  revalidatePath(`/dashboard/companies/${companyId}`);
  return { status: "saved" };
}

export async function deleteNote(formData: FormData): Promise<void> {
  const { orgId } = await requireOrgContext();

  const noteId = String(formData.get("noteId") ?? "").trim();
  if (!noteId) throw new Error("missing note");

  const companyId = await withOrg(orgId, async (tx) => {
    const note = await tx.note.findUnique({
      where: { id: noteId },
      select: { companyId: true },
    });
    if (note == null) return null;
    await tx.note.delete({ where: { id: noteId } });
    return note.companyId;
  });

  if (companyId == null)
    throw new Error("note not found in this organization");
  revalidatePath(`/dashboard/companies/${companyId}`);
}
