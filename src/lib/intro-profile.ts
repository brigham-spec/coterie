import type { IntroCompanyProfile } from "@/lib/intro-engine";

// Shared shaping for the introduction engine (slice 11.4c). Both the per-member
// scan (companies/[id]) and the proactive network scan (dashboard) load companies
// with the same relations and reduce them to the terse IntroCompanyProfile the
// model reasons over. Kept here — not in a route's actions file — so neither
// feature imports the other's server module. Pure data mapping (no DB, no secrets).

// Prisma `include` for the relations a profile needs. `as const` so the keys are
// literal (Prisma infers the exact selected shape).
export const introProfileInclude = {
  contacts: {
    orderBy: { name: "asc" },
    select: { id: true, name: true, title: true, isPrimary: true },
  },
  projectLinks: {
    orderBy: { role: "asc" },
    include: { project: { select: { name: true, stage: true } } },
  },
} as const;

// Bounds for open-ask folding (improvement #1). An ask longer than this is
// truncated; at most this many asks per company so one noisy company can't flood
// the prompt. Both pure/caller-shared so the two scans stay identical.
export const MAX_ASKS_PER_COMPANY = 5;
export const ASK_TEXT_MAX = 200;

// An open action-item row as the two scans load it: attributed to an explicit
// companyId, else to its owning contact's company.
export type ActionItemAskRow = {
  text: string;
  companyId: string | null;
  ownerContact: { companyId: string | null } | null;
};

/// PURE: group open action-item asks by the company they concern. An item is
/// attributed to its explicit companyId, else to its owning contact's company;
/// rows that resolve to neither are dropped. Each ask's text is trimmed/bounded,
/// empties dropped, capped at MAX_ASKS_PER_COMPANY. Shared by both scans so the
/// per-member and proactive pools fold asks in identically.
export function asksMapFromRows(
  rows: readonly ActionItemAskRow[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const companyId = r.companyId ?? r.ownerContact?.companyId ?? null;
    if (companyId == null) continue;
    const text = r.text.trim().slice(0, ASK_TEXT_MAX);
    if (text === "") continue;
    const list = map.get(companyId);
    if (list == null) {
      map.set(companyId, [text]);
    } else if (list.length < MAX_ASKS_PER_COMPANY) {
      list.push(text);
    }
  }
  return map;
}

// The structural subset of a company row we actually read. A findMany/findUnique
// with introProfileInclude returns a superset of this, so it maps cleanly.
export type CompanyWithProfile = {
  id: string;
  name: string;
  status: string;
  industry: string | null;
  tier: string | null;
  lookingFor: string | null;
  canOffer: string | null;
  secondaryIndustry: string | null;
  secondaryCanOffer: string | null;
  secondaryLookingFor: string | null;
  networkTags: string[];
  counties: string[];
  contacts: Array<{ name: string; title: string | null; isPrimary: boolean }>;
  projectLinks: Array<{ role: string; project: { name: string; stage: string } }>;
};

export function toIntroProfile(
  c: CompanyWithProfile,
  openAsks: string[] = [],
): IntroCompanyProfile {
  const primary = c.contacts.find((p) => p.isPrimary) ?? c.contacts[0] ?? null;
  return {
    id: c.id,
    name: c.name,
    status: c.status,
    industry: c.industry,
    tier: c.tier,
    lookingFor: c.lookingFor,
    canOffer: c.canOffer,
    secondaryIndustry: c.secondaryIndustry,
    secondaryCanOffer: c.secondaryCanOffer,
    secondaryLookingFor: c.secondaryLookingFor,
    networkTags: c.networkTags,
    counties: c.counties,
    primaryContact: primary
      ? { name: primary.name, title: primary.title }
      : null,
    projects: c.projectLinks.map((l) => ({
      name: l.project.name,
      stage: l.project.stage,
      role: l.role,
    })),
    openAsks,
  };
}
