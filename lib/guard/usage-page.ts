import type { Activity } from "./activity";
import { addExtra, dailyLimit, LANES, resume, setLimits, setNames, setSaveWords, trip, used, when, type GuardState, type Lane } from "./state";

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMES: Record<Lane, string> = { upthread: "Claude, using Upthread", jobs: "Scheduled jobs", other: "Other scripts" };

/** Applies one button press. Returns false when the form makes no sense. */
export function applyAction(s: GuardState, now: number, f: { get(k: string): unknown }): boolean {
  const whole = (k: string, min: number, max: number) => {
    const raw = String(f.get(k) ?? "");
    const n = Number(raw);
    return /^\d+$/.test(raw) && n >= min && n <= max ? n : null;
  };
  switch (f.get("action")) {
    case "resume": resume(s, now); return true;
    case "pause": trip(s, now, "manual", "owner"); return true;
    case "extra": {
      const lane = LANES.find((l) => l === f.get("lane"));
      if (!lane) return false;
      addExtra(s, now, lane, 100);
      return true;
    }
    case "limits": {
      const perMinute = whole("perMinute", 1, 60);
      const [upthread, jobs, other] = LANES.map((l) => whole(l, 0, 5000));
      if (perMinute === null || upthread === null || jobs === null || other === null) return false;
      setLimits(s, now, { perMinute, daily: { upthread, jobs, other } });
      return true;
    }
    case "names": setNames(s, Object.fromEntries(LANES.map((l) => [l, String(f.get(l) ?? "")]))); return true;
    case "words": setSaveWords(s, now, f.get("on") === "1"); return true;
    default: return false;
  }
}

const button = (action: string, label: string, extra = "") => `<form method="post"><input type="hidden" name="action" value="${action}">${extra}<button>${esc(label)}</button></form>`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const time = (ms: number) => `<time datetime="${new Date(ms).toISOString()}">${esc(when(ms))}</time>`;

export interface CallView { calls: Activity[] | null; from?: string | null; day?: string | null; period?: string | null; problems?: boolean }

const GROUP_GAP_MS = 10 * 60_000;
const GROUPS_SHOWN = 100, CALLS_SHOWN = 60;
const DAY = 24 * 3600_000;
const KIND = { login: "Logged in to Reddit", search: "Searched Reddit", thread: "Read a thread", link: "Request" };
const RESULT: Record<string, string> = {
  allowed: "allowed; the app sent it itself",
  blocked: "not sent, because Reddit has blocked the app",
  login_rejected: "not sent, because Reddit rejected the login",
  paused: "not sent, because you paused everything",
  daily_limit: "not sent, because the daily limit was reached",
  busy: "not sent, because too many requests were waiting",
  unavailable: "not sent, because the limit couldn't be checked",
  "no answer": "Reddit didn't answer",
  "reported:blocked": "the app reported that Reddit blocked it",
  "reported:login_rejected": "the app reported that Reddit rejected its login",
  "reported:rate_limited": "the app reported that Reddit asked it to slow down",
  "reported:forbidden": "the app reported that Reddit refused a request",
  "reported:error": "the app reported that a request failed",
};
function resultText(r: string): string {
  if (RESULT[r]) return RESULT[r];
  const code = Number(r.match(/^HTTP (\d+)$/)?.[1]);
  if (code >= 200 && code < 400) return "worked";
  if (code === 403) return "Reddit refused it (403)";
  if (code === 404) return "not found on Reddit (404)";
  if (code === 429) return "Reddit asked us to slow down (429)";
  if (code >= 500) return `Reddit had a problem (${code})`;
  return code ? `failed (${code})` : "no result recorded";
}
/** Names that callers send, in words the owner knows. */
const callerLabel = (from: string) => (from === "Claude-User" ? "Claude" : from);
function callerMeaning(a: Activity): string {
  if (a.via === "setup") return "Upthread checking its own Reddit login when its public home page is opened. Not one of your projects.";
  if (a.via === "script") return "An app that calls Reddit itself and asks here for permission first.";
  if (a.from === "Claude Code") return "A Claude Code session, in one of your projects.";
  if (/claude/i.test(a.from)) return "A Claude chat, or a Claude Code session that didn't identify itself.";
  return "The name set in its connector address, or the name the app gave.";
}
const laneName = (s: GuardState, l: Lane) => s.names[l] || NAMES[l];

/** The plain answer to "who used my requests?", for the same 24 hours as the totals. */
function sourcesSection(calls: Activity[] | null, now: number, total: number): string {
  if (!calls) return "";
  const from = (Math.floor(now / 3600_000) - 24) * 3600_000;
  const by = new Map<string, { a: Activity; n: number }>();
  for (const a of calls) if (a.at >= from) by.set(a.from, { a: by.get(a.from)?.a ?? a, n: (by.get(a.from)?.n ?? 0) + sent(a) });
  const known = [...by.values()].reduce((n, x) => n + x.n, 0);
  const rows = [...by.values()].sort((x, y) => y.n - x.n)
    .map(({ a, n }) => `<li><span class="n">${n}</span><div><a href="?${esc(new URLSearchParams({ from: a.from }))}#activity"><b>${esc(callerLabel(a.from))}</b></a><br><span class="dim">${esc(callerMeaning(a))}</span></div></li>`).join("");
  const rest = total > known ? `<li><span class="n">${total - known}</span><div><b>No details recorded</b><br><span class="dim">Counted, but without a caller. Requests from before this page recorded callers show up here.</span></div></li>` : "";
  return `<h2>Where requests came from</h2><p class="dim">Last 24 hours. Select a name to see what it did.</p><ul class="sources">${rows}${rest}${rows || rest ? "" : "<li>No requests yet.</li>"}</ul>`;
}
const sent = (a: Activity) => a.requests.filter((r) => r.sent).length;
const isProblem = (a: Activity) => a.outcome !== "ok" && a.outcome !== "allowed";
function problemText(a: Activity): string {
  const bad = a.requests.find((r) => resultText(r.result) !== "worked" && r.result !== "allowed");
  const why = bad ? resultText(bad.result) : "the call failed";
  return a.outcome.startsWith("partial") ? `Some threads couldn't be read: ${why}` : why[0].toUpperCase() + why.slice(1);
}

/** Calls from one caller with no long gap between them: usually one question or one job. Newest first. */
export function groupCalls(calls: Activity[]): Activity[][] {
  const groups: Activity[][] = [];
  const open = new Map<string, Activity[]>();
  for (const a of [...calls].sort((x, y) => y.at - x.at)) {
    const key = JSON.stringify([a.from, a.job ?? ""]);
    const g = open.get(key);
    if (g && g[g.length - 1].at - a.at <= GROUP_GAP_MS) g.push(a);
    else {
      const fresh = [a];
      open.set(key, fresh);
      groups.push(fresh);
    }
  }
  return groups;
}

function groupTitle(g: Activity[]): string {
  const words = [...new Set([...g].reverse().flatMap((a) => (a.words ? [a.words] : [])))];
  if (words.length) return `“${words[0]}”${words.length > 1 ? ` and ${plural(words.length - 1, "more search").replace("searchs", "searches")}` : ""}`;
  if (g[0].job) return `Job ${g[0].job}`;
  const counts = new Map<string, number>();
  for (const a of g) counts.set(a.what, (counts.get(a.what) ?? 0) + 1);
  return [...counts].reverse().map(([w, n]) => (n > 1 ? `${w} ×${n}` : w)).join(", ");
}

function callHtml(a: Activity): string {
  return `<details class="call"><summary><b>${esc(a.what)}</b>${a.words ? ` “${esc(a.words)}”` : ""} <span class="dim">${time(a.at)} · ${plural(sent(a), "request")}</span>${isProblem(a) ? `<span class="problem">⚠ ${esc(problemText(a))}</span>` : ""}</summary>
<ul>${a.requests.map((r) => `<li>${KIND[r.kind] ?? "Request"}: ${esc(resultText(r.result))}</li>`).join("")}${a.ms ? `<li class="dim">Took ${(a.ms / 1000).toFixed(1)} seconds in total</li>` : ""}</ul></details>`;
}

function groupHtml(g: Activity[]): string {
  const requests = g.reduce((n, a) => n + sent(a), 0), problems = g.filter(isProblem).length;
  return `<details class="group"><summary><span class="title">${esc(groupTitle(g))}</span><span class="count">${plural(requests, "request")}</span>
<span class="dim">${time(g[0].at)} · ${esc(callerLabel(g[0].from))} · ${plural(g.length, "call")}</span>${problems ? `<span class="problem">⚠ ${plural(problems, "problem")}</span>` : ""}</summary>
<div class="inside">${g.slice(0, CALLS_SHOWN).map(callHtml).join("")}${g.length > CALLS_SHOWN ? `<p class="dim">And ${g.length - CALLS_SHOWN} earlier calls in this group.</p>` : ""}</div></details>`;
}

function activitySection(v: CallView, now: number, saveWords: boolean): string {
  if (!v.calls) return '<h2 id="activity">Activity</h2><p class="bad">The list of calls couldn\'t be loaded. The limits still work.</p>';
  const day = v.day && /^\d{4}-\d\d-\d\d$/.test(v.day) ? v.day : null;
  const period = day ? "" : v.period === "7" || v.period === "all" ? v.period : "1";
  const url = (o: { from?: string | null; period?: string; problems?: boolean; day?: string | null }) => {
    const x = { from: v.from, period, problems: v.problems, day, ...o };
    const q = new URLSearchParams();
    if (x.from) q.set("from", x.from);
    if (x.day) q.set("day", x.day);
    else if (x.period && x.period !== "1") q.set("period", x.period);
    if (x.problems) q.set("problems", "1");
    return `?${esc(q)}#activity`;
  };
  const chip = (on: boolean, href: string, label: string) => `<a class="chip"${on ? ' aria-current="true"' : ""} href="${href}">${esc(label)}</a>`;
  const inPeriod = v.calls.filter((a) => (day ? new Date(a.at).toISOString().startsWith(day) : period === "all" || a.at > now - Number(period) * DAY));
  const callers = new Map<string, number>();
  for (const a of inPeriod) callers.set(a.from, (callers.get(a.from) ?? 0) + sent(a));
  if (v.from && !callers.has(v.from)) callers.set(v.from, 0);
  const groups = groupCalls(inPeriod.filter((a) => !v.from || a.from === v.from)).filter((g) => !v.problems || g.some(isProblem));
  return `<h2 id="activity">Activity</h2>
<p class="dim">Each row is a set of calls made close together, usually one question. Open it for the calls, then open a call for its Reddit requests.</p>
<div class="chips"><span>When</span>${chip(period === "1", url({ period: "1", day: null }), "Last 24 hours")}${chip(period === "7", url({ period: "7", day: null }), "7 days")}${chip(period === "all", url({ period: "all", day: null }), "All saved")}${day ? chip(true, url({ day: null }), `${day} (UTC) ✕`) : ""}</div>
<div class="chips"><span>Who</span>${chip(!v.from, url({ from: null }), "Everyone")}${[...callers].sort(([, a], [, b]) => b - a).map(([n, c]) => chip(v.from === n, url({ from: n }), `${callerLabel(n)}: ${c}`)).join("")}</div>
<div class="chips"><span>Show</span>${chip(!v.problems, url({ problems: false }), "Everything")}${chip(!!v.problems, url({ problems: true }), "Problems only")}</div>
${groups.slice(0, GROUPS_SHOWN).map(groupHtml).join("") || `<p class="empty">${v.calls.length ? "Nothing matches these choices." : "Nothing recorded yet. New calls will appear here."}</p>`}
${groups.length > GROUPS_SHOWN ? `<p class="dim">Showing the newest ${GROUPS_SHOWN} of ${groups.length}. Choose a day below to see older ones.</p>` : ""}
${saveWords ? "" : `<div class="tip"><p>Want to see what each search was for? Search words will be saved in your own database and shown only here.</p>${button("words", "Save search words", '<input type="hidden" name="on" value="1">')}</div>`}`;
}

function daysSection(s: GuardState): string {
  const days = Object.entries(s.days).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14)
    .map(([d, apps]) => ({ d, ...Object.values(apps).reduce((t, c) => ({ sent: t.sent + c.sent, refused: t.refused + c.refused, failed: t.failed + c.failed }), { sent: 0, refused: 0, failed: 0 }) }));
  const most = Math.max(1, ...days.map((x) => x.sent));
  return `<h2>By day</h2><p class="dim">Days start at midnight UTC. Select one to see its activity.</p>
<table><tr><th>Day</th><th class="wide">Requests</th><th>Not sent</th><th>Failed</th></tr>${days.map((x) => `<tr><td><a href="?day=${esc(x.d)}#activity">${esc(x.d)}</a></td><td class="wide"><span class="row"><span class="bar" style="width:${Math.round((x.sent / most) * 75)}%"></span>${x.sent}</span></td><td>${x.refused}</td><td>${x.failed}</td></tr>`).join("") || '<tr><td colspan="4">Nothing yet.</td></tr>'}</table>`;
}

const CSS = `:root{color-scheme:light dark;--bg:#fff;--ink:#191919;--dim:#666;--line:#e2e2e2;--soft:#f5f5f5;--fill:#257de0;--track:#dbe8f8;--good:#0aac23;--bad:#dc3c3d}
@media(prefers-color-scheme:dark){:root{--bg:#191919;--ink:#efefef;--dim:#9c9c9c;--line:#383838;--soft:#242424;--fill:#338ced;--track:#24364b}}
*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;max-width:780px;margin:32px auto 80px;padding:0 16px;background:var(--bg);color:var(--ink)}
h1{font-size:26px;margin:0 0 16px}h2{font-size:20px;margin:40px 0 8px}p{margin:8px 0}a{color:inherit}
.dim{color:var(--dim);font-size:14px}.good,.bad{border-left:4px solid var(--good);padding:4px 12px}.bad{border-color:var(--bad)}
.status{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}.headline{font-size:20px;margin:16px 0}
button{font:inherit;padding:6px 14px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--ink);cursor:pointer}
.lane{display:grid;grid-template-columns:190px 1fr 80px auto;gap:12px;align-items:center;padding:8px 0}.lane button{font-size:14px;padding:4px 10px}
.track{height:8px;border-radius:4px;background:var(--track);overflow:hidden}.track i{display:block;height:100%;background:var(--fill);border-radius:4px}.track .over{background:var(--bad)}
.chips{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0}.chips span{width:44px;color:var(--dim);font-size:14px}.chip{padding:4px 12px;border:1px solid var(--line);border-radius:16px;text-decoration:none;font-size:14px}.chip[aria-current]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
details>summary{cursor:pointer}.group{border:1px solid var(--line);border-radius:8px;margin:8px 0}.group>summary{display:grid;grid-template-columns:1fr auto;gap:0 16px;padding:12px 16px;list-style:none}.group>summary::-webkit-details-marker{display:none}.group[open]>summary{border-bottom:1px solid var(--line);background:var(--soft)}
.title{font-weight:600;overflow-wrap:anywhere}.title::before{content:"▸ ";color:var(--dim)}.group[open] .title::before{content:"▾ "}.count{white-space:nowrap}.problem{display:block;font-size:14px;grid-column:1/-1}
.inside{padding:4px 16px 12px}.call{padding:8px 0;border-bottom:1px solid var(--line)}.call:last-child{border:0}.call ul{margin:8px 0;padding-left:36px;font-size:14px}
.sources{list-style:none;padding:0;margin:8px 0}.sources li{display:flex;gap:16px;padding:10px 0;border-bottom:1px solid var(--line)}.n{min-width:44px;font-size:20px;font-weight:600;text-align:right}
.empty,.tip{background:var(--soft);border-radius:8px;padding:12px 16px}.tip{margin-top:16px}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid var(--line);white-space:nowrap}.wide{width:60%}.row{display:flex;align-items:center;gap:8px}.bar{height:12px;background:var(--fill);border-radius:0 4px 4px 0}
.settings>summary{font-size:20px;font-weight:600;margin:40px 0 8px}label{display:flex;justify-content:space-between;gap:16px;max-width:460px;margin:8px 0}input{font:inherit;width:16em}input[type=number]{width:6em}h3{font-size:16px;margin:24px 0 4px}
@media(max-width:600px){.lane{grid-template-columns:1fr auto}.track{grid-column:1/-1;order:3}.lane form{order:4}}`;

/** Top to bottom: is it running, how much is used, what used it, then settings. */
export function usagePage(s: GuardState, now: number, shared: boolean, error = "", view: CallView = { calls: [] }): string {
  const stop = s.stop;
  const why = stop && { blocked: "Reddit blocked the app", login: "Reddit rejected the login", manual: "Paused by you" }[stop.kind];
  const status = stop
    ? `<div class="bad"><b>Stopped.</b> ${esc(why)} on ${time(stop.since)}${stop.kind === "manual" ? "" : ` (seen by ${esc(stop.app)})`}. ${stop.until === null ? "Stays stopped until you resume." : `One test request is allowed after ${time(stop.until)}.`}
${stop.kind === "manual" ? "" : "<p>Resuming early sends requests to Reddit again right away. If it's still blocked, everything stops for another 12 hours.</p>"}</div>${button("resume", stop.kind === "manual" ? "Resume" : "Override: resume now")}`
    : `<div class="good"><b>Running.</b> Requests to Reddit are allowed.</div>${button("pause", "Pause everything")}`;
  const total = LANES.reduce((n, l) => n + used(s, l, now), 0);
  const problems = (view.calls ?? []).filter((a) => a.at > now - DAY && isProblem(a)).length;
  const lanes = LANES.map((l) => {
    const u = used(s, l, now), max = dailyLimit(s, l, now);
    return `<div class="lane"><span>${esc(laneName(s, l))}</span><span class="track"><i${u >= max ? ' class="over"' : ""} style="width:${Math.min(100, max ? (u / max) * 100 : 100)}%"></i></span><span>${u} of ${max}</span>${button("extra", "Add 100 for 24 hours", `<input type="hidden" name="lane" value="${l}">`)}</div>`;
  }).join("");
  const field = (name: string, label: string, v: number, max: number) => `<label>${esc(label)} <input name="${name}" type="number" min="${name === "perMinute" ? 1 : 0}" max="${max}" value="${v}" required></label>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Upthread usage</title><style>${CSS}</style></head><body>
<h1>Reddit usage</h1>${error ? `<p class="bad">${esc(error)}</p>` : ""}
${shared ? "" : '<p class="bad"><b>No shared database connected.</b> Each server copy counts on its own, and counts reset, so the limits here are not reliable.</p>'}
<div class="status">${status}</div>
<p class="headline"><b>${plural(total, "Reddit request")}</b> in the last 24 hours. ${view.calls === null ? "" : problems ? `<a href="?problems=1#activity">${plural(problems, "call")} had a problem</a>.` : "No problems recorded."}</p>
${sourcesSection(view.calls, now, total)}
<h2>Daily limits</h2>${lanes}
${activitySection(view, now, s.saveWords)}
${daysSection(s)}
<details class="settings"><summary>Settings and history</summary>
<h3>Limits</h3><form method="post"><input type="hidden" name="action" value="limits">${field("perMinute", "Requests a minute, everything together", s.limits.perMinute, 60)}${LANES.map((l) => field(l, `${laneName(s, l)}, per 24 hours`, s.limits.daily[l], 5000)).join("")}<button>Save limits</button></form>
<h3>Names</h3><p>What each daily limit is called on this page.</p><form method="post"><input type="hidden" name="action" value="names">${LANES.map((l) => `<label>${esc(NAMES[l])} <input name="${l}" maxlength="40" value="${esc(laneName(s, l))}"></label>`).join("")}<button>Save names</button></form>
<h3>Search words</h3><p>${s.saveWords ? "On. Search words are saved in your database with the last 1,000 calls and shown only on this page." : "Off. Only the type of call is saved."}</p>${s.saveWords ? button("words", "Turn off and delete saved words", '<input type="hidden" name="on" value="0">') : button("words", "Save search words", '<input type="hidden" name="on" value="1">')}
<h3>Pauses, blocks and changes</h3><ul>${s.events.map((e) => `<li>${time(e.at)}: ${esc(e.text)}</li>`).join("") || "<li>None.</li>"}</ul></details>
<script>for(const t of document.querySelectorAll("time"))t.textContent=new Date(t.dateTime).toLocaleString([],{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})</script></body></html>`;
}
