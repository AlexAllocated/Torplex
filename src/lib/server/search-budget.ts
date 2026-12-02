/** Count time while this target has inspections in flight, excluding queue wait.
 * Concurrent inspections of one target share elapsed time rather than charging
 * it once per candidate.
 */
export class TargetSearchBudget {
  private targets = new Map<string, { elapsedMs: number; active: number; startedAt: number }>();

  constructor(private limitSeconds: number, private now: () => number = Date.now) {}

  elapsedSeconds(targetId: string) {
    const target = this.targets.get(targetId);
    if (!target) return 0;
    return (target.elapsedMs + (target.active ? this.now() - target.startedAt : 0)) / 1000;
  }

  remainingSeconds(targetId: string) {
    return Math.max(0, this.limitSeconds - this.elapsedSeconds(targetId));
  }

  start(targetId: string) {
    let target = this.targets.get(targetId);
    if (!target) {
      target = { elapsedMs: 0, active: 0, startedAt: 0 };
      this.targets.set(targetId, target);
    }
    if (!target.active) target.startedAt = this.now();
    target.active += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      target.active -= 1;
      if (!target.active) target.elapsedMs += this.now() - target.startedAt;
    };
  }
}
