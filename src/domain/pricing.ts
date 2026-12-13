/** Deterministic integer-cents pricing. No floating point anywhere in money paths. */
export const RELIABILITY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * V2 rule R2: day value = floor(max/30); the leftover cents go one each to the FIRST days.
 * Always sums to exactly max.
 */
export function allocateDaily(maxCents: number, days = RELIABILITY_DAYS): number[] {
  if (!Number.isSafeInteger(maxCents) || maxCents <= 0) throw new Error('maxCents must be a positive integer');
  if (maxCents > 2_000_000_000) throw new Error('maxCents exceeds supported range');
  const base = Math.floor(maxCents / days), extra = maxCents % days;
  return Array.from({ length: days }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface DayWindow { dayIndex: number; start: Date; end: Date; }
/** 30 consecutive 24-hour UTC windows anchored on the production deployment instant (never local-time day math). */
export function buildWindows(deployedAt: Date, days = RELIABILITY_DAYS): DayWindow[] {
  const t0 = deployedAt.getTime();
  if (Number.isNaN(t0)) throw new Error('invalid deployment time');
  return Array.from({ length: days }, (_, i) => ({ dayIndex: i + 1, start: new Date(t0 + i * DAY_MS), end: new Date(t0 + (i + 1) * DAY_MS) }));
}

/** Half-open interval overlap: [aStart,aEnd) ∩ [bStart,bEnd) has positive length. A zero-length touch at a boundary is NOT an overlap. */
export function overlaps(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();
}

/**
 * Supported billing currencies. All are two-decimal currencies, so every amount stays an integer count of minor units
 * (cents / euro cents / pence) and 1 meter unit = 1 minor unit. Zero-decimal (JPY) or three-decimal (KWD) currencies are
 * deliberately excluded: they would need a different unit scale.
 */
export const CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
export type Currency = (typeof CURRENCIES)[number];
const SYMBOL: Record<Currency, string> = { USD: '$', EUR: '€', GBP: '£' };
export const fmtMoney = (minor: number, currency: Currency = 'USD') =>
  `${minor < 0 ? '-' : ''}${SYMBOL[currency]}${(Math.abs(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtUsd = (cents: number) => fmtMoney(cents, 'USD');
