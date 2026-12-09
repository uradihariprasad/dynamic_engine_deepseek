"use client";

import { useEffect, useRef, useState } from "react";
import type { DataQuality, EngineAlert, EngineOutput, IndexAlignment, OptionsIntel, VolumeProfile } from "@/lib/engine/types";
import { Badge, EmptyState, KeyValue, Metric, Section, StatusBadge } from "@/components/ui";
import { formatDateTime, formatNumber, formatPct, formatPrice, formatSigned, formatTimestamp, statusTone } from "@/lib/ui/format";
import { apiFetch } from "@/lib/ui/apiClient";

export function OptionsPanel({ options }: { options: OptionsIntel }) {
  const call = options.interpretations.call;
  const put = options.interpretations.put;
  return (
    <Section
      title="Options OI intelligence"
      eyebrow="Relevant expiry & ATM ±10 strikes · CE and PE classified independently"
      right={
        <div className="flex flex-wrap gap-1.5">
          {options.expiry ? <Badge tone="cyan">expiry {options.expiry}</Badge> : <Badge tone="amber">no expiry</Badge>}
          {options.expiryIsToday ? <Badge tone="amber">expires today</Badge> : null}
          {options.providerTimestamp ? <Badge tone="neutral">obs {formatTimestamp(options.providerTimestamp)}</Badge> : null}
        </div>
      }
    >
      {!options.available ? (
        <EmptyState
          title="Options module disabled"
          detail={options.limitations.join(" ") || "No option-chain snapshot was returned by Upstox for this underlying."}
        />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4">
            <Metric label="ATM strike" value={formatPrice(options.atmStrike, 0)} sub={`spot ${formatPrice(options.spot)}`} />
            <Metric label="Level strike" value={formatPrice(options.relevantStrike, 0)} sub={`window ${formatPrice(options.window?.low, 0)}–${formatPrice(options.window?.high, 0)}`} />
            <Metric label="Current CE / PE OI" value={`${formatNumber(options.oi.currentCallOi)} / ${formatNumber(options.oi.currentPutOi)}`} sub={`PCR ${options.nearLevelOi.pcr === null ? "—" : options.nearLevelOi.pcr.toFixed(2)}`} />
            <Metric label="observations" value={options.oi.observationCount} sub={options.oi.observationIntervalSeconds === null ? "interval unpublished" : `interval ${options.oi.observationIntervalSeconds}s`} />
          </div>

          <div className="table-scroll rounded border border-line/70">
            <div className="min-w-[320px]">
            <div className="grid grid-cols-4 border-b border-line bg-ink-850 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.08em] text-mist">
              <span>window</span>
              <span className="text-right">Δ CE OI</span>
              <span className="text-right">Δ PE OI</span>
              <span className="text-right">actual</span>
            </div>
            {options.oi.windows.length === 0 ? (
              <div className="px-2 py-2 text-[10px] text-mist">No observations stored for this session — rolling windows unavailable.</div>
            ) : null}
            {options.oi.windows.map((window) => (
              <div key={window.label} className="grid grid-cols-4 items-center border-b border-line/40 px-2 py-1 font-mono text-[10px] last:border-0">
                <span className="text-mist">{window.label}</span>
                <span className={`text-right ${(window.callChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{window.available ? formatSigned(window.callChange, 0) : "unavailable"}</span>
                <span className={`text-right ${(window.putChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{window.available ? formatSigned(window.putChange, 0) : "unavailable"}</span>
                <span className="text-right text-mist">{window.actualIntervalSeconds === null ? "—" : `${window.actualIntervalSeconds}s`}</span>
              </div>
            ))}
            <div className="grid grid-cols-4 border-t border-line bg-ink-850/60 px-2 py-1 font-mono text-[10px]">
              <span className="text-mist">session</span>
              <span className={`text-right ${(options.oi.sessionCallChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{formatSigned(options.oi.sessionCallChange, 0)}</span>
              <span className={`text-right ${(options.oi.sessionPutChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{formatSigned(options.oi.sessionPutChange, 0)}</span>
              <span className="text-right text-line-bright">baseline</span>
            </div>
            </div>
          </div>
          <p className="rounded border border-line/70 bg-ink-900/50 px-2 py-1.5 text-[10px] leading-4 text-mist">{options.oi.note}</p>

          <div className="grid gap-2 sm:grid-cols-2">
            {[call, put].map((interpretation) => (
              <div key={interpretation.optionType} className="rounded border border-line/70 bg-ink-900/50 px-2 py-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="label-xs">{interpretation.optionType} classification</span>
                  <Badge tone={interpretation.matrix === "Ambiguous" || interpretation.matrix === "Insufficient Evidence" ? "amber" : "cyan"}>
                    {interpretation.matrix}
                  </Badge>
                </div>
                <div className="mt-1 text-[11px] font-medium text-frost">{interpretation.label}</div>
                <ul className="mt-1 space-y-0.5 text-[10px] leading-4 text-mist">
                  {interpretation.evidence.map((item, index) => (
                    <li key={index}>• {item}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <div className="table-scroll max-h-[240px] overflow-y-auto rounded border border-line/70">
            <table className="w-full min-w-[560px] border-collapse text-[10px]">
              <thead className="sticky top-0 bg-ink-850 text-mist">
                <tr>
                  {["strike", "CE OI", "CE ΔOI", "CE LTP", "CE IV", "PE OI", "PE ΔOI", "PE LTP", "PE IV"].map((header) => (
                    <th key={header} className="border-b border-line px-2 py-1.5 text-right font-mono font-normal uppercase tracking-[0.06em] first:text-left">
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {options.strikes.map((row) => {
                  const isAtm = row.strike === options.atmStrike;
                  const isLevel = row.strike === options.relevantStrike;
                  return (
                    <tr key={row.strike} className={`border-b border-line/40 ${isLevel ? "bg-cyan/5" : isAtm ? "bg-ink-850/60" : ""}`}>
                      <td className="px-2 py-1 text-left font-mono text-frost">
                        {formatPrice(row.strike, 0)}
                        {isAtm ? <span className="ml-1 text-[9px] uppercase text-cyan">atm</span> : null}
                        {isLevel && !isAtm ? <span className="ml-1 text-[9px] uppercase text-amber">lvl</span> : null}
                      </td>
                      <td className="px-2 py-1 text-right font-mono text-mist">{formatNumber(row.callOi)}</td>
                      <td className={`px-2 py-1 text-right font-mono ${(row.callOiChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{formatSigned(row.callOiChange, 0)}</td>
                      <td className="px-2 py-1 text-right font-mono text-frost">{formatPrice(row.callLtp)}</td>
                      <td className="px-2 py-1 text-right font-mono text-mist">{row.callIv === null ? "—" : row.callIv.toFixed(1)}</td>
                      <td className="px-2 py-1 text-right font-mono text-mist">{formatNumber(row.putOi)}</td>
                      <td className={`px-2 py-1 text-right font-mono ${(row.putOiChange ?? 0) >= 0 ? "text-support" : "text-resistance"}`}>{formatSigned(row.putOiChange, 0)}</td>
                      <td className="px-2 py-1 text-right font-mono text-frost">{formatPrice(row.putLtp)}</td>
                      <td className="px-2 py-1 text-right font-mono text-mist">{row.putIv === null ? "—" : row.putIv.toFixed(1)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ul className="space-y-0.5 text-[10px] leading-4 text-line-bright">
            {options.limitations.map((limitation, index) => (
              <li key={index}>• {limitation}</li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

export function VelocityPanel({ options }: { options: OptionsIntel }) {
  const residual = options.premiumResidual;
  return (
    <Section title="OI velocity, premium reaction & order books" eyebrow="Separate futures and options depth · provider timestamps only">
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <Metric
            label="OI velocity / min"
            value={options.oi.callVelocityPerMin === null && options.oi.putVelocityPerMin === null ? "Unavailable" : `${formatSigned(options.oi.callVelocityPerMin, 0)} CE`}
            sub={`${formatSigned(options.oi.putVelocityPerMin, 0)} PE · strike ${formatPrice(options.oi.strike, 0)}`}
            valueClass={options.oi.callVelocityPerMin === null ? "text-amber" : "text-cyan"}
          />
          <Metric
            label="OI acceleration / min²"
            value={options.oi.callAccelerationPerMin2 === null ? "Unavailable" : `${formatSigned(options.oi.callAccelerationPerMin2, 0)} CE`}
            sub={`${formatSigned(options.oi.putAccelerationPerMin2, 0)} PE`}
          />
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {[
            { book: options.futuresImbalance, title: "Futures order book", note: "futures depth only" },
            { book: options.optionsImbalance, title: "Options order book", note: "relevant contract depth only" },
          ].map(({ book, title, note }) => (
            <div key={title} className="rounded border border-line/70 bg-ink-900/50 px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="label-xs">{title}</span>
                <Badge tone={book.available ? "cyan" : "amber"}>{book.value === null ? "unavailable" : `${(book.value * 100).toFixed(1)}%`}</Badge>
              </div>
              <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-ink-700">
                <div className="bg-support/70" style={{ width: `${Math.max(0, Math.min(100, ((book.value ?? 0) + 1) * 50))}%` }} />
                <div className="flex-1 bg-resistance/60" />
              </div>
              <div className="mt-1 flex justify-between font-mono text-[9px] text-mist">
                <span>bid {formatNumber(book.totalBidQty)}</span>
                <span>ask {formatNumber(book.totalAskQty)}</span>
              </div>
              <p className="mt-1 text-[9px] leading-4 text-line-bright">{note} · {book.note}</p>
            </div>
          ))}
        </div>

        <div className="border-t border-line/60 pt-3">
          <div className="flex items-center justify-between">
            <span className="label-xs">delta/gamma-adjusted premium residual</span>
            <Badge tone={residual.available ? "cyan" : "amber"}>{residual.available ? residual.optionType : "unavailable"}</Badge>
          </div>
          {residual.available ? (
            <div className="mt-2 space-y-2">
              <div className="grid grid-cols-3 gap-2">
                <Metric label="Δ premium" value={formatSigned(residual.actualPremiumChange)} />
                <Metric label="predicted" value={formatSigned(residual.predictedPremiumChange)} />
                <Metric label="residual" value={formatSigned(residual.residual)} valueClass={(residual.residual ?? 0) >= 0 ? "text-support" : "text-resistance"} />
              </div>
              <KeyValue
                rows={[
                  { label: "Underlying Δ", value: formatSigned(residual.underlyingChange) },
                  { label: "Delta / Gamma", value: `${residual.components.delta?.toFixed(3) ?? "—"} / ${residual.components.gamma?.toFixed(5) ?? "—"}` },
                  { label: "IV change", value: residual.components.ivChange === null ? "unavailable (no prior IV)" : residual.components.ivChange.toFixed(2) },
                  { label: "Quote liquidity", value: residual.liquidity.spreadPct === null ? "spread unavailable" : `${residual.liquidity.spreadPct.toFixed(2)}% of mid` },
                  { label: "Observed / prior", value: `${formatTimestamp(residual.observedAt)} / ${formatTimestamp(residual.previousObservedAt)}` },
                ]}
              />
              <p className="text-[10px] leading-4 text-line-bright">{residual.note}</p>
            </div>
          ) : (
            <p className="mt-2 text-[10px] leading-4 text-mist">{residual.note}</p>
          )}
        </div>
      </div>
    </Section>
  );
}

export function OrderFlowPanel({ output }: { output: EngineOutput }) {
  const basis = output.basis;
  return (
    <Section
      title="Futures order flow & basis mapping"
      eyebrow="Mapped references are projections, never actual spot traded-volume levels"
      right={<Badge tone={basis.quality === "high" ? "support" : basis.quality === "medium" ? "amber" : "resistance"}>mapping {basis.quality}</Badge>}
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4">
          <Metric label="spot LTP" value={formatPrice(basis.spotLtp)} sub={formatTimestamp(output.spotTimestamp)} />
          <Metric label="futures LTP" value={formatPrice(basis.futuresLtp)} sub={basis.futuresSymbol ?? "no contract"} />
          <Metric label="basis" value={formatSigned(basis.basis)} sub={`${formatPct(basis.basisPct)} of spot`} />
          <Metric label="basis σ" value={basis.basisStdDev === null ? "—" : basis.basisStdDev.toFixed(2)} sub={basis.futuresExpiry ? `expiry ${basis.futuresExpiry}` : "no expiry"} />
        </div>
        {basis.mapped.length ? (
          <div className="table-scroll rounded border border-line/70">
            <div className="grid min-w-[260px] grid-cols-3 border-b border-line bg-ink-850 px-2 py-1 font-mono text-[9px] uppercase tracking-[0.08em] text-mist">
              <span>reference</span>
              <span className="text-right">futures</span>
              <span className="text-right">mapped spot</span>
            </div>
            {basis.mapped.map((row) => (
              <div key={row.kind} className="grid grid-cols-3 border-b border-line/40 px-2 py-1 font-mono text-[10px] text-frost last:border-0">
                <span className="text-mist">{row.kind}</span>
                <span className="text-right">{formatPrice(row.futuresValue)}</span>
                <span className="text-right text-cyan">{formatPrice(row.mappedSpotValue)}</span>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState title="Futures mapping suppressed" detail={basis.notes.join(" ") || "No trustworthy synchronised basis is available; futures levels are not projected onto spot."} />
        )}
        <KeyValue
          rows={[
            { label: "Session VWAP (futures)", value: formatPrice(output.volumeProfile.vwap) },
            { label: "Profile basis applied", value: basis.basis === null ? "—" : basis.basis.toFixed(2) },
            { label: "Basis vs prior reading", value: formatPct(basis.basisPct === null ? null : basis.basisPct) },
            { label: "Spot source", value: output.fallbackPriceSource === "quote" ? "full market quote" : output.fallbackPriceSource === "last-candle-close" ? "last candle close (labelled)" : "unavailable" },
          ]}
        />
        {basis.notes.length ? (
          <ul className="space-y-0.5 text-[10px] leading-4 text-mist">
            {basis.notes.map((note, index) => (
              <li key={index}>• {note}</li>
            ))}
          </ul>
        ) : null}
        <p className="text-[10px] leading-4 text-line-bright">
          Basis = futures LTP − spot LTP from synchronised quotes. Mapped spot level = futures level − basis. The smoothing/mapping layer never alters actual market prices.
        </p>
      </div>
    </Section>
  );
}

export function VolumeProfilePanel({ profile }: { profile: VolumeProfile }) {
  const maxBin = Math.max(1, ...profile.bins.map((bin) => bin.volume));
  return (
    <Section
      title="Futures volume profile & absorption"
      eyebrow={`${profile.methodologyLabel} · ${profile.source === "unavailable" ? "no traded-volume source resolved" : `${profile.source} · session ${profile.sessionDate ?? "—"}`}`}
      right={<Badge tone={profile.available ? "cyan" : "amber"}>{profile.available ? `${profile.sessionCandles} session candles` : "unavailable"}</Badge>}
    >
      {!profile.available ? (
        <EmptyState title="Profile not produced" detail={profile.limitations.join(" ")} />
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Metric label="POC" value={formatPrice(profile.poc)} sub="raw futures" />
            <Metric label="VAH" value={formatPrice(profile.vah)} sub="70% value area" />
            <Metric label="VAL" value={formatPrice(profile.val)} sub="70% value area" />
            <Metric label="VWAP" value={formatPrice(profile.vwap)} sub={`σ ${profile.vwapStdDev === null ? "—" : profile.vwapStdDev.toFixed(2)}`} />
            <Metric label="relative volume" value={profile.relativeVolume === null ? "—" : `${profile.relativeVolume.toFixed(2)}×`} sub="latest completed session candle" />
            <Metric label="absorption" value={profile.absorption} sub={profile.absorptionEvidence} />
          </div>
          <div className="flex flex-wrap gap-1">
            {profile.hvn.map((node) => (
              <Badge key={`hvn-${node.price}`} tone="cyan">HVN {formatPrice(node.price)} · {node.share.toFixed(1)}%</Badge>
            ))}
            {profile.lvn.map((node) => (
              <Badge key={`lvn-${node.price}`} tone="amber">LVN {formatPrice(node.price)} · {node.share.toFixed(1)}%</Badge>
            ))}
          </div>
          <div className="flex h-24 items-end gap-[1px] overflow-hidden rounded border border-line/60 bg-ink-950/60 p-1">
            {profile.bins.map((bin, index) => (
              <div
                key={index}
                title={`${bin.price.toFixed(2)} · ${formatNumber(bin.volume)}`}
                className={`flex-1 ${Math.abs(bin.price - (profile.poc ?? 0)) < 0.001 ? "bg-amber" : "bg-cyan/40"}`}
                style={{ height: `${Math.max(2, (bin.volume / maxBin) * 100)}%` }}
              />
            ))}
          </div>
          <KeyValue
            rows={[
              { label: "Total session volume", value: formatNumber(profile.totalVolume) },
              { label: "Allocation method", value: profile.allocationMethod },
              { label: "Mapped basis", value: profile.mappedBasis === null ? "mapping suppressed" : profile.mappedBasis.toFixed(2) },
            ]}
          />
          <ul className="space-y-0.5 text-[10px] leading-4 text-line-bright">
            {profile.limitations.map((limitation, index) => (
              <li key={index}>• {limitation}</li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

export function AlignmentPanel({ alignment }: { alignment: IndexAlignment }) {
  return (
    <Section title="Index constituent alignment" eyebrow="Separate contextual metric — excluded from the 100-point score">
      {!alignment.available ? (
        <div className="space-y-2">
          <EmptyState title="Unavailable from the configured provider" detail={alignment.reason} />
          <ul className="space-y-0.5 text-[10px] leading-4 text-line-bright">
            {alignment.limitations.map((limitation, index) => (
              <li key={index}>• {limitation}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <Metric label="breadth" value={alignment.breadth === null ? "—" : alignment.breadth.toFixed(2)} />
          <Metric label="alignment" value={alignment.alignment} />
        </div>
      )}
    </Section>
  );
}

export function QualityPanel({ quality, scheduler }: { quality: DataQuality; scheduler: EngineOutput["scheduler"] }) {
  return (
    <Section
      title="Data quality & confidence"
      eyebrow="Confidence describes evidence completeness — never rejection probability"
      right={<Badge tone={quality.confidenceLabel === "High" ? "support" : quality.confidenceLabel === "Moderate" ? "amber" : "resistance"}>{quality.confidenceLabel} confidence</Badge>}
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Metric label="overall coverage" value={`${quality.coveragePct}%`} />
          <Metric label="price-action data" value={`${quality.priceActionQuality}%`} />
          <Metric label="options data" value={`${quality.optionsQuality}%`} />
          <Metric label="futures data" value={`${quality.futuresQuality}%`} />
          <Metric label="mapping quality" value={`${quality.mappingQuality}%`} />
          <Metric label="API requests (30m)" value={scheduler.windows.lastThirtyMinutes} sub={`${scheduler.cacheHits} cache hits · ${scheduler.deduped} deduped`} />
        </div>
        <div className="table-scroll rounded border border-line/70">
          <table className="w-full min-w-[320px] text-[10px]">
            <thead className="bg-ink-850 text-mist">
              <tr>
                {["source", "status", "age", "threshold"].map((header) => (
                  <th key={header} className="px-2 py-1 text-left font-mono font-normal uppercase tracking-[0.08em]">{header}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {quality.items.map((item) => (
                <tr key={item.key} className="border-t border-line/40">
                  <td className="px-2 py-1 text-frost">{item.label}</td>
                  <td className="px-2 py-1"><StatusBadge status={item.status} /></td>
                  <td className={`px-2 py-1 font-mono ${statusTone(item.status)}`}>{item.ageSeconds === null ? "—" : `${item.ageSeconds}s`}</td>
                  <td className="px-2 py-1 font-mono text-mist">{item.thresholdSeconds === null ? "—" : `${item.thresholdSeconds}s`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="space-y-0.5 text-[10px] leading-4 text-line-bright">
          {quality.limitations.map((limitation, index) => (
            <li key={index}>• {limitation}</li>
          ))}
        </ul>
        <p className="font-mono text-[10px] text-line-bright">
          rate-limit governor · {scheduler.rateLimited} throttled · {scheduler.failures} failed · last error: {scheduler.lastError ?? "none"}
        </p>
      </div>
    </Section>
  );
}

export function AlertsPanel({ alerts }: { alerts: EngineAlert[] }) {
  return (
    <Section
      title="Evidence alerts"
      eyebrow="Generated from published state transitions and data-quality events"
      right={<Badge tone="neutral">{alerts.length}</Badge>}
    >
      {!alerts.length ? (
        <EmptyState title="No alert conditions" detail="No strengthening/weakening transition, break, sweep, role reversal or stale-data event has been raised for this evaluation." />
      ) : (
        <ul className="max-h-[360px] space-y-2 overflow-y-auto pr-1">
          {alerts.map((alert) => (
            <li key={alert.id} className="rounded border border-line/70 bg-ink-900/50 p-2">
              <div className="flex items-start justify-between gap-2">
                <span className="text-[11px] font-medium text-frost">{alert.title}</span>
                <Badge tone={alert.severity === "critical" ? "resistance" : alert.severity === "warning" ? "amber" : "cyan"}>{alert.severity}</Badge>
              </div>
              <p className="long-text mt-1 text-[10px] leading-4 text-mist">{alert.evidence}</p>
              <div className="mt-1 font-mono text-[9px] uppercase tracking-[0.08em] text-line-bright">
                {alert.type} · {formatDateTime(alert.createdAt)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function HistoryPanel({ output }: { output: EngineOutput }) {
  return (
    <Section title="Level lifecycle & score history" eyebrow="Persisted transitions — broken levels are retained, never deleted">
      <div className="space-y-3">
        <div className="space-y-2">
          {output.lifecycle.length === 0 ? (
            <EmptyState title="No lifecycle transitions persisted" detail="Lifecycle history appears once levels are evaluated and stored across cycles." />
          ) : (
            output.lifecycle.map((entry) => (
              <div key={entry.id} className="rounded border border-line/70 bg-ink-900/50 p-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-frost">{entry.label}</span>
                  <Badge tone={entry.side === "support" ? "support" : "resistance"}>{entry.side}</Badge>
                </div>
                <ul className="mt-1 space-y-0.5 font-mono text-[10px] text-mist">
                  {entry.changes.slice(0, 4).map((change, index) => (
                    <li key={`${entry.id}-${index}`}>
                      {formatDateTime(change.ts)} · <span className="text-frost">{change.state}</span>
                    </li>
                  ))}
                  {entry.changes.length === 0 ? <li>no persisted transitions yet</li> : null}
                </ul>
              </div>
            ))
          )}
        </div>
        <div className="table-scroll rounded border border-line/70">
          <table className="w-full min-w-[320px] text-[10px]">
            <thead className="bg-ink-850 text-mist">
              <tr>
                {["time", "level", "score", "trend"].map((header) => (
                  <th key={header} className="px-2 py-1 text-left font-mono font-normal uppercase tracking-[0.08em]">{header}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {output.scoreHistory.slice(0, 14).map((row, index) => (
                <tr key={`${row.ts}-${index}`} className="border-t border-line/40">
                  <td className="px-2 py-1 font-mono text-mist">{formatDateTime(row.ts)}</td>
                  <td className="px-2 py-1 text-frost">{row.label}</td>
                  <td className="px-2 py-1 font-mono text-frost">{row.score === null ? "—" : row.score.toFixed(1)}</td>
                  <td className="px-2 py-1"><StatusBadge status={row.trend} /></td>
                </tr>
              ))}
              {output.scoreHistory.length === 0 ? (
                <tr><td colSpan={4} className="px-2 py-2 text-mist">No persisted score history for the selected levels yet.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </Section>
  );
}

type ValidationPayload = {
  ok: boolean;
  error?: string;
  note?: string;
  validation?: {
    symbol: string;
    timeframe: string;
    sessions: number;
    horizonCandles: number;
    penetrationAllowanceAtr: number;
    sampleCount: number;
    rejectionRatePct: number | null;
    breakoutRatePct: number | null;
    falseRejectionRatePct: number | null;
    averageMaeAtr: number | null;
    averageMfeAtr: number | null;
    medianTimeToReactionCandles: number | null;
    survivalMedianCandles: number | null;
    byKind: { kind: string; samples: number; rejectionRatePct: number | null }[];
    limitations: string[];
    evidenceWindow: { from: string; to: string; candles: number };
    generatedAt: string;
  };
};

export function ValidationPanel({ instrumentKey }: { instrumentKey: string }) {
  const [payload, setPayload] = useState<ValidationPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const response = await apiFetch(`/api/validation?instrument=${encodeURIComponent(instrumentKey)}`);
      setPayload((await response.json()) as ValidationPayload);
    } catch {
      setPayload({ ok: false, error: "Historical validation request failed." });
    } finally {
      setBusy(false);
    }
  };
  const result = payload?.validation;
  return (
    <Section
      title="Historical validation"
      eyebrow="Walk-forward measurement on genuine provider candles · no synthetic history"
      right={
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="rounded border border-cyan/40 bg-cyan/10 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-cyan transition hover:bg-cyan/20 disabled:opacity-40"
        >
          {busy ? "Running…" : "Run validation"}
        </button>
      }
    >
      {!payload ? (
        <EmptyState
          title="Outcome measurement not yet run"
          detail="Runs a chronological rejection/breakout study on 30 days of 5m candles. Only price-action outcomes are measurable because Upstox has no historical OI or order-book snapshots."
        />
      ) : !payload.ok || !result ? (
        <EmptyState title="Validation unavailable" detail={payload.error ?? payload.note ?? "Provider data unavailable."} />
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Metric label="samples" value={result.sampleCount} sub={`${result.evidenceWindow.candles} candles`} />
            <Metric label="rejection rate" value={result.rejectionRatePct === null ? "—" : `${result.rejectionRatePct.toFixed(1)}%`} sub={`horizon ${result.horizonCandles} bars`} />
            <Metric label="breakout rate" value={result.breakoutRatePct === null ? "—" : `${result.breakoutRatePct.toFixed(1)}%`} sub={`allowance ${result.penetrationAllowanceAtr} ATR`} />
            <Metric label="false rejection" value={result.falseRejectionRatePct === null ? "—" : `${result.falseRejectionRatePct.toFixed(1)}%`} />
            <Metric label="avg MAE" value={result.averageMaeAtr === null ? "—" : `${result.averageMaeAtr.toFixed(2)} ATR`} />
            <Metric label="avg MFE" value={result.averageMfeAtr === null ? "—" : `${result.averageMfeAtr.toFixed(2)} ATR`} />
            <Metric label="median time to reaction" value={result.medianTimeToReactionCandles === null ? "—" : `${result.medianTimeToReactionCandles} bars`} />
            <Metric label="median survival" value={result.survivalMedianCandles === null ? "—" : `${result.survivalMedianCandles} bars`} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {result.byKind.map((row) => (
              <Badge key={row.kind} tone={row.kind === "support" ? "support" : "resistance"}>
                {row.kind} · {row.samples} samples · {row.rejectionRatePct === null ? "—" : `${row.rejectionRatePct.toFixed(1)}%`} held
              </Badge>
            ))}
          </div>
          <ul className="space-y-0.5 text-[10px] leading-4 text-line-bright">
            {result.limitations.map((limitation, index) => (
              <li key={index}>• {limitation}</li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

type DiagnosticStep = {
  key: string;
  label: string;
  endpoint: string;
  status: "ok" | "empty" | "failed" | "skipped";
  latencyMs: number;
  detail: string;
  rows: number | null;
  errorCode: string | null;
  httpStatus: number | null;
};

type DiagnosticsPayload = {
  ok: boolean;
  error?: string;
  verdict?: string;
  instrument?: { name: string; instrumentKey: string } | null;
  steps?: DiagnosticStep[];
  hints?: string[];
  elapsedMs?: number;
};

export function ConnectionDiagnostics({
  instrumentKey,
  autoRun,
}: {
  instrumentKey: string;
  autoRun?: boolean;
}) {
  const [payload, setPayload] = useState<DiagnosticsPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const response = await apiFetch(`/api/diagnostics?instrument=${encodeURIComponent(instrumentKey)}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(180_000),
      });
      setPayload((await response.json()) as DiagnosticsPayload);
    } catch (error) {
      setPayload({
        ok: false,
        error:
          error instanceof DOMException && error.name === "TimeoutError"
            ? "Diagnostics timed out after 180s — the provider calls did not complete."
            : "Diagnostics request failed.",
      });
    } finally {
      setBusy(false);
    }
  };
  const autoRan = useRef(false);
  useEffect(() => {
    if (autoRun && !autoRan.current && instrumentKey) {
      autoRan.current = true;
      void run();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun, instrumentKey]);

  const steps = payload?.steps ?? [];
  return (
    <Section
      title="Connection diagnostics"
      eyebrow="Every provider call tested individually with your stored token — nothing is hidden"
      right={
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="rounded border border-cyan/40 bg-cyan/10 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-cyan transition hover:bg-cyan/20 disabled:opacity-40"
        >
          {busy ? "testing…" : payload ? "re-run" : "run diagnostics"}
        </button>
      }
    >
      {!payload ? (
        <EmptyState
          title="Run the provider checklist"
          detail="Confirms token scope, instrument master, underlying/futures/expiry resolution, quotes, every candle interval, option contracts, option chain, Greeks and exchange status. Use this whenever the terminal shows less data than expected."
        />
      ) : !payload.ok ? (
        <EmptyState title="Diagnostics could not run" detail={payload.error ?? "Unknown failure"} />
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge tone={payload.verdict?.startsWith("Critical sources available") ? "support" : "resistance"}>{payload.verdict}</Badge>
            <span className="font-mono text-[10px] text-mist">{payload.elapsedMs}ms · {payload.instrument?.name ?? "unresolved"}</span>
          </div>
          <ul className="space-y-1">
            {steps.map((entry) => (
              <li key={entry.key} className="rounded border border-line/60 bg-ink-900/50 px-2 py-1.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[11px] font-medium text-frost">{entry.label}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <StatusBadge status={entry.status === "ok" ? "fresh" : entry.status === "failed" ? "stale" : "missing"} />
                    <span className="font-mono text-[9px] text-line-bright">{entry.latencyMs}ms</span>
                  </div>
                </div>
                <div className="mt-0.5 font-mono text-[9px] uppercase tracking-[0.06em] text-line-bright">{entry.endpoint}</div>
                <p className="mt-0.5 text-[10px] leading-4 text-mist">{entry.detail}</p>
              </li>
            ))}
          </ul>
          <div className="rounded border border-line/70 bg-ink-900/60 p-2">
            <div className="label-xs">what this means</div>
            <ul className="mt-1 space-y-0.5 text-[10px] leading-4 text-mist">
              {payload.hints?.map((hint, index) => (
                <li key={index}>• {hint}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </Section>
  );
}

export function DiagnosticsPanel({ output }: { output: EngineOutput }) {
  const [open, setOpen] = useState(false);
  return (
    <Section
      title="Engine diagnostics"
      eyebrow="Candidate rejection reasons, candle integrity, source health and API budget"
      right={
        <button type="button" onClick={() => setOpen((s) => !s)} className="rounded border border-line bg-ink-800 px-2 py-1 text-[10px] uppercase tracking-[0.1em] text-mist hover:text-frost">
          {open ? "collapse" : "expand"}
        </button>
      }
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Metric label="candidates generated" value={output.diagnostics.candidateCounts.generated} />
        <Metric label="qualified" value={output.diagnostics.candidateCounts.qualified} />
        <Metric label="rejected" value={output.diagnostics.candidateCounts.rejected} />
        <Metric label="computation" value={`${output.diagnostics.computationMs}ms`} sub={`cycle target ${output.diagnostics.engineCycleTargetMs / 1000}s`} />
      </div>
      {open ? (
        <div className="mt-4 space-y-4">
          <div>
            <div className="label-xs">candle integrity</div>
            <div className="table-scroll mt-1 rounded border border-line/70">
              <table className="w-full min-w-[560px] text-[10px]">
                <thead className="bg-ink-850 text-mist">
                  <tr>
                    {["tf", "candles", "completed", "gaps", "dupes", "invalid OHLC", "last"].map((header) => (
                      <th key={header} className="px-2 py-1 text-left font-mono font-normal uppercase tracking-[0.08em]">{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {output.diagnostics.timeframeStats.map((row) => (
                    <tr key={row.timeframe} className="border-t border-line/40">
                      <td className="px-2 py-1 font-mono text-frost">{row.timeframe}</td>
                      <td className="px-2 py-1 font-mono text-mist">{row.candles}</td>
                      <td className="px-2 py-1 font-mono text-mist">{row.completedCandles}</td>
                      <td className={`px-2 py-1 font-mono ${row.missingIntervals > 0 ? "text-amber" : "text-mist"}`}>{row.missingIntervals}</td>
                      <td className="px-2 py-1 font-mono text-mist">{row.duplicateTimestamps}</td>
                      <td className="px-2 py-1 font-mono text-mist">{row.invalidOhlc}</td>
                      <td className="px-2 py-1 font-mono text-mist">{formatTimestamp(row.lastTimestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-1 font-mono text-[10px] text-line-bright">
              ATR14 · 1m {formatPrice(output.diagnostics.atr.m1)} · 5m {formatPrice(output.diagnostics.atr.m5)} · 15m {formatPrice(output.diagnostics.atr.m15)} · 1D {formatPrice(output.diagnostics.atr.m1d)}
            </p>
          </div>
          <div>
            <div className="label-xs">candidate rejection funnel</div>
            <ul className="mt-1 space-y-0.5 text-[10px] leading-4 text-mist">
              {output.diagnostics.rejectionReasons.length === 0 ? <li>No candidates were rejected in this evaluation.</li> : null}
              {output.diagnostics.rejectionReasons.map((reason) => (
                <li key={reason.reason}>• {reason.reason} — <span className="font-mono text-frost">{reason.count}</span></li>
              ))}
            </ul>
          </div>
          <div>
            <div className="label-xs">provider sources (this run)</div>
            <ul className="mt-1 space-y-1">
              {output.diagnostics.sources.map((source, index) => (
                <li key={`${source.endpoint}-${index}`} className="rounded border border-line/60 bg-ink-900/50 px-2 py-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[10px] text-frost">{source.endpoint}</span>
                    <Badge tone={source.ok ? "support" : "resistance"}>{source.ok ? "ok" : "failed"}</Badge>
                  </div>
                  <div className="mt-0.5 flex justify-between font-mono text-[9px] text-mist">
                    <span>source ts {formatTimestamp(source.sourceTimestamp)}</span>
                    <span>rows {source.rows ?? "—"}</span>
                  </div>
                  {source.error ? <p className="mt-0.5 text-[9px] leading-4 text-resistance">{source.error}</p> : null}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div className="label-xs">engine notes & limitations</div>
            <ul className="mt-1 space-y-0.5 text-[10px] leading-4 text-mist">
              {output.diagnostics.notes.map((note, index) => (
                <li key={index}>• {note}</li>
              ))}
            </ul>
          </div>
          <div>
            <div className="label-xs">zone set (qualified candidates)</div>
            <div className="table-scroll mt-1 max-h-56 overflow-y-auto rounded border border-line/70">
              <table className="w-full min-w-[520px] text-[10px]">
                <thead className="sticky top-0 bg-ink-850 text-mist">
                  <tr>
                    {["side", "tf", "zone", "score", "touches", "slot", "anchor"].map((header) => (
                      <th key={header} className="px-2 py-1 text-left font-mono font-normal uppercase tracking-[0.08em]">{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {output.zones.map((zone) => (
                    <tr key={zone.id} className="border-t border-line/40">
                      <td className={`px-2 py-1 font-mono ${zone.kind === "support" ? "text-support" : "text-resistance"}`}>{zone.kind}</td>
                      <td className="px-2 py-1 font-mono text-mist">{zone.timeframe}</td>
                      <td className="px-2 py-1 font-mono text-frost">{formatPrice(zone.low)}–{formatPrice(zone.high)}</td>
                      <td className="px-2 py-1 font-mono text-frost">{zone.score === null ? "—" : zone.score.toFixed(1)}</td>
                      <td className="px-2 py-1 font-mono text-mist">{zone.touches}</td>
                      <td className="px-2 py-1 font-mono text-mist">{zone.selection ?? "unselected"}</td>
                      <td className="px-2 py-1 font-mono text-mist">{formatTimestamp(zone.anchorTs)}</td>
                    </tr>
                  ))}
                  {output.zones.length === 0 ? <tr><td colSpan={7} className="px-2 py-2 text-mist">No qualified zones — see rejection funnel above.</td></tr> : null}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}
    </Section>
  );
}
