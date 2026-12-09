"use client";

import { useState } from "react";
import type { LevelOutput } from "@/lib/engine/types";
import { Badge, PillarBars, StatusBadge } from "@/components/ui";
import { formatDateTime, formatNumber, formatPrice, scoreTone } from "@/lib/ui/format";
import { computeLevelVisual, hexToRgba } from "@/lib/ui/levelVisuals";

export function LevelCard({
  level,
  cmp,
  options,
  promoted = false,
}: {
  level: LevelOutput;
  cmp: number | null;
  options?: import("@/lib/engine/types").OptionsIntel;
  promoted?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const isSupport = level.side === "support";
  const visual = computeLevelVisual(level);

  if (!level.available) {
    return (
      <article className="panel flex flex-col justify-between border-dashed p-4">
        <div>
          <div className="flex items-center justify-between">
            <span className="label-xs">{level.label}</span>
            {promoted ? <Badge tone="amber">promoted</Badge> : null}
            <Badge tone="amber">No qualified level</Badge>
          </div>
          <div className="mt-3 text-2xl font-semibold text-line-bright">—</div>
          <p className="mt-2 text-[11px] leading-5 text-mist">{level.unavailableReason}</p>
        </div>
        <p className="mt-3 border-t border-line/60 pt-2 text-[10px] leading-4 text-line-bright">
          Slots are maximum targets, not mandatory values. Options-only evidence is never promoted into structure.
        </p>
      </article>
    );
  }

  const reactionEvidence = level.confluence ?? null;
  void reactionEvidence;
  const relevantInterpretation =
    options && level.side === "resistance" ? options.interpretations.call : options ? options.interpretations.put : null;
  const oiWindow = (label: string) => options?.oi.windows.find((window) => window.label === label) ?? null;
  const depth = options ? (level.side === "resistance" ? options.optionsImbalance : options.optionsImbalance) : null;
  const distancePct =
    cmp !== null && level.price !== null && cmp > 0 ? ((level.price - cmp) / cmp) * 100 : null;

  return (
    <article className={`panel p-4 ${isSupport ? "border-support/25" : "border-resistance/25"}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="label-xs">{level.label}</span>
            {promoted ? <Badge tone="amber">promoted</Badge> : null}
            {level.timeframe ? <Badge tone={isSupport ? "support" : "resistance"}>{level.timeframe}</Badge> : null}
            <span
              className="rounded px-1 py-0.5 font-mono text-[9px] uppercase tracking-[0.08em] text-ink-950"
              style={{ backgroundColor: visual.css }}
            >
              {visual.band} · {Math.round(visual.alpha * 100)}% visible
            </span>
            {level.provisional ? <Badge tone="amber">provisional</Badge> : null}
          </div>
          <div className="tabular mt-1 text-xl font-semibold sm:text-2xl" style={{ color: visual.css }}>
            {formatPrice(level.price)}
          </div>
          <div className="tabular mt-0.5 text-[10px] text-mist">
            zone {formatPrice(level.zoneLow)} – {formatPrice(level.zoneHigh)}
            {distancePct !== null ? ` · ${distancePct >= 0 ? "+" : ""}${distancePct.toFixed(2)}% from CMP` : ""}
          </div>
        </div>
        <div className="text-right">
          <div className={`tabular text-xl font-semibold sm:text-2xl ${scoreTone(level.score)}`}>
            {level.score === null ? "—" : level.score.toFixed(1)}
          </div>
          <div className="text-[10px] uppercase tracking-[0.1em] text-mist">strength /100</div>
          <div className="mt-1 text-[10px] text-mist">
            coverage <span className="tabular text-frost">{level.coveragePct ?? 0}%</span>
          </div>
        </div>
      </div>

      <div className="mt-3">
        <PillarBars pillars={level.pillars} />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-1.5 text-[10px] sm:gap-2">
        <div className="rounded border border-line/70 bg-ink-900/60 px-2 py-1.5">
          <div className="label-xs">trend</div>
          <div className="mt-0.5 flex items-center gap-1">
            <StatusBadge status={level.strengthTrend} />
            {level.trendDelta !== null ? (
              <span className={`tabular text-[10px] ${level.trendDelta >= 0 ? "text-support" : "text-resistance"}`}>
                {level.trendDelta >= 0 ? "+" : ""}
                {level.trendDelta.toFixed(1)}
              </span>
            ) : null}
          </div>
        </div>
        <div className="rounded border border-line/70 bg-ink-900/60 px-2 py-1.5">
          <div className="label-xs">reaction</div>
          <div className="mt-0.5 text-[10px] font-medium text-frost">{level.reaction}</div>
        </div>
        <div className="rounded border border-line/70 bg-ink-900/60 px-2 py-1.5">
          <div className="label-xs">touches</div>
          <div className="tabular mt-0.5 text-[10px] text-frost">
            {level.touchCount} · {level.lastTestTs ? formatDateTime(level.lastTestTs) : "no retest"}
          </div>
        </div>
        <div className="rounded border border-line/70 bg-ink-900/60 px-2 py-1.5">
          <div className="label-xs">lifecycle</div>
          <div className="mt-0.5 text-[10px] font-medium text-frost">{level.lifecycle ?? "—"}</div>
        </div>
      </div>

      {options ? (
        <div className="mt-3 rounded border border-line/60 bg-ink-950/40 p-2">
          <div className="label-xs">options · {level.side === "resistance" ? "CE" : "PE"} evidence</div>
          <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[10px] text-mist">
            <span>strike {formatNumber(options.relevantStrike, 0)}</span>
            <span className="text-right">{relevantInterpretation?.label ?? "—"}</span>
            <span>ΔOI 5m {(level.side === "resistance" ? oiWindow("5m")?.callChange : oiWindow("5m")?.putChange)?.toLocaleString("en-IN") ?? "unavailable"}</span>
            <span className="text-right">15m {(level.side === "resistance" ? oiWindow("15m")?.callChange : oiWindow("15m")?.putChange)?.toLocaleString("en-IN") ?? "unavailable"}</span>
            <span>premium residual {options.premiumResidual.residual === null ? "—" : options.premiumResidual.residual.toFixed(2)}</span>
            <span className="text-right">depth {depth?.value === null || depth?.value === undefined ? "—" : `${(depth.value * 100).toFixed(1)}%`}</span>
          </div>
        </div>
      ) : null}

      <div className="mt-3 space-y-1.5 text-[10px] leading-4 text-mist">
        <p className="long-text">
          <span className="font-semibold uppercase tracking-[0.1em] text-frost">Options backing · </span>
          {level.optionsBacking}
        </p>
        <p className="long-text">
          <span className="font-semibold uppercase tracking-[0.1em] text-frost">Futures volume · </span>
          {level.volumeConfluence}
        </p>
        <p className="long-text">
          <span className="font-semibold uppercase tracking-[0.1em] text-frost">Breakout · </span>
          {level.breakout ? `${level.breakout.state} — ${level.breakout.evidence}` : "unavailable"}
        </p>
        {level.sweep && level.sweep.status !== "None" ? (
          <p className="long-text">
            <span className="font-semibold uppercase tracking-[0.1em] text-frost">Sweep · </span>
            {level.sweep.status} — {level.sweep.evidence}
          </p>
        ) : null}
      </div>

      {visual.fadeReason ? (
        <p className="long-text mt-2 rounded border border-amber/30 bg-amber/10 px-2 py-1 text-[10px] leading-4 text-amber">
          {visual.hidden ? "Hidden — next qualified level promoted: " : "Fading — "}
          {visual.fadeReason}
        </p>
      ) : null}

      <button
        type="button"
        onClick={() => setExpanded((s) => !s)}
        className="mt-3 w-full rounded border border-line bg-ink-800 px-2 py-1 text-[10px] uppercase tracking-[0.12em] text-mist transition hover:text-frost"
      >
        {expanded ? "Hide audit trail" : "Show reason & audit trail"}
      </button>

      {expanded ? (
        <div className="mt-2 space-y-2 rounded border border-line/70 bg-ink-950/60 p-2">
          <p className="long-text text-[10px] leading-4 text-mist">{level.reason}</p>
          <div className="space-y-1">
            {level.components.map((component) => (
              <div key={component.key} className="flex items-start justify-between gap-2 border-t border-line/50 pt-1 text-[10px] leading-4">
                <span className={component.available ? "text-mist" : "text-line-bright line-through"}>{component.label}</span>
                <span className={`tabular shrink-0 ${component.available ? "text-frost" : "text-line-bright"}`}>
                  {component.available && component.awarded !== null ? `${component.awarded.toFixed(1)}/${component.max}` : "n/a"}
                </span>
              </div>
            ))}
          </div>
          <div className="border-t border-line/50 pt-1 font-mono text-[10px] text-line-bright">
            anchor {level.confluence?.multiTimeframe.length ? level.confluence.multiTimeframe.join(", ") : level.timeframe} ·
            equal levels {level.confluence?.equalLevel?.count ?? 0} ·
            distance {level.distanceAtr === null ? "—" : `${formatNumber(level.distanceAtr, 2)} ATR`}
          </div>
          {level.lifecyleHistory.length ? (
            <div className="border-t border-line/50 pt-1">
              <div className="label-xs">lifecycle history</div>
              <ul className="mt-1 space-y-0.5 font-mono text-[10px] text-mist">
                {level.lifecyleHistory.slice(0, 5).map((entry, index) => (
                  <li key={`${entry.ts}-${index}`}>
                    {formatDateTime(entry.ts)} · {entry.state}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
