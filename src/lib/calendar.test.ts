import { describe, expect, test } from "vitest";
import { canMoveTo, moveToDay } from "./calendar";

const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).getTime();

describe("moveToDay", () => {
  test("keeps the time of day and changes only the date", () => {
    const moved = new Date(moveToDay(at(2026, 12, 18, 14, 30), "2026-12-22"));
    expect([moved.getFullYear(), moved.getMonth(), moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([2026, 11, 22, 14, 30]);
  });

  test("crosses month and year boundaries", () => {
    const moved = new Date(moveToDay(at(2026, 12, 31, 23, 0), "2027-01-02"));
    expect([moved.getFullYear(), moved.getMonth(), moved.getDate(), moved.getHours()]).toEqual([2027, 0, 2, 23]);
  });

  test("keeps the wall-clock time across a DST change", () => {
    // Whatever the test machine's zone, the local hour survives the move.
    const moved = new Date(moveToDay(at(2026, 3, 1, 9, 15), "2026-03-15"));
    expect([moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([15, 9, 15]);
  });
});

describe("canMoveTo", () => {
  const now = at(2026, 12, 18, 12, 0);

  test("notes can go to any day, past ones included", () => {
    expect(canMoveTo({ kind: "note" }, "2026-12-01", now)).toBe(true);
  });

  test("a post can't land on a past day or a time that has already gone by today", () => {
    expect(canMoveTo({ kind: "post", scheduledAt: at(2026, 12, 22, 14, 0) }, "2026-12-17", now)).toBe(false);
    expect(canMoveTo({ kind: "post", scheduledAt: at(2026, 12, 22, 9, 0) }, "2026-12-18", now)).toBe(false);
    expect(canMoveTo({ kind: "post", scheduledAt: at(2026, 12, 22, 12, 0) }, "2026-12-18", now)).toBe(false);
    expect(canMoveTo({ kind: "post", scheduledAt: at(2026, 12, 22, 14, 0) }, "2026-12-18", now)).toBe(true);
    expect(canMoveTo({ kind: "post", scheduledAt: at(2026, 12, 18, 14, 0) }, "2026-12-29", now)).toBe(true);
  });
});
