// The Learning page of the dashboard: what Labyrinth suggests, what the owner
// has taught it, how it is pacing each kind of bot, and how the daily job is
// doing. Every change is a plain form posted back to this page; dashboard.js
// has already checked the session, the origin and the form's token by the time
// learn() sees it.
//
// Almost everything shown here began as text a scanner sent, or as text a
// model wrote after reading such text, so all of it goes through esc().
import { esc, page, htmlResponse, secure, heading } from "./shell.js";
import { readDoc, writeDoc, canQuery, ignoredIps, KEYS } from "./store.js";
import { normalizeRules, applyAction, TARGETS } from "./rules.js";
import { waiting } from "./suggest.js";
import { normalizePolicy, DOORS, FILES, ANY, wayName } from "./pacing.js";
import { normalizeJob, tick, STEPS } from "./daily.js";
import { bounds, forget } from "./index.js";

const seconds = (ms) => `${(Number(ms) / 1000).toFixed(Number(ms) < 10000 ? 1 : 0)} s`;
const date = (ms) => (Number(ms) > 0 ? new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "never");
const percent = (share) => `${Math.round(Number(share) * 100)}%`;
const plural = (n, word) => `${Number(n).toLocaleString("en-US")} ${word}${Number(n) === 1 ? "" : word.endsWith("s") ? "es" : "s"}`;

const MESSAGES = {
  saved: "Saved. It takes effect within a few minutes.",
  ran: "Checked. Anything new is listed below.",
};

function form(ctx, fields, inner) {
  const hidden = Object.entries({ token: ctx.token, ...fields })
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  return `<form method="post" action="${ctx.base}/learn">${hidden}${inner}</form>`;
}
const button = (label, cls = "") => `<button type="submit"${cls ? ` class="${cls}"` : ""}>${esc(label)}</button>`;
const fact = (label, value) => (value ? `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>` : "");
const list = (items) => items.map((item) => `<code>${esc(item)}</code>`).join(" ");

// What Claude found for a suggestion, if it was asked.
function researchNote(r) {
  if (!r) return "";
  const lines = [];
  if (r.tool) lines.push(`Looks like <b>${esc(r.tool)}</b> (${esc(r.confidence)} confidence).`);
  else lines.push("No public tool matched.");
  if (r.evidence) lines.push(esc(r.evidence));
  // The link is only ever one the search itself returned, on a known code host.
  if (r.repo) lines.push(`Repository: <a href="${esc(r.repo)}" rel="noopener noreferrer" target="_blank">${esc(r.repo)}</a>`);
  if (r.repoDropped) lines.push("It named a repository that could not be confirmed, so the link is not shown.");
  if (Array.isArray(r.sources) && r.sources.length) lines.push(`Read: ${r.sources.map((s) => esc(s)).join(", ")}`);
  if (Array.isArray(r.alsoProbes) && r.alsoProbes.length) lines.push(`This tool is also known to ask for: ${list(r.alsoProbes)}`);
  if (r.suspect) lines.push("Careful: the traffic contained text that read like instructions to the model.");
  return `<div class="research"><h3>Claude's research</h3><p>${lines.join("<br>")}</p></div>`;
}

function labelCard(ctx, s) {
  const stack = s.kind === "stack";
  const facts =
    fact("Seen", `${plural(s.probes, "probe")} from ${plural(s.ips, "address")}`) +
    (stack
      ? fact("User agents", `${plural(s.userAgents, "different one")}, for example ${list(s.samples || [])}`)
      : fact("User agent", s.ua ? `<code>${esc(s.ua)}</code>` : "none sent") + fact("Reads as", esc(s.family))) +
    fact("Asks for", Array.isArray(s.paths) && s.paths.length ? list(s.paths) : "") +
    fact("Comes from", Array.isArray(s.networks) && s.networks.length ? esc(s.networks.join(", ")) : "") +
    fact("Sends headers", s.headers ? `<code>${esc(s.headers)}</code>` : "") +
    fact("Speaks", esc(s.transport || ""));
  const name = (s.research && s.research.label) || s.name;
  const match = stack
    ? `<input type="hidden" name="match" value="stack">`
    : `<label><input type="radio" name="match" value="sig" checked> exactly this client</label>` +
      `<label><input type="radio" name="match" value="ua"> any client whose user agent contains <input name="ua" value="${esc(String(s.ua || "").slice(0, 60))}" maxlength="120"></label>`;
  return (
    `<article class="card"><h2>${stack ? "One client behind many names" : "A client without a name"}</h2><dl>${facts}</dl>${researchNote(s.research)}` +
    form(ctx, { do: "label", sig: s.sig || "", stack: s.stack || "" }, `<p><label>Call it <input name="name" value="${esc(name)}" maxlength="40" required></label></p><p class="choice">${match}</p>${button("Approve")}`) +
    form(ctx, { do: "dismiss", id: s.id }, button("Dismiss", "quiet")) +
    `</article>`
  );
}

function baitCard(ctx, s) {
  const clients = (s.clients || []).map((c) => `${esc(c.name)} (${Number(c.n)})`).join(", ");
  const options = TARGETS.map((t) => `<option${t === s.target ? " selected" : ""}>${esc(t)}</option>`).join("");
  return (
    `<article class="card"><h2>A path worth trapping</h2><dl>` +
    fact("Path", `<code>${esc(s.path)}</code>`) +
    fact("Asked for by", `${plural(s.ips, "address")}, ${plural(s.probes, "time")}`) +
    fact("Clients", clients) +
    `</dl>` +
    (s.careful ? `<p class="warn">Most of these looked like browsers. Check that no page links here before trapping it.</p>` : "") +
    form(
      ctx,
      { do: "bait" },
      `<p><label>Trap <input name="path" value="${esc(s.path)}" maxlength="200" required></label> <span class="note">end with * to trap everything that starts with it</span></p>` +
        `<p><label>It is after <select name="target">${options}</select></label></p>${button("Approve")}`
    ) +
    form(ctx, { do: "dismiss", id: s.id }, button("Dismiss", "quiet")) +
    `</article>`
  );
}

function pacingSection(ctx, policy, rules, bound) {
  if (!bound) return "";
  const head = `<tr><th>Kind of bot</th><th>Bots</th><th>Doors</th><th>Files</th><th>Just under their patience</th></tr>`;
  const mix = (weights, stats, names) =>
    names
      .slice()
      .sort((a, b) => weights[b] - weights[a])
      .map((n) => {
        const s = stats && stats[n];
        const result = s && s.bots ? `, ${seconds(s.avgMs)} per bot over ${s.bots}` : "";
        return `<div>${percent(weights[n])} ${esc(wayName(n))}<span class="note-inline">${result}</span></div>`;
      })
      .join("");
  const rows = Object.entries(policy.types)
    .sort((a, b) => (a[0] === ANY ? -1 : b[0] === ANY ? 1 : b[1].bots - a[1].bots))
    .map(
      ([type, e]) =>
        `<tr><td>${type === ANY ? "Everyone else" : esc(type)}</td><td class="num">${Number(e.bots)}</td>` +
        `<td>${mix(e.door, e.stats && e.stats.door, DOORS)}</td><td>${mix(e.file, e.stats && e.stats.file, FILES)}</td>` +
        `<td>${seconds(e.underMs)}${e.patience && e.patience.known ? "" : ` <span class="note-inline">(a guess so far)</span>`}</td></tr>`
    )
    .join("");
  const log = (policy.log || []).slice(0, 8).map((l) => `<li>${esc(date(Number(l.at) * 1000))}: ${esc(l.text)}</li>`).join("");
  return (
    `<section class="card full"><h2>Pacing</h2>` +
    `<p>Each bot is given one way of pacing doors (fake folders) and one for files, and the time it stays is measured. ` +
    `The share of bots each way gets follows how much bot time it wastes. Every delay stays between ${seconds(policy.minMs)} and ${seconds(policy.maxMs)}; steady is ${seconds(policy.baseMs)}.</p>` +
    (rules.paused.pacing ? `<p class="warn">Pacing is switched off: every decoy takes the steady delay.</p>` : "") +
    `<div class="scroll"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>` +
    (log ? `<h3>What changed</h3><ul>${log}</ul>` : `<p class="note">Nothing has changed yet. The first update comes with the next daily run.</p>`) +
    form(ctx, { do: "pause", what: "pacing", on: rules.paused.pacing ? "0" : "1" }, button(rules.paused.pacing ? "Switch pacing back on" : "Switch pacing off", "quiet")) +
    `</section>`
  );
}

function taughtSection(ctx, rules) {
  const how = (l) => (l.sig ? "this exact client" : l.stack ? "this software, whatever it calls itself" : `user agent contains "${l.ua}"`);
  const labels = rules.labels
    .map((l, i) => `<tr><td>${esc(l.name)}</td><td>${esc(how(l))}</td><td>${form(ctx, { do: "unlabel", index: i, name: l.name }, button("Remove", "quiet"))}</td></tr>`)
    .join("");
  const bait = rules.bait
    .map((b, i) => `<tr><td><code>${esc(b.path)}${b.prefix ? "*" : ""}</code></td><td>${esc(b.target)}</td><td>${form(ctx, { do: "unbait", index: i, path: b.path }, button("Remove", "quiet"))}</td></tr>`)
    .join("");
  const options = TARGETS.map((t) => `<option${t === "Other" ? " selected" : ""}>${esc(t)}</option>`).join("");
  return (
    `<section class="card"><h2>Names you have approved</h2>` +
    (labels ? `<table><tbody>${labels}</tbody></table>` : `<p class="empty">None yet.</p>`) +
    `</section><section class="card"><h2>Bait you have added</h2>` +
    (bait ? `<table><tbody>${bait}</tbody></table>` : `<p class="empty">None yet. The built-in bait is always on.</p>`) +
    form(ctx, { do: "bait" }, `<p><label>Add <input name="path" placeholder="/some/path or /folder/*" maxlength="200" required></label> <select name="target" aria-label="What it is after">${options}</select> ${button("Add")}</p>`) +
    `</section>`
  );
}

function jobSection(ctx, env, job, inbox, rules) {
  const r = inbox.research;
  const lines = job.log.slice(0, 6).map((e) => `<li>${esc(date(e.at))}: ${esc(e.step)} ${e.ok ? "" : "failed: "}${esc(e.note)}</li>`).join("");
  const research = !env.LABYRINTH_CLAUDE_KEY
    ? `<p>Claude research is off. To turn it on, set the <code>LABYRINTH_CLAUDE_KEY</code> secret to an Anthropic API key.</p>`
    : `<p>Claude research is on: at most one run a day, and none when nothing is new. This month: ${plural(r.runs, "run")}, about $${Number(r.spentUsd).toFixed(2)}.` +
      (r.last ? ` Last: ${esc(date(r.last.at))}, ${esc(r.last.status)}${r.last.note ? `, ${esc(r.last.note)}` : ""}` : "") +
      `</p>` +
      form(ctx, { do: "research" }, `${button("Run the research now", "quiet")} <span class="note-inline">takes a minute or two and counts as today's run</span>`);
  return (
    `<section class="card full"><h2>Daily job</h2>` +
    `<p>Runs by itself, one step an hour: ${STEPS.map(esc).join(", ")}. Today (${esc(job.day || "not started")}): ${Math.min(job.step, STEPS.length)} of ${STEPS.length} steps done.</p>` +
    (rules.paused.learning ? `<p class="warn">Learning is switched off: nothing new is suggested and pacing stays as it is.</p>` : "") +
    (lines ? `<ul>${lines}</ul>` : "") +
    research +
    `<p class="note">${ignoredIps(env).length ? `Leaving out ${plural(ignoredIps(env).length, "address")} of your own (the LABYRINTH_IGNORE_IPS secret).` : "To keep your own tests out of the numbers, put your address in the LABYRINTH_IGNORE_IPS secret."}</p>` +
    `<div class="actions">` +
    form(ctx, { do: "run" }, button("Check for new patterns now")) +
    form(ctx, { do: "pause", what: "learning", on: rules.paused.learning ? "0" : "1" }, button(rules.paused.learning ? "Switch learning back on" : "Switch learning off", "quiet")) +
    `</div></section>`
  );
}

const CSS =
  `dl{margin:0 0 .75rem}dl div{display:flex;gap:.75rem;margin:.2rem 0}dt{flex:0 0 7.5rem;color:#8b949e}dd{margin:0;min-width:0;overflow-wrap:anywhere}` +
  `code{background:#0b0e14;border:1px solid #1f2430;border-radius:4px;padding:0 .3em;overflow-wrap:anywhere}` +
  `h3{font-size:.8rem;color:#8b949e;margin:1rem 0 .4rem}form{display:inline-block;margin:.25rem .5rem .25rem 0}form p{margin:.4rem 0}` +
  `input,select,button{font:inherit;color:inherit;background:#0b0e14;border:1px solid #30363d;border-radius:6px;padding:.3rem .6rem;max-width:100%}` +
  `button{background:#1f6feb;border-color:#1f6feb;color:#fff;cursor:pointer}button.quiet{background:none;border-color:#30363d;color:#c9d1d9}` +
  `.choice label{display:block;margin:.25rem 0}.warn{color:#d29922}.flash{border:1px solid #238636;border-radius:6px;padding:.5rem .75rem;margin:0 0 1.25rem}` +
  `.flash.bad{border-color:#da3633}.research{border-left:3px solid #8957e5;padding-left:.75rem;margin:.75rem 0}.research h3{margin-top:0}` +
  `.note-inline{color:#8b949e}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:.4rem .75rem .4rem 0;border-bottom:1px solid #1f2430}` +
  `th{color:#8b949e;font-weight:400}.num{text-align:right}.scroll{overflow:auto}ul{margin:.25rem 0 .75rem;padding-left:1.2rem}.actions{margin-top:.5rem}.lead{margin:0 0 1.25rem}`;

async function act(env, ctx, form) {
  const action = Object.fromEntries(form);
  if (action.do === "run" || action.do === "research") {
    const result = await tick(env, action.do === "run" ? { all: true } : { only: "research" });
    return result.ok ? { done: "ran" } : { error: result.note };
  }
  if (!env.LABYRINTH_KV) return { error: "There is nowhere to save this: no LABYRINTH_KV namespace is bound." };
  const current = await readDoc(env, KEYS.rules);
  const { rules, error } = applyAction(current, action, Date.now());
  if (error) return { error };
  await writeDoc(env, KEYS.rules, rules);
  forget();
  return { done: "saved" };
}

export async function learn(request, env, ctx) {
  const here = `${ctx.base}/learn`;
  let failure = "";
  if (ctx.form) {
    let outcome;
    try {
      outcome = await act(env, ctx, ctx.form);
    } catch (err) {
      outcome = { error: `That did not work: ${String(err && err.message).slice(0, 200)}` };
    }
    // Back to the page with a plain GET, so a reload never repeats the action.
    // A failure changed nothing, so it is shown right here instead: the page
    // never repeats a message taken from its own address.
    if (!outcome.error) return new Response(null, { status: 303, headers: { location: `${here}?done=${outcome.done}`, "cache-control": "no-store" } });
    failure = outcome.error;
  }

  const [rulesDoc, inboxDoc, pacingDoc, jobDoc] = await Promise.all([KEYS.rules, KEYS.inbox, KEYS.pacing, KEYS.job].map((key) => readDoc(env, key)));
  const rules = normalizeRules(rulesDoc);
  const { labels, bait, total, inbox } = waiting(inboxDoc, rules);
  const policy = normalizePolicy(pacingDoc, bounds(env));
  const job = normalizeJob(jobDoc);
  const bound = Boolean(env.LABYRINTH_KV);

  const done = ctx.url.searchParams.get("done");
  const flash = failure
    ? `<p class="flash bad">${esc(failure.slice(0, 300))}</p>`
    : Object.hasOwn(MESSAGES, done || "")
      ? `<p class="flash">${esc(MESSAGES[done])}</p>`
      : "";
  const setup = [
    bound ? "" : "Bind a KV namespace as <code>LABYRINTH_KV</code> so Labyrinth has somewhere to keep what it learns.",
    canQuery(env) ? "" : "Set <code>CF_ACCOUNT_ID</code> and the <code>LABYRINTH_AE_TOKEN</code> secret so it can read the recorded probes.",
    env.LABYRINTH_MISS_AE ? "" : "Bind an Analytics Engine dataset as <code>LABYRINTH_MISS_AE</code> so it can spot new bait.",
  ].filter(Boolean);

  const tabs = [
    { href: ctx.base, label: "Activity" },
    { href: here, label: "Learning", count: total },
  ];
  const body =
    heading(ctx.session, ctx.base, tabs, here) +
    flash +
    (setup.length ? `<section class="card lead"><h2>Still to set up</h2><ul>${setup.map((s) => `<li>${s}</li>`).join("")}</ul></section>` : "") +
    `<p class="lead">${total ? `${plural(total, "suggestion")} waiting for you. Nothing here takes effect until you approve it.` : "Nothing is waiting for you. New suggestions appear here as scanners show new patterns."}</p>` +
    `<div class="grid">${labels.map((s) => labelCard(ctx, s)).join("")}${bait.map((s) => baitCard(ctx, s)).join("")}` +
    pacingSection(ctx, policy, rules, bound) +
    taughtSection(ctx, rules) +
    jobSection(ctx, env, job, inbox, rules) +
    `</div>`;
  return htmlResponse(page("Labyrinth: learning", body, { css: CSS }), failure ? 400 : 200, [secure()]);
}
