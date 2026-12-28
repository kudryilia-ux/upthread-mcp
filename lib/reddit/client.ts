import { Guard } from "../guard";
import { addRequest } from "../guard/activity";
import { emptyState, type Lane } from "../guard/state";
import { MemoryStore } from "../guard/store";
import { BlockedError, CredentialsError, RateLimitedError, RequestRefusedError, ThreadUnavailableError, UpstreamError } from "./errors";

const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const API_ORIGIN = "https://oauth.reddit.com";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MIN_REMAINING = 2;
const LANE: Lane = "upthread";
/** Reddit's stated reasons for a 403 that concern one community, not our app. */
const COMMUNITY_REASONS = new Set(["private", "quarantined", "gold_only", "banned", "restricted"]);
type Kind = "api" | "login" | "website";
const DAY_MS = 24 * 3600_000;
/** Settings only change with a new deployment, so a login that worked stays proven until then. */
const deploy = () => process.env.VERCEL_DEPLOYMENT_ID ?? "local";

export interface RedditClientOptions {
  clientId: string;
  clientSecret: string;
  userAgent: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  guard?: Guard;
}

export class RedditClient {
  private readonly opts: Required<RedditClientOptions>;
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;
  private remaining: number | null = null;
  private resetAt = 0;
  private lastFailedCheck: { result: "rejected" | "unreachable"; at: number } | null = null;

  constructor(opts: RedditClientOptions) {
    this.opts = {
      fetch: globalThis.fetch.bind(globalThis),
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs: 10_000,
      // Never without a limit, even when the caller passes none.
      guard: new Guard(new MemoryStore(emptyState()), opts.now),
      ...opts,
    };
  }

  async get(path: string, params: Record<string, string | number> = {}): Promise<unknown> {
    const url = new URL(API_ORIGIN + path);
    for (const [k, v] of Object.entries({ ...params, raw_json: 1 })) url.searchParams.set(k, String(v));

    let retried401 = false;
    let retried5xx = false;
    for (;;) {
      this.spendBudget();
      const res = await this.send(url.toString(), {
        headers: { authorization: `Bearer ${await this.getToken()}`, "user-agent": this.opts.userAgent },
      });
      this.recordRateLimit(res.headers);

      if (res.status === 401) {
        if (retried401) {
          await this.opts.guard.report(LANE, "login_rejected");
          throw new CredentialsError();
        }
        retried401 = true;
        this.token = null;
        continue;
      }
      if (res.status === 429) {
        const reset = this.headerSeconds(res.headers) ?? 60;
        this.remaining = 0;
        this.resetAt = this.opts.now() + reset * 1000;
        throw new RateLimitedError(reset);
      }
      if (res.status >= 500) {
        if (retried5xx) throw new UpstreamError(`HTTP ${res.status}`);
        retried5xx = true;
        await this.opts.sleep(500);
        continue;
      }
      if ((res.status === 403 || res.status === 404) && path.startsWith("/comments/")) {
        throw new ThreadUnavailableError(path.split("/").filter(Boolean).pop() ?? path);
      }
      if (!res.ok) throw new UpstreamError(`HTTP ${res.status}`);
      try {
        return await res.json();
      } catch (e) {
        const name = (e as { name?: string })?.name;
        throw new UpstreamError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "bad response");
      }
    }
  }

  /** For the setup page: can we log in to Reddit with these credentials? */
  async checkCredentials(): Promise<"ok" | "rejected" | "unreachable" | "stopped"> {
    // A failed login is remembered for a minute, so reloading the public setup page can't
    // send Reddit a stream of failed logins. Successes reuse the cached token anyway.
    const now = this.opts.now();
    if (this.lastFailedCheck && now - this.lastFailedCheck.at < 60_000) return this.lastFailedCheck.result;
    try {
      // The setup page is public, so a visit must not cost a Reddit request each time.
      const s = await this.opts.guard.store.read().catch(() => null);
      if (!s || s.stop) return "stopped";
      if (s.loginOk && s.loginOk.deploy === deploy() && now - s.loginOk.at < DAY_MS) return "ok";
      await this.getToken();
      this.lastFailedCheck = null;
      return "ok";
    } catch (e) {
      if (e instanceof RequestRefusedError || e instanceof BlockedError) return "stopped";
      const result = e instanceof CredentialsError ? "rejected" : "unreachable";
      this.lastFailedCheck = { result, at: now };
      return result;
    }
  }

  /** Follows one redirect hop of a share link (/r/<sub>/s/<code>) and returns its Location, or null. */
  async resolveShareLink(pathname: string): Promise<string | null> {
    const bearer = { authorization: `Bearer ${await this.getToken()}`, "user-agent": this.opts.userAgent };
    const attempts: Array<[string, Record<string, string>]> = [
      [API_ORIGIN + pathname, bearer],
      ["https://www.reddit.com" + pathname, { "user-agent": this.opts.userAgent }],
    ];
    for (const [i, [url, headers]] of attempts.entries()) {
      // Only the OAuth attempt counts against (and reports) our API budget; the www.reddit.com
      // fallback is anonymous and its headers describe a different, per-IP limit.
      const oauth = i === 0;
      if (oauth) this.spendBudget();
      const res = await this.send(url, { headers, redirect: "manual" }, oauth ? "api" : "website");
      if (oauth) this.recordRateLimit(res.headers);
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) return location;
    }
    return null;
  }

  /** Fails fast when Reddit's budget is nearly used up; otherwise counts the call locally. */
  private spendBudget() {
    const now = this.opts.now();
    if (this.remaining !== null && this.remaining <= MIN_REMAINING && now < this.resetAt) {
      throw new RateLimitedError((this.resetAt - now) / 1000);
    }
    if (this.remaining !== null && now < this.resetAt) this.remaining -= 1;
  }

  private recordRateLimit(headers: Headers) {
    const remaining = Number(headers.get("x-ratelimit-remaining") ?? NaN);
    const reset = this.headerSeconds(headers);
    if (Number.isFinite(remaining)) {
      this.remaining = remaining;
      // Unknown reset: assume Reddit's window restarts within a minute rather than disabling the check.
      this.resetAt = this.opts.now() + (reset ?? 60) * 1000;
    } else if (reset !== null) {
      this.resetAt = this.opts.now() + reset * 1000;
    }
  }

  private headerSeconds(headers: Headers): number | null {
    const v = Number(headers.get("x-ratelimit-reset") ?? NaN);
    return Number.isFinite(v) ? v : null;
  }

  private getToken(): Promise<string> {
    if (this.token && this.opts.now() < this.token.expiresAt - REFRESH_MARGIN_MS) {
      return Promise.resolve(this.token.value);
    }
    this.pendingToken ??= this.fetchToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async fetchToken(): Promise<string> {
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString("base64");
    const res = await this.send(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": this.opts.userAgent,
      },
      body: "grant_type=client_credentials",
    }, "login");
    if (res.status === 429) {
      const reset = this.headerSeconds(res.headers) ?? 60;
      this.remaining = 0;
      this.resetAt = this.opts.now() + reset * 1000;
      throw new RateLimitedError(reset);
    }
    if (res.status >= 500) throw new UpstreamError(`HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!res.ok || !body.access_token) {
      await this.opts.guard.report(LANE, "login_rejected");
      throw new CredentialsError();
    }
    const at = this.opts.now();
    await this.opts.guard.store.update((s) => { s.loginOk = { at, deploy: deploy() }; }).catch(() => {});
    this.token = { value: body.access_token, expiresAt: this.opts.now() + (body.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  /** The only place that contacts Reddit. Every request, including logins and retries, needs the guard's permission. */
  private async send(url: string, init: RequestInit, kind: Kind = "api"): Promise<Response> {
    const { guard } = this.opts;
    const path = new URL(url).pathname;
    const record = addRequest(kind === "login" ? "login" : path.startsWith("/comments/") ? "thread" : path === "/search" ? "search" : "link");
    const permit = await guard.ask(LANE, LANE, kind === "login");
    if (!permit.ok) {
      record.result = permit.code;
      throw new RequestRefusedError(permit.code, permit.message);
    }
    if (permit.waitMs > 0) await this.opts.sleep(permit.waitMs);
    if (permit.waitMs > 1000) await guard.checkStillOpen(permit.probe);

    let res: Response;
    record.sent = true;
    try {
      res = await this.opts.fetch(url, { ...init, signal: AbortSignal.timeout(this.opts.timeoutMs) });
      record.result = `HTTP ${res.status}`;
    } catch (e) {
      record.result = "no answer";
      await guard.report(LANE, "error");
      const name = (e as { name?: string })?.name;
      throw new UpstreamError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network error");
    }

    if (res.status === 429) {
      await guard.report(LANE, "rate_limited", { resetSeconds: this.headerSeconds(res.headers) ?? 60 });
    } else if (res.status >= 500) {
      await guard.report(LANE, "error");
    } else if (res.status === 403 && kind !== "website") {
      // The public website often refuses anonymous visitors, so only API and login refusals count.
      const outcome = await this.classify403(res, url);
      if (outcome === "blocked") {
        await guard.report(LANE, "blocked");
        throw new BlockedError(403);
      }
      if (outcome === "forbidden") await guard.report(LANE, "forbidden");
    } else if (kind === "api" && res.status !== 401) {
      const used = Number(res.headers.get("x-ratelimit-used") ?? NaN);
      const reset = this.headerSeconds(res.headers);
      await guard.report(LANE, "ok", { probe: permit.probe, ...(Number.isFinite(used) && reset !== null ? { used, resetSeconds: reset } : {}) });
    }
    return res;
  }

  /** A block looks like an HTML "blocked by network security" page; a private community answers in JSON with a reason. */
  private async classify403(res: Response, url: string): Promise<"blocked" | "forbidden" | "community"> {
    const text = await res.clone().text().catch(() => "");
    let reason: unknown;
    try {
      reason = (JSON.parse(text) as { reason?: unknown }).reason;
    } catch {
      return "blocked";
    }
    if (typeof reason === "string" && COMMUNITY_REASONS.has(reason)) return "community";
    if (/network security|blocked/i.test(text) || !new URL(url).pathname.startsWith("/comments/")) return "blocked";
    return "forbidden";
  }
}
