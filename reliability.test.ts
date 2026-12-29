import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RequestLimiter } from "./limits";

// kilo.ts reads its settings when it loads, so set them before importing it
const originalEnv = { KILO_API_KEY: process.env.KILO_API_KEY, DATA_DIR: process.env.DATA_DIR };
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const tempDir = mkdtempSync(join(tmpdir(), "discordbot-test-"));
const dataDir = join(tempDir, "data");
process.env.KILO_API_KEY = "test-key";
process.env.DATA_DIR = dataDir;

const kilo: typeof import("./kilo") = await import("./kilo?reliability" as string);
const versions: typeof import("./versions") = await import("./versions?reliability" as string);

const FALLBACK = "google/gemini-3-flash-preview";
let completions: Record<string, () => Response | Promise<Response>>;
let requests: { model: string; messages: { role: string; content: string }[] }[];
let failingManifests: Set<string>;
let emptyManifests: Set<string>;

const reply = (content: string | null) => () => Response.json({ choices: [{ message: { content } }] });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/chat/completions")) {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return (completions[body.model] ?? reply("default answer"))();
  }
  const folder = url.match(/@master\/([^/]+)\//)?.[1] ?? "";
  if (failingManifests.has(folder)) return new Response("down", { status: 503 });
  if (emptyManifests.has(folder)) return Response.json([]);
  return Response.json([{
    name: "Intro Skipper",
    versions: [{ version: "1.0.0.0", targetAbi: folder === "12.0" ? "12.4.0.0" : `${folder}.1.0`, timestamp: "2026-01-01T00:00:00Z" }],
  }]);
}) as unknown as typeof fetch;

beforeEach(() => {
  completions = {};
  requests = [];
  failingManifests = new Set();
  emptyManifests = new Set();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe("askFAQ fallback", () => {
  const failures: Record<string, () => Response> = {
    "a network error": () => { throw new TypeError("connection reset"); },
    "an HTTP error": () => new Response("nope", { status: 500 }),
    "an empty answer": reply(""),
    "a null answer": reply(null),
    "a response without choices": () => Response.json({ error: "overloaded" }),
  };

  for (const [name, failure] of Object.entries(failures)) {
    test(`uses the fallback model after ${name}`, async () => {
      completions = { [kilo.getCurrentModel()]: failure, [FALLBACK]: reply("fallback answer") };
      expect((await kilo.askFAQ("faq", "question")).answer).toBe("fallback answer");
      expect(requests).toHaveLength(2);
    });
  }

  test("fails when every model fails", async () => {
    completions = { [kilo.getCurrentModel()]: reply(""), [FALLBACK]: reply("") };
    await expect(kilo.askFAQ("faq", "question")).rejects.toThrow("no answer text");
  });
});

test("history always starts with a user message", async () => {
  for (let i = 1; i <= 8; i++) await kilo.askFAQ("faq", `question ${i}`, "conversation");
  for (const { messages } of requests) {
    expect(messages[1]?.role).toBe("user");
    expect(messages.length).toBeLessThanOrEqual(11);
  }
  expect(requests.at(-1)?.messages.at(-1)?.content).toBe("question 8");
});

test("overlapping questions both stay in the history", async () => {
  let finishFirst = (_: Response) => {};
  completions = { [kilo.getCurrentModel()]: () => new Promise((resolve) => { finishFirst = resolve; }) };
  const first = kilo.askFAQ("faq", "first", "overlap");
  while (requests.length === 0) await Bun.sleep(1);
  completions = {};
  await kilo.askFAQ("faq", "second", "overlap");
  finishFirst(reply("first answer")());
  await first;
  await kilo.askFAQ("faq", "third", "overlap");
  expect(requests.at(-1)?.messages.slice(1).map((m) => m.content)).toEqual([
    "second", "default answer", "first", "first answer", "third",
  ]);
});

test("the prompt recommends a release the plugin supports", async () => {
  await kilo.askFAQ("faq", "question");
  expect(requests[0]?.messages[0]?.content).toContain("the newest Jellyfin 12 release (12.4.0 or newer)");
});

test("setCurrentModel reports whether the model was saved", () => {
  expect(kilo.setCurrentModel("some/model")).toBe(true); // creates the missing directory
  rmSync(dataDir, { recursive: true });
  writeFileSync(dataDir, "a file where the directory should be");
  expect(kilo.setCurrentModel("some/model")).toBe(false);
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
  test("applies the cooldown per user, unless skipped", () => {
    const limiter = new RequestLimiter(60_000, 10);
    expect(limiter.tryAcquire("a").allowed).toBe(true);
    expect(limiter.tryAcquire("a")).toEqual({ allowed: false, reason: "cooldown", notify: true });
    expect(limiter.tryAcquire("a")).toEqual({ allowed: false, reason: "cooldown", notify: false });
    expect(limiter.tryAcquire("b").allowed).toBe(true);
    expect(limiter.tryAcquire("a", { skipCooldown: true }).allowed).toBe(true);
  });

  test("caps concurrent requests and frees a slot only once", () => {
    const limiter = new RequestLimiter(0, 1);
    const first = limiter.tryAcquire("a");
    expect(limiter.tryAcquire("b")).toEqual({ allowed: false, reason: "busy", notify: true });
    if (first.allowed) { first.release(true); first.release(true); }
    expect(limiter.tryAcquire("b").allowed).toBe(true);
    expect(limiter.tryAcquire("c")).toEqual({ allowed: false, reason: "busy", notify: true });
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
