/**
 * Largest value seen over a sliding time window. A gap between samples longer than `maxGapMs`
 * starts the window over, since the maximum could have been in the gap.
 */
export class MaxWindow {
	private samples: { t: number; v: number }[] = [];
	private firstAt: number | null = null;
	private lastAt = 0;

	constructor(
		private readonly windowMs: number,
		private readonly maxGapMs: number,
	) {}

	push(t: number, v: number): void {
		if (t - this.lastAt > this.maxGapMs) this.clear();
		this.lastAt = t;
		// Older samples that are no larger can never be the maximum again.
		while ((this.samples.at(-1)?.v ?? Infinity) <= v) this.samples.pop();
		this.samples.push({ t, v });
		this.firstAt ??= t;
		while ((this.samples[0]?.t ?? Infinity) <= t - this.windowMs)
			this.samples.shift();
	}

	/** Null until a sample has been pushed. */
	max(): number | null {
		return this.samples[0]?.v ?? null;
	}

	/** Whether samples have been collected for at least the whole window. */
	full(now: number): boolean {
		return this.firstAt !== null && now - this.firstAt >= this.windowMs;
	}

	clear(): void {
		this.samples = [];
		this.firstAt = null;
	}
}
