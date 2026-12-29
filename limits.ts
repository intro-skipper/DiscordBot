// Longest question sent to the model
export const MAX_QUESTION_LENGTH = 2000;

// Minimum time between two questions from the same user
const USER_COOLDOWN_MS = 10_000;

// Most questions answered at the same time, across all users
const MAX_CONCURRENT_REQUESTS = 5;

export type LimitResult =
  | { allowed: true; release: () => void }
  | { allowed: false; reason: "cooldown" | "busy" };

// Every question is a billed request, so limit how fast they can be asked
export class RequestLimiter {
  private active = 0;
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly cooldownMs = USER_COOLDOWN_MS,
    private readonly maxConcurrent = MAX_CONCURRENT_REQUESTS
  ) {}

  // Call `release` once the question has been handled. Developers answering on
  // someone's behalf can skip that user's cooldown, but not the global cap.
  tryAcquire(userId: string, options: { skipCooldown?: boolean } = {}): LimitResult {
    const now = Date.now();
    for (const [id, expiry] of this.cooldowns) {
      if (expiry <= now) this.cooldowns.delete(id);
    }

    if (!options.skipCooldown && this.cooldowns.has(userId)) {
      return { allowed: false, reason: "cooldown" };
    }
    if (this.active >= this.maxConcurrent) {
      return { allowed: false, reason: "busy" };
    }

    if (!options.skipCooldown) this.cooldowns.set(userId, now + this.cooldownMs);
    this.active++;

    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.active--;
      },
    };
  }
}
