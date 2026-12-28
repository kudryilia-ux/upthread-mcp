import { describe, expect, it } from "vitest";
import * as g from "@/lib/guard/state";

const T = Date.UTC(2027, 0, 5, 12, 30);
const H = 3600_000;
const ask = (s: g.GuardState, t = T, lane: g.Lane = "upthread") => g.ask(s, t, lane, lane);

describe("pace", () => {
  it("lets a normal question's first requests go almost at once", () => {
    const s = g.emptyState();
    const waits = Array.from({ length: g.BURST }, () => ask(s)).map((d) => (d.ok ? d.waitMs : -1));
    expect(waits).toEqual([0, 250, 500, 750, 1000, 1250]);
  });

  it("never sends more than the limit in any 60 seconds, across lanes, under constant pressure", () => {
    const s = g.emptyState({ perMinute: 30, daily: { upthread: 9999, jobs: 9999, other: 9999 } });
    const sent: number[] = [];
    for (let t = T; t < T + 10 * 60_000; t += 500) for (const lane of g.LANES) { const d = ask(s, t, lane); if (d.ok) sent.push(t + d.waitMs); }
    sent.sort((a, b) => a - b);
    expect(sent.length).toBeGreaterThan(250);
    for (let i = 30; i < sent.length; i++) expect(sent[i] - sent[i - 30]).toBeGreaterThanOrEqual(60_000);
  });

  it("refuses with a time instead of queueing for longer than two minutes, and uses no allowance", () => {
    const s = g.emptyState();
    const d = Array.from({ length: 100 }, () => ask(s));
    const ok = d.filter((x) => x.ok);
    expect(d.at(-1)).toMatchObject({ ok: false, code: "busy" });
    expect(g.used(s, "upthread", T)).toBe(ok.length);
  });
});

describe("daily limit", () => {
  const fill = (s: g.GuardState) => { for (let t = T, n = 0; n < 250; t += 3000) if (ask(s, t).ok) n++; return T + 250 * 3000; };

  it("stops at the limit in any 24 hours, says when it frees up, and leaves other lanes alone", () => {
    const s = g.emptyState();
    const t = fill(s) + g.QUIET_MS;
    const d = ask(s, t);
    expect(d).toMatchObject({ ok: false, code: "daily_limit" });
    if (!d.ok) {
      expect(d.message).toMatch(/^NOT SENT: .*250 of 250.*usage page/);
      expect(ask(s, d.retryAt! - 1).ok).toBe(false);
      expect(ask(structuredClone(s), d.retryAt!).ok).toBe(true);
    }
    expect(ask(s, t, "jobs").ok).toBe(true);
  });

  it("the owner can add extra, which expires", () => {
    const s = g.emptyState();
    const t = fill(s);
    g.addExtra(s, t, "upthread", 100);
    expect(g.dailyLimit(s, "upthread", t)).toBe(350);
    expect(ask(s, t).ok).toBe(true);
    expect(g.dailyLimit(s, "upthread", t + 25 * H)).toBe(250);
  });
});

describe("letting work finish", () => {
  const nearly = () => { const s = g.emptyState(); s.hours[String(T / H | 0)] = { upthread: 249, jobs: 249 }; return s; };
  it("a question under way finishes past the limit; a new one after a quiet spell can't start", () => {
    const s = nearly();
    for (let i = 0; i < 20; i++) expect(ask(s, T + i * 3000).ok).toBe(true);
    expect(ask(s, T + 60_000 + g.QUIET_MS)).toMatchObject({ ok: false, code: "daily_limit" });
  });
  it("finishing has a hard ceiling", () => {
    const s = nearly();
    let n = 0;
    for (let i = 0; i < 400; i++) if (ask(s, T + i * 3000).ok) n++;
    expect(249 + n).toBe(350);
  });
  it("a named job finishes while a different job is refused at the start", () => {
    const s = nearly();
    const job = (j: string, t: number, need?: number) => g.ask(s, t, "jobs", "jobs", false, { job: j, need });
    expect(job("a", T).ok).toBe(true);
    expect(job("a", T + 20 * 60_000).ok).toBe(true);
    expect(job("b", T + 20 * 60_000)).toMatchObject({ ok: false, code: "daily_limit" });
    const early = g.emptyState();
    const d = g.ask(early, T, "jobs", "jobs", false, { job: "c", need: 300 });
    expect(!d.ok && d.message).toMatch(/^NOT STARTED/);
  });
  it("a block still stops a running job at once", () => {
    const s = nearly();
    ask(s);
    g.report(s, T, "upthread", "blocked");
    expect(ask(s, T + 1000)).toMatchObject({ ok: false, code: "blocked" });
  });
});

describe("stop switch", () => {
  it("one block stops every lane, then allows a single test that restarts or stops again", () => {
    const s = g.emptyState();
    g.report(s, T, "jobs", "blocked");
    for (const lane of g.LANES) expect(ask(s, T + H, lane)).toMatchObject({ ok: false, code: "blocked" });
    const t = T + g.STOP_MS;
    expect(ask(s, t)).toMatchObject({ ok: true, probe: true });
    expect(ask(s, t + 100, "jobs").ok).toBe(false);
    const again = structuredClone(s);
    g.report(s, t + 500, "upthread", "ok", { probe: true });
    expect(ask(s, t + 600)).toMatchObject({ ok: true, probe: false });
    g.report(again, t + 500, "upthread", "blocked");
    expect(again.stop).toMatchObject({ since: T, until: t + 500 + g.STOP_MS });
  });

  it("a late success from before the block, or a login, doesn't restart things", () => {
    const s = g.emptyState();
    g.report(s, T, "upthread", "blocked");
    g.report(s, T + 1, "upthread", "ok");
    expect(s.stop).not.toBeNull();
    expect(g.ask(s, T + g.STOP_MS, "upthread", "upthread", true)).toMatchObject({ ok: true, probe: false });
    expect(s.stop).not.toBeNull();
  });

  it("a pause by hand has no timer and isn't replaced by a timed stop", () => {
    const s = g.emptyState();
    g.trip(s, T, "manual", "owner");
    g.report(s, T, "jobs", "blocked");
    expect(ask(s, T + 100 * H)).toMatchObject({ ok: false, code: "paused", retryAt: null });
    g.resume(s, T);
    expect(ask(s, T).ok).toBe(true);
  });

  it("three unexplained refusals in a row count as a block; a success in between resets them", () => {
    const s = g.emptyState();
    g.report(s, T, "a", "forbidden"); g.report(s, T, "a", "forbidden"); g.report(s, T, "a", "ok"); g.report(s, T, "a", "forbidden"); g.report(s, T, "a", "forbidden");
    expect(s.stop).toBeNull();
    g.report(s, T, "a", "forbidden");
    expect(s.stop?.kind).toBe("blocked");
  });

  it("a slow-down from Reddit holds everyone back until its reset", () => {
    const s = g.emptyState();
    g.report(s, T, "jobs", "rate_limited", { resetSeconds: 30 });
    const d = ask(s);
    expect(d.ok && d.waitMs).toBeGreaterThanOrEqual(30_000);
    g.report(s, T, "jobs", "rate_limited", { resetSeconds: 300 });
    expect(ask(s)).toMatchObject({ ok: false, code: "busy" });
  });
});
