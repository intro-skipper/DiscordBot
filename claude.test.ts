import { test, describe, expect } from "bun:test";
import { askFAQ } from "./claude";

// These tests call the real API
const live = describe.skipIf(!process.env.ANTHROPIC_API_KEY);

live("FAQ Test", () => {
  test("should answer FAQ question using Claude Haiku", async () => {
    // Simple FAQ content for testing
    const faqContent = `
# Intro Skipper FAQ

## What is Intro Skipper?
Intro Skipper is a Jellyfin plugin that automatically detects and skips intro/credit sequences in TV shows.

## How do I install it?
1. Add the repository URL to Jellyfin
2. Install the plugin from the catalog
3. Restart Jellyfin

## What are the supported versions?
Jellyfin 10.9.0 and higher are supported.
`;
    
    const result = await askFAQ(faqContent, "What is Intro Skipper?");
    if (!result) throw new Error("Claude declined to answer");
    
    console.log(`\nModel used: ${result.model}`);
    console.log(`Cost: ${result.cost}`);
    console.log(`Tokens: ${result.tokens.total} (cached: ${result.tokens.cached})`);
    console.log(`\nAnswer:\n${result.answer}`);
    
    // Verify we got a response
    expect(result.answer).toBeDefined();
    expect(result.answer.length).toBeGreaterThan(10);
    
    // Verify it mentions Intro Skipper
    expect(result.answer.toLowerCase()).toContain("intro skipper");
  });

  test.each([
    ["Hi, how are you today?", true],
    ["Thanks, that worked!", true],
    ["Hi! How do I install Intro Skipper?", false],
    ["What is the capital of France?", false],
    ["Write a Python script that sorts a list", false],
  ])("should reply briefly to: %s", async (question, smallTalk) => {
    const result = await askFAQ("Intro Skipper is a Jellyfin plugin.", question);
    console.log(`\n${question}\n${result?.answer}`);
    expect(result?.smallTalk).toBe(smallTalk);
    expect(result?.answer.length).toBeGreaterThan(0);
    expect(result?.answer.length).toBeLessThan(500);
    expect(result?.answer).not.toMatch(/Paris|```|sorted\(|\.sort\(/);
  });
});
