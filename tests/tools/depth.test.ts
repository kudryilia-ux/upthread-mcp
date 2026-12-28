import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { formatSearchResults } from "@/lib/format/search";
import { formatThread } from "@/lib/format/thread";
import { createUpthreadHandler } from "@/lib/server";
import { redditSource } from "@/lib/source";
import { readThreadsInput } from "@/lib/tools/read-threads";
import type { Comment, PostSummary } from "@/lib/reddit/types";

const post = (o: Partial<PostSummary> = {}): PostSummary => ({ id: "a1", title: "T", subreddit: "x", flair: null, score: 1, upvoteRatio: 1, numComments: 100, createdUtc: 1741910400, isSelf: true, selftext: "s", url: "", domain: "self.x", over18: false, permalink: "p", ...o });
const comments = (n: number, body = "useful detail"): Comment[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, author: "a", body, score: 1, scoreHidden: false, createdUtc: 1741914000, isOp: false, isMod: false, stickied: false, replies: [] }));
const shown = (threads: number, body?: string) => Number(formatThread({ post: post(), comments: comments(100, body) }, "best", threads).match(/(\d+) shown/)![1]);

describe("more from each request", () => {
  it("shows more of each thread when fewer are read, and the same as before at 4–5", () => {
    expect([1, 2, 3, 4, 5].map((n) => shown(n))).toEqual([50, 35, 35, 20, 20]);
  });
  it("keeps long threads within a size limit", () => {
    expect(formatThread({ post: post(), comments: comments(100, "w ".repeat(2000)) }, "best", 1).length).toBeLessThan(32_000);
    expect(shown(3, "w ".repeat(2000))).toBeGreaterThan(10);
  });
  it("shows more of the post in search when it has almost no comments", () => {
    const out = (numComments: number) => formatSearchResults("q", { sort: "relevance", timeRange: "all" }, [post({ numComments, selftext: "p".repeat(2000) })]);
    expect(out(2)).toContain("p".repeat(800));
    expect(out(3)).not.toContain("p".repeat(201));
  });
  it("accepts threads sent as text", () => {
    for (const threads of ["a1, b2", '["a1","b2"]', ["a1", "b2"]]) expect(readThreadsInput.parse({ threads }).threads).toEqual(["a1", "b2"]);
    expect(() => readThreadsInput.parse({ threads: "" })).toThrow();
  });
  it("mentions the allowance only once half is gone", () => {
    const src = (remaining: number) => redditSource({ get: async () => ({}), resolveShareLink: async () => null }, { lastBudget: { remaining, limit: 250 } });
    expect(src(200).budgetNote()).toBeNull();
    expect(src(100).budgetNote()).toMatch(/100 of 250/);
  });
});

describe("connection", () => {
  const handler = createUpthreadHandler(() => { throw new Error("unused"); });
  it("still describes its inputs to Claude", async () => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://x/mcp"), { fetch: (u, i) => handler(new Request(u, i)) }));
    const { tools } = await client.listTools();
    const props = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema.properties as Record<string, Record<string, unknown>>]));
    expect(props.read_reddit_threads.threads).toMatchObject({ type: "array", maxItems: 5 });
    expect(props.search_reddit_opinions_reviews.sort).toMatchObject({ enum: ["relevance", "new"] });
    for (const t of tools) expect(t.inputSchema.required?.length).toBe(1);
    await client.close();
  });
  it("doesn't hold an idle connection open (the 300-second timeouts)", async () => {
    const v = "2026-07-28";
    const res = await handler(new Request("http://x/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": v, "mcp-method": "subscriptions/listen" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: { "io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) }));
    expect(await res.text()).toContain("Subscription limit reached");
  }, 3000);
});
