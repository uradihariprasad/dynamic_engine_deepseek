import type { ReactNode } from "react";
import type { PillarScore } from "@/lib/engine/types";
import { statusTone } from "@/lib/ui/format";

export function Badge({
  children,
  tone = "neutral",
  className = "",
}: {
  children: ReactNode;
  tone?: "neutral" | "support" | "resistance" | "cyan" | "amber";
  className?: string;
}) {
  const tones: Record<string, string> = {
    neutral: "border-line-bright/60 bg-ink-800 text-mist",
    support: "border-support/35 bg-support/10 text-support",
    resistance: "border-resistance/35 bg-resistance/10 text-resistance",
    cyan: "border-cyan/35 bg-cyan/10 text-cyan",
    amber: "border-amber/35 bg-amber/10 text-amber",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em] ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em] ${statusTone(status)}`}>
      {status}
    </span>
  );
}

export function Metric({
  label,
  value,
  sub,
  valueClass = "text-frost",
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  valueClass?: string;
}) {
  return (
    <div className="min-w-0">
      <div className="label-xs">{label}</div>
      <div className={`tabular mt-1 break-words text-[13px] font-medium leading-tight sm:text-sm ${valueClass}`}>{value}</div>
      {sub ? <div className="mt-0.5 text-[11px] leading-4 text-mist">{sub}</div> : null}
    </div>
  );
}

export function Section({
  title,
  eyebrow,
  right,
  children,
  className = "",
  id,
}: {
  title: string;
  eyebrow?: string;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={`panel overflow-hidden ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line/80 bg-ink-900/60 px-3 py-2.5 sm:px-4 sm:py-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-frost">{title}</h2>
          {eyebrow ? <p className="mt-0.5 text-[11px] leading-4 text-mist">{eyebrow}</p> : null}
        </div>
        {right}
      </header>
      <div className="p-3 sm:p-4">{children}</div>
    </section>
  );
}

export function Bar({ value, max, tone = "cyan" }: { value: number; max: number; tone?: "cyan" | "support" | "resistance" | "amber" }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  const tones: Record<string, string> = {
    cyan: "bg-cyan",
    support: "bg-support",
    resistance: "bg-resistance",
    amber: "bg-amber",
  };
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-700">
      <div className={`h-full rounded-full ${tones[tone]}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function PillarBars({ pillars }: { pillars: PillarScore[] }) {
  const tones = ["cyan", "support", "amber", "resistance"] as const;
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-2">
      {pillars.map((pillar, index) => {
        const normalized = pillar.maxAvailable > 0 ? (pillar.awardedAvailable / pillar.maxAvailable) * pillar.max : null;
        return (
          <div key={pillar.key}>
            <div className="flex items-center justify-between gap-2">
              <span className="label-xs">{pillar.label.split(" ")[0]}</span>
              <span className="tabular text-[11px] text-mist">
                {normalized === null ? "—" : normalized.toFixed(1)}
                <span className="text-line-bright">/{pillar.max}</span>
              </span>
            </div>
            <div className="mt-1">
              <Bar value={normalized ?? 0} max={pillar.max} tone={tones[index] ?? "cyan"} />
            </div>
            <div className="mt-0.5 text-[10px] text-mist/70">
              coverage {Math.round(pillar.coveragePct)}%
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="rounded-lg border border-dashed border-line-bright/70 bg-ink-900/40 p-4">
      <div className="text-xs font-semibold uppercase tracking-[0.14em] text-amber">{title}</div>
      <p className="mt-1.5 text-[12px] leading-5 text-mist">{detail}</p>
    </div>
  );
}

export function KeyValue({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="divide-y divide-line/60">
      {rows.map((row) => (
        <div key={row.label} className="flex items-start justify-between gap-3 py-1.5">
          <dt className="text-[11px] leading-4 text-mist">{row.label}</dt>
          <dd className="tabular text-right text-[11px] leading-4 text-frost">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function BrandMark({ className = "h-7 w-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="de-grad" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#35e0d0" />
          <stop offset="100%" stopColor="#3ddc97" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="8" fill="#0b1218" stroke="#1e2c38" />
      <path d="M7 22 L12 15 L16 19 L25 8" fill="none" stroke="url(#de-grad)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="12" cy="15" r="1.6" fill="#35e0d0" />
      <circle cx="16" cy="19" r="1.6" fill="#3ddc97" />
      <path d="M7 26 H25" stroke="#1e2c38" strokeWidth="1.4" strokeDasharray="2 3" />
    </svg>
  );
}
