export function formatPrice(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-IN", { maximumFractionDigits: digits });
}

export function formatSigned(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
}

export function formatPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

export function formatDateTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  return formatTimestamp(ms);
}

export function timeAgo(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "—";
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function scoreTone(score: number | null): string {
  if (score === null) return "text-mist";
  if (score >= 70) return "text-support";
  if (score >= 50) return "text-cyan";
  if (score >= 30) return "text-amber";
  return "text-resistance";
}

export function statusTone(status: string): string {
  switch (status) {
    case "fresh":
    case "ok":
    case "Strengthening":
    case "High":
      return "text-support border-support/30 bg-support/10";
    case "delayed":
    case "Moderate":
    case "Stable":
      return "text-amber border-amber/30 bg-amber/10";
    case "stale":
    case "missing":
    case "invalid":
    case "Weakening":
    case "Low":
      return "text-resistance border-resistance/30 bg-resistance/10";
    default:
      return "text-mist border-line bg-ink-800";
  }
}

export function truncate(value: string, length = 120): string {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}
