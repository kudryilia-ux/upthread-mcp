import { addExtra, dailyLimit, LANES, resume, setLimits, trip, used, when, type GuardState, type Lane } from "./state";

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMES: Record<Lane, string> = { upthread: "Upthread (chats and agents)", jobs: "Scheduled jobs", other: "Other scripts" };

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
    default: return false;
  }
}

const button = (action: string, label: string, extra = "") => `<form method="post"><input type="hidden" name="action" value="${action}">${extra}<button>${esc(label)}</button></form>`;

export function usagePage(s: GuardState, now: number, shared: boolean, error = ""): string {
  const stop = s.stop;
  const why = stop && { blocked: "Reddit blocked the app", login: "Reddit rejected the login", manual: "Paused by you" }[stop.kind];
  const status = stop
    ? `<p class="bad"><b>Stopped.</b> ${esc(why)} on ${esc(when(stop.since))}${stop.kind === "manual" ? "" : ` (seen by ${esc(stop.app)})`}. ${stop.until === null ? "Stays stopped until you resume." : `One test request is allowed after ${esc(when(stop.until))}.`}</p>
${stop.kind === "manual" ? "" : "<p>Resuming early sends requests to Reddit again right away. If it's still blocked, everything stops for another 12 hours.</p>"}${button("resume", stop.kind === "manual" ? "Resume" : "Override: resume now")}`
    : `<p class="good"><b>Running.</b></p>${button("pause", "Pause everything")}`;
  const lanes = LANES.map((l) => {
    const u = used(s, l, now), max = dailyLimit(s, l, now);
    return `<tr><td>${esc(NAMES[l])}</td><td>${u} of ${max}</td><td>${button("extra", "Add 100 for 24 hours", `<input type="hidden" name="lane" value="${l}">`)}</td></tr>`;
  }).join("");
  const days = Object.entries(s.days).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14).flatMap(([d, apps]) =>
    Object.entries(apps).sort(([a], [b]) => a.localeCompare(b)).map(([a, c]) => `<tr><td>${esc(d)}</td><td>${esc(a)}</td><td>${c.sent}</td><td>${c.refused}</td><td>${c.failed}</td></tr>`)).join("");
  const field = (name: string, label: string, v: number, max: number) => `<label>${esc(label)} <input name="${name}" type="number" min="${name === "perMinute" ? 1 : 0}" max="${max}" value="${v}" required></label>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Upthread usage</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:32px auto;padding:0 16px}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid #8884}.bad{border-left:4px solid #d33;padding-left:12px}.good{border-left:4px solid #2a2;padding-left:12px}button{font:inherit;padding:6px 14px}label{display:block;margin:8px 0}input[type=number]{font:inherit;width:6em}</style></head><body>
<h1>Reddit usage</h1>${error ? `<p class="bad">${esc(error)}</p>` : ""}
${shared ? "" : '<p class="bad"><b>No shared database connected.</b> Each server copy counts on its own, and counts reset, so the limits here are not reliable.</p>'}
${status}
<h2>Last 24 hours</h2><table><tr><th>Who</th><th>Requests</th><th></th></tr>${lanes}</table>
<h2>Limits</h2><form method="post"><input type="hidden" name="action" value="limits">${field("perMinute", "Requests a minute, everything together", s.limits.perMinute, 60)}${LANES.map((l) => field(l, `${NAMES[l]}, per 24 hours`, s.limits.daily[l], 5000)).join("")}<button>Save limits</button></form>
<h2>By day (UTC)</h2><table><tr><th>Day</th><th>App</th><th>Allowed</th><th>Not sent</th><th>Failed</th></tr>${days || '<tr><td colspan="5">Nothing yet.</td></tr>'}</table>
<h2>Recent events</h2><ul>${s.events.map((e) => `<li>${esc(when(e.at))}: ${esc(e.text)}</li>`).join("") || "<li>None.</li>"}</ul>
</body></html>`;
}
