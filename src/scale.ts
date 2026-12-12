// turns per-bar numbers into yearly ones

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

let barsPerYear: number | null = null; // null if we can't read the dates

// date, date + time or unix time
function parseTime(text: string): number {
  const t = text.trim();
  if (/^\d{10}$/.test(t)) return Number(t) * 1000;
  if (/^\d{13}$/.test(t)) return Number(t);
  return Date.parse(t);
}

// bars per year from the data
export function setBarsPerYear(first: string | null, last: string | null, rows: number): number | null {
  const years = (parseTime(last ?? "") - parseTime(first ?? "")) / YEAR_MS;
  barsPerYear = years > 0 ? (rows - 1) / years : null; // nan is not > 0
  return barsPerYear;
}

// for sharpe and volatility
export const annualise = (perBar: number) => perBar * Math.sqrt(barsPerYear ?? 1);

// how much time the bars cover, e.g. "10.5 days"
export function barsToTime(bars: number): string {
  if (barsPerYear === null) return "";
  const days = (bars / barsPerYear) * 365.25;
  const show = (x: number, unit: string) => {
    const rounded = Number(x.toFixed(1));
    return `${rounded.toLocaleString()} ${unit}${rounded === 1 ? "" : "s"}`;
  };

  if (days >= 365) return show(days / 365.25, "year");
  if (days >= 60) return show(days / 30.44, "month");
  if (days >= 2) return show(days, "day");
  if (days >= 1 / 12) return show(days * 24, "hour");
  return show(days * 24 * 60, "minute");
}

// label for annualised numbers
export const scaleName = () => (barsPerYear === null ? "per bar" : "annualised");
