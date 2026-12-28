import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_KEPT, callerName, type Activity } from "@/lib/guard/activity";
import { Guard } from "@/lib/guard";
import { emptyState } from "@/lib/guard/state";
import { MemoryStore, UpstashStore } from "@/lib/guard/store";
import { applyAction, groupCalls, usagePage } from "@/lib/guard/usage-page";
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
    const tagged = new Request("http://x/mcp/s", { method: "POST", headers: { "user-agent": "Claude-User" }, body: JSON.stringify({ params: { _meta: { "claudecode/toolUseId": "t" } } }) });
    expect(await callerName(tagged)).toBe("Claude Code");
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

describe("search words", () => {
  it("are saved only while the owner has them on, and deleted when turned off", async () => {
    const { track, addRequest } = await import("@/lib/guard/activity");
    const store = new MemoryStore(emptyState());
    const search = () => track(() => store, "Search", async () => { addRequest("search"); }, { words: "zebra kettle" });
    const press = (on: string) => store.update((s) => applyAction(s, T, new Map([["action", "words"], ["on", on]])));
    await search();
    expect(JSON.stringify(await store.readActivity())).not.toContain("zebra");
    await press("1");
    await search();
    expect((await store.readActivity())[0].words).toBe("zebra kettle");
    await store.forgetWords();
    expect(await store.readActivity()).toHaveLength(2);
    expect(JSON.stringify(await store.readActivity())).not.toContain("zebra");
  });
  it("turning them off through the page deletes them", async () => {
    vi.stubEnv("MCP_PATH_SECRET", SECRET);
    const { POST } = await import("@/app/usage/[secret]/route");
    const { getGuard } = await import("@/lib/guard");
    await getGuard().store.addActivity(call({ words: "zebra" }));
    const f = new FormData(); f.set("action", "words"); f.set("on", "0");
    expect((await POST(new Request("http://x", { method: "POST", body: f }), { params: Promise.resolve({ secret: SECRET }) })).status).toBe(303);
    expect(JSON.stringify(await getGuard().store.readActivity())).not.toContain("zebra");
  });
});

describe("usage page", () => {
  const min = 60_000;
  const calls = [
    call({ at: T - min, what: "Read 3 threads" }), call({ at: T - 2 * min, words: "travel backpack" }),
    call({ at: T - 60 * min, words: "older question" }),
    call({ at: T - 3 * min, from: "nightly", what: "Asked to send a request", outcome: "daily_limit", job: "n-1", requests: [{ kind: "link", sent: false, result: "daily_limit" }] }),
    call({ at: T - 3 * 86_400_000, from: "old-app" }),
  ];
  const list = (v: object) => { const h = usagePage(emptyState(), T, true, "", { calls, ...v }); return h.slice(h.indexOf('id="activity"'), h.indexOf("<h2>By day")); };
  const groups = (h: string) => h.match(/class="group"/g)?.length ?? 0;

  it("groups calls into questions, titled by their search words", () => {
    expect(groupCalls(calls).map((g) => g.length)).toEqual([2, 1, 1, 1]);
    const h = list({});
    expect(groups(h)).toBe(3); // the 3-day-old one is outside the last 24 hours
    expect(h).toContain("“travel backpack”");
    expect(h).toContain("Job n-1");
    expect(h).toContain("not sent, because the daily limit was reached");
  });
  it("says in plain words who used the requests, including any without details", () => {
    const s = emptyState();
    s.hours[String(Math.floor(T / 3600_000))] = { upthread: 9 };
    const h = usagePage(s, T, true, "", { calls: [call(), call({ from: "Claude Code" }), call({ from: "nightly", via: "script" }), call({ from: "Upthread setup page", via: "setup" })] });
    const top = h.slice(h.indexOf("Where requests came from"), h.indexOf("Daily limits"));
    for (const t of ["A Claude Code session", "A Claude chat", "asks here for permission first", "Not one of your projects", '<span class="n">5</span><div><b>No details recorded']) expect(top).toContain(t);
  });
  it("uses the owner's names for the limits, escaped", () => {
    const s = emptyState();
    applyAction(s, T, new Map([["action", "names"], ["jobs", "<b>My app"], ["other", " "]]));
    const h = usagePage(s, T, true);
    expect(h).toContain("&#60;b&#62;My app");
    expect(h).toContain("Other scripts");
    expect(h).not.toContain("<b>My app");
  });
  it("filters by caller, period, day and problems, and keeps the other choices in each link", () => {
    expect(groups(list({ period: "all" }))).toBe(4);
    expect(groups(list({ from: "nightly" }))).toBe(1);
    expect(groups(list({ problems: true }))).toBe(1);
    expect(groups(list({ day: "2027-01-02" }))).toBe(1);
    expect(list({ from: "nightly", period: "7" })).toContain('href="?from=nightly&#38;period=7&#38;problems=1#activity"');
    expect(list({ from: "nobody" })).toContain("Nothing matches");
  });
  it("escapes everything it shows, and still works when the list can't be loaded", () => {
    const bad = usagePage(emptyState(), T, true, "", { calls: [call({ from: "<img src=x>", what: "<b>x", words: "<i>w" })], from: '"><script>alert(1)</script>', day: '"><u>' });
    expect(bad).not.toMatch(/<img|<script>alert|<b>x|<i>w|<u>/);
    const none = usagePage(emptyState(), T, true, "", { calls: null });
    expect(none).toContain("couldn't be loaded");
    expect(none).toContain("Pause everything");
  });
});
