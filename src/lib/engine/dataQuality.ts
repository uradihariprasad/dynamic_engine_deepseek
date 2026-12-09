import type { DataQuality, QualityItem } from "./types";
import { FRESHNESS_THRESHOLDS, type SourceKind } from "@/lib/upstox/config";

export type SourceObservation = {
  kind: SourceKind;
  label: string;
  sourceTimestamp: number | null;
  now: number;
  valid: boolean;
  note?: string;
  /** Weight contribution inside its pillar (0 disables the source from coverage). */
  weight?: number;
};

export function freshnessStatus(
  ageSeconds: number | null,
  threshold: number,
): QualityItem["status"] {
  if (ageSeconds === null) return "missing";
  if (ageSeconds <= threshold) return "fresh";
  if (ageSeconds <= threshold * 3) return "delayed";
  return "stale";
}

export function buildQualityItems(observations: SourceObservation[]): QualityItem[] {
  return observations.map((obs) => {
    const threshold = FRESHNESS_THRESHOLDS[obs.kind] ?? null;
    const ageSeconds = obs.sourceTimestamp ? Math.max(0, Math.round((obs.now - obs.sourceTimestamp) / 1000)) : null;
    const status: QualityItem["status"] = !obs.valid
      ? "invalid"
      : threshold === null
        ? "unavailable"
        : freshnessStatus(ageSeconds, threshold);
    return {
      key: obs.kind,
      label: obs.label,
      status,
      ageSeconds,
      thresholdSeconds: threshold,
      sourceTimestamp: obs.sourceTimestamp,
      note:
        obs.note ??
        (status === "fresh"
          ? `Within the documented ${threshold}s freshness window.`
          : status === "delayed"
            ? `Older than the ${threshold}s freshness window; values are labelled delayed and confidence is reduced.`
            : status === "stale"
              ? `Older than ${(threshold ?? 0) * 3}s — treated as historical context, never as live.`
              : "Source did not provide a usable timestamp."),
    };
  });
}

export type PillarAvailability = {
  priceAction: number;
  options: number;
  volume: number;
  reaction: number;
};

export function combineQuality(args: {
  items: QualityItem[];
  availability: PillarAvailability;
  optionsAvailable: boolean;
  futuresAvailable: boolean;
  mappingQuality: "high" | "medium" | "low";
  limitations: string[];
}): DataQuality {
  const coveragePct = Math.round(
    (args.availability.priceAction + args.availability.options + args.availability.volume + args.availability.reaction) /
      4,
  );
  const priceActionQuality = Math.round(args.availability.priceAction);
  const optionsQuality = Math.round(args.availability.options);
  const futuresQuality = args.futuresAvailable ? Math.round((args.availability.volume + args.availability.priceAction) / 2) : 0;
  const mappingQuality = args.mappingQuality === "high" ? 100 : args.mappingQuality === "medium" ? 60 : 20;
  const confidenceLabel: DataQuality["confidenceLabel"] =
    coveragePct >= 80 && mappingQuality >= 60
      ? "High"
      : coveragePct >= 60
        ? "Moderate"
        : coveragePct >= 35
          ? "Low"
          : "Insufficient";
  return {
    coveragePct,
    confidenceLabel,
    items: args.items,
    priceActionQuality,
    optionsQuality,
    futuresQuality,
    mappingQuality,
    limitations: args.limitations,
  };
}
