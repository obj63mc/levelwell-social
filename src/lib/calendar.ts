// Calendar arithmetic stays in local time: adding days as milliseconds drifts an
// hour across a DST boundary and would move posts onto the wrong day.
export const startOfMonth = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), 1);
export const addMonths = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth() + n, 1);
export const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// Doubles as a note's `date`, so it must be the zero-padded YYYY-MM-DD the backend stores.
export const dayKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const parseDayKey = (key: string): Date => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
};

// Mirrors MIN_LEAD_MS in convex/posts.ts, which refuses anything sooner.
const MIN_LEAD_MS = 60 * 1000;

/** The same wall-clock time on another day: moving a post changes its date, never its time. */
export function moveToDay(at: number, day: string): number {
  const from = new Date(at);
  const to = parseDayKey(day);
  return new Date(
    to.getFullYear(),
    to.getMonth(),
    to.getDate(),
    from.getHours(),
    from.getMinutes(),
    from.getSeconds(),
    from.getMilliseconds(),
  ).getTime();
}

export type Movable = { kind: "note" } | { kind: "post"; scheduledAt: number };

/** Notes go on any day; a post only where its kept time is still far enough ahead to be queued. */
export function canMoveTo(item: Movable, day: string, now: number): boolean {
  if (item.kind === "note") return true;
  return moveToDay(item.scheduledAt, day) >= now + MIN_LEAD_MS;
}
