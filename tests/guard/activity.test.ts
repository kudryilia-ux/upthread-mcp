import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_KEPT, callerName, type Activity } from "@/lib/guard/activity";
import { Guard } from "@/lib/guard";
import { emptyState } from "@/lib/guard/state";
import { MemoryStore, UpstashStore } from "@/lib/guard/store";
import { usagePage } from "@/lib/guard/usage-page";
import { RedditClient } from "@/lib/reddit/client";

const SECRET = "s".repeat(43);
const T = Date.UTC(2027, 0, 5, 12, 30);
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules(); });
const call = (o: Partial<Activity> = {}): Activity => ({ at: T, from: "Claude-User", what: "Search", outcome: "ok", ms: 700, requests: [{ kind: "search", sent: true, result: "HTTP 200" }], ...o });

describe("who is calling", () => {
  const req = (q = "", meta?: object, ua = "Claude-User") => new Request(`http://x/mcp/s${q}`, { method: "POST", headers: { "user-agent": ua }, body: JSON.stringify({ params: meta ? { _meta: { "io.modelcontextprotocol/clientInfo": meta } } : {} }) });
  it("prefers a label, then the app's own name, then its user agent", async () => {
    expect(await callerName(req("?from=job-bot", { name: "claude-code" }))).toBe("job-bot");
    expect(await callerName(req("", { name: "claude-code" }))).toBe("claude-code (Claude-User)");
    expect(await callerName(req())).toBe("Claude-User");
    expect(await callerName(req("?from=%3Cscript%3E"))).toBe("script");
    expect(await callerName(new Request("http://x/mcp/s"))).toBe("Unknown");
  });
});

describe("through the real connector", () => {
  it("records one call with its requests, and never the search words or thread", async () => {
    vi.stubEnv("MCP_PATH_SECRET", SECRET);
    for (const k of ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USER_AGENT"]) vi.stubEnv(k, "x");
    vi.stubGlobal("fetch", async (u: string) => String(u).includes("access_token") ? Response.json({ access_token: "tok", expires_in: 9999 }) : Response.json({ kind: "Listing", data: { children: [] } }));
    const { POST } = await import("@/app/mcp/[secret]/route");
    const { getGuard } = await import("@/lib/guard");
    const res = await POST(new Request(`http://x/mcp/${SECRET}?from=my-project`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_reddit_opinions_reviews", arguments: { query: "zebra kettle" } } }) }), { params: Promise.resolve({ secret: SECRET }) });
    await res.text();
    const saved = await getGuard().store.readActivity();
    expect(saved).toMatchObject([{ from: "my-project", what: "Search", outcome: "ok", requests: [{ kind: "login", sent: true, result: "HTTP 200" }, { kind: "search", sent: true, result: "HTTP 200" }] }].map((a) => ({ ...a, requests: expect.arrayContaining(a.requests) })));
    expect(JSON.stringify(saved)).not.toMatch(/zebra|kettle|sssss/);
  });
});

describe("public home page", () => {
  it("doesn't log in to Reddit again on every visit, even from a fresh server copy", async () => {
    const store = new MemoryStore(emptyState());
    let logins = 0;
    const visit = (now: number) => new RedditClient({ clientId: "i", clientSecret: "s", userAgent: "u", now: () => now, guard: new Guard(store, () => now), fetch: (async () => { logins++; return Response.json({ access_token: "t", expires_in: 9999 }); }) as unknown as typeof fetch }).checkCredentials();
    for (let i = 0; i < 20; i++) expect(await visit(T + i * 1000)).toBe("ok");
    expect(logins).toBe(1);
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "next");
    await visit(T + 60_000);
    expect(logins).toBe(2);
  });
});

describe("storage", () => {
  it("keeps the newest calls and doesn't fail a call when a record can't be saved", async () => {
    const store = new MemoryStore(emptyState());
    for (let i = 0; i < ACTIVITY_KEPT + 5; i++) await store.addActivity(call({ at: i }));
    const all = await store.readActivity();
    expect([all.length, all[0].at]).toEqual([ACTIVITY_KEPT, ACTIVITY_KEPT + 4]);
    const { track, addRequest } = await import("@/lib/guard/activity");
    const down = new UpstashStore({ url: "https://db", token: "t", initial: emptyState, fetch: (async () => { throw new TypeError("down"); }) as unknown as typeof fetch });
    expect(await track(() => down, "Search", async () => { addRequest("search"); return 7; })).toBe(7);
  });
  it("uses a list in the database that's cut to size, and skips damaged rows", async () => {
    const sent: (string | number)[][] = [];
    const store = new UpstashStore({ url: "https://db", token: "t", initial: emptyState, fetch: (async (_u: string, i: RequestInit) => { const c = JSON.parse(String(i.body)); sent.push(c); return Response.json({ result: c[0] === "LRANGE" ? [JSON.stringify(call()), "{bad"] : 1 }); }) as unknown as typeof fetch });
    await store.addActivity(call());
    expect(await store.readActivity()).toEqual([call()]);
    expect(sent[0][1]).toMatch(/LPUSH.*LTRIM/);
  });
});

describe("usage page", () => {
  const calls = [call(), call({ from: "nightly", what: "Permission for its own request", outcome: "daily_limit", at: T - 86_400_000, job: "n-1", requests: [{ kind: "link", sent: false, result: "daily_limit" }] })];
  const list = (h: string) => h.slice(h.indexOf('id="calls"'));
  it("lists callers and filters by caller or day", () => {
    const all = usagePage(emptyState(), T, true, "", { calls });
    expect(all).toContain('href="?from=nightly#calls"');
    expect(list(all).match(/<details>/g)).toHaveLength(2);
    const one = list(usagePage(emptyState(), T, true, "", { calls, from: "nightly" }));
    expect(one).toContain("not sent, daily_limit");
    expect(one).toContain("Job: n-1");
    expect(one.match(/<details>/g)).toHaveLength(1);
    expect(list(usagePage(emptyState(), T, true, "", { calls, day: "2027-01-05" }))).not.toContain("nightly");
  });
  it("escapes everything it shows, and still works when the list can't be loaded", () => {
    const bad = usagePage(emptyState(), T, true, "", { calls: [call({ from: "<img src=x>", what: "<b>x" })], from: '"><script>alert(1)</script>' });
    expect(bad).not.toMatch(/<img|<script>alert|<b>x/);
    const none = usagePage(emptyState(), T, true, "", { calls: null });
    expect(none).toContain("couldn't be loaded");
    expect(none).toContain("Pause everything");
  });
});
