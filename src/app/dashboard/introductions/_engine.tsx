"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import { Button, Card, CardHeader, StatusBadge, cn } from "@/components/ui";
import type { IntroSuggestion, ProactivePairing } from "@/lib/intro-engine";
import { buildIntroDraft, type IntroDraft } from "@/lib/intro-draft";
import {
  isProfileIncomplete,
  type ProfileStrength,
} from "@/lib/intro-profile-strength";
import type { RoleCandidate } from "@/lib/open-roles-engine";
import { relativeAge } from "@/lib/proactive-cache";
import { INTRO_DISMISS_REASONS } from "@/lib/intro-dismissal";

import {
  CLUSTER_NOTE_MIN,
  ClusterNote,
  fitLabel,
  UrgencyBanner,
} from "./_pairing-signals";

import {
  dismissIntro,
  suggestIntros,
  type IntroSuggestState,
} from "../companies/[id]/actions";
import { scanNetworkIntros, type ProactiveScanState } from "../actions";
import { scanOpenRole, type OpenRoleScanState } from "../projects/actions";

// Unified Introduction Engine (gap-audit follow-up). The prototype's flagship
// module (Coterie.html:14566) is one destination with three matching modes; the
// production build had the same reasoning but scattered onto the dashboard and
// company/project profiles. This client shell reassembles them over the SAME
// server actions (suggestIntros / scanOpenRole / scanNetworkIntros), so the
// Anthropic key never crosses to the browser and every result stays ephemeral —
// nothing is written until an intro is logged in the ledger below.

const pairKey = (p: ProactivePairing) => `${p.companyAId}|${p.companyBId}`;

export type EngineMember = {
  id: string;
  name: string;
  status: string;
  strength: ProfileStrength;
};
export type EngineProject = {
  id: string;
  name: string;
  stage: string;
  county: string | null;
  openRoles: { value: string; label: string }[];
};

type Mode = "member" | "catalyst" | "network";

const MODES: { key: Mode; label: string; blurb: string }[] = [
  {
    key: "member",
    label: "For a Member",
    blurb:
      "Pick a member or prospect to surface who they should meet — or describe a specific ask (e.g. raising capital for their next fund) to score the network against that need.",
  },
  {
    key: "catalyst",
    label: "Project Catalyst",
    blurb:
      "Staff an unfilled role on an active project with the best-fit companies in the network.",
  },
  {
    key: "network",
    label: "Network Scan",
    blurb:
      "Scan the whole network for the highest-value introductions to make right now.",
  },
];

const STATUS_LABEL: Record<string, string> = {
  member: "Member",
  strategic_partner: "Partner",
  prospect: "Prospect",
};

export function IntroEngine({
  members,
  projects,
  hostName,
  initialMemberId = "",
}: {
  members: EngineMember[];
  projects: EngineProject[];
  hostName: string;
  // A company id to focus in member mode on mount (Commitments item 6 cross-link).
  initialMemberId?: string;
}) {
  const [mode, setMode] = useState<Mode>("member");
  const active = MODES.find((m) => m.key === mode) ?? MODES[0];

  return (
    <Card>
      <CardHeader title="Introduction engine" />
      <div className="p-4">
        <div className="mb-3 grid grid-cols-3 gap-2">
          {MODES.map((m) => {
            const on = m.key === mode;
            return (
              <button
                key={m.key}
                type="button"
                onClick={() => setMode(m.key)}
                className={cn(
                  "rounded-md border px-3 py-2 text-[11.5px] font-medium transition-colors",
                  on
                    ? "border-gold-line bg-gold-bg text-gold-ink"
                    : "border-line bg-surface-2 text-ink-2 hover:border-gold-line hover:text-gold",
                )}
              >
                {m.label}
              </button>
            );
          })}
        </div>
        <p className="mb-4 text-[11px] text-ink-3">{active.blurb}</p>

        {mode === "member" ? (
          <MemberMode
            members={members}
            hostName={hostName}
            initialFocusId={initialMemberId}
          />
        ) : mode === "catalyst" ? (
          <CatalystMode projects={projects} />
        ) : (
          <NetworkMode hostName={hostName} />
        )}
      </div>
    </Card>
  );
}

// ── Urgent Signals panel (item 13) ────────────────────────────────────────────
// The prototype's standing "Situation Room" above the engine (Coterie.html:14581):
// a briefing that auto-loads the last members-scope network scan from the org cache
// and only re-fires the AI scan once the snapshot has gone stale (4h). It renders
// the same PairingCard grid as the on-demand Network Scan mode, but as an always-on
// panel rather than a mode the user has to pick.
export type ProactiveCacheSnapshot = {
  pairings: ProactivePairing[];
  generatedAt: string; // ISO — when the cached scan was produced
  meetingIntelligenceActive: boolean;
};

export function UrgentSignalsPanel({
  initial,
  fresh,
  hostName,
}: {
  initial: ProactiveCacheSnapshot | null;
  // Whether `initial` is within the freshness TTL. When false the panel shows any
  // stale cache immediately and auto-fires one rescan on mount.
  fresh: boolean;
  hostName: string;
}) {
  // Last-known-good briefing (seeded from the cache). A rescan only supersedes it on
  // success — a transient AI failure must never wipe a useful cached view (that would
  // defeat the whole point of caching), so errors surface alongside it, not over it.
  const [snapshot, setSnapshot] = useState<{
    pairings: ProactivePairing[];
    meetingIntelligenceActive: boolean;
  } | null>(
    initial
      ? {
          pairings: initial.pairings,
          meetingIntelligenceActive: initial.meetingIntelligenceActive,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [analyzedAt, setAnalyzedAt] = useState<number | null>(
    initial ? Date.parse(initial.generatedAt) : null,
  );
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [pending, startTransition] = useTransition();
  const autoFired = useRef(false);
  // Wall clock captured on mount (never during render — that would be impure and
  // could disagree with the server-rendered HTML on hydration). Drives the relative
  // "analyzed Xm ago" label; only its coarse minutes/hours resolution is shown.
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => setNowMs(Date.now()));
    return () => cancelAnimationFrame(id);
  }, []);

  const run = useCallback(() => {
    startTransition(async () => {
      const fd = new FormData();
      fd.set("scope", "members");
      const next = await scanNetworkIntros({ status: "idle" }, fd);
      if (next.status === "ok") {
        setSnapshot({
          pairings: next.pairings,
          meetingIntelligenceActive: next.meetingIntelligenceActive,
        });
        setError(null);
        setAnalyzedAt(Date.now());
        setNowMs(Date.now());
        // The rescan re-queries the DB (already excluding server-side
        // dismissals), so the optimistic hide set starts clean.
        setDismissed(new Set());
      } else if (next.status === "error") {
        setError(next.message);
      }
    });
  }, []);

  // Auto-scan once on mount when the cache is stale or absent (item 13). Ref-guarded
  // so React's dev-mode double-invoke of effects can't double-fire the AI call.
  useEffect(() => {
    if (fresh || autoFired.current) return;
    autoFired.current = true;
    run();
  }, [fresh, run]);

  const pairings = (snapshot?.pairings ?? []).filter(
    (p) => !dismissed.has(pairKey(p)),
  );
  const timeSensitive = pairings.filter(
    (p) => p.urgencyTrigger !== "" || p.window !== "",
  ).length;

  return (
    <Card>
      <CardHeader
        title="Urgent signals"
        action={
          <Button
            type="button"
            disabled={pending}
            onClick={run}
          >
            {pending ? "Analyzing…" : "Refresh"}
          </Button>
        }
      />
      <div className="p-4">
        <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
          <span>Time-sensitive opportunities from recent network activity.</span>
          {snapshot ? (
            <span className="text-ink-2">
              {pairings.length} opportunit{pairings.length === 1 ? "y" : "ies"}
              {timeSensitive > 0 ? ` · ${timeSensitive} time-sensitive` : ""}
              {nowMs !== null && analyzedAt !== null
                ? ` · analyzed ${relativeAge(analyzedAt, nowMs)}`
                : ""}
            </span>
          ) : null}
          {snapshot?.meetingIntelligenceActive ? <MeetingIntelBadge /> : null}
        </div>

        {/* Errors show alongside — never replacing — the last good briefing. */}
        {error !== null ? (
          <p className="mb-2 text-[11px] text-red-ink">{error}</p>
        ) : null}

        {pairings.length > 0 ? (
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {pairings.map((p) => (
              <PairingCard
                key={pairKey(p)}
                p={p}
                hostName={hostName}
                onDismiss={(key) =>
                  setDismissed((prev) => new Set(prev).add(key))
                }
              />
            ))}
          </ul>
        ) : pending ? (
          <div className="flex items-center gap-2.5">
            <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-line-2 border-t-gold" />
            <span className="text-[11px] text-ink-2">
              Analyzing recent activity… this can take up to a minute.
            </span>
          </div>
        ) : snapshot ? (
          <p className="text-[11px] text-ink-3 italic">
            No urgent signals right now.
          </p>
        ) : error !== null ? null : (
          <p className="text-[11px] text-ink-3">
            Refresh to scan the network for time-sensitive introductions.
          </p>
        )}
      </div>
    </Card>
  );
}

// ── For a Member ──────────────────────────────────────────────────────────────
function MemberMode({
  members,
  hostName,
  initialFocusId = "",
}: {
  members: EngineMember[];
  hostName: string;
  initialFocusId?: string;
}) {
  const [query, setQuery] = useState("");
  // Seed the focus from the URL cross-link (Commitments item 6) when it names a
  // member actually in the pool, so the panel opens already pointed at them.
  const [focusId, setFocusId] = useState<string | null>(() =>
    members.some((m) => m.id === initialFocusId) ? initialFocusId : null,
  );
  // Directed-ask mode (improvement #1): an optional free-text need the operator
  // can score the network against ("raising capital for their next fund"). Blank
  // runs the ordinary scan. Cleared when a different focus is picked.
  const [ask, setAsk] = useState("");
  const [result, setResult] = useState<IntroSuggestState>({ status: "idle" });
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [pending, startTransition] = useTransition();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return members;
    return members.filter((m) => m.name.toLowerCase().includes(q));
  }, [members, query]);

  // Status lookup so a suggested candidate that is still a prospect can be badged
  // (item 19). Prospects are always in this pool, so an id absent from the map is
  // simply not a prospect.
  const statusById = useMemo(
    () => new Map(members.map((m) => [m.id, m.status])),
    [members],
  );

  const focus = members.find((m) => m.id === focusId) ?? null;

  function run(id: string, askText = "") {
    setFocusId(id);
    setResult({ status: "idle" });
    setDismissed(new Set());
    startTransition(async () => {
      const fd = new FormData();
      fd.set("companyId", id);
      if (askText.trim() !== "") fd.set("ask", askText.trim());
      setResult(await suggestIntros({ status: "idle" }, fd));
    });
  }

  // Auto-scan the URL-seeded focus once on mount (Commitments item 6 cross-link).
  // The focus itself is already seeded above; here we only fire the async scan
  // (state lands inside the transition, never synchronously in the effect body).
  // Ref-guarded so React's dev double-invoke can't double-fire the AI call.
  const autoScanned = useRef(false);
  useEffect(() => {
    if (autoScanned.current || focusId === null) return;
    autoScanned.current = true;
    startTransition(async () => {
      const fd = new FormData();
      fd.set("companyId", focusId);
      setResult(await suggestIntros({ status: "idle" }, fd));
    });
    // Mount-only: fire for the initially-seeded focus, not on later user clicks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function dismiss(candidateId: string) {
    if (focusId == null) return;
    setDismissed((prev) => new Set(prev).add(candidateId));
    const focus = focusId;
    startTransition(async () => {
      await dismissIntro(focus, candidateId);
    });
  }

  if (members.length === 0) {
    return (
      <p className="text-[11px] text-ink-3 italic">
        Add members or prospects to find their best connections.
      </p>
    );
  }

  const visible =
    result.status === "ok"
      ? result.suggestions.filter((s) => !dismissed.has(s.companyId))
      : [];

  return (
    <div>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Filter members and prospects…"
        className="mb-2 w-full rounded-sm border border-line-2 bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-gold-line"
      />
      <div className="max-h-48 overflow-y-auto rounded-sm border border-line">
        {filtered.length === 0 ? (
          <p className="px-3 py-4 text-[11px] text-ink-3">No matches.</p>
        ) : (
          filtered.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => {
                setAsk("");
                run(m.id);
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 border-b border-line px-3 py-1.5 text-left text-[11.5px] transition-colors last:border-b-0 hover:bg-surface-2",
                m.id === focusId ? "bg-gold-bg/40 text-gold-ink" : "text-ink-2",
              )}
            >
              <span className="truncate">{m.name}</span>
              <span className="shrink-0 text-[9px] tracking-[0.06em] text-ink-3 uppercase">
                {STATUS_LABEL[m.status] ?? m.status}
              </span>
            </button>
          ))
        )}
      </div>

      {focus ? (
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-[10px] font-medium tracking-[0.07em] text-ink-3 uppercase">
              Connections for {focus.name}
            </div>
            {result.status === "ok" && result.meetingIntelligenceActive ? (
              <MeetingIntelBadge />
            ) : null}
          </div>
          {isProfileIncomplete(focus.strength) ? (
            <ProfileStrengthBar strength={focus.strength} />
          ) : null}
          <div className="mb-3 flex flex-col gap-1.5">
            <label className="text-[10px] font-medium tracking-[0.07em] text-ink-3 uppercase">
              Ask for a specific intro (optional)
            </label>
            <textarea
              value={ask}
              onChange={(e) => setAsk(e.target.value)}
              maxLength={500}
              rows={2}
              placeholder={`e.g. ${focus.name} is raising capital for their next fund — who should they meet?`}
              className="w-full rounded-sm border border-line-2 bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-gold-line"
            />
            <div className="flex justify-end">
              <Button
                type="button"
                variant="gold"
                disabled={pending}
                onClick={() => run(focus.id, ask)}
              >
                {ask.trim() === "" ? "Find connections" : "Find matches for this ask"}
              </Button>
            </div>
          </div>
          {pending && result.status === "idle" ? (
            <p className="text-[11px] text-ink-3 italic">Reading the network…</p>
          ) : result.status === "error" ? (
            <p className="text-[11px] text-red-ink">{result.message}</p>
          ) : result.status === "ok" ? (
            visible.length === 0 ? (
              <p className="text-[11px] text-ink-3 italic">
                No strong introductions surfaced from the current network.
              </p>
            ) : (
              <>
                <ScoreLegend />
                <ul className="flex flex-col gap-2.5">
                  {visible.map((s) => (
                    <SuggestionCard
                      key={s.companyId}
                      s={s}
                      focusName={focus.name}
                      hostName={hostName}
                      isProspect={statusById.get(s.companyId) === "prospect"}
                      onDismiss={dismiss}
                    />
                  ))}
                </ul>
              </>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SuggestionCard({
  s,
  focusName,
  hostName,
  isProspect,
  onDismiss,
}: {
  s: IntroSuggestion;
  focusName: string;
  hostName: string;
  isProspect: boolean;
  onDismiss: (candidateId: string) => void;
}) {
  return (
    <li className="rounded-md border border-line bg-surface px-3.5 py-3 shadow-card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {isProspect ? (
            <div className="mb-1">
              <StatusBadge status="prospect" />
            </div>
          ) : null}
          <Link
            href={`/dashboard/companies/${s.companyId}`}
            className="font-medium text-ink hover:underline"
          >
            {s.companyName}
          </Link>
          <div className="mt-0.5 text-[10px] tracking-[0.06em] text-ink-3 uppercase">
            {s.connectionType}
          </div>
        </div>
        <ScorePill score={s.score} />
      </div>
      <p className="mt-2 text-[11.5px] font-medium text-ink-2">{s.headline}</p>
      <p className="mt-1 text-[11.5px] text-ink-2">{s.whatItAdvances}</p>
      <p className="mt-1 text-[11px] text-ink-3 italic">{s.whyNow}</p>
      {s.talkingPoints.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-1">
          {s.talkingPoints.map((t, i) => (
            <li key={i} className="text-[11px] text-ink-2">
              · {t}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
        <CopyDraftButton
          draft={buildIntroDraft({
            host: hostName,
            introduce: focusName,
            recipient: s.companyName,
            headline: s.headline,
            talkingPoints: s.talkingPoints,
            whyNow: s.whyNow,
          })}
        />
        <Button type="button" onClick={() => onDismiss(s.companyId)}>
          Dismiss
        </Button>
      </div>
    </li>
  );
}

// ── Project Catalyst (open roles) ─────────────────────────────────────────────

function CatalystMode({ projects }: { projects: EngineProject[] }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<{ projectId: string; role: string } | null>(
    null,
  );
  const [result, setResult] = useState<OpenRoleScanState>({ status: "idle" });
  const [pending, startTransition] = useTransition();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.county ?? "").toLowerCase().includes(q),
    );
  }, [projects, query]);

  function run(projectId: string, role: string) {
    setActive({ projectId, role });
    setResult({ status: "idle" });
    startTransition(async () => {
      const fd = new FormData();
      fd.set("projectId", projectId);
      fd.set("role", role);
      setResult(await scanOpenRole({ status: "idle" }, fd));
    });
  }

  if (projects.length === 0) {
    return (
      <p className="text-[11px] text-ink-3 italic">
        No active projects with open team roles. Add a project and leave a
        discipline unstaffed to see candidate matches here.
      </p>
    );
  }

  return (
    <div>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Filter projects…"
        className="mb-2 w-full rounded-sm border border-line-2 bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-gold-line"
      />
      <div className="flex flex-col gap-2.5">
        {filtered.length === 0 ? (
          <p className="px-1 py-2 text-[11px] text-ink-3">No matches.</p>
        ) : (
          filtered.map((p) => (
            <div
              key={p.id}
              className="rounded-md border border-line bg-surface-2 px-3.5 py-3"
            >
              <div className="flex items-center justify-between gap-2">
                <Link
                  href={`/dashboard/projects/${p.id}`}
                  className="text-[12.5px] font-semibold text-ink hover:underline"
                >
                  {p.name}
                </Link>
                <span className="shrink-0 text-[10px] text-ink-3">
                  {labelize(p.stage)}
                  {p.county ? ` · ${p.county}` : ""}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {p.openRoles.map((r) => {
                  const on =
                    active?.projectId === p.id && active.role === r.value;
                  return (
                    <button
                      key={r.value}
                      type="button"
                      onClick={() => run(p.id, r.value)}
                      disabled={pending}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-[10.5px] transition-colors disabled:opacity-50",
                        on
                          ? "border-gold-line bg-gold-bg text-gold-ink"
                          : "border-line bg-surface text-ink-2 hover:border-gold-line hover:text-gold",
                      )}
                    >
                      {r.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {active ? (
        <div className="mt-4">
          {pending && result.status === "idle" ? (
            <p className="text-[11px] text-ink-3 italic">Scanning the network…</p>
          ) : result.status === "error" ? (
            <p className="text-[11px] text-red-ink">{result.message}</p>
          ) : result.status === "ok" ? (
            <>
              <div className="mb-2 text-[10px] font-medium tracking-[0.07em] text-ink-3 uppercase">
                Best fits — {result.roleLabel}
              </div>
              {result.candidates.length === 0 ? (
                <p className="text-[11px] text-ink-3 italic">
                  No suitable candidates surfaced for this role right now.
                </p>
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {result.candidates.map((c) => (
                    <CandidateCard key={c.companyId} c={c} />
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CandidateCard({ c }: { c: RoleCandidate }) {
  return (
    <li className="rounded-md border border-line bg-surface px-3.5 py-3">
      <div className="flex items-start justify-between gap-3">
        <Link
          href={`/dashboard/companies/${c.companyId}`}
          className="min-w-0 text-[11.5px] font-semibold text-ink hover:underline"
        >
          {c.companyName}
        </Link>
        <span className="shrink-0 rounded-full border border-gold-line bg-gold-bg px-2 py-0.5 text-[10px] font-medium text-gold">
          {fitLabel(c.score)}
        </span>
      </div>
      {c.whyFit ? <p className="mt-1.5 text-[11px] text-ink-2">{c.whyFit}</p> : null}
      {c.concern ? (
        <p className="mt-1 text-[10.5px] text-ink-3 italic">Concern: {c.concern}</p>
      ) : null}
    </li>
  );
}

// ── Network Scan ──────────────────────────────────────────────────────────────
type NetworkScope = "members" | "full";

const SCOPES: { key: NetworkScope; label: string }[] = [
  { key: "members", label: "Members only" },
  { key: "full", label: "Full network" },
];

function NetworkMode({ hostName }: { hostName: string }) {
  const [scope, setScope] = useState<NetworkScope>("members");
  const [result, setResult] = useState<ProactiveScanState>({ status: "idle" });
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [pending, startTransition] = useTransition();

  function run() {
    startTransition(async () => {
      const fd = new FormData();
      fd.set("scope", scope);
      // A fresh scan re-queries the DB (already excluding server-side
      // dismissals), so the optimistic hide set starts clean.
      setDismissed(new Set());
      setResult(await scanNetworkIntros({ status: "idle" }, fd));
    });
  }

  const visiblePairings =
    result.status === "ok"
      ? result.pairings.filter((p) => !dismissed.has(pairKey(p)))
      : [];

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex gap-1 rounded-md border border-line bg-surface-2 p-0.5">
          {SCOPES.map((sc) => {
            const on = sc.key === scope;
            return (
              <button
                key={sc.key}
                type="button"
                onClick={() => {
                  setScope(sc.key);
                  setResult({ status: "idle" });
                  setDismissed(new Set());
                }}
                className={cn(
                  "rounded-sm px-2.5 py-1 text-[10.5px] font-medium transition-colors",
                  on
                    ? "bg-surface text-ink shadow-card"
                    : "text-ink-3 hover:text-ink-2",
                )}
              >
                {sc.label}
              </button>
            );
          })}
        </div>
        <Button type="button" variant="gold" disabled={pending} onClick={run}>
          {pending
            ? "Scanning…"
            : result.status === "ok"
              ? "Rescan network"
              : "Scan network"}
        </Button>
      </div>
      {result.status === "ok" && result.meetingIntelligenceActive ? (
        <div className="mb-3">
          <MeetingIntelBadge />
        </div>
      ) : null}
      {pending ? (
        <div className="flex items-center gap-2.5">
          <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-line-2 border-t-gold" />
          <span className="text-[11px] text-ink-2">
            Reading the network… this can take up to a minute.
          </span>
        </div>
      ) : result.status === "error" ? (
        <p className="text-[11px] text-red-ink">{result.message}</p>
      ) : result.status === "ok" ? (
        visiblePairings.length === 0 ? (
          <p className="text-[11px] text-ink-3 italic">
            No new introductions surfaced right now.
          </p>
        ) : (
          <>
            <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {visiblePairings.map((p) => (
                <PairingCard
                  key={pairKey(p)}
                  p={p}
                  hostName={hostName}
                  onDismiss={(key) =>
                    setDismissed((prev) => new Set(prev).add(key))
                  }
                />
              ))}
            </ul>
            <ConnectionClusters pairings={visiblePairings} hostName={hostName} />
          </>
        )
      ) : (
        <p className="text-[11px] text-ink-3">
          Scan the network for the highest-value pairs to connect right now.
        </p>
      )}
    </div>
  );
}

function PairingCard({
  p,
  hostName,
  onDismiss,
}: {
  p: ProactivePairing;
  hostName: string;
  onDismiss: (key: string) => void;
}) {
  const [isDismissing, startDismiss] = useTransition();
  const timeSensitive = p.urgencyTrigger !== "" || p.window !== "";
  const logHref = `/dashboard/introductions?logCompanyA=${p.companyAId}&logCompanyB=${p.companyBId}&logText=${encodeURIComponent(p.headline)}#log-intro`;

  function dispose(reason: string) {
    // Optimistically hide, then persist. A failed write just reappears on the
    // next rescan (which re-queries the DB and already excludes it).
    onDismiss(pairKey(p));
    startDismiss(async () => {
      await dismissIntro(p.companyAId, p.companyBId, reason);
    });
  }

  return (
    <li
      className={cn(
        "rounded-md border border-line bg-surface-2 px-3.5 py-3",
        timeSensitive && "border-l-2 border-l-gold",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 text-[11.5px] font-semibold text-ink">
          <Link
            href={`/dashboard/companies/${p.companyAId}`}
            className="hover:underline"
          >
            {p.companyAName}
          </Link>{" "}
          <span className="text-ink-3">&#8596;</span>{" "}
          <Link
            href={`/dashboard/companies/${p.companyBId}`}
            className="hover:underline"
          >
            {p.companyBName}
          </Link>
        </div>
        <ScorePill score={p.score} />
      </div>
      {p.connectionType ? (
        <div className="mt-0.5 text-[9.5px] tracking-[0.06em] text-ink-3 uppercase">
          {p.connectionType}
        </div>
      ) : null}
      {timeSensitive ? <UrgencyBanner trigger={p.urgencyTrigger} window={p.window} /> : null}
      <p className="mt-1.5 text-[11px] font-medium text-ink-2">{p.headline}</p>
      {p.whyNow ? (
        <p className="mt-1 text-[10.5px] text-ink-3 italic">{p.whyNow}</p>
      ) : null}
      {p.talkingPoints.length > 0 ? (
        <ul className="mt-1.5 flex flex-col gap-0.5">
          {p.talkingPoints.map((t, i) => (
            <li key={i} className="text-[10.5px] text-ink-2">
              · {t}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-2.5">
        <Link
          href={logHref}
          className="text-[10px] font-medium tracking-[0.06em] text-gold uppercase hover:underline"
        >
          Log intro
        </Link>
        <span className="text-[9.5px] text-ink-3">Dismiss as</span>
        {INTRO_DISMISS_REASONS.map((r) => (
          <button
            key={r.value}
            type="button"
            onClick={() => dispose(r.value)}
            disabled={isDismissing}
            className="text-[10px] text-ink-3 hover:text-ink-2 hover:underline disabled:opacity-50"
          >
            {r.label}
          </button>
        ))}
        <div className="ml-auto">
          <CopyDraftButton
            draft={buildIntroDraft({
              host: hostName,
              introduce: p.companyAName,
              recipient: p.companyBName,
              headline: p.headline,
              talkingPoints: p.talkingPoints,
              whyNow: p.whyNow,
            })}
          />
        </div>
      </div>
    </li>
  );
}

// ── Connection Clusters (trios) ───────────────────────────────────────────────
// Secondary panel over the same scan (S6c, item 15 — the prototype's Connection
// Clusters, Coterie.html:14903). Some pairings carry a clusterNote: a THIRD
// network company would complete a powerful triad. We surface those here so the
// operator can see not just the pair but the group opportunity behind it. Derived
// entirely from the scan already in hand — nothing extra is fetched or stored.
function ConnectionClusters({
  pairings,
  hostName,
}: {
  pairings: ProactivePairing[];
  hostName: string;
}) {
  const clusters = pairings.filter(
    (p) => p.clusterNote.trim().length > CLUSTER_NOTE_MIN,
  );
  if (clusters.length === 0) return null;

  return (
    <div className="mt-6 border-t-2 border-teal-line pt-4">
      <div className="mb-1 text-[11px] font-semibold tracking-[0.05em] text-teal-ink uppercase">
        Connection clusters
      </div>
      <p className="mb-3 text-[10.5px] text-ink-3">
        Groups where a third connection would unlock something none of them could
        reach alone.
      </p>
      <ul className="flex flex-col gap-3">
        {clusters.map((p) => (
          <ClusterCard
            key={`${p.companyAId}|${p.companyBId}`}
            p={p}
            hostName={hostName}
          />
        ))}
      </ul>
    </div>
  );
}

function ClusterCard({
  p,
  hostName,
}: {
  p: ProactivePairing;
  hostName: string;
}) {
  return (
    <li className="overflow-hidden rounded-md border border-line border-l-2 border-l-teal bg-surface">
      <div className="border-b border-line bg-surface-2 px-3.5 py-2 text-[11.5px] font-semibold text-ink">
        <Link
          href={`/dashboard/companies/${p.companyAId}`}
          className="hover:underline"
        >
          {p.companyAName}
        </Link>{" "}
        <span className="text-ink-3">&#215;</span>{" "}
        <Link
          href={`/dashboard/companies/${p.companyBId}`}
          className="hover:underline"
        >
          {p.companyBName}
        </Link>
      </div>
      {p.headline ? (
        <p className="border-b border-line px-3.5 py-2 text-[11px] text-ink-2">
          {p.headline}
        </p>
      ) : null}
      <ClusterNote note={p.clusterNote} />
      <div className="flex justify-end px-3.5 py-2">
        <CopyDraftButton
          draft={buildIntroDraft({
            host: hostName,
            introduce: p.companyAName,
            recipient: p.companyBName,
            headline: p.headline,
            talkingPoints: p.talkingPoints,
            whyNow: p.whyNow,
          })}
        />
      </div>
    </li>
  );
}

// ── Shared ────────────────────────────────────────────────────────────────────
// Copies a ready-to-send warm-intro email (subject + body) to the clipboard. The
// draft is assembled locally from the engine's own reasoning (@/lib/intro-draft),
// so nothing round-trips to the server. Briefly confirms in place after a copy.
function CopyDraftButton({ draft }: { draft: IntroDraft }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        `Subject: ${draft.subject}\n\n${draft.body}`,
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (insecure context / denied) — no-op.
    }
  }

  return (
    <Button type="button" onClick={copy}>
      {copied ? "Copied" : "Copy email draft"}
    </Button>
  );
}

// Signals that recent meeting summaries grounded the suggestions (item 14 — the
// prototype's "Meeting intelligence active" chip, Coterie.html:14622). Shown only
// when the action actually folded meeting context into the prompt.
function MeetingIntelBadge() {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-teal-line bg-teal-bg px-2 py-0.5 text-[9.5px] font-semibold tracking-[0.04em] whitespace-nowrap text-teal-ink uppercase">
      <span className="h-1.5 w-1.5 rounded-full bg-teal" aria-hidden />
      Meeting intelligence active
    </span>
  );
}

function ScorePill({ score }: { score: number }) {
  return (
    <span className="shrink-0 rounded-full border border-gold-line bg-gold-bg px-2 py-0.5 text-[11px] font-medium text-gold">
      {score}/5
    </span>
  );
}

// Nudge shown under a freshly-picked focus when its profile is still thin (item
// 19). A richer profile yields sharper suggestions, so we name the score, the
// classification, and the specific signals still missing.
function ProfileStrengthBar({ strength }: { strength: ProfileStrength }) {
  const faint = strength.label === "Sparse";
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <span
        className={cn(
          "rounded-full border px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap",
          faint
            ? "border-red-line bg-red-bg text-red-ink"
            : "border-gold-line bg-gold-bg text-gold-ink",
        )}
      >
        Profile {strength.label} ({strength.score}%)
      </span>
      {strength.missing.length > 0 ? (
        <span className="text-[10px] text-ink-3">
          Add {strength.missing.join(", ")} for sharper matches.
        </span>
      ) : null}
    </div>
  );
}

// Legend for the 1–5 relevance score the model assigns each suggestion (item 19).
// Production clamps scores to the 3–5 band, so only those rungs are explained.
const SCORE_KEY: { score: number; meaning: string }[] = [
  { score: 5, meaning: "Active project · exact role fit" },
  { score: 4, meaning: "Explicit need meets explicit offer" },
  { score: 3, meaning: "Strong cross-functional match" },
];

function ScoreLegend() {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-md bg-surface-2 px-3 py-2">
      <span className="mr-1 text-[9px] font-semibold tracking-[0.08em] text-ink-3 uppercase">
        Score key
      </span>
      {SCORE_KEY.map((k) => (
        <span
          key={k.score}
          className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] whitespace-nowrap text-ink-2"
        >
          <strong className="text-ink">{k.score}</strong> — {k.meaning}
        </span>
      ))}
    </div>
  );
}

function labelize(value: string): string {
  return value
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
