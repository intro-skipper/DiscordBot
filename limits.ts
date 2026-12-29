// Longest question sent to the model
export const MAX_QUESTION_LENGTH = 2000;

// Minimum time between two questions from the same user
const USER_COOLDOWN_MS = 10_000;

// Most questions answered at the same time, across all users
const MAX_CONCURRENT_REQUESTS = 5;

export type LimitResult =
  | { allowed: true; release: (answered: boolean) => void }
  // `notify` is false if the user was already told recently
  | { allowed: false; reason: "cooldown" | "busy"; notify: boolean };

// Every question is a billed request, so limit how fast they can be asked
export class RequestLimiter {
  private active = 0;
  // User ID -> when the cooldown ends, and when they may be sent another notice
  private readonly cooldowns = new Map<string, number>();
  private readonly notices = new Map<string, number>();

  constructor(
    private readonly cooldownMs = USER_COOLDOWN_MS,
    private readonly maxConcurrent = MAX_CONCURRENT_REQUESTS
  ) {}

  // Call `release` once the question has been handled. If it went unanswered,
  // the user may retry right away. Developers answering on someone's behalf can
  // skip that user's cooldown, but not the global cap.
  tryAcquire(userId: string, options: { skipCooldown?: boolean } = {}): LimitResult {
    const now = Date.now();
    for (const map of [this.cooldowns, this.notices]) {
      for (const [id, expiry] of map) {
        if (expiry <= now) map.delete(id);
      }
    }

    if (!options.skipCooldown && this.cooldowns.has(userId)) {
      return this.reject(userId, "cooldown", now);
    }
    if (this.active >= this.maxConcurrent) {
      return this.reject(userId, "busy", now);
    }

    const cooldownEnd = now + this.cooldownMs;
    if (!options.skipCooldown) this.cooldowns.set(userId, cooldownEnd);
    this.active++;

    let released = false;
    return {
      allowed: true,
      release: (answered) => {
        if (released) return;
        released = true;
        this.active--;
        // Leave a cooldown that a later question has started
        if (!answered && !options.skipCooldown && this.cooldowns.get(userId) === cooldownEnd) {
          this.cooldowns.delete(userId);
        }
      },
    };
  }

  private reject(userId: string, reason: "cooldown" | "busy", now: number): LimitResult {
    const notify = !this.notices.has(userId);
    if (notify) this.notices.set(userId, now + this.cooldownMs);
    return { allowed: false, reason, notify };
  }
}
