// Longest question sent to the model
export const MAX_QUESTION_LENGTH = 2000;

// Minimum time between two questions from the same user
const USER_COOLDOWN_MS = 10_000;

// Small talk is often followed by a real question, so it only blocks the user
// until this long after the reply
const SMALL_TALK_COOLDOWN_MS = 3_000;

// Most questions answered at the same time, across all users
const MAX_CONCURRENT_REQUESTS = 5;

// Most to spend on Claude per day (UTC), across all users
const DAILY_BUDGET_USD = 1;

// How often a question may be sent to Claude: once, plus one retry
export const MAX_ATTEMPTS = 2;

// More than one attempt can cost. Enough for all attempts is set aside for each
// question in progress, so together they can't exceed the daily budget.
export const MAX_ATTEMPT_COST_USD = 0.0075;
export const MAX_QUESTION_COST_USD = MAX_ATTEMPTS * MAX_ATTEMPT_COST_USD;

const DAY_MS = 24 * 60 * 60 * 1000;

// Adds up what the replies cost. The total is kept in memory, so a restart resets it.
export class DailyBudget {
  private day = 0;
  private spent = 0;
  private warned = false;

  constructor(private readonly limitUsd = DAILY_BUDGET_USD) {}

  add(costUsd: number): void {
    this.startNewDay();
    this.spent += costUsd;
  }

  canAfford(costUsd: number): boolean {
    this.startNewDay();
    if (this.spent + costUsd <= this.limitUsd) return true;
    if (!this.warned) {
      this.warned = true;
      console.warn(`Daily budget of $${this.limitUsd} reached, not taking more questions for now`);
    }
    return false;
  }

  // When the next day starts (Unix time in milliseconds)
  get resetsAt(): number {
    return (Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS;
  }

  private startNewDay(): void {
    const today = Math.floor(Date.now() / DAY_MS);
    if (today === this.day) return;
    this.day = today;
    this.spent = 0;
    this.warned = false;
  }
}

// Shared by the Claude client, which adds costs, and the request limiter
export const dailyBudget = new DailyBudget();

export type LimitReason = "cooldown" | "busy" | "budget";

export type LimitResult =
  | { allowed: true; release: (answered: boolean, smallTalk?: boolean) => void }
  // `notify` is false if the user was already told recently
  | { allowed: false; reason: LimitReason; notify: boolean };

// Every question is a billed request, so limit how fast they can be asked
export class RequestLimiter {
  private active = 0;
  // User ID -> when the cooldown ends, and when they may be sent another notice
  private readonly cooldowns = new Map<string, number>();
  private readonly notices = new Map<string, number>();
  // Kept apart, as these last until midnight and must not silence the other notices
  private readonly budgetNotices = new Map<string, number>();

  constructor(
    private readonly cooldownMs = USER_COOLDOWN_MS,
    private readonly maxConcurrent = MAX_CONCURRENT_REQUESTS,
    private readonly budget = dailyBudget
  ) {}

  // Call `release` once the question has been handled. If it went unanswered
  // (`answered` is false), the user may ask again right away. After small
  // talk they may do so sooner than after a question. Developers
  // answering on someone's behalf can skip that user's cooldown, but not the
  // global caps.
  tryAcquire(userId: string, options: { skipCooldown?: boolean } = {}): LimitResult {
    const now = Date.now();
    for (const map of [this.cooldowns, this.notices, this.budgetNotices]) {
      for (const [id, expiry] of map) {
        if (expiry <= now) map.delete(id);
      }
    }

    if (!options.skipCooldown && this.cooldowns.has(userId)) {
      return this.reject(userId, "cooldown", now + this.cooldownMs);
    }
    if (this.active >= this.maxConcurrent) {
      return this.reject(userId, "busy", now + this.cooldownMs);
    }

    // Count the questions in progress too, as their costs are not known yet
    if (!this.budget.canAfford((this.active + 1) * MAX_QUESTION_COST_USD)) {
      // Tell each user only once a day
      return this.reject(userId, "budget", this.budget.resetsAt);
    }

    const cooldownEnd = now + this.cooldownMs;
    if (!options.skipCooldown) this.cooldowns.set(userId, cooldownEnd);
    this.active++;

    let released = false;
    return {
      allowed: true,
      release: (answered, smallTalk = false) => {
        if (released) return;
        released = true;
        this.active--;
        // Leave a cooldown that a later question has started
        if (options.skipCooldown || this.cooldowns.get(userId) !== cooldownEnd) return;
        if (!answered) {
          this.cooldowns.delete(userId);
        } else if (smallTalk) {
          this.cooldowns.set(userId, Math.min(cooldownEnd, Date.now() + SMALL_TALK_COOLDOWN_MS));
        }
      },
    };
  }

  private reject(userId: string, reason: LimitReason, noticeExpiry: number): LimitResult {
    const notices = reason === "budget" ? this.budgetNotices : this.notices;
    const notify = !notices.has(userId);
    if (notify) notices.set(userId, noticeExpiry);
    return { allowed: false, reason, notify };
  }
}
