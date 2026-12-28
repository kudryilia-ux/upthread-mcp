import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Guard, storeFromEnv } from "@/lib/guard";
import { handleScriptRequest } from "@/lib/guard/script-api";
import { emptyState, used, type GuardState } from "@/lib/guard/state";
import { MemoryStore, UpstashStore } from "@/lib/guard/store";
import { applyAction, usagePage } from "@/lib/guard/usage-page";
import { RedditClient } from "@/lib/reddit/client";
import { redditSource } from "@/lib/source";
import { readThreadsInput, runReadThreads } from "@/lib/tools/read-threads";
import { runSearchReddit, searchRedditInput } from "@/lib/tools/search-reddit";

const T = Date.UTC(2027, 0, 5, 12, 30);
const SECRET = "s".repeat(43), GUARD = "g".repeat(43);
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules(); });

/** One pretend database shared by several server copies, with random delays so their steps interleave. */
function database() {
  let value: string | null = null;
  const lag = () => new Promise((r) => setTimeout(r, Math.random() * 2));
  const fetchFn = (async (_u: string, init: RequestInit) => {
    const [cmd, ...a] = JSON.parse(String(init.body)) as string[];
    await lag();
    let result: unknown = value;
    if (cmd === "EVAL") { result = (value ?? "") === a[3] ? 1 : 0; if (result) value = a[4]; }
    await lag();
    return Response.json({ result });
  }) as unknown as typeof fetch;
  const state = () => JSON.parse(value ?? "null") as GuardState;
  const copy = (limits = emptyState().limits) => new Guard(new UpstashStore({ url: "https://db", token: "t", initial: () => emptyState(limits), fetch: fetchFn, sleep: async () => { await lag(); } }), () => T);
  return { copy, state };
}

const token = () => Response.json({ access_token: "tok", expires_in: 86400 });
const blockPage = () => new Response("<html>You've been blocked by network security.</html>", { status: 403, headers: { "content-type": "text/html" } });
function app(answer: (url: string) => Response, clock = { t: T }) {
  const urls: string[] = [];
  const guard = new Guard(new MemoryStore(emptyState()), () => clock.t);
  const client = new RedditClient({
    clientId: "i", clientSecret: "s", userAgent: "u", guard, now: () => clock.t, sleep: async () => {},
    fetch: (async (u: string) => { urls.push(u); return u.includes("access_token") ? token() : answer(u); }) as unknown as typeof fetch,
  });
  return { source: redditSource(client, guard), client, guard, urls, clock };
}
const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("many agents, several server copies", () => {
  it("never lets the total past the limit", async () => {
    const db = database();
    const limits = { perMinute: 60, daily: { upthread: 20, jobs: 250, other: 50 } };
    const copies = [1, 2, 3, 4].map(() => db.copy(limits));
    const d = await Promise.all(Array.from({ length: 80 }, (_, i) => copies[i % 4].ask("upthread", "upthread")));
    expect(d.filter((x) => x.ok)).toHaveLength(28); // 20, plus the 40% for finishing
    expect(d.filter((x) => !x.ok).every((x) => !x.ok && x.code === "daily_limit")).toBe(true);
    expect(used(db.state(), "upthread", T)).toBe(28);
  });

  it("a block seen by one copy stops the others", async () => {
    const db = database();
    const [a, b] = [db.copy(), db.copy()];
    await a.report("nightly", "blocked");
    expect(await b.ask("upthread", "upthread")).toMatchObject({ ok: false, code: "blocked" });
  });

  it("refuses when the database is down or holds damaged data", async () => {
    for (const f of [async () => { throw new TypeError("down"); }, async () => Response.json({ error: "x" }, { status: 500 }), async () => Response.json({ result: "{broken" })]) {
      const guard = new Guard(new UpstashStore({ url: "https://db", token: "t", initial: emptyState, fetch: f as unknown as typeof fetch }));
      expect(await guard.ask("upthread", "upthread")).toMatchObject({ ok: false, code: "unavailable" });
    }
  });

  it("keeps saved limits and fills in an allowance that was added later", async () => {
    const saved = { ...emptyState(), limits: { perMinute: 20, daily: { upthread: 400, other: 50 } } };
    const f = async () => Response.json({ result: JSON.stringify(saved) });
    const store = new UpstashStore({ url: "https://db", token: "t", initial: () => emptyState(), fetch: f as unknown as typeof fetch });
    expect((await store.read()).limits).toEqual({ perMinute: 20, daily: { upthread: 400, jobs: 250, other: 50 } });
  });

  it("finds the database under either of Vercel's names", () => {
    expect(storeFromEnv({}).shared).toBe(false);
    expect(storeFromEnv({ KV_REST_API_URL: "u", KV_REST_API_TOKEN: "t" }).shared).toBe(true);
    expect(storeFromEnv({ UPSTASH_REDIS_REST_URL: "u", UPSTASH_REDIS_REST_TOKEN: "t" }).shared).toBe(true);
  });
});

describe("what Claude sees when Reddit blocks us", () => {
  it("says so plainly, and later calls send nothing", async () => {
    const { source, urls } = app(blockPage);
    const first = await runReadThreads(readThreadsInput.parse({ threads: ["aaa"] }), () => source);
    expect(first.isError).toBe(true);
    expect(text(first)).toMatch(/^BLOCKED: .*Don't retry\. Tell the user/);
    expect(text(first)).not.toMatch(/private or quarantined/);
    const sent = urls.length;
    const batch = await runReadThreads(readThreadsInput.parse({ threads: ["a", "b", "c"] }), () => source);
    expect(text(batch).match(/NOT SENT: Reddit blocked this app/g)).toHaveLength(1);
    expect(text(batch).match(/NOT READ/g)).toHaveLength(3);
    expect(text(await runSearchReddit(searchRedditInput.parse({ query: "x" }), () => source))).toMatch(/^NOT SENT: Reddit blocked/);
    expect(urls).toHaveLength(sent);
  });

  it("recovers by itself after a successful test request", async () => {
    let blocked = true;
    const a = app(() => (blocked ? blockPage() : Response.json({ ok: 1 })));
    await expect(a.client.get("/search")).rejects.toThrow(/BLOCKED/);
    blocked = false;
    a.clock.t += 13 * 3600_000;
    await expect(a.client.get("/search")).resolves.toEqual({ ok: 1 });
    expect((await a.guard.store.read()).stop).toBeNull();
  });

  it("a private community is only that thread's problem", async () => {
    const a = app(() => Response.json({ reason: "private", message: "Forbidden", error: 403 }, { status: 403 }));
    for (let i = 0; i < 4; i++) await expect(a.client.get("/comments/abc")).rejects.toThrow(/unavailable/);
    expect((await a.guard.store.read()).stop).toBeNull();
  });

  it("retries need their own permission and are counted", async () => {
    const a = app(() => new Response("", { status: 503 }));
    await expect(a.client.get("/search")).rejects.toThrow(/HTTP 503/);
    expect(used(await a.guard.store.read(), "upthread", T)).toBe(3); // login + two tries
  });
});

describe("permission for scripts that call Reddit themselves", () => {
  const post = (guard: Guard, body: unknown) => handleScriptRequest(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), guard);

  it("gives a distinct, unmistakable answer for each reason", async () => {
    const guard = new Guard(new MemoryStore(emptyState({ perMinute: 30, daily: { upthread: 1, jobs: 1, other: 1 } })), () => T);
    const ok = await post(guard, { action: "ask", app: "nightly", lane: "jobs" });
    expect([ok.status, await ok.json()]).toEqual([200, { send: true, wait_ms: 0, probe: false, remaining: 0, limit: 1 }]);
    await post(guard, { action: "ask", app: "nightly", lane: "jobs" });
    const full = await post(guard, { action: "ask", app: "nightly", lane: "jobs" });
    expect([full.status, await full.json()]).toMatchObject([429, { send: false, code: "daily_limit", retry_at: expect.stringMatching(/^2027-/) }]);
    expect((await post(guard, { action: "report", app: "my-script", outcome: "blocked" })).status).toBe(200);
    const stopped = await post(guard, { action: "ask", app: "nightly", lane: "jobs" });
    expect([stopped.status, (await stopped.json()).code]).toEqual([423, "blocked"]);
    for (const bad of [{}, { action: "ask", app: "upthread" }, { action: "ask", app: "<script>" }]) expect(await (await post(guard, bad)).json()).toMatchObject({ send: false });
  });

  it("only answers to its own password", async () => {
    vi.stubEnv("MCP_PATH_SECRET", SECRET);
    const { POST } = await import("@/app/guard/[secret]/route");
    const call = async (secret: string) => (await POST(new Request("http://x", { method: "POST", body: '{"action":"ask","app":"my-script"}' }), { params: Promise.resolve({ secret }) })).status;
    expect(await call(GUARD)).toBe(404);
    vi.stubEnv("GUARD_SECRET", GUARD);
    expect(await call(GUARD)).toBe(200);
    expect(await call(SECRET)).toBe(404);
    vi.stubEnv("GUARD_SECRET", SECRET);
    expect(await call(SECRET)).toBe(404);
  });
});

describe("usage page", () => {
  const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

  it("pauses, resumes, adds extra and changes limits; rejects nonsense", () => {
    const s = emptyState();
    expect(applyAction(s, T, form({ action: "pause" }))).toBe(true);
    expect(usagePage(s, T, true)).toContain("Paused by you");
    expect(applyAction(s, T, form({ action: "resume" })) && s.stop).toBeNull();
    applyAction(s, T, form({ action: "extra", lane: "upthread" }));
    expect(usagePage(s, T, true)).toContain("350 of 350 left");
    expect(applyAction(s, T, form({ action: "limits", perMinute: "20", upthread: "400", jobs: "250", other: "50" }))).toBe(true);
    expect(s.limits).toEqual({ perMinute: 20, daily: { upthread: 400, jobs: 250, other: 50 } });
    for (const bad of [{ action: "limits", perMinute: "", upthread: "1", jobs: "1", other: "1" }, { action: "extra", lane: "x" }, { action: "nope" }]) expect(applyAction(s, T, form(bad as unknown as Record<string, string>))).toBe(false);
  });

  it("needs the connector password, warns without a database, and never shows a secret", async () => {
    vi.stubEnv("MCP_PATH_SECRET", SECRET);
    const { GET, POST } = await import("@/app/usage/[secret]/route");
    const ctx = (secret: string) => ({ params: Promise.resolve({ secret }) });
    expect((await GET(new Request("http://x"), ctx("wrong"))).status).toBe(404);
    expect((await POST(new Request("http://x", { method: "POST", body: form({ action: "pause" }) }), ctx("wrong"))).status).toBe(404);
    const res = await GET(new Request("http://x"), ctx(SECRET));
    const html = await res.text();
    expect(html).toContain("No shared database connected");
    expect(html).not.toContain(SECRET);
    const done = await POST(new Request("http://x", { method: "POST", body: form({ action: "pause" }) }), ctx(SECRET));
    expect([done.status, done.headers.get("location")]).toEqual([303, "?done=pause"]);
    expect(await (await GET(new Request("http://x"), ctx(SECRET))).text()).toContain("Paused by you");
  });
});
