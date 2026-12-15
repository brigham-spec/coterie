import "server-only";

import Anthropic from "@anthropic-ai/sdk";

import { extractJsonArray } from "@/lib/json-extract";
import { NETWORK_STATUSES } from "@/lib/company-statuses";

// Introduction engine (slices 11.4b/c, ported from the prototype's doIntroForMember
// and doProactiveAlertScan). Two modes over the same terse company profiles:
//   • PER-MEMBER (11.4b): given a FOCUS company + a candidate pool, score which
//     candidates the focus should be introduced to and why.
//   • PROACTIVE (11.4c): given the whole network, surface the highest-value NEW
//     pairings to make right now (symmetric — two companies, no single focus).
// Like the company brief (@/lib/anthropic), this is the single server-only seam to
// Anthropic for the feature: the prompts, model choice, and output shapes live
// here, so tenant data never leaves except through a shape we control and the API
// key never reaches the browser. Results are EPHEMERAL — regenerated on demand;
// only user dismissals are persisted (intro_dismissals), fed in as exclusions.

// A company reduced to the signals the model reasons over. Kept terse and factual
// so the model matches rather than embellishes.
export type IntroCompanyProfile = {
  id: string;
  name: string;
  status: string;
  industry: string | null;
  tier: string | null;
  lookingFor: string | null;
  canOffer: string | null;
  // Secondary profile — additional business lines / capabilities synthesized from
  // the company's affiliations + documents. Supporting signal only, weighted BELOW
  // the primary lookingFor/canOffer (see the prompt rules).
  secondaryIndustry: string | null;
  secondaryCanOffer: string | null;
  secondaryLookingFor: string | null;
  networkTags: string[];
  counties: string[];
  primaryContact: { name: string; title: string | null } | null;
  projects: Array<{ name: string; stage: string; role: string }>;
  // Open action-item asks addressed to this company (improvement #1). The most
  // concrete, current signal of what it needs right now — an ask like "Atwoods
  // needs an Architect of Record" is the strongest match evidence there is, well
  // above the static lookingFor. Empty when the company has no open commitments.
  openAsks: string[];
};

export type IntroSuggestion = {
  companyId: string;
  companyName: string;
  score: number;
  connectionType: string;
  headline: string;
  whatItAdvances: string;
  whyNow: string;
  talkingPoints: string[];
};

// A proactive pairing (slice 11.4c) is symmetric — it names TWO companies the
// network should connect right now, rather than scoring candidates for one focus.
export type ProactivePairing = {
  companyAId: string;
  companyAName: string;
  companyBId: string;
  companyBName: string;
  score: number;
  connectionType: string;
  headline: string;
  whyNow: string;
  // Time-sensitivity (S6c, item 13 — the prototype's Urgent Signals fields,
  // Coterie.html:14526). urgencyTrigger names the specific recent event that makes
  // now the moment (ideally quoted from the meeting intelligence); window is what
  // is lost if the introduction is delayed. Both "" when the pairing carries no
  // time pressure — the card then renders as an ordinary high-value pair.
  urgencyTrigger: string;
  window: string;
  talkingPoints: string[];
  // Cluster/trio note (S6c, item 15 — the prototype's clusterNote, Coterie.html:14903):
  // set when a THIRD network company would complete a powerful triad, naming that
  // company and what the trio unlocks. "" when the pairing stands on its own — the
  // Connection Clusters panel only surfaces pairings that carry a substantial one.
  clusterNote: string;
};

// Network-scan scope (S6b, item 20 — the prototype's Members Only / Full Network
// sub-mode toggle, Coterie.html:14853). "members" restricts the pool to the paying
// network (NETWORK_STATUSES); "full" opens it up to prospects too, surfacing more
// exploratory pairs.
const INTRO_SCOPE_FULL_STATUSES: readonly string[] = [
  ...NETWORK_STATUSES,
  "prospect",
];

/// PURE: the company statuses a given scope includes. Anything but "full" is the
/// conservative members-only pool (the default), so a forged value never widens
/// the scan beyond intent.
export function introScopeStatuses(scope: string): readonly string[] {
  return scope === "full" ? INTRO_SCOPE_FULL_STATUSES : NETWORK_STATUSES;
}

/// PURE: the canonical scope key. Mirrors introScopeStatuses' rule — anything but
/// "full" collapses to the conservative "members" pool — so a forged value can't
/// mint a distinct cache row.
export function canonicalIntroScope(scope: string): "members" | "full" {
  return scope === "full" ? "full" : "members";
}

/// PURE: eligible candidate ids — every company except the focus itself and any
/// company already introduced to it (dedup handled by the caller's Set).
export function eligibleCandidateIds(
  focusId: string,
  candidateIds: readonly string[],
  alreadyIntroducedIds: ReadonlySet<string>,
): string[] {
  return candidateIds.filter(
    (id) => id !== focusId && !alreadyIntroducedIds.has(id),
  );
}

/// PURE: a coarse "how much does the model have to work with" score for a
/// candidate profile. Used only to prioritize which candidates to send when the
/// pool is large (keeping the prompt bounded) — NOT the match score, which the
/// model assigns. Rewards expressed needs/offers, tags, and active projects.
export function candidateSignalScore(p: IntroCompanyProfile): number {
  let s = 0;
  if (p.lookingFor && p.lookingFor.trim() !== "") s += 2;
  if (p.canOffer && p.canOffer.trim() !== "") s += 2;
  s += Math.min(p.networkTags.length, 3);
  s += Math.min(p.projects.length, 3);
  if (p.primaryContact) s += 1;
  // An open ask is the strongest, most-concrete signal (improvement #1/#2):
  // weighted heavily so a thin-profile company with a live commitment always
  // reaches the model rather than being dropped below the pool cap.
  s += Math.min(p.openAsks.length, 3) * 2;
  return s;
}

/// PURE: rank a candidate pool by signal (desc, stable by name) and cap it, so a
/// large network still yields a bounded prompt.
export function prioritizeCandidates(
  candidates: readonly IntroCompanyProfile[],
  limit: number,
): IntroCompanyProfile[] {
  return [...candidates]
    .sort(
      (a, b) =>
        candidateSignalScore(b) - candidateSignalScore(a) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, limit);
}

// Match-aware prioritization for the per-member scan (intro-feature improvement
// #4). prioritizeCandidates ranks ONLY by how fleshed-out a profile is, so in a
// large network a candidate with a THIN profile but an EXACT answer to the
// focus's expressed need could be dropped below the MAX_CANDIDATES cap before the
// model ever saw it — hiding the strongest matches. For the per-member path we
// have a focus to match against, so we rank by relevance to that focus FIRST
// (then signal, then name): a direct need/offer overlap always survives the cap.

// Common words that carry no matching signal — dropping them (and any token
// under 4 chars) keeps the overlap count to meaningful domain terms.
const RELEVANCE_STOPWORDS = new Set([
  "looking", "offer", "offering", "offers", "need", "needs", "want", "wants",
  "help", "with", "that", "this", "from", "into", "their", "them", "they",
  "have", "has", "are", "our", "your", "will", "who", "what", "which", "and",
  "the", "for", "company", "companies", "business", "services", "service",
  "solutions", "solution", "provide", "provides", "providing",
]);

/// PURE: content tokens of a free-text field — lowercased words of 4+ chars,
/// minus common stopwords. Short / function words only add noise to the overlap.
function relevanceTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 4 && !RELEVANCE_STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function overlapCount(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
}

/// PURE: how directly a candidate answers the FOCUS's expressed needs/offers.
/// Two-way token overlap: the focus's lookingFor against what the candidate can
/// supply (canOffer / industry / secondaryCanOffer / networkTags), plus the
/// focus's canOffer against what the candidate is looking for (lookingFor /
/// secondaryLookingFor). Zero when nothing overlaps — those candidates then fall
/// back to the plain signal ordering.
export function focusRelevanceScore(
  focus: IntroCompanyProfile,
  candidate: IntroCompanyProfile,
): number {
  // An open ask IS a current need, so it joins each side's "needs" tokens — a
  // candidate that can supply what the focus just asked for (or vice-versa) is
  // exactly the match improvement #1 exists to surface.
  const focusNeeds = relevanceTokens(
    [focus.lookingFor ?? "", ...focus.openAsks].join(" "),
  );
  const focusOffers = relevanceTokens(focus.canOffer ?? "");
  const candOffers = relevanceTokens(
    [
      candidate.canOffer ?? "",
      candidate.industry ?? "",
      candidate.secondaryCanOffer ?? "",
      ...candidate.networkTags,
    ].join(" "),
  );
  const candNeeds = relevanceTokens(
    [
      candidate.lookingFor ?? "",
      candidate.secondaryLookingFor ?? "",
      ...candidate.openAsks,
    ].join(" "),
  );
  return (
    overlapCount(focusNeeds, candOffers) + overlapCount(focusOffers, candNeeds)
  );
}

/// PURE: like prioritizeCandidates, but match-aware. Ranks by relevance to the
/// focus FIRST (desc), then the plain signal score (desc), then name — so a
/// thin-profile exact match always reaches the model, while signal still breaks
/// ties among equally-relevant candidates. Relevance + signal are computed once
/// per candidate (not per comparison).
export function prioritizeForFocus(
  focus: IntroCompanyProfile,
  candidates: readonly IntroCompanyProfile[],
  limit: number,
): IntroCompanyProfile[] {
  return candidates
    .map((c) => ({
      c,
      rel: focusRelevanceScore(focus, c),
      sig: candidateSignalScore(c),
    }))
    .sort(
      (a, b) =>
        b.rel - a.rel || b.sig - a.sig || a.c.name.localeCompare(b.c.name),
    )
    .slice(0, limit)
    .map((r) => r.c);
}

function coerceSuggestion(
  item: unknown,
  validIds: ReadonlySet<string>,
): IntroSuggestion | null {
  if (typeof item !== "object" || item === null) return null;
  const o = item as Record<string, unknown>;
  const companyId = typeof o.companyId === "string" ? o.companyId : "";
  // Reject anything the model invented that isn't a real candidate id.
  if (!validIds.has(companyId)) return null;

  const scoreRaw = typeof o.score === "number" ? o.score : Number(o.score);
  if (!Number.isFinite(scoreRaw)) return null;
  // The prompt asks for candidates scoring 3 or higher, so clamp the weakest
  // real rung to 3 — never surface a 1-2 the vocabulary doesn't define.
  const score = Math.max(3, Math.min(5, Math.round(scoreRaw)));

  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const talkingPoints = Array.isArray(o.talkingPoints)
    ? o.talkingPoints
        .filter((t): t is string => typeof t === "string" && t.trim() !== "")
        .map((t) => t.trim())
        .slice(0, 3)
    : [];

  return {
    companyId,
    companyName: str(o.companyName),
    score,
    connectionType: str(o.connectionType),
    headline: str(o.headline),
    whatItAdvances: str(o.whatItAdvances),
    whyNow: str(o.whyNow),
    talkingPoints,
  };
}

/// PURE: parse + validate the model's JSON array into suggestions, dropping any
/// entry whose companyId isn't a supplied candidate (no hallucinated targets),
/// and sort by score (desc). Robust to non-JSON / non-array responses.
export function parseSuggestions(
  raw: string,
  validIds: ReadonlySet<string>,
): IntroSuggestion[] {
  const json = extractJsonArray(raw);
  if (json === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: IntroSuggestion[] = [];
  for (const item of parsed) {
    const s = coerceSuggestion(item, validIds);
    if (s) out.push(s);
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

// Directed-ask mode (intro-feature improvement #1). An operator can anchor the
// per-member scan on an explicit, free-text need — "Arena Capital is raising
// capital for their next fund; who should they meet?" — rather than only the
// static profile. The ask is bounded and folded in as the focus's PRIMARY
// lookingFor so the model scores candidates against the live need; any standing
// lookingFor is kept as context behind it. A blank ask leaves the focus
// unchanged, so the same code path still serves the ordinary member scan.
export const INTRO_ASK_MAX = 500;

/// PURE: fold an operator's typed ask into the focus profile as its primary
/// current need. Blank ask → the focus is returned unchanged.
export function applyIntroAsk(
  focus: IntroCompanyProfile,
  ask: string,
): IntroCompanyProfile {
  const a = ask.trim().slice(0, INTRO_ASK_MAX);
  if (a === "") return focus;
  const existing = (focus.lookingFor ?? "").trim();
  return {
    ...focus,
    lookingFor: existing ? `${a} (also on file: ${existing})` : a,
  };
}

const MAX_CANDIDATES = 40;

const SYSTEM_PROMPT = `You are an introduction strategist for an economic-development organization that connects the companies in its network. Given a FOCUS company and a pool of CANDIDATE companies, decide which candidates the focus should be introduced to, and why.

Score each candidate you include, 5 down to 3:
5 — the introduction removes a named barrier or fills a specific open project role.
4 — a specific needed capability, with concrete evidence in the supplied data.
3 — a complementary fit: each has something the other is looking for.
Only include candidates scoring 3 or higher, and omit weak or generic matches. But include EVERY candidate that genuinely clears that bar — do not withhold a real 3+ fit just to keep the list short. Quality is the bar, not quantity.

A company may list OPEN ASKS — concrete, current commitments or needs lifted from its action items (for example, "Atwoods needs an Architect of Record"). Treat an open ask as the STRONGEST, most concrete signal of what a company needs right now, ABOVE its static lookingFor: a candidate that directly fills one of the focus's open asks — or whose own open ask the focus can fill — is a top-priority match; score it 5 when the fit is specific.

A company may also carry SECONDARY capabilities (secondaryIndustry / secondaryCanOffer / secondaryLookingFor) drawn from its affiliations and documents. Treat these as supporting signal only — weighted BELOW the primary lookingFor / canOffer. A secondary-only overlap may add color or nudge wording, but must NEVER by itself justify a 4 or 5; the primary profile carries the match.

Ground every claim in the supplied data — do not invent needs, projects, people, capabilities, or history that is not present. Reference the focus and candidate by what the data actually says (lookingFor, canOffer, openAsks, networkTags, projects). If a RECENT MEETING INTELLIGENCE block is present, treat it as the freshest signal of what the focus needs right now — let it sharpen "whyNow" and surface newly-expressed needs the static profile has not caught up to.

Return ONLY a JSON array (no prose, no markdown code fences). Each element:
{"companyId": "<one of the candidate ids>", "companyName": "<candidate name>", "score": <5|4|3>, "connectionType": "<short label, e.g. 'Capital ↔ Project'>", "headline": "<one line>", "whatItAdvances": "<what this unlocks for the focus>", "whyNow": "<the current trigger>", "talkingPoints": ["<up to 3 short concrete openers>"]}
companyId MUST be one of the supplied candidate ids. If no candidate scores 3 or higher, return [].`;

export async function generateIntroSuggestions(
  focus: IntroCompanyProfile,
  candidates: IntroCompanyProfile[],
  meetingContext = "",
): Promise<IntroSuggestion[]> {
  const pool = prioritizeForFocus(focus, candidates, MAX_CANDIDATES);
  if (pool.length === 0) return [];

  const client = new Anthropic();
  const response = await client.messages.create({
    model: "claude-opus-4-6",
    max_tokens: 2048,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: `FOCUS:\n${JSON.stringify(focus, null, 2)}\n\nCANDIDATES:\n${JSON.stringify(pool, null, 2)}${meetingContext ? `\n\n${meetingContext}` : ""}`,
      },
    ],
  });

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();

  const validIds = new Set(pool.map((c) => c.id));
  return parseSuggestions(text, validIds);
}

// ── Proactive network scan (slice 11.4c) ─────────────────────────────────────

/// PURE: a canonical, ORIENTATION-INDEPENDENT key for a company pair. An intro
/// A→B is the same relationship as B→A, so both the already-introduced set and
/// the dismissal ledger are keyed this way to exclude a pair no matter which side
/// the model puts first.
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/// PURE: canonical pair keys for companies that already collaborate on a shared
/// project (improvement #5). Two companies working the same project plainly know
/// each other, so surfacing an "introduction" between them is noise — both scans
/// fold these into their excluded-pair set. Links with no company (off-network
/// manual rows) carry no pair. Groups links by project, then emits every distinct
/// within-project company pair.
export function collaboratingPairs(
  links: readonly { projectId: string; companyId: string | null }[],
): Set<string> {
  const byProject = new Map<string, string[]>();
  for (const l of links) {
    if (l.companyId == null) continue;
    const list = byProject.get(l.projectId);
    if (list == null) byProject.set(l.projectId, [l.companyId]);
    else list.push(l.companyId);
  }
  const pairs = new Set<string>();
  for (const companies of byProject.values()) {
    for (let i = 0; i < companies.length; i++) {
      for (let j = i + 1; j < companies.length; j++) {
        if (companies[i] !== companies[j]) {
          pairs.add(pairKey(companies[i], companies[j]));
        }
      }
    }
  }
  return pairs;
}

function coercePairing(
  item: unknown,
  validIds: ReadonlySet<string>,
  excludedPairs: ReadonlySet<string>,
): ProactivePairing | null {
  if (typeof item !== "object" || item === null) return null;
  const o = item as Record<string, unknown>;
  const aId = typeof o.companyAId === "string" ? o.companyAId : "";
  const bId = typeof o.companyBId === "string" ? o.companyBId : "";
  // Both sides must be real network companies, distinct, and not an existing or
  // dismissed pairing.
  if (!validIds.has(aId) || !validIds.has(bId)) return null;
  if (aId === bId) return null;
  if (excludedPairs.has(pairKey(aId, bId))) return null;

  const scoreRaw = typeof o.score === "number" ? o.score : Number(o.score);
  if (!Number.isFinite(scoreRaw)) return null;
  // The prompt asks for candidates scoring 3 or higher, so clamp the weakest
  // real rung to 3 — never surface a 1-2 the vocabulary doesn't define.
  const score = Math.max(3, Math.min(5, Math.round(scoreRaw)));

  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const talkingPoints = Array.isArray(o.talkingPoints)
    ? o.talkingPoints
        .filter((t): t is string => typeof t === "string" && t.trim() !== "")
        .map((t) => t.trim())
        .slice(0, 3)
    : [];

  return {
    companyAId: aId,
    companyAName: str(o.companyAName),
    companyBId: bId,
    companyBName: str(o.companyBName),
    score,
    connectionType: str(o.connectionType),
    headline: str(o.headline),
    whyNow: str(o.whyNow),
    urgencyTrigger: str(o.urgencyTrigger),
    window: str(o.window),
    talkingPoints,
    clusterNote: str(o.clusterNote),
  };
}

/// PURE: parse + validate the model's JSON array into pairings — dropping entries
/// with a hallucinated/duplicate/self id or an already-made/dismissed pair, and
/// de-duplicating on the canonical pair key (keeping the higher score). Sorted by
/// score (desc). Robust to non-JSON / non-array responses.
export function parseProactivePairings(
  raw: string,
  validIds: ReadonlySet<string>,
  excludedPairs: ReadonlySet<string>,
): ProactivePairing[] {
  const json = extractJsonArray(raw);
  if (json === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const byPair = new Map<string, ProactivePairing>();
  for (const item of parsed) {
    const p = coercePairing(item, validIds, excludedPairs);
    if (!p) continue;
    const k = pairKey(p.companyAId, p.companyBId);
    const existing = byPair.get(k);
    if (!existing || p.score > existing.score) byPair.set(k, p);
  }
  return [...byPair.values()].sort((a, b) => b.score - a.score);
}

const MAX_PROACTIVE_POOL = 100;

const PROACTIVE_SYSTEM_PROMPT = `You are an introduction strategist for an economic-development organization that connects the companies in its network. Given the whole NETWORK (a pool of companies), identify the highest-value NEW introductions to make right now — each between a pair of DIFFERENT companies in the pool.

Score each pairing you include, 5 down to 3:
5 — the introduction removes a named barrier or fills a specific open project role for one side.
4 — a specific needed capability on one side, matched by the other, with concrete evidence in the supplied data.
3 — a complementary fit: each has something the other is looking for.
Only include pairings scoring 3 or higher, and do not repeat a pair. But surface EVERY pair that genuinely clears that bar — do not withhold a real 3+ pairing just to keep the list short. Quality is the bar, not quantity.

A company may list OPEN ASKS — concrete, current commitments or needs lifted from its action items (for example, "Atwoods needs an Architect of Record"). Treat an open ask as the STRONGEST, most concrete signal of what a company needs right now, ABOVE its static lookingFor: a pair where one company directly fills the other's open ask is a top-priority introduction; score it 5 when the fit is specific.

A company may also carry SECONDARY capabilities (secondaryIndustry / secondaryCanOffer / secondaryLookingFor) drawn from its affiliations and documents. Treat these as supporting signal only — weighted BELOW the primary lookingFor / canOffer. A secondary-only overlap may add color or nudge wording, but must NEVER by itself justify a 4 or 5; the primary profile carries the match.

Ground every claim in the supplied data — do not invent needs, projects, people, capabilities, or history that is not present. Reference each company by what the data actually says (lookingFor, canOffer, openAsks, networkTags, projects). If a RECENT MEETING INTELLIGENCE block is present, treat it as the freshest signal of what companies need right now — let it drive "whyNow" and surface time-sensitive pairings the static profiles have not caught up to.

When a pairing is TIME-SENSITIVE — a recent meeting, an expressed need, a project milestone, or a newly-joined company makes now the moment — capture it: "urgencyTrigger" names the specific recent event (quote the meeting intelligence when it is the source) and "window" states what is lost if the introduction is delayed a few weeks. Leave both empty for a pairing that is valuable but under no time pressure — do not manufacture urgency.

When a THIRD company in the pool would complete a powerful triad with a pairing — unlocking something none of the three could achieve as a plain pair — name that third company and what the trio makes possible in "clusterNote". Only do this when the third link is genuinely additive and grounded in the data; otherwise leave "clusterNote" empty.

Return ONLY a JSON array (no prose, no markdown code fences). Each element:
{"companyAId": "<one of the company ids>", "companyAName": "<name>", "companyBId": "<a different company id>", "companyBName": "<name>", "score": <5|4|3>, "connectionType": "<short label, e.g. 'Capital ↔ Project'>", "headline": "<one line>", "whyNow": "<the current trigger>", "urgencyTrigger": "<the specific recent event making now the moment, or \"\">", "window": "<what is lost if delayed, or \"\">", "talkingPoints": ["<up to 3 short concrete openers>"], "clusterNote": "<if a third pool company completes a powerful triad, name them and what it unlocks; else \"\">"}
Both ids MUST be from the supplied companies and different. If no pairing scores 3 or higher, return [].`;

/// Proactive network-wide scan: bound the pool to the highest-signal companies,
/// ask the model for the best new pairings, and validate against the pool + the
/// caller's excluded-pair set (already introduced + dismissed). Ephemeral.
export async function generateProactivePairings(
  companies: IntroCompanyProfile[],
  excludedPairs: ReadonlySet<string>,
  meetingContext = "",
): Promise<ProactivePairing[]> {
  const pool = prioritizeCandidates(companies, MAX_PROACTIVE_POOL);
  if (pool.length < 2) return [];

  const client = new Anthropic();
  const response = await client.messages.create({
    model: "claude-opus-4-6",
    max_tokens: 4096,
    system: PROACTIVE_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: `NETWORK:\n${JSON.stringify(pool, null, 2)}${meetingContext ? `\n\n${meetingContext}` : ""}`,
      },
    ],
  });

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();

  const validIds = new Set(pool.map((c) => c.id));
  return parseProactivePairings(text, validIds, excludedPairs);
}
