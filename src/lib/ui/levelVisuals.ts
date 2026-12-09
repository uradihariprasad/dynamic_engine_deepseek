import type { LevelOutput, LevelSelectionSlot, ZoneKind } from "@/lib/engine/types";

/**
 * LEVEL VISUAL SEMANTICS
 *
 * Colour is driven by the ACTUAL evaluated side, never by the slot label:
 *   support    → green family
 *   resistance → red family
 *
 * Intensity encodes strength: a weak level is light/pale, a strong level is deep/saturated.
 * Failing levels fade (alpha falls) and are eventually hidden, at which point the next
 * qualified level in that direction is promoted into the slot.
 */

export type LevelVisual = {
  side: ZoneKind;
  /** Hex colour at the level's strength intensity (no alpha). */
  color: string;
  /** Alpha from failure evidence: 1 = fully visible, 0 = hidden. */
  alpha: number;
  /** Final CSS colour including alpha. */
  css: string;
  /** 0–100 strength used for intensity (null when the score is unavailable). */
  strength: number | null;
  /** Strength band label for the UI. */
  band: "weak" | "moderate" | "strong" | "very strong" | "unknown";
  hidden: boolean;
  /** Human-readable failure/fade explanation. */
  fadeReason: string | null;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** HSL → #rrggbb (no external dependency, deterministic). */
export function hslToHex(hue: number, saturation: number, lightness: number): string {
  const s = clamp(saturation, 0, 100) / 100;
  const l = clamp(lightness, 0, 100) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((hue % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r1, g1, b1] =
    hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  const toHex = (value: number) =>
    Math.round(clamp(value + m, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}

/**
 * Strength → colour. Weak levels are light/pale, strong levels are deep/saturated.
 * `support` hue 150 (green), `resistance` hue 350 (red).
 */
export function strengthColor(side: ZoneKind, strength: number | null): string {
  const normalized = strength === null ? 0.35 : clamp(strength, 0, 100) / 100;
  if (side === "support") {
    const saturation = 45 + normalized * 45; // 45% → 90%
    const lightness = 70 - normalized * 32; // 70% (light) → 38% (deep)
    return hslToHex(150, saturation, lightness);
  }
  const saturation = 52 + normalized * 40;
  const lightness = 72 - normalized * 33;
  return hslToHex(350, saturation, lightness);
}

export function strengthBand(strength: number | null): LevelVisual["band"] {
  if (strength === null) return "unknown";
  if (strength >= 75) return "very strong";
  if (strength >= 55) return "strong";
  if (strength >= 35) return "moderate";
  return "weak";
}

/**
 * Failure evidence → visibility. A level that keeps failing fades and is eventually hidden so
 * the next qualified level can be displayed in its place.
 */
export function computeLevelVisual(level: LevelOutput): LevelVisual {
  const side = level.side;
  const strength = level.score;
  const reasons: string[] = [];
  let alpha = 1;

  if (level.lifecycle === "Broken" || level.lifecycle === "Expired") {
    alpha = 0;
    reasons.push(`lifecycle ${level.lifecycle}`);
  }

  const adverseReaction =
    side === "support"
      ? level.reaction === "Breakdown Pressure" || level.reaction === "Confirmed Breakdown" || level.reaction === "Failed Breakdown"
      : level.reaction === "Breakout Pressure" || level.reaction === "Confirmed Breakout" || level.reaction === "Failed Breakout";
  const acceptance = level.reaction === "Price Acceptance";

  if (adverseReaction) {
    alpha *= 0.35;
    reasons.push(`adverse price behaviour (${level.reaction})`);
  }
  if (acceptance && side === "support") {
    alpha *= 0.45;
    reasons.push("price accepting below the zone");
  } else if (acceptance && side === "resistance") {
    alpha *= 0.45;
    reasons.push("price accepting above the zone");
  }
  if (level.strengthTrend === "Weakening") {
    alpha *= 0.72;
    reasons.push("strength trend weakening");
  }
  if (strength !== null) {
    alpha *= 0.55 + 0.45 * clamp(strength, 0, 100) / 100;
    if (strength < 30) reasons.push(`low strength score ${strength.toFixed(1)}`);
  }
  if (level.strengthTrend === "Strengthening") {
    alpha = Math.min(1, alpha * 1.1);
  }
  if (level.sweep?.status === "Confirmed Rejection After Sweep") {
    alpha = Math.min(1, alpha * 1.15);
  }

  alpha = clamp(alpha, 0, 1);
  const hidden = alpha < 0.22 || alpha === 0;
  const color = strengthColor(side, strength);
  return {
    side,
    color,
    alpha,
    css: hexToRgba(color, hidden ? 0 : Math.max(0.18, alpha)),
    strength,
    band: strengthBand(strength),
    hidden,
    fadeReason: reasons.length ? reasons.join("; ") : null,
  };
}

/** A displayable candidate in a slot, after faded levels have been dropped. */
export type DisplayLevel = {
  slot: LevelSelectionSlot;
  label: string;
  level: LevelOutput;
  visual: LevelVisual;
  /** The engine slot this level originally occupied, if the display slot was promoted. */
  promotedFrom: LevelSelectionSlot | null;
};

const SLOT_LABELS: Record<LevelSelectionSlot, string> = {
  IS: "Immediate Support",
  PS: "Primary Support",
  IR: "Immediate Resistance",
  PR: "Primary Resistance",
};

const SLOT_ORDER: LevelSelectionSlot[] = ["IS", "PS", "IR", "PR"];

export type ExtraZone = {
  id: string;
  kind: ZoneKind;
  high: number;
  low: number;
  timeframe: string;
  score: number | null;
  reactionTests: number | null;
};

/**
 * Builds the four display slots.
 *
 * When a level is faded out by failure evidence, the next qualified candidate in the same
 * direction is promoted so the chart always shows the level that currently matters.
 * Candidates are drawn from the engine's four slots first, then from qualified secondary
 * zones (same side, correct side of CMP), which are never fabricated — they are real engine
 * output with a score.
 */
export function buildDisplayLevels(
  levels: LevelOutput[],
  secondaryZones: ExtraZone[],
  cmp: number | null,
): DisplayLevel[] {
  const visuals = new Map<string, LevelVisual>();
  const visualFor = (level: LevelOutput) => {
    const key = level.id ?? level.slot;
    const existing = visuals.get(key);
    if (existing) return existing;
    const computed = computeLevelVisual(level);
    visuals.set(key, computed);
    return computed;
  };

  const bySide: Record<ZoneKind, { level: LevelOutput; visual: LevelVisual }[]> = { support: [], resistance: [] };
  for (const slot of SLOT_ORDER) {
    const level = levels.find((entry) => entry.slot === slot);
    if (!level || !level.available || level.price === null) continue;
    bySide[level.side].push({ level, visual: visualFor(level) });
  }

  // Secondary zones as synthetic LevelOutput-shaped candidates for promotion only.
  for (const zone of secondaryZones) {
    const reference = zone.kind === "resistance" ? zone.low : zone.high;
    if (cmp !== null && zone.kind === "support" && reference > cmp) continue;
    if (cmp !== null && zone.kind === "resistance" && reference < cmp) continue;
    bySide[zone.kind].push({
      level: {
        slot: "IS",
        label: zone.kind === "support" ? "Support" : "Resistance",
        available: true,
        unavailableReason: null,
        side: zone.kind,
        id: zone.id,
        price: reference,
        zoneHigh: zone.high,
        zoneLow: zone.low,
        timeframe: zone.timeframe as LevelOutput["timeframe"],
        score: zone.score,
        provisional: true,
        pillars: [],
        coveragePct: null,
        strengthTrend: "Insufficient Evidence",
        trendDelta: null,
        trendPersistence: 0,
        reaction: "No Confirmed Reaction",
        lifecycle: "Qualified",
        touchCount: zone.reactionTests ?? 0,
        lastTestTs: null,
        optionsBacking: "",
        volumeConfluence: "",
        reason: `Promoted qualified ${zone.timeframe} ${zone.kind} after a stronger level faded.`,
        components: [],
        confluence: null,
        breakout: null,
        sweep: null,
        distanceAtr: null,
        lifecyleHistory: [],
      },
      visual: computeLevelVisual({
        side: zone.kind,
        score: zone.score,
        lifecycle: "Qualified",
        strengthTrend: "Insufficient Evidence",
        reaction: "No Confirmed Reaction",
        sweep: null,
      } as LevelOutput),
    });
  }

  const pick = (side: ZoneKind, count: number): { level: LevelOutput; visual: LevelVisual }[] => {
    const ordered = bySide[side]
      .filter((entry) => !entry.visual.hidden && entry.level.price !== null)
      .sort((a, b) =>
        side === "support"
          ? (b.level.price as number) - (a.level.price as number)
          : (a.level.price as number) - (b.level.price as number),
      );
    return ordered.slice(0, count);
  };

  const result: DisplayLevel[] = [];
  const assign = (side: ZoneKind, slots: LevelSelectionSlot[]) => {
    const picked = pick(side, slots.length);
    slots.forEach((slot, index) => {
      const entry = picked[index];
      if (!entry) {
        result.push({
          slot,
          label: SLOT_LABELS[slot],
          level: {
            ...(levels.find((l) => l.slot === slot) ?? emptyDisplayLevel(slot, side)),
            available: false,
          },
          visual: computeLevelVisual({ side, score: null } as LevelOutput),
          promotedFrom: null,
        });
        return;
      }
      const originalSlot = SLOT_ORDER.find((candidate) => levels.find((l) => l.slot === candidate) === entry.level) ?? null;
      // A candidate that is not one of the engine's own slots (a promoted secondary zone) is
      // reported as promoted too, so the UI can explain that a faded level was replaced.
      const promotedFrom = originalSlot && originalSlot !== slot ? originalSlot : originalSlot === null ? slots[0] : null;
      result.push({
        slot,
        label: SLOT_LABELS[slot],
        level: entry.level,
        visual: entry.visual,
        promotedFrom,
      });
    });
  };

  assign("support", ["IS", "PS"]);
  assign("resistance", ["IR", "PR"]);
  return result;
}

function emptyDisplayLevel(slot: LevelSelectionSlot, side: ZoneKind): LevelOutput {
  return {
    slot,
    label: SLOT_LABELS[slot],
    available: false,
    unavailableReason: "No visible qualified level in this direction.",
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
    optionsBacking: "",
    volumeConfluence: "",
    reason: "",
    components: [],
    confluence: null,
    breakout: null,
    sweep: null,
    distanceAtr: null,
    lifecyleHistory: [],
  };
}
