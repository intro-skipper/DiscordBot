import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DailyBudget, dailyBudget, MAX_ATTEMPT_COST_USD, MAX_QUESTION_COST_USD, RequestLimiter } from "./limits";

const originalApiKey = process.env.ANTHROPIC_API_KEY;
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
process.env.ANTHROPIC_API_KEY = "test-key";

let respond: () => Response | Promise<Response>;
let requests: { model: string; system: { text: string }[]; messages: { role: string; content: string }[] }[];
let failingManifests: Set<string>;
let emptyManifests: Set<string>;

const reply = (answer: string | null, stop_reason = "end_turn", smallTalk = false) => () => Response.json({
  model: "claude-haiku-5-5",
  stop_reason,
  content: [{ type: "thinking", thinking: "", signature: "" }, ...(answer === null ? [] : [{ type: "text", text: JSON.stringify({ smallTalk, answer }) }])],
  usage: { input_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 200 },
});

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/v1/messages")) {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const aborted = new Promise<never>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    return Promise.race([respond(), aborted]);
  }
  const folder = url.match(/@master\/([^/]+)\//)?.[1] ?? "";
  if (failingManifests.has(folder)) return new Response("down", { status: 503 });
  if (emptyManifests.has(folder)) return Response.json([]);
  return Response.json([{
    name: "Intro Skipper",
    versions: [{ version: "1.0.0.0", targetAbi: folder === "12.0" ? "12.4.0.0" : `${folder}.1.0`, timestamp: "2026-01-01T00:00:00Z" }],
  }]);
}) as unknown as typeof fetch;

const claude: typeof import("./claude") = await import("./claude?reliability" as string);
const versions: typeof import("./versions") = await import("./versions?reliability" as string);

// Ask a question and post the answer, as the bot does
async function askAndPost(question: string, conversationId: string): Promise<void> {
  (await claude.askFAQ("faq", question, conversationId))?.remember();
}

beforeEach(() => {
  respond = reply("default answer");
  requests = [];
  failingManifests = new Set();
  emptyManifests = new Set();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalApiKey;
});

describe("askFAQ failures", () => {
  const networkError = () => { throw new TypeError("connection reset"); };
  const serverError = () => new Response("nope", { status: 500 });
  const failures: Record<string, () => Response> = {
    "a network error": networkError,
    "an HTTP error": serverError,
    "an empty answer": reply(""),
    "an answer without text": reply(null),
    "a cut-off answer": reply("partial", "max_tokens"),
  };

  for (const [name, failure] of Object.entries(failures)) {
    test(`rejects after ${name}`, async () => {
      respond = failure;
      await expect(claude.askFAQ("faq", "question")).rejects.toThrow();
    });
  }

  for (const [name, failure] of Object.entries({ networkError, serverError })) {
    test(`retries once after a ${name}`, async () => {
      respond = () => {
        respond = reply("second try");
        return failure();
      };
      expect((await claude.askFAQ("faq", "question"))?.answer).toBe("second try");
    });
  }
});

test("history always starts with a user message", async () => {
  for (let i = 1; i <= 8; i++) await askAndPost(`question ${i}`, "conversation");
  for (const { messages } of requests) {
    expect(messages[0]?.role).toBe("user");
    expect(messages.length).toBeLessThanOrEqual(10);
  }
  expect(requests.at(-1)?.messages.at(-1)?.content).toBe("question 8");
});

test("an answer that was not posted stays out of the history", async () => {
  await claude.askFAQ("faq", "not delivered", "undelivered");
  await claude.askFAQ("faq", "next", "undelivered");
  expect(requests.at(-1)?.messages.map((m) => m.content)).toEqual(["next"]);
});

test("passes on whether a message was small talk", async () => {
  expect((await claude.askFAQ("faq", "question"))?.smallTalk).toBe(false);
  respond = reply("Hello!", "end_turn", true);
  expect(await claude.askFAQ("faq", "hi")).toMatchObject({ answer: "Hello!", smallTalk: true });
});

test("a safety refusal gets no answer, stays out of the history and is billed", async () => {
  const add = spyOn(dailyBudget, "add");
  respond = reply(null, "refusal");
  expect(await claude.askFAQ("faq", "declined", "refusal")).toBeNull();
  expect(add.mock.calls).toEqual([[expect.closeTo(0.000335, 9)]]);
  add.mockRestore();
  respond = reply("default answer");
  await claude.askFAQ("faq", "real question", "refusal");
  expect(requests.at(-1)?.messages.map((m) => m.content)).toEqual(["real question"]);
});

test("an attempt that timed out counts towards the budget even if the retry succeeds", async () => {
  const add = spyOn(dailyBudget, "add");
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: () => void, ms?: number) =>
    originalSetTimeout(handler, ms === 45_000 ? 20 : ms)) as typeof setTimeout;
  try {
    respond = () => {
      globalThis.setTimeout = originalSetTimeout;
      respond = reply("second try");
      return new Promise(() => {}); // Never answers
    };
    expect((await claude.askFAQ("faq", "question"))?.answer).toBe("second try");
    expect(add.mock.calls.map(([cost]) => cost)).toEqual([MAX_ATTEMPT_COST_USD, expect.closeTo(0.000335, 9)]);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    add.mockRestore();
  }
});

test("a long rate-limit wait is cut short", async () => {
  const add = spyOn(dailyBudget, "add");
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => originalTimeout.call(AbortSignal, ms === 90_000 ? 50 : ms);
  try {
    respond = () => new Response("slow down", { status: 429, headers: { "retry-after": "600" } });
    await expect(claude.askFAQ("faq", "question")).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(add).not.toHaveBeenCalled(); // Rejected requests are not billed
  } finally {
    AbortSignal.timeout = originalTimeout;
    add.mockRestore();
  }
});

test("a question cut inside an emoji is sent as valid text", async () => {
  await claude.askFAQ("faq", "why? 😀".slice(0, 6));
  expect(requests[0]?.messages[0]?.content).toBe("why? \ufffd");
});

test("overlapping questions stay in the history in the order they were asked", async () => {
  let finishFirst = (_: Response) => {};
  respond = () => new Promise((resolve) => { finishFirst = resolve; });
  const first = askAndPost("first", "overlap");
  while (requests.length === 0) await Bun.sleep(1);
  respond = reply("default answer");
  await askAndPost("second", "overlap");
  finishFirst(reply("first answer")());
  await first;
  await askAndPost("third", "overlap");
  expect(requests.at(-1)?.messages.map((m) => m.content)).toEqual([
    "first", "first answer", "second", "default answer", "third",
  ]);
});

test("the prompt recommends a release the plugin supports", async () => {
  await claude.askFAQ("faq", "question");
  expect(requests[0]?.system[0]?.text).toContain("the newest Jellyfin 12 release (12.4.0 or newer)");
});

test("reports token use and cost, including cached tokens", async () => {
  const result = await claude.askFAQ("faq", "question");
  expect(result?.tokens).toEqual({ prompt: 11_100, completion: 200, total: 11_300, cached: 10_000 });
  expect(result?.cost).toBeCloseTo(0.000335, 9);
});

test("a failed manifest fetch keeps the last good version", async () => {
  const lines = async () => (await versions.getSupportedVersions()).map((v) => v.jellyfinVersion);
  expect(await lines()).toEqual(["12", "10.11", "10.10"]);
  failingManifests.add("12.0");
  Date.now = () => originalNow() + 2 * 60 * 60 * 1000;
  expect(await lines()).toEqual(["12", "10.11", "10.10"]);

  // Once a manifest drops the plugin, its old entry must not come back
  const hours = (n: number) => { Date.now = () => originalNow() + n * 60 * 60 * 1000; };
  failingManifests.clear();
  emptyManifests.add("12.0");
  hours(4);
  expect(await lines()).toEqual(["10.11", "10.10"]);
  emptyManifests.clear();
  failingManifests.add("12.0");
  hours(4.02); // just over a minute later: incomplete data is not kept for an hour
  expect(await lines()).toEqual(["10.11", "10.10"]);
  failingManifests.clear();
  hours(4.04);
  expect(await lines()).toEqual(["12", "10.11", "10.10"]);
  Date.now = originalNow;
});

describe("RequestLimiter", () => {
  test("stops at the daily budget and starts again the next day", () => {
    const day = Date.UTC(2026, 0, 1);
    try {
      Date.now = () => day + 60_000;
      const budget = new DailyBudget(1);
      const limiter = new RequestLimiter(0, 10, budget);
      budget.add(1 - 1.5 * MAX_QUESTION_COST_USD);
      const first = limiter.tryAcquire("a");
      expect(first.allowed).toBe(true);
      // Only half a question's worth is left while the first is in progress
      expect(limiter.tryAcquire("c")).toEqual({ allowed: false, reason: "budget", notify: true });
      if (first.allowed) first.release(true);
      budget.add(MAX_QUESTION_COST_USD);
      expect(limiter.tryAcquire("a", { skipCooldown: true })).toEqual({ allowed: false, reason: "budget", notify: true });
      Date.now = () => day + 23 * 60 * 60 * 1000;
      expect(limiter.tryAcquire("a")).toEqual({ allowed: false, reason: "budget", notify: false });
      expect(limiter.tryAcquire("b")).toEqual({ allowed: false, reason: "budget", notify: true });
      Date.now = () => day + 24 * 60 * 60 * 1000;
      expect(limiter.tryAcquire("a").allowed).toBe(true);
    } finally {
      Date.now = originalNow;
    }
  });

  test("applies the cooldown per user, unless skipped", () => {
    const limiter = new RequestLimiter(60_000, 10);
    expect(limiter.tryAcquire("a").allowed).toBe(true);
    expect(limiter.tryAcquire("a")).toEqual({ allowed: false, reason: "cooldown", notify: true });
    expect(limiter.tryAcquire("a")).toEqual({ allowed: false, reason: "cooldown", notify: false });
    expect(limiter.tryAcquire("b").allowed).toBe(true);
    expect(limiter.tryAcquire("a", { skipCooldown: true }).allowed).toBe(true);
  });

  test("a budget notice does not silence later cooldown notices", () => {
    const limiter = new RequestLimiter(60_000, 10, new DailyBudget(1.5 * MAX_QUESTION_COST_USD));
    const first = limiter.tryAcquire("a");
    expect(limiter.tryAcquire("b")).toEqual({ allowed: false, reason: "budget", notify: true });
    if (first.allowed) first.release(true);
    expect(limiter.tryAcquire("b").allowed).toBe(true);
    expect(limiter.tryAcquire("b")).toEqual({ allowed: false, reason: "cooldown", notify: true });
  });

  test("caps concurrent requests and frees a slot only once", () => {
    const limiter = new RequestLimiter(0, 1);
    const first = limiter.tryAcquire("a");
    expect(limiter.tryAcquire("b")).toEqual({ allowed: false, reason: "busy", notify: true });
    if (first.allowed) { first.release(true); first.release(true); }
    expect(limiter.tryAcquire("b").allowed).toBe(true);
    expect(limiter.tryAcquire("c")).toEqual({ allowed: false, reason: "busy", notify: true });
  });

  test("small talk only blocks the user for 3 seconds after the reply", () => {
    let now = originalNow();
    Date.now = () => now;
    try {
      const limiter = new RequestLimiter(10_000, 10);
      const ask = () => limiter.tryAcquire("a");
      const first = ask();
      now += 2_000; // The reply takes a while
      if (first.allowed) first.release(true, true);
      now += 2_999;
      expect(ask().allowed).toBe(false);
      now += 1;
      const second = ask();
      expect(second.allowed).toBe(true);

      // A slow reply must not make the wait longer than after a question
      now += 9_000;
      if (second.allowed) second.release(true, true);
      now += 1_000;
      const third = ask();
      expect(third.allowed).toBe(true);

      if (third.allowed) third.release(true);
      now += 9_999;
      expect(ask().allowed).toBe(false);
    } finally {
      Date.now = originalNow;
    }
  });

  test("lets a user retry at once after an unanswered question", () => {
    const limiter = new RequestLimiter(60_000, 10);
    const first = limiter.tryAcquire("a");
    if (first.allowed) first.release(false);
    const second = limiter.tryAcquire("a");
    expect(second.allowed).toBe(true);
    if (second.allowed) second.release(true);
    expect(limiter.tryAcquire("a").allowed).toBe(false);
  });
});
