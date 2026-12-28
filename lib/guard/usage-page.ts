import type { Activity } from "./activity";
import { addExtra, dailyLimit, hiddenSince, LANES, resume, setCaller, setLimits, setNames, setSaveWords, trip, used, when, type GuardState, type Lane } from "./state";

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMES: Record<Lane, string> = { upthread: "Claude", jobs: "Scheduled jobs", other: "Other scripts" };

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
    case "caller": return setCaller(s, String(f.get("from") ?? ""), String(f.get("name") ?? ""));
    case "words": setSaveWords(s, now, f.get("on") === "1"); return true;
    default: return false;
  }
}

const button = (action: string, label: string, extra = "", confirm = "") =>
  `<form method="post"${confirm ? ` onsubmit="return confirm('${esc(confirm)}')"` : ""}><input type="hidden" name="action" value="${action}">${extra}<button>${esc(label)}</button></form>`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** Shown in the reader's own time zone by the script at the end of the page; UTC without it. */
const time = (ms: number, style: "full" | "clock" | "mid" = "full") => `<time data-style="${style}" datetime="${new Date(ms).toISOString()}">${esc(when(ms))}</time>`;
const list = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

export interface CallView {
  calls: Activity[] | null;
  from?: string | null; day?: string | null; period?: string | null; problems?: boolean;
  /** The button that was just pressed, to confirm it worked. */
  done?: string | null;
}

const GROUP_GAP_MS = 10 * 60_000;
const GROUPS_SHOWN = 50, CALLS_SHOWN = 60;
const DAY = 24 * 3600_000;
const LOW = 0.7; // offer extra requests once this much is used
const DONE: Record<string, string> = {
  pause: "Paused. Nothing will be sent to Reddit until you resume.",
  resume: "Resumed. Requests to Reddit are allowed again.",
  extra: "Added 100 extra requests for the next 24 hours.",
  limits: "Limits saved.",
  names: "Names saved.",
  caller: "Saved. It won't be marked as new again.",
  "words-on": "Search words will be saved from now on.",
  "words-off": "Search words are off, and the saved ones are deleted.",
};
const KIND = { login: "Logged in to Reddit", search: "Searched Reddit", thread: "Opened a thread", link: "Request" };
const RESULT: Record<string, string> = {
  allowed: "allowed",
  blocked: "not sent, because Reddit has blocked the app",
  login_rejected: "not sent, because Reddit rejected the login",
  paused: "not sent, because you paused everything",
  daily_limit: "not sent, because the daily limit was reached",
  busy: "not sent, because too many requests were waiting",
  unavailable: "not sent, because the limit couldn't be checked",
  "no answer": "Reddit didn't answer",
  "reported:blocked": "Reddit blocked it",
  "reported:login_rejected": "Reddit rejected its login",
  "reported:rate_limited": "Reddit asked it to slow down",
  "reported:forbidden": "Reddit refused a request",
  "reported:error": "a request failed",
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

const laneName = (s: GuardState, l: Lane) => s.names[l] || NAMES[l];
/** What a caller sends as its name, in words the owner knows. */
function callerLabel(s: GuardState, a: Pick<Activity, "from" | "via">): string {
  if (a.via === "setup") return "Upthread itself";
  if (Object.hasOwn(s.callers, a.from)) return s.callers[a.from];
  if (a.from === "Claude-User") return "Claude";
  return Object.values(s.names).find((n) => n.toLowerCase() === a.from.toLowerCase()) ?? a.from;
}
/** Everyday callers that need no confirming. Anything else is new until the owner says they know it. */
const isNew = (s: GuardState, a: Activity) => a.via !== undefined && a.via !== "setup" && a.from !== "Claude-User" && a.from !== "Claude Code" && !Object.hasOwn(s.callers, a.from);
function newCallersSection(s: GuardState, calls: Activity[] | null): string {
  const fresh = new Map<string, Activity>();
  for (const a of calls ?? []) if (isNew(s, a) && !fresh.has(a.from)) fresh.set(a.from, a);
  return [...fresh.values()].slice(0, 5).map((a) => `<div class="notice new"><span><b>New: ${esc(callerLabel(s, a))}</b><br><span class="dim">${esc(callerMeaning(a))}. Last seen ${time(a.at, "mid")}. Don't recognize it? Pause everything above.</span></span>
<form method="post"><input type="hidden" name="action" value="caller"><input type="hidden" name="from" value="${esc(a.from)}"><input name="name" aria-label="Name to show" maxlength="40" value="${esc(callerLabel(s, a))}"><button>I know this one</button></form></div>`).join("");
}
/** Reddit counted more than we allowed, so something used Reddit without asking here. */
function hiddenSection(s: GuardState, now: number): string {
  const found = hiddenSince(s, now - DAY);
  if (!found.length) return "";
  const total = found.reduce((n, h) => n + h.count, 0);
  return `<div class="notice bad"><span><b>Something used Reddit without telling this page.</b><br>Reddit counted at least ${plural(total, "request")} in the last 24 hours that nobody here asked for. It happened around ${list(found.slice(0, 3).map((h) => time(h.at, "mid")))}${found.length > 3 ? `, and ${found.length - 3} other times` : ""}. It's probably a project that isn't connected yet.</span></div>`;
}
function callerMeaning(a: Activity): string {
  if (a.via === "setup") return "Checking its Reddit login when its home page is opened";
  if (a.via === "script") return "An app that calls Reddit itself, after asking here";
  if (a.app) return `A project, using ${a.app === "Claude-User" ? "Claude" : a.app}`;
  if (a.from === "Claude Code") return "A Claude Code session that didn't say which project";
  if (/claude/i.test(a.from)) return "Most likely a Claude chat, since Claude Code is listed separately";
  return "Named in its connector address or by the app";
}

/** History notes use internal names for the limits; show the owner's. */
const eventText = (s: GuardState, text: string) => text
  .replace("from upthread", "from Claude or Upthread")
  .replace(/\b(upthread|jobs|other)(?=,? for 24 hours| \d+)/g, (l) => laneName(s, l as Lane));
const sent = (a: Activity) => a.requests.filter((r) => r.sent).length;
const isProblem = (a: Activity) => a.outcome !== "ok" && a.outcome !== "allowed";
function problemText(a: Activity): string {
  const bad = a.requests.find((r) => resultText(r.result) !== "worked" && r.result !== "allowed");
  const why = bad ? resultText(bad.result) : "the call failed";
  return a.outcome.startsWith("partial") ? `Some threads couldn't be opened: ${why}` : why[0].toUpperCase() + why.slice(1);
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

/** One sentence for a group of calls, such as: Claude searched for “desk” and read 3 threads. */
export function sentence(s: GuardState, g: Activity[]): string {
  const who = callerLabel(s, g[0]);
  if (g[0].via === "setup") return "Upthread checked its Reddit login";
  if (g[0].via === "script") {
    const asked = g.filter((a) => a.what.startsWith("Asked")), allowed = asked.filter((a) => a.outcome === "allowed").length;
    const count = !asked.length ? "reported a problem" : allowed === asked.length ? `sent ${plural(allowed, "request")}` : allowed ? `sent ${allowed} of the ${asked.length} requests it wanted` : `couldn't send ${plural(asked.length, "request")}`;
    return `${who} ${count}${g[0].job ? ` for ${g[0].job}` : ""}`;
  }
  const searches = g.filter((a) => a.what === "Search");
  const words = [...new Set([...searches].reverse().flatMap((a) => (a.words ? [a.words] : [])))];
  const threads = g.reduce((n, a) => n + Number(a.what.match(/^Read (\d+)/)?.[1] ?? 0), 0);
  const did: string[] = [];
  if (words.length) did.push(`searched for ${words.length > 2 ? `“${words[0]}”, “${words[1]}” and ${words.length - 2} more` : list(words.map((w) => `“${w}”`))}`);
  else if (searches.length) did.push(searches.length === 1 ? "searched Reddit" : `searched Reddit ${searches.length} times`);
  if (threads) did.push(`read ${plural(threads, "thread")}`);
  return `${who} ${did.join(words.length > 1 && did.length > 1 ? ", then " : " and ") || "contacted Reddit"}`;
}

function stepHtml(a: Activity, open: boolean): string {
  const title = a.words ? `Searched for “${a.words}”` : a.what === "Search" ? "Searched Reddit" : a.what;
  return `<details class="step"${open ? " open" : ""}><summary><span>${esc(title)}</span> <span class="dim">${time(a.at, "clock")}</span>${isProblem(a) ? `<span class="problem">${esc(problemText(a))}</span>` : ""}</summary>
<ul>${a.requests.map((r) => `<li>${KIND[r.kind] ?? "Request"}: ${esc(resultText(r.result))}</li>`).join("")}${a.ms ? `<li>Took ${(a.ms / 1000).toFixed(1)} seconds</li>` : ""}</ul></details>`;
}
function groupHtml(s: GuardState, g: Activity[]): string {
  const problems = [...new Set(g.filter(isProblem).map(problemText))];
  const steps = [...g].reverse();
  return `<details class="group" data-at="${new Date(g[0].at).toISOString()}"><summary><span class="what">${esc(sentence(s, g))}</span><span class="dim side">${time(g[0].at, "clock")}</span>
<span class="dim">${plural(g.reduce((n, a) => n + sent(a), 0), "request")}</span>${problems.length ? `<span class="problem">${esc(problems[0])}${problems.length > 1 ? `, and ${plural(problems.length - 1, "other problem")}` : ""}</span>` : ""}</summary>
<div class="steps">${steps.slice(0, CALLS_SHOWN).map((a) => stepHtml(a, steps.length === 1)).join("")}${steps.length > CALLS_SHOWN ? `<p class="dim">And ${steps.length - CALLS_SHOWN} more like these.</p>` : ""}</div></details>`;
}

/** Who used the requests, for the same 24 hours as the totals. Each name filters the activity below. */
function sourcesSection(s: GuardState, v: CallView, now: number, total: number): string {
  if (!v.calls) return "";
  const since = (Math.floor(now / 3600_000) - 24) * 3600_000;
  const by = new Map<string, { a: Activity; n: number }>();
  for (const a of v.calls) if (a.at >= since) by.set(a.from, { a: by.get(a.from)?.a ?? a, n: (by.get(a.from)?.n ?? 0) + sent(a) });
  const known = [...by.values()].reduce((n, x) => n + x.n, 0);
  const row = (name: string, meaning: string, n: number) => `<span class="name">${esc(name)}</span><span class="n">${n}</span><span class="dim">${esc(meaning)}</span>`;
  const rows = [...by.values()].sort((x, y) => y.n - x.n)
    .map(({ a, n }) => `<li><a href="?${esc(new URLSearchParams({ from: a.from }))}#activity"${v.from === a.from ? ' aria-current="true"' : ""}>${row(callerLabel(s, a), callerMeaning(a), n)}</a></li>`).join("");
  const rest = total > known ? `<li><div>${row("Unknown", "Sent before this page started recording who asked", total - known)}</div></li>` : "";
  return rows || rest ? `<h2>Who used Reddit</h2><p class="dim">Requests in the last 24 hours. Select a name to see what it did.</p><ul class="sources">${rows}${rest}</ul>` : "";
}

function activitySection(s: GuardState, v: CallView, now: number): string {
  if (!v.calls) return '<h2 id="activity">What they did</h2><p class="notice bad">The activity list couldn\'t be loaded. Limits still work. Reload the page to try again.</p>';
  const day = v.day && /^\d{4}-\d\d-\d\d$/.test(v.day) && !Number.isNaN(Date.parse(v.day)) ? v.day : null;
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
  const tab = (id: string, text: string) => `<a href="${url({ period: id, day: null })}"${period === id ? ' aria-current="true"' : ""}>${text}</a>`;
  const only = (text: string, href: string) => `<a class="only" href="${href}" aria-label="${esc(`Stop showing only ${text}`)}">Only ${esc(text)} <span aria-hidden="true">✕</span></a>`;
  const inPeriod = v.calls.filter((a) => (day ? new Date(a.at).toISOString().startsWith(day) : period === "all" || a.at > now - Number(period) * DAY));
  const groups = groupCalls(inPeriod.filter((a) => !v.from || a.from === v.from)).filter((g) => !v.problems || g.some(isProblem));
  const chosen = v.from ? callerLabel(s, v.calls.find((a) => a.from === v.from) ?? { from: v.from }) : "";
  const empty = !v.calls.length ? "Nothing yet. The next time Claude or an app uses Reddit, it will show up here."
    : v.problems ? "No problems here." : period === "1" && !v.from ? "Nothing in the last 24 hours." : "Nothing here for this choice.";
  return `<h2 id="activity">What they did</h2><p class="dim">Select a line to see each step.</p>
<nav class="filters"><span class="tabs">${tab("1", "24 hours")}${tab("7", "7 days")}${tab("all", "All")}</span>${day ? only(dayName(day), url({ day: null })) : ""}${v.from ? only(chosen, url({ from: null })) : ""}${v.problems ? only("problems", url({ problems: false })) : inPeriod.some((a) => isProblem(a) && (!v.from || a.from === v.from)) ? `<a href="${url({ problems: true })}">Show only problems</a>` : ""}</nav>
${s.saveWords ? "" : `<div class="notice"><span>Want to see what Claude searched for? The words stay in your own database.</span>${button("words", "Show search words", '<input type="hidden" name="on" value="1">')}</div>`}
<div id="log">${groups.slice(0, GROUPS_SHOWN).map((g) => groupHtml(s, g)).join("") || `<p>${empty}</p>`}</div>
${groups.length > GROUPS_SHOWN ? `<p class="dim">These are the newest ${GROUPS_SHOWN} of ${groups.length}. Choose a day below to see older ones.</p>` : ""}`;
}

const dayName = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
function daysSection(s: GuardState): string {
  const days = Object.entries(s.days).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14)
    .map(([d, apps]) => ({ d, ...Object.values(apps).reduce((t, c) => ({ sent: t.sent + c.sent, bad: t.bad + c.refused + c.failed }), { sent: 0, bad: 0 }) }));
  if (!days.length) return "";
  const most = Math.max(1, ...days.map((x) => x.sent));
  return `<h2>Day by day</h2><p class="dim">Requests per day, counted from midnight UTC. Select a day to see what happened.</p>
<ul class="days">${days.map((x) => `<li><a href="?day=${esc(x.d)}#activity"><span>${esc(dayName(x.d))}</span><span class="row"><i style="width:${Math.round((x.sent / most) * 70)}%"></i>${x.sent}</span><span class="dim">${x.bad ? plural(x.bad, "problem") : ""}</span></a></li>`).join("")}</ul>`;
}

const CSS = `:root{color-scheme:light dark;--bg:#fff;--ink:#191919;--dim:#666;--line:#e2e2e2;--soft:#f3f5f8;--fill:#257de0;--track:#dbe8f8;--thread:#b9cbe2;--good:#0aac23;--bad:#dc3c3d;--badtext:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#191919;--ink:#efefef;--dim:#a6a6a6;--line:#383838;--soft:#23272d;--fill:#338ced;--track:#24364b;--thread:#3d5573;--badtext:#ff8a84}}
*{box-sizing:border-box}body{font:17px/1.5 "Avenir Next",Avenir,"Segoe UI",system-ui,sans-serif;max-width:700px;margin:40px auto 96px;padding:0 20px;background:var(--bg);color:var(--ink)}
h1{font-size:30px;line-height:1.2;font-weight:600;margin:0}h2{font-size:21px;font-weight:600;margin:52px 0 0;scroll-margin-top:16px}h3{font-size:17px;font-weight:600;margin:28px 0 4px}p{margin:6px 0}
a{color:inherit;text-underline-offset:3px}a:focus-visible,summary:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid var(--fill);outline-offset:2px;border-radius:4px}
.dim{color:var(--dim);font-size:15px}.problem{color:var(--badtext);font-size:15px;display:block;grid-column:1/-1}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;flex-wrap:wrap}.top h1::before{content:"";display:inline-block;width:14px;height:14px;border-radius:50%;background:var(--good);margin-right:12px}.top.stopped h1::before{border-radius:2px;background:var(--bad)}
.lead{font-size:19px;margin:12px 0 0}
button{font:inherit;font-size:15px;padding:7px 14px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink);cursor:pointer;white-space:nowrap}button:hover{border-color:var(--dim)}
.notice{background:var(--soft);padding:12px 16px;border-radius:6px;margin:16px 0;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}.notice.bad{border-left:4px solid var(--bad)}.notice>span{flex:1 1 260px}
.new form{display:flex;gap:8px;flex-wrap:wrap}.new input{width:11em}
.lanes{margin-top:28px}.lane{display:grid;grid-template-columns:200px 1fr 130px;gap:4px 16px;align-items:center;padding:7px 0}.lane form{grid-column:1/-1}.lane>:nth-child(3){text-align:right}
.track{height:8px;border-radius:4px;background:var(--track);overflow:hidden}.track i{display:block;height:100%;background:var(--fill)}.track .over{background:var(--bad)}
ul.sources,ul.days{list-style:none;padding:0;margin:8px 0 0}.sources li>*{display:grid;grid-template-columns:1fr auto;gap:0 16px;padding:11px 12px;margin:0 -12px;border-radius:6px;text-decoration:none}.sources a:hover,.sources a[aria-current],.days a:hover,.group>summary:hover{background:var(--soft)}.sources a .name{text-decoration:underline}.name,.what{font-weight:600}.n{font-weight:600;grid-row:span 2;align-self:center;font-size:19px}
.filters{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:14px 0;font-size:15px}.tabs{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}.tabs a{padding:6px 14px;text-decoration:none}.tabs a+a{border-left:1px solid var(--line)}.tabs a[aria-current]{background:var(--ink);color:var(--bg)}.only{background:var(--track);padding:5px 12px;border-radius:16px;text-decoration:none}
#log h3{margin:20px 0 4px;color:var(--dim)}summary{cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}
.group>summary{display:grid;grid-template-columns:1fr auto;gap:0 16px;padding:10px 12px 10px 30px;margin:0 -12px;border-radius:6px;position:relative}.group>summary::before{content:"";position:absolute;left:13px;top:19px;border:solid var(--dim);border-width:0 2px 2px 0;width:7px;height:7px;transform:rotate(-45deg)}.group[open]>summary::before{transform:rotate(45deg);top:17px}.what{overflow-wrap:anywhere}
.steps{margin:0 0 14px 4px;padding-left:20px;border-left:2px solid var(--thread)}.step{padding:5px 0}.step>summary span:first-child{text-decoration:underline dotted;text-underline-offset:4px}.step ul{list-style:none;margin:4px 0 4px 4px;padding-left:16px;border-left:2px solid var(--thread);font-size:15px;color:var(--dim)}
.days a{display:grid;grid-template-columns:120px 1fr 100px;gap:12px;padding:6px 12px;margin:0 -12px;border-radius:6px;text-decoration:none}.days a>:first-child{text-decoration:underline}.row{display:flex;align-items:center;gap:8px}.row i{height:12px;background:var(--fill);border-radius:0 4px 4px 0}
.settings{margin-top:52px;border-top:1px solid var(--line);padding-top:16px}.settings>summary{font-size:21px;font-weight:600}.settings>summary::after{content:" (limits, names, search words)";font-size:15px;font-weight:400;color:var(--dim)}
label{display:flex;justify-content:space-between;align-items:center;gap:16px;max-width:480px;margin:8px 0}input{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit;width:14em}input[type=number]{width:6em}.known{display:flex;gap:8px;margin:6px 0}.extras{display:flex;gap:10px;flex-wrap:wrap}
@media(max-width:560px){body{margin-top:24px}h1{font-size:25px}.lane{grid-template-columns:1fr auto}.track{grid-column:1/-1;grid-row:2}.days a{grid-template-columns:96px 1fr auto}label{flex-wrap:wrap;gap:4px 16px}}`;

// Times in the reader's time zone, and a heading for each of their days.
const SCRIPT = `(()=>{const day=d=>{const n=new Date(),y=new Date(n);y.setDate(n.getDate()-1);const k=d.toDateString();return k===n.toDateString()?"Today":k===y.toDateString()?"Yesterday":d.toLocaleDateString([],{weekday:"long",month:"long",day:"numeric"})};
for(const t of document.querySelectorAll("time")){const d=new Date(t.dateTime),c=d.toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});const n=day(d);t.textContent=t.dataset.style==="clock"?c:(t.dataset.style==="mid"?n.replace(/^(Today|Yesterday)$/,x=>x.toLowerCase()):n)+", "+c}
let last="";for(const g of document.querySelectorAll("#log .group")){const l=day(new Date(g.dataset.at));if(l!==last){const h=document.createElement("h3");h.textContent=l;g.before(h);last=l}}
if(location.search.includes("done="))history.replaceState(null,"",location.pathname)})()`;

function statusSection(s: GuardState, lead: string): string {
  const stop = s.stop;
  if (!stop) {
    return `<div class="top"><h1>Reddit is working</h1>${button("pause", "Pause everything", "", "Pause all Reddit requests, for Claude and every connected app? You can resume at any time.")}</div>${lead}`;
  }
  if (stop.kind === "manual") return `<div class="top stopped"><h1>Paused by you</h1>${button("resume", "Resume")}</div><p class="lead">Nothing has been sent to Reddit since you paused it (${time(stop.since, "mid")}). It stays paused until you resume.</p>`;
  const what = stop.kind === "blocked" ? "Reddit blocked us" : "Reddit rejected our login";
  return `<div class="top stopped"><h1>${what}</h1>${button("resume", "Resume now anyway", "", "Send requests to Reddit again right away? If it is still refusing them, everything stops for another 12 hours.")}</div>
<p class="lead">Everything stopped ${time(stop.since, "mid")}, after a request from ${esc(callerLabel(s, { from: stop.app === "upthread" ? "Claude or Upthread" : stop.app }))}. ${stop.until === null ? "" : `The next request after ${time(stop.until, "mid")} will be a test. If it works, everything restarts by itself.`}</p>`;
}

/** Plain sentences first (is it working, what's left, who used it, what they did), with details on click. */
export function usagePage(s: GuardState, now: number, shared: boolean, error = "", view: CallView = { calls: [] }): string {
  const total = LANES.reduce((n, l) => n + used(s, l, now), 0);
  const problems = (view.calls ?? []).filter((a) => a.at > now - DAY && isProblem(a)).length;
  const lead = `<p class="lead">${total ? `${plural(total, "request")} sent in the last 24 hours` : "No requests in the last 24 hours"}${view.calls === null ? "." : problems ? `. <a href="?problems=1#activity">${plural(problems, "problem")} to look at</a>.` : ", with no problems."}</p>`;
  const extra = (l: Lane, text: string) => button("extra", text, `<input type="hidden" name="lane" value="${l}">`);
  const lanes = LANES.map((l) => {
    const u = used(s, l, now), max = dailyLimit(s, l, now);
    return `<div class="lane"><span>${esc(laneName(s, l))}</span><span class="track"><i${u >= max ? ' class="over"' : ""} style="width:${Math.min(100, max ? (u / max) * 100 : 100)}%"></i></span><span class="dim">${u >= max ? "limit reached" : `${max - u} of ${max} left`}</span>${u >= max * LOW ? extra(l, "Add 100 for 24 hours") : ""}</div>`;
  }).join("");
  const number = (name: string, label: string, v: number, max: number) => `<label>${esc(label)} <input name="${name}" type="number" min="${name === "perMinute" ? 1 : 0}" max="${max}" value="${v}" required></label>`;
  const done = DONE[view.done ?? ""];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Reddit usage</title><style>${CSS}</style></head><body>
${error ? `<p class="notice bad" role="alert">${esc(error)}</p>` : ""}${done ? `<p class="notice" role="status">${esc(done)}</p>` : ""}${shared ? "" : '<p class="notice bad"><span><b>No shared database connected.</b> Counts reset often, so these limits aren\'t reliable. The setup guide explains how to connect one.</span></p>'}
${statusSection(s, lead)}
<div class="lanes">${lanes}</div>
${hiddenSection(s, now)}${newCallersSection(s, view.calls)}
${sourcesSection(s, view, now, total)}
${activitySection(s, view, now)}
${daysSection(s)}
<details class="settings"><summary>Settings</summary>
<h3>Add extra requests</h3><p class="dim">100 more, for the next 24 hours only.</p><div class="extras">${LANES.map((l) => extra(l, `Add 100 for ${laneName(s, l)}`)).join("")}</div>
<h3>Limits</h3><p class="dim">The most that can be sent in any 24 hours.</p><form method="post"><input type="hidden" name="action" value="limits">${LANES.map((l) => number(l, laneName(s, l), s.limits.daily[l], 5000)).join("")}${number("perMinute", "Per minute, everything together", s.limits.perMinute, 60)}<button>Save limits</button></form>
<h3>Names</h3><p class="dim">What this page calls each limit.</p><form method="post"><input type="hidden" name="action" value="names">${LANES.map((l) => `<label>${esc(NAMES[l])} <input name="${l}" maxlength="40" value="${esc(laneName(s, l))}"></label>`).join("")}<button>Save names</button></form>
${Object.keys(s.callers).length ? `<h3>Known callers</h3><p class="dim">Rename any of them here.</p>${Object.entries(s.callers).sort(([, a], [, b]) => a.localeCompare(b)).map(([from, name]) => `<form method="post" class="known"><input type="hidden" name="action" value="caller"><input type="hidden" name="from" value="${esc(from)}"><input name="name" aria-label="${esc(`Name for ${from}`)}" maxlength="40" value="${esc(name)}"><button>Save</button></form>`).join("")}` : ""}
<h3>Search words</h3><p class="dim">${s.saveWords ? "On. This page shows what was searched for, in the last 1,000 calls." : "Off. This page shows that a search happened, but not what it was for."}</p>${s.saveWords ? button("words", "Turn off and delete saved words", '<input type="hidden" name="on" value="0">', "Delete all saved search words? This can not be undone.") : button("words", "Show search words", '<input type="hidden" name="on" value="1">')}
<h3>History</h3>${s.events.length ? `<ul>${s.events.map((e) => `<li>${time(e.at)}: ${esc(eventText(s, e.text))}</li>`).join("")}</ul>` : '<p class="dim">Pauses, blocks and changed limits will be listed here.</p>'}</details>
<script>${SCRIPT}</script></body></html>`;
}
