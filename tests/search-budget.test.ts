import { describe, expect, test } from "bun:test";
import { TargetSearchBudget } from "../src/lib/server/search-budget";

describe("per-target metadata search budgets", () => {
  test("a season waiting behind other seasons retains its retry budget", () => {
    let now = 0;
    const budget = new TargetSearchBudget(60, () => now);
    const finishFirst = budget.start("season-1");
    now = 20_000;
    finishFirst();
    for (let season = 2; season <= 12; season += 1) {
      const finish = budget.start(`season-${season}`);
      now += 20_000;
      finish();
    }
    expect(budget.remainingSeconds("season-1")).toBe(40);
    const finishRetry = budget.start("season-1");
    now += 15_000;
    finishRetry();
    expect(budget.elapsedSeconds("season-1")).toBe(35);
    expect(budget.remainingSeconds("season-1")).toBe(25);
  });

  test("overlapping candidates share active time and time out while running", () => {
    let now = 0;
    const budget = new TargetSearchBudget(60, () => now);
    const first = budget.start("season");
    now = 10_000;
    const second = budget.start("season");
    now = 20_000;
    first();
    now = 30_000;
    expect(budget.remainingSeconds("season")).toBe(30);
    second();
    second(); // A repeated cleanup must not reopen or double-charge a lease.
    now = 300_000;
    expect(budget.remainingSeconds("season")).toBe(30);
    const last = budget.start("season");
    now += 40_000;
    expect(budget.remainingSeconds("season")).toBe(0);
    last();
    expect(budget.remainingSeconds("unstarted-season")).toBe(60);
  });
});
