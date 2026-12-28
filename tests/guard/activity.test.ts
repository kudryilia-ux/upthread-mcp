import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_KEPT, callerName, identify, type Activity } from "@/lib/guard/activity";
import { Guard } from "@/lib/guard";
import { addExtra, emptyState, hiddenSince, setLimits, trip, WINDOW } from "@/lib/guard/state";
import { MemoryStore, UpstashStore } from "@/lib/guard/store";
import { applyAction, groupCalls, sentence, usagePage } from "@/lib/guard/usage-page";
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_reddit_opinions_reviews", arguments: { query: "zebra kettle", upthread_project: "retroid" } } }) }), { params: Promise.resolve({ secret: SECRET }) });
    await res.text();
    const saved = await getGuard().store.readActivity();
    expect(saved).toMatchObject([{ from: "retroid", app: "my-project", what: "Search", outcome: "ok", requests: [{ kind: "login", sent: true, result: "HTTP 200" }, { kind: "search", sent: true, result: "HTTP 200" }] }].map((a) => ({ ...a, requests: expect.arrayContaining(a.requests) })));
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

describe("project names", () => {
  const make = (args: object, headers = {}) => new Request("http://x/mcp/s", { method: "POST", headers: { "user-agent": "Claude-User", ...headers }, body: JSON.stringify({ method: "tools/call", params: { _meta: { "claudecode/toolUseId": "t" }, arguments: args } }) });
  it("takes the project from the hook's extra argument and removes it", async () => {
    const r = await identify(make({ query: "a", upthread_project: "retro <b>id" }, { "content-length": "999" }));
    expect(r.who).toEqual({ from: "retro bid", app: "Claude Code" });
    expect(((await r.req.json()) as { params: { arguments: object } }).params.arguments).toEqual({ query: "a" });
    expect(r.req.headers.get("content-length")).toBeNull();
  });
  it("leaves every other request exactly as it was", async () => {
    for (const q of [make({ query: "a" }), make({ query: "upthread_project" }), new Request("http://x/mcp/s")]) expect((await identify(q)).req).toBe(q);
    const broken = new Request("http://x/mcp/s", { method: "POST", body: "{upthread_project" });
    expect((await identify(broken)).req).toBe(broken);
  });
});

describe("use that nobody reported", () => {
  const start = Math.floor(T / WINDOW) * WINDOW;
  class Shared extends MemoryStore { override readonly shared = true as never; }
  const setup = async (allowed: number, since = start - WINDOW, Store = Shared as typeof MemoryStore) => {
    const guard = new Guard(new Store({ ...emptyState(), windowsSince: since }), () => start + 60_000);
    for (let i = 0; i < allowed; i++) await guard.ask("upthread", "upthread");
    await guard.ask("upthread", "upthread", true); // a login, which Reddit doesn't count
    return guard;
  };
  it("is noticed when Reddit's count is clearly higher than ours", async () => {
    const guard = await setup(3);
    for (const used of [3, 7]) await guard.report("upthread", "ok", { used, resetSeconds: 540 });
    expect((await guard.store.read()).hidden).toEqual({});
    for (const used of [20, 12]) await guard.report("upthread", "ok", { used, resetSeconds: 540 });
    const s = await guard.store.read();
    expect(hiddenSince(s, start - 1)).toEqual([{ at: start, count: 17 }]);
    const h = usagePage(s, start + 60_000, true);
    expect(h).toContain("Something used Reddit without telling this page");
    expect(h).toContain("at least 17 requests");
    expect(usagePage(s, start + 2 * 86_400_000, true)).not.toContain("without telling this page");
  });
  it("isn't guessed at for a window we weren't counting in", async () => {
    const guard = await setup(0);
    await guard.report("upthread", "ok", { used: 500, resetSeconds: 540 });
    expect((await guard.store.read()).hidden).toEqual({});
  });
  it("raises no false alarm just after counting starts, or without a shared database", async () => {
    for (const guard of [await setup(2, 0), await setup(2, start - WINDOW, MemoryStore)]) {
      await guard.report("upthread", "ok", { used: 500, resetSeconds: 540 });
      expect((await guard.store.read()).hidden).toEqual({});
    }
  });
  it("never blocks anything", async () => {
    const guard = await setup(1);
    await guard.report("upthread", "ok", { used: 900, resetSeconds: 540 });
    expect((await guard.ask("upthread", "upthread")).ok).toBe(true);
  });
});

describe("new callers", () => {
  it("are flagged until the owner confirms them, with the name they choose", () => {
    const s = emptyState();
    const calls = [call(), call({ from: "Claude Code" }), call({ from: "Upthread setup page", via: "setup" }), call({ from: "retroid", app: "Claude Code", via: "connector" })];
    const page = () => usagePage(s, T, true, "", { calls });
    expect(page().match(/New: /g)).toHaveLength(1);
    expect(page()).toContain("New: retroid");
    expect(page()).toContain("A project, using Claude Code");
    expect(applyAction(s, T, new Map([["action", "caller"], ["from", "retroid"], ["name", "Retro <i>"]]))).toBe(true);
    expect(page()).not.toContain("New: ");
    expect(page()).toContain("Retro &#60;i&#62; searched Reddit");
    expect(applyAction(s, T, new Map([["action", "caller"]]))).toBe(false);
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
    call({ at: T - 3 * min, from: "nightly", via: "script", what: "Asked to send a request", outcome: "daily_limit", job: "n-1", requests: [{ kind: "link", sent: false, result: "daily_limit" }] }),
    call({ at: T - 3 * 86_400_000, from: "old-app" }),
  ];
  const list = (v: object) => { const h = usagePage(emptyState(), T, true, "", { calls, ...v }); return h.slice(h.indexOf('id="activity"'), h.indexOf("<h2>Day by day") > 0 ? h.indexOf("<h2>Day by day") : h.indexOf('class="settings"')); };
  const groups = (h: string) => h.match(/class="group"/g)?.length ?? 0;

  it("groups calls into questions, titled by their search words", () => {
    expect(groupCalls(calls).map((g) => g.length)).toEqual([2, 1, 1, 1]);
    const h = list({});
    expect(groups(h)).toBe(3); // the 3-day-old one is outside the last 24 hours
    expect(h).toContain("Claude searched for “travel backpack” and read 3 threads");
    expect(h).toContain("nightly couldn&#39;t send 1 request for n-1");
    expect(h).toContain("Not sent, because the daily limit was reached");
  });
  it("says in plain words who used the requests, including any without details", () => {
    const s = emptyState();
    s.hours[String(Math.floor(T / 3600_000))] = { upthread: 9 };
    const h = usagePage(s, T, true, "", { calls: [call(), call({ from: "Claude Code" }), call({ from: "nightly", via: "script" }), call({ from: "Upthread setup page", via: "setup" })] });
    const top = h.slice(h.indexOf("Who used Reddit"), h.indexOf("What they did"));
    for (const t of ["A Claude Code session that didn&#39;t say which project", "Most likely a Claude chat", "after asking here", "Upthread itself", 'Unknown</span><span class="n">5<']) expect(top).toContain(t);
  });
  it("uses the owner's names for the limits, escaped", () => {
    const s = emptyState();
    applyAction(s, T, new Map([["action", "names"], ["jobs", "<b>My app"], ["other", " "]]));
    const h = usagePage(s, T, true);
    expect(h).toContain("&#60;b&#62;My app");
    expect(h).toContain("Other scripts");
    expect(h).not.toContain("<b>My app");
  });
  it("describes activity in sentences", () => {
    const s = emptyState();
    s.names = { jobs: "My App" };
    const say = (...g: Partial<Activity>[]) => sentence(s, g.map((o) => call(o)));
    expect(say({})).toBe("Claude searched Reddit");
    expect(say({}, {}, { what: "Read 1 thread" }, { what: "Read 4 threads" })).toBe("Claude searched Reddit 2 times and read 5 threads");
    expect(say({ what: "Read 2 threads" }, { words: "b" }, { words: "a" })).toBe("Claude searched for “a” and “b”, then read 2 threads");
    expect(say({ words: "d" }, { words: "c" }, { words: "b" }, { words: "a" })).toBe("Claude searched for “a”, “b” and 2 more");
    const ask = { from: "my app", via: "script" as const, what: "Asked to send a request", outcome: "allowed" };
    expect(say(ask, ask)).toBe("My App sent 2 requests");
    expect(say(ask, { ...ask, outcome: "busy" })).toBe("My App sent 1 of the 2 requests it wanted");
    expect(say({ via: "setup" })).toBe("Upthread checked its Reddit login");
  });
  it("leads with the state, confirms what a button did, and offers more only when running low", () => {
    const s = emptyState();
    const top = (v = {}) => usagePage(s, T, true, "", { calls: [], ...v }).split('class="settings"')[0];
    expect(top()).toContain("Reddit is working");
    expect(top()).not.toContain("Add 100");
    expect(top({ done: "limits" })).toContain("Limits saved.");
    expect(top({ done: "<script>x" })).not.toContain("script>x");
    s.hours[String(Math.floor(T / 3600_000))] = { upthread: 200 };
    expect(top()).toContain("Add 100 for 24 hours");
    addExtra(s, T, "upthread", 100);
    setLimits(s, T, s.limits);
    const page = usagePage(s, T, true);
    expect(page).toContain("Added 100 extra requests for Claude, for 24 hours");
    expect(page).toContain("Claude 250, Scheduled jobs 250, Other scripts 50 per 24 hours");
    trip(s, T, "blocked", "upthread");
    expect(top()).toContain("Reddit blocked us");
    expect(top()).toContain("Resume now anyway");
  });
  it("filters by caller, period, day and problems, and keeps the other choices in each link", () => {
    expect(groups(list({ period: "all" }))).toBe(4);
    expect(groups(list({ from: "nightly" }))).toBe(1);
    expect(groups(list({ problems: true }))).toBe(1);
    expect(groups(list({ day: "2027-01-02" }))).toBe(1);
    expect(list({ from: "nightly", period: "7" })).toContain('href="?from=nightly&#38;period=7&#38;problems=1#activity">Show only problems');
    expect(list({ from: "nobody" })).toContain("Nothing here for this choice");
  });
  it("escapes everything it shows, and still works when the list can't be loaded", () => {
    const bad = usagePage(emptyState(), T, true, "", { calls: [call({ from: "<img src=x>", what: "<b>x", words: "<i>w" })], from: '"><script>alert(1)</script>', day: '"><u>' });
    expect(bad).not.toMatch(/<img|<script>alert|<b>x|<i>w|<u>/);
    const none = usagePage(emptyState(), T, true, "", { calls: null });
    expect(none).toContain("couldn't be loaded");
    expect(none).toContain("Pause everything");
  });
});
