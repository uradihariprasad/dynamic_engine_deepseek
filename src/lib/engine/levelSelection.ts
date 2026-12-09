import type { LevelOutput, LevelSelectionSlot, ZoneKind } from "./types";
import { INDICATOR_CONFIG } from "@/lib/upstox/config";

export type ScoredCandidate = {
  output: LevelOutput;
  reference: number;
  kind: ZoneKind;
  score: number | null;
  coverage: number;
};

const LABELS: Record<LevelSelectionSlot, string> = {
  IS: "Immediate Support",
  PS: "Primary Support",
  IR: "Immediate Resistance",
  PR: "Primary Resistance",
};

export type SelectionResult = {
  levels: LevelOutput[];
  noQualifiedLevel: string | null;
};

/**
 * Four slots are maximum targets, never mandatory. If the structure does not provide a
 * qualified level below/above CMP, the slot is reported as unavailable with a reason.
 */
export function selectLevels(
  candidates: ScoredCandidate[],
  cmp: number,
  atr5: number | null,
): SelectionResult {
  const tolerance = Math.max(INDICATOR_CONFIG.clusterPct * cmp, INDICATOR_CONFIG.clusterAtr * (atr5 ?? 0));
  const usable = candidates.filter(
    (c) => c.output.available && c.output.price !== null && c.score !== null && c.output.lifecycle !== "Broken" && c.output.lifecycle !== "Expired",
  );

  const supports = usable
    .filter((c) => c.reference <= cmp && c.kind === "support")
    .sort((a, b) => cmp - a.reference - (cmp - b.reference));
  const resistances = usable
    .filter((c) => c.reference >= cmp && c.kind === "resistance")
    .sort((a, b) => a.reference - cmp - (b.reference - cmp));

  const slots: { slot: LevelSelectionSlot; list: ScoredCandidate[] }[] = [
    { slot: "IS", list: supports },
    { slot: "PS", list: supports },
    { slot: "IR", list: resistances },
    { slot: "PR", list: resistances },
  ];

  const levels: LevelOutput[] = [];
  const empties: string[] = [];

  for (const { slot, list } of slots) {
    if (!list.length) {
      levels.push(emptyLevel(slot, slot === "IS" || slot === "PS" ? "support" : "resistance", "No qualified structural level exists in this direction."));
      continue;
    }
    if (slot === "IS" || slot === "IR") {
      levels.push(asSlotRole(list[0].output, slot) ?? emptyLevel(slot, slot === "IS" ? "support" : "resistance", "The nearest structure in this direction is currently evaluated with the opposite role; it is withheld until a confirmed role reversal rather than relabelled."));
      continue;
    }
    const immediate = list[0];
    const next = list.find((candidate) => Math.abs(candidate.reference - immediate.reference) > tolerance);
    if (!next) {
      levels.push(
        emptyLevel(
          slot,
          slot === "PS" ? "support" : "resistance",
          `Only one distinct qualified ${slot === "PS" ? "support" : "resistance"} structure exists; the second slot is intentionally left empty rather than duplicating or fabricating a level.`,
        ),
      );
      empties.push(slot);
      continue;
    }
    const placed = asSlotRole(next.output, slot);
    levels.push(placed ?? emptyLevel(slot, slot === "PS" ? "support" : "resistance", "The next distinct structure is evaluated with the opposite role and is withheld rather than relabelled."));
  }

  const noQualifiedLevel = usable.length === 0
    ? "No qualified support or resistance level exists for the current structure. Candidates failed qualification (see diagnostics); no options-only strike or arbitrary price has been promoted."
    : null;

  return { levels, noQualifiedLevel };
}

/**
 * V3.1 §6: a level's displayed slot must never be produced by relabelling. Role changes are
 * established upstream by detectRoleReversal() and the pipeline re-scores the zone as its new
 * role (options evidence, premium reaction and reaction state recomputed).
 *
 * Here we only place a level into a slot and flag a role conflict: if the evaluated side no
 * longer matches the slot the price structure puts it in, the score is marked provisional and
 * the conflict is disclosed instead of silently flipping the role or reusing the old score.
 */
/*
 * A slot's side is authoritative for colour and labelling. A candidate whose current role
 * does not match the slot is NOT displayed: placing a resistance into a support slot was the
 * cause of resistance being drawn with support (green) styling. The slot is left to the next
 * qualified candidate instead, and the conflict is reported.
 */
function asSlotRole(level: LevelOutput, slot: LevelSelectionSlot): LevelOutput | null {
  const role: ZoneKind = slot === "IS" || slot === "PS" ? "support" : "resistance";
  if (level.side !== role) return null;
  return { ...level, slot, label: LABELS[slot], available: true, unavailableReason: null };
}

export function emptyLevel(slot: LevelSelectionSlot, side: ZoneKind, reason: string): LevelOutput {
  return {
    slot,
    label: LABELS[slot],
    available: false,
    unavailableReason: reason,
    side,
    id: null,
    price: null,
    zoneHigh: null,
    zoneLow: null,
    timeframe: null,
    score: null,
    provisional: false,
    pillars: [],
    coveragePct: null,
    strengthTrend: "Insufficient Evidence",
    trendDelta: null,
    trendPersistence: 0,
    reaction: "No Confirmed Reaction",
    lifecycle: null,
    touchCount: 0,
    lastTestTs: null,
    optionsBacking: "No qualified structural level — options evidence cannot create one.",
    volumeConfluence: "No qualified structural level.",
    reason,
    components: [],
    confluence: null,
    breakout: null,
    sweep: null,
    distanceAtr: null,
    lifecyleHistory: [],
  };
}
