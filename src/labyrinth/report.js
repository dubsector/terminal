// The activity page of the Labyrinth dashboard: the queries, the graphs and the
// sortable lists. dashboard.js owns the login and the page around it; this
// file only needs a function that runs SQL and returns rows.
//
// Everything here except the numbers was chosen by whoever was scanning (paths,
// user agents) or comes from a registry (network names), so every value goes
// through esc() on its way into the page.
import { esc } from "./shell.js";
import { providerFor } from "./providers.js";
import { targetFor, clientFor, behaviorFor } from "./classify.js";

const HOUR = 3600;
const DAY = 24 * HOUR;
// Analytics Engine keeps three months, so 90 days is everything there is.
const RANGES = {
  "24h": { label: "24 hours", days: 1, bucket: HOUR, per: "hour" },
  "7d": { label: "7 days", days: 7, bucket: 6 * HOUR, per: "6 hours" },
  "30d": { label: "30 days", days: 30, bucket: DAY, per: "day" },
  "90d": { label: "90 days", days: 90, bucket: DAY, per: "day" },
};
const DEFAULT_RANGE = "7d";
const RECENT_LIMIT = 300;
const SOURCE_LIMIT = 100;
// Rows fetched for a breakdown that is worked out here rather than in SQL.
const FOLD_LIMIT = 500;

// What each decoy is, by the kind the trap gives it.
const TRAPS = { env: "Fake secrets file", git: "Fake git repo", json: "Fake JSON credentials", index: "Fake folder maze" };
const trapName = (kind) => (Object.hasOwn(TRAPS, kind) ? TRAPS[kind] : kind || "(none)");

const text = (v) => (v == null ? "" : String(v));
// One shared formatter: toLocaleString builds a new one on every call, which
// costs more CPU than the rest of the page put together.
const NUMBERS = new Intl.NumberFormat("en-US");
const fmt = (n) => NUMBERS.format(Number(n));
// Milliseconds as "3h 12m", "4m 10s" or "6.8s".
function duration(ms) {
  const s = Number(ms) / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.floor(s % 60)}s`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
const utc = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
// Shown in UTC, then switched to the reader's own time zone by the script.
const when = (t, style) => `<time data-t="${Number(t)}"${style ? ` data-style="${style}"` : ""}>${utc(t)}</time>`;

// A site name that is safe to put in a query and in a link: a plain host name.
const SITE = /^[a-z0-9][a-z0-9.-]{0,99}$/;

// except is a ready-made piece of WHERE clause from the caller (the owner's
// own addresses to leave out), or nothing.
function queries(dataset, range, site, except) {
  const recent = `FROM ${dataset} WHERE timestamp > NOW() - INTERVAL '${range.days}' DAY${except}`;
  // blob9 is the site the probe hit. Rows from before sites were recorded have none.
  const from = site ? `${recent} AND blob9 = '${site}'` : recent;
  // Analytics Engine samples under load; _sample_interval is how many real
  // probes a stored row stands for. double2 is how long the scanner was held, in
  // ms (0 on rows stored before that was measured); double3 is 1 if it stayed
  // for the whole decoy.
  const n = "SUM(_sample_interval) AS n";
  const ms = "SUM(double2 * _sample_interval) AS ms";
  return {
    totals:
      `SELECT ${n}, ${ms}, count(DISTINCT index1) AS ips, SUM(double3 * _sample_interval) AS stayed, ` +
      `sumIf(_sample_interval, double2 > 0) AS timed ${from} LIMIT 1`,
    // Probes stored before the network was recorded, by address (see backfill()).
    blank: `SELECT index1 AS ip, ${n}, ${ms} ${from} AND blob5 = '' GROUP BY ip ORDER BY n DESC LIMIT ${FOLD_LIMIT}`,
    sites: `SELECT blob9 AS k, ${n} ${recent} GROUP BY k ORDER BY n DESC LIMIT 30`,
    time: `SELECT intDiv(toUInt32(timestamp), ${range.bucket}) * ${range.bucket} AS t, ${n} ${from} GROUP BY t ORDER BY t LIMIT 1000`,
    networks: `SELECT blob5 AS asn, blob6 AS org, ${n}, ${ms} ${from} GROUP BY asn, org ORDER BY n DESC LIMIT ${FOLD_LIMIT}`,
    countries: `SELECT blob7 AS k, ${n} ${from} GROUP BY k ORDER BY n DESC LIMIT 300`,
    paths: `SELECT blob1 AS k, ${n} ${from} GROUP BY k ORDER BY n DESC LIMIT ${FOLD_LIMIT}`,
    traps: `SELECT blob2 AS k, ${ms} ${from} GROUP BY k ORDER BY ms DESC LIMIT 12`,
    clients:
      `SELECT blob3 AS tool, blob4 AS ua, blob12 AS sig, blob13 AS stack, ${n} ${from} ` +
      `GROUP BY tool, ua, sig, stack ORDER BY n DESC LIMIT ${FOLD_LIMIT}`,
    // One row per IP, as long as the IP stays on one network.
    sources:
      `SELECT index1 AS ip, blob5 AS asn, blob6 AS org, blob7 AS country, ${n}, ${ms}, count(DISTINCT blob1) AS paths, ` +
      `min(toUnixTimestamp(timestamp)) AS first, max(toUnixTimestamp(timestamp)) AS last ` +
      `${from} GROUP BY ip, asn, org, country ORDER BY n DESC LIMIT ${FOLD_LIMIT}`,
    recent:
      `SELECT toUnixTimestamp(timestamp) AS t, index1 AS ip, blob1 AS path, blob2 AS kind, blob3 AS tool, ` +
      `blob4 AS ua, blob5 AS asn, blob6 AS org, blob7 AS country, blob8 AS city, double2 AS ms, ` +
      `blob9 AS site, blob11 AS pace, blob12 AS sig, blob13 AS stack, double4 AS planned ` +
      `${from} ORDER BY t DESC LIMIT ${RECENT_LIMIT}`,
  };
}

// ---- pieces --------------------------------------------------------------

const empty = `<p class="empty">No activity yet.</p>`;
const card = (title, inner, cls = "") => `<section class="card ${cls}"><h2>${title}</h2>${inner}</section>`;

// A failed query or an unexpected row breaks its own card, not the whole page.
function guarded(result, draw) {
  if (result.error) return `<p class="empty">Query failed: ${esc(result.error)}</p>`;
  try {
    return draw(result.rows);
  } catch (err) {
    return `<p class="empty">Could not show this: ${esc(err.message)}</p>`;
  }
}

function bars(rows, show = fmt) {
  if (!rows.length) return "";
  const max = Math.max(...rows.map((r) => r.n)) || 1;
  return rows
    .map(
      (r) =>
        `<div class="row"><span class="lbl" title="${esc(r.label)}">${esc(r.label)}</span>` +
        `<span class="bar"><span style="width:${Math.max(1, (r.n / max) * 100).toFixed(1)}%"></span></span>` +
        `<span class="n">${show(r.n)}</span></div>`
    )
    .join("");
}
// Add rows up under a label worked out here, biggest first.
function fold(rows, labelOf, value = (r) => r.n) {
  const totals = new Map();
  for (const r of rows) {
    const label = labelOf(r);
    totals.set(label, (totals.get(label) || 0) + Number(value(r)));
  }
  return [...totals].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n);
}
const note = (html) => `<p class="note">${html}</p>`;
const topRows = (rows) => rows.map((r) => ({ label: text(r.k) || "(none)", n: Number(r.n) }));

// The next round number up, so the axis tops out somewhere readable.
function niceMax(n) {
  if (n <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 4, 5, 10].map((m) => m * mag).find((m) => m >= n);
}

// One column per bucket, including the quiet ones: a gap in the scanning is
// something to see, not something to skip.
function timeline(rows, range, now) {
  const counts = new Map(rows.map((r) => [Number(r.t), Number(r.n)]));
  const floor = (t) => t - (t % range.bucket);
  const points = [];
  for (let t = floor(now - range.days * DAY); t <= floor(now); t += range.bucket) points.push({ t, n: counts.get(t) || 0 });
  if (!points.some((p) => p.n)) return empty;
  const max = niceMax(Math.max(...points.map((p) => p.n)));
  const style = range.bucket < DAY ? "hour" : "day";
  const label = (t) => (style === "day" ? utc(t).slice(0, 10) : when(t, style));
  return (
    `<div class="plot"><div class="ticks"><span>${fmt(max)}</span><span>${fmt(max / 2)}</span><span>0</span></div>` +
    `<div class="cols" role="img" aria-label="Probes per ${range.per}; the same numbers are in the table below">` +
    points
      .map(
        (p) =>
          `<div class="col" data-t="${p.t}" data-n="${p.n}" data-style="${style}">` +
          (p.n ? `<span style="height:${((p.n / max) * 100).toFixed(1)}%"></span>` : "") +
          `</div>`
      )
      .join("") +
    `</div></div><div class="xaxis"><span>${label(points[0].t)}</span><span>${label(points[points.length >> 1].t)}</span>` +
    `<span>${label(points[points.length - 1].t)}</span></div>` +
    `<details><summary>Show as a table</summary><table><thead><tr><th>${style === "day" ? "Day (UTC)" : "From"}</th><th class="num">Probes</th></tr></thead><tbody>` +
    points.map((p) => `<tr><td>${label(p.t)}</td><td class="num">${fmt(p.n)}</td></tr>`).join("") +
    `</tbody></table></details>`
  );
}

// Fold networks into providers: AWS alone is several AS numbers.
function byProvider(rows) {
  const known = [];
  let hosted = 0;
  let total = 0;
  let unknown = 0;
  for (const r of rows) {
    const p = providerFor(r.asn, r.org);
    if (!p) {
      unknown += Number(r.n);
      continue;
    }
    total += Number(r.n);
    if (p.hosted) hosted += Number(r.n);
    known.push({ name: p.name, n: r.n, ms: r.ms });
  }
  return { known, hosted, total, unknown };
}
function providerChart({ known, unknown }, field, show) {
  const list = fold(known, (r) => r.name, (r) => r[field]).filter((r) => r.n > 0);
  const shown = list.slice(0, 10);
  const rest = list.slice(10);
  if (rest.length) shown.push({ label: `Other (${rest.length} networks)`, n: rest.reduce((sum, r) => sum + r.n, 0) });
  if (!shown.length && !unknown) return empty;
  return bars(shown, show) + (unknown ? note(`${fmt(unknown)} earlier probes have no network recorded.`) : "");
}

// A table whose headers sort it. Each cell is { html, sort? }: `sort` is what
// to order by when that differs from the text shown.
function table(id, columns, rows) {
  if (!rows.length) return empty;
  return (
    `<div class="tools"><input type="search" data-filter="${id}" placeholder="Filter this list" aria-label="Filter this list"></div>` +
    `<div class="scroll"><table id="${id}" class="sortable"><thead><tr>` +
    columns
      .map(
        (c) =>
          `<th${c.num ? ` class="num"` : ""}${c.sorted ? ` aria-sort="descending"` : ""}>` +
          `<button type="button"${c.num || c.desc ? " data-desc" : ""}>${c.name}</button></th>`
      )
      .join("") +
    `</tr></thead><tbody>` +
    rows
      .map(
        (cells) =>
          `<tr>` +
          cells
            .map(
              (c, i) =>
                `<td${columns[i].num ? ` class="num"` : columns[i].wide ? ` class="wide"` : ""}` +
                `${c.sort === undefined ? "" : ` data-v="${esc(c.sort)}"`}>${c.html}</td>`
            )
            .join("") +
          `</tr>`
      )
      .join("") +
    `</tbody></table></div>`
  );
}
const cell = (v) => ({ html: esc(text(v)) });
const numCell = (n) => ({ html: fmt(n), sort: Number(n) });
const heldCell = (ms) => ({ html: Number(ms) ? duration(ms) : "", sort: Number(ms) || "" });
const timeCell = (t) => ({ html: when(t), sort: Number(t) });
function networkCells(r) {
  const p = providerFor(r.asn, r.org);
  const asn = Number(r.asn) ? `AS${Number(r.asn)}` : "";
  return [cell(p ? p.name : ""), cell([asn, text(r.org)].filter(Boolean).join(" "))];
}

// How a probe was paced, in the words the learning page uses.
const DOOR_WAYS = { steady: "steady doors", under: "doors just under their patience", quick: "quick first doors", long: "long doors" };
const FILE_WAYS = { steady: "steady files", under: "files just under their patience", long: "long files" };
function paceCell(r) {
  const planned = Number(r.planned);
  if (!planned) return { html: "", sort: "" };
  const [door, file] = text(r.pace).split(":");
  const how = Object.hasOwn(DOOR_WAYS, door) && Object.hasOwn(FILE_WAYS, file) ? `${DOOR_WAYS[door]}, ${FILE_WAYS[file]}` : "the flat delay";
  return { html: `<span title="${esc(how)}">${duration(planned)}</span>`, sort: planned };
}

const recentTable = (rows, rules, manySites) =>
  table(
    "recent",
    [
      { name: "Time", desc: true, sorted: true },
      ...(manySites ? [{ name: "Site" }] : []),
      { name: "IP" },
      { name: "Provider" },
      { name: "Network" },
      { name: "Country" },
      { name: "City" },
      { name: "Path", wide: true },
      { name: "After" },
      { name: "Trap" },
      { name: "Delay", num: true },
      { name: "Held for", num: true },
      { name: "Tool" },
      { name: "User agent", wide: true },
    ],
    rows.map((r) => [
      timeCell(r.t),
      ...(manySites ? [cell(r.site)] : []),
      cell(r.ip),
      ...networkCells(r),
      cell(r.country),
      cell(r.city),
      cell(r.path),
      cell(targetFor(r.path)),
      cell(trapName(text(r.kind))),
      paceCell(r),
      heldCell(r.ms),
      cell(clientFor(r.tool, r.ua, rules, text(r.sig), text(r.stack))),
      cell(r.ua),
    ])
  );

const sourceTable = (rows) =>
  table(
    "sources",
    [
      { name: "IP" },
      { name: "Probes", num: true, sorted: true },
      { name: "Time wasted", num: true },
      { name: "Paths tried", num: true },
      { name: "Behavior" },
      { name: "Provider" },
      { name: "Network" },
      { name: "Country" },
      { name: "First seen", desc: true },
      { name: "Last seen", desc: true },
    ],
    rows.map((r) => [
      cell(r.ip),
      numCell(r.n),
      heldCell(r.ms),
      numCell(r.paths),
      cell(behaviorFor(r)),
      ...networkCells(r),
      cell(r.country),
      timeCell(r.first),
      timeCell(r.last),
    ])
  );

// Older probes were stored without their network. The address was kept, so
// when the same address has been seen again since, what is known about it now
// is applied to its older probes as the page is drawn. For an address that
// never came back, the hourly run looks its network up at a public registry
// (see fillNetworks in daily.js) and that answer is used here.
const ADDRESS = /^[0-9a-f:.]{3,45}$/;
async function backfill(run, dataset, results, lookedUp) {
  const blank = (r) => !text(r.asn) && ADDRESS.test(text(r.ip));
  const wanted = new Set();
  for (const rows of [results.blank.rows, results.recent.rows, results.sources.rows]) for (const r of rows) if (rows === results.blank.rows ? ADDRESS.test(text(r.ip)) : blank(r)) wanted.add(text(r.ip));
  if (!wanted.size) return;
  let known = [];
  try {
    known = await run(
      `SELECT index1 AS ip, blob5 AS asn, blob6 AS org, blob7 AS country, blob8 AS city, SUM(_sample_interval) AS n FROM ${dataset} ` +
        `WHERE timestamp > NOW() - INTERVAL '90' DAY AND blob5 != '' AND index1 IN (${[...wanted].slice(0, 400).map((ip) => `'${ip}'`).join(", ")}) ` +
        `GROUP BY ip, asn, org, country, city ORDER BY n DESC LIMIT 1000`
    );
  } catch {
    // The page is complete without it.
  }
  const byIp = new Map();
  for (const k of known) if (!byIp.has(text(k.ip))) byIp.set(text(k.ip), k);
  // Then what the hourly run has looked up at the public registry.
  const registry = (lookedUp && lookedUp.ips) || {};
  for (const ip of wanted) {
    const e = Object.hasOwn(registry, ip) ? registry[ip] : null;
    if (e && Number(e.a) > 0 && !byIp.has(ip)) byIp.set(ip, { asn: String(e.a), org: text(e.o), country: "", city: "" });
  }
  for (const rows of [results.recent.rows, results.sources.rows]) {
    for (const r of rows) {
      const k = blank(r) && byIp.get(text(r.ip));
      if (k) Object.assign(r, { asn: k.asn, org: k.org, country: text(r.country) || k.country, city: text(r.city) || k.city });
    }
  }
  // Move what can now be placed out of the "no network" row of the totals.
  const none = results.networks.rows.find((r) => !text(r.asn) && !text(r.org));
  for (const b of results.blank.rows) {
    const k = byIp.get(text(b.ip));
    if (!k || !none) continue;
    none.n = Number(none.n) - Number(b.n);
    none.ms = Number(none.ms) - Number(b.ms);
    results.networks.rows.push({ asn: k.asn, org: k.org, n: Number(b.n), ms: Number(b.ms) });
  }
  if (none && !(Number(none.n) > 0)) results.networks.rows.splice(results.networks.rows.indexOf(none), 1);
}

// ---- the report ----------------------------------------------------------

// run(sql) resolves to an array of rows. rules are the owner's learned names
// (optional). Returns the HTML for the page body.
export async function report(run, { dataset, base, range: wanted, site: wantedSite, rules, except = "", networks }) {
  const key = Object.hasOwn(RANGES, wanted || "") ? wanted : DEFAULT_RANGE;
  const range = RANGES[key];
  const site = SITE.test(wantedSite || "") ? wantedSite : "";
  const results = {};
  await Promise.all(
    Object.entries(queries(dataset, range, site, except)).map(async ([name, sql]) => {
      try {
        results[name] = { rows: await run(sql) };
      } catch (err) {
        results[name] = { rows: [], error: err.message };
      }
    })
  );

  if (results.blank.rows.length) await backfill(run, dataset, results, networks);
  const providers = byProvider(results.networks.rows);
  const totals = results.totals.rows[0] || {};
  const count = (k) => Number(totals[k]) || 0;
  const tile = (label, result, value, detail, cls = "") =>
    `<div class="card ${cls}"><h2>${label}</h2><div class="big">${result.error ? "?" : value}</div>${note(detail)}</div>`;
  const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "n/a");
  const link = (rangeKey, siteName) => `${base}?range=${rangeKey}${siteName ? `&amp;site=${encodeURIComponent(siteName)}` : ""}`;
  const nav = Object.entries(RANGES)
    .map(([k, r]) => (k === key ? `<b aria-current="page">${r.label}</b>` : `<a href="${link(k, site)}">${r.label}</a>`))
    .join("");
  // Offer the site filter once more than one site has reported in.
  const sites = results.sites.rows.map((r) => text(r.k)).filter((name) => SITE.test(name));
  if (site && !sites.includes(site)) sites.push(site);
  const manySites = sites.length > 1;
  const siteNav = manySites
    ? `<nav class="ranges" aria-label="Site">` +
      [["", "All sites"], ...sites.map((name) => [name, name])]
        .map(([name, label]) => (name === site ? `<b aria-current="page">${esc(label)}</b>` : `<a href="${link(key, name)}">${esc(label)}</a>`))
        .join("") +
      `</nav>`
    : "";
  const countries = results.countries.rows.filter((r) => text(r.k));
  const untimed = count("n") - count("timed");
  const heldDetail = count("timed")
    ? `${duration(count("ms") / count("timed"))} per probe on average. ${percent(count("stayed"), count("timed"))} stayed to the end.`
    : "Nothing timed yet.";
  const ofBusiest = (rows, what) => (rows.length >= FOLD_LIMIT ? ` Covers the ${fmt(FOLD_LIMIT)} busiest ${what}.` : "");

  return (
    siteNav +
    `<nav class="ranges" aria-label="Time range">${nav}</nav>` +
    `<div class="grid tiles">` +
    tile(
      "Bot time wasted",
      results.totals,
      duration(count("ms")),
      heldDetail + (untimed > 0 ? ` ${fmt(untimed)} earlier probes were not timed.` : ""),
      "hero"
    ) +
    tile("Probes", results.totals, fmt(count("n")), "Every trapped request counts as one.") +
    tile("Different IPs", results.totals, fmt(count("ips")), "One IP can send many probes.") +
    tile("Countries", results.countries, fmt(countries.length), "Where the IPs are located.") +
    tile("From known hosts", results.networks, percent(providers.hosted, providers.total), "Clouds and hosting companies.") +
    `</div><div class="grid">` +
    card(`Probes per ${range.per}`, guarded(results.time, (rows) => timeline(rows, range, Math.floor(Date.now() / 1000))), "full") +
    card(
      "Time wasted by trap",
      guarded(results.traps, (rows) =>
        bars(rows.filter((r) => Number(r.ms)).map((r) => ({ label: trapName(text(r.k)), n: Number(r.ms) })), duration) || empty
      )
    ) +
    card("Time wasted by provider", guarded(results.networks, () => providerChart(providers, "ms", duration))) +
    card("Probes by provider", guarded(results.networks, () => providerChart(providers, "n", fmt))) +
    card(
      "What they were after",
      guarded(results.paths, (rows) =>
        rows.length ? bars(fold(rows, (r) => targetFor(r.k))) + note(`Judged by the path asked for.${ofBusiest(rows, "paths")}`) : empty
      )
    ) +
    card(
      "Tools",
      guarded(results.clients, (rows) =>
        rows.length
          ? bars(fold(rows, (r) => clientFor(r.tool, r.ua, rules, text(r.sig), text(r.stack))).slice(0, 12)) +
            note(`By fingerprint, by the names you have approved, then by user agent, which a bot can fake.${ofBusiest(rows, "clients")}`)
          : empty
      )
    ) +
    card(
      "Behavior (IPs)",
      guarded(results.sources, (rows) =>
        rows.length
          ? bars(fold(rows, behaviorFor, () => 1)) +
            note(`One-off: a single probe. Burst: all within an hour. Repeat visitor: spread over longer.${ofBusiest(rows, "IPs")}`)
          : empty
      )
    ) +
    card("Countries", guarded(results.countries, () => bars(topRows(countries.slice(0, 12))) || empty)) +
    card("Top paths", guarded(results.paths, (rows) => bars(topRows(rows.slice(0, 12))) || empty)) +
    card(`Latest probes (up to ${RECENT_LIMIT})`, guarded(results.recent, (rows) => recentTable(rows, rules, manySites && !site)), "full") +
    card(`Busiest IPs (up to ${SOURCE_LIMIT})`, guarded(results.sources, (rows) => sourceTable(rows.slice(0, SOURCE_LIMIT))), "full") +
    `</div><div id="tip" hidden></div>`
  );
}

export const REPORT_CSS =
  `.ranges{display:flex;flex-wrap:wrap;gap:1rem;margin:0 0 1.25rem}.ranges b{color:#e6edf3}` +
  `.tiles{grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:1.25rem}` +
  `.hero{grid-column:span 2}.hero .big{font-size:3rem;line-height:1.1;white-space:nowrap}` +
  `.plot{display:flex;gap:.6rem;height:180px}.ticks{display:flex;flex-direction:column;justify-content:space-between;` +
  `text-align:right;color:#8b949e;font-size:12px;line-height:1;font-variant-numeric:tabular-nums}` +
  `.cols{flex:1;min-width:0;display:flex;border-bottom:1px solid #30363d;` +
  `background:linear-gradient(#1f2430,#1f2430) 0 0/100% 1px no-repeat,linear-gradient(#1f2430,#1f2430) 0 50%/100% 1px no-repeat}` +
  `.col{flex:1;min-width:0;display:flex;align-items:flex-end;justify-content:center;padding:0 1px}` +
  `.col>span{width:100%;max-width:24px;min-height:2px;background:#3987e5;border-radius:4px 4px 0 0}` +
  `.col:hover{background:#ffffff0d}.col:hover>span{background:#6da7ec}` +
  `.xaxis{display:flex;justify-content:space-between;color:#8b949e;font-size:12px;margin:.4rem 0 .75rem 2rem}` +
  `summary{cursor:pointer;color:#8b949e}` +
  `#tip{position:fixed;pointer-events:none;background:#1f2430;border:1px solid #30363d;border-radius:6px;padding:.4rem .6rem;color:#8b949e}` +
  `#tip b{display:block;color:#e6edf3}` +
  `.tools{margin:0 0 .75rem}input{font:inherit;color:inherit;background:#0b0e14;border:1px solid #30363d;border-radius:6px;padding:.35rem .6rem;width:min(100%,280px);box-sizing:border-box}` +
  `.scroll{overflow:auto;max-height:560px}table{border-collapse:collapse;font-size:13px}.sortable{width:100%}` +
  `th,td{text-align:left;padding:.35rem .75rem .35rem 0;border-bottom:1px solid #1f2430;white-space:nowrap;vertical-align:top}` +
  `.sortable th{position:sticky;top:0;background:#12161f}.num{text-align:right;font-variant-numeric:tabular-nums}` +
  `td.wide{white-space:normal;overflow-wrap:anywhere;min-width:220px}` +
  `th button{font:inherit;color:#8b949e;background:none;border:0;padding:0;cursor:pointer}th button:hover{color:#e6edf3}` +
  `th[aria-sort] button{color:#e6edf3}th[aria-sort=ascending] button::after{content:" \\2191"}th[aria-sort=descending] button::after{content:" \\2193"}`;

// Runs in the browser. Text from the page only ever goes back in through
// textContent, so nothing a scanner sent can turn into markup here either.
export const REPORT_JS = `
const show = (t, style) => new Date(t * 1000).toLocaleString([], style === "hour"
  ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
  : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
for (const el of document.querySelectorAll("time[data-t]")) {
  el.title = el.textContent + " UTC";
  el.textContent = show(Number(el.dataset.t), el.dataset.style);
}

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
for (const table of document.querySelectorAll("table.sortable")) {
  const body = table.tBodies[0];
  for (const button of table.querySelectorAll("th button")) {
    button.addEventListener("click", () => {
      const th = button.parentElement;
      const was = th.getAttribute("aria-sort");
      const down = was ? was === "ascending" : "desc" in button.dataset;
      for (const other of table.querySelectorAll("th[aria-sort]")) other.removeAttribute("aria-sort");
      th.setAttribute("aria-sort", down ? "descending" : "ascending");
      const key = (row) => { const c = row.cells[th.cellIndex]; return c.dataset.v ?? c.textContent; };
      const rows = [...body.rows].map((row) => [key(row), row]);
      // Blanks stay at the bottom whichever way the column is sorted.
      rows.sort(([a], [b]) => (a === "") - (b === "") || (down ? order.compare(b, a) : order.compare(a, b)));
      body.append(...rows.map(([, row]) => row));
    });
  }
}
for (const input of document.querySelectorAll("input[data-filter]")) {
  const rows = document.getElementById(input.dataset.filter).tBodies[0].rows;
  input.addEventListener("input", () => {
    const want = input.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(want);
  });
}

const tip = document.getElementById("tip");
for (const cols of document.querySelectorAll(".cols")) {
  cols.addEventListener("pointermove", (e) => {
    const col = e.target.closest(".col");
    if (!col) return;
    const n = Number(col.dataset.n);
    const t = Number(col.dataset.t);
    const strong = document.createElement("b");
    strong.textContent = n.toLocaleString() + (n === 1 ? " probe" : " probes");
    tip.replaceChildren(strong, col.dataset.style === "day"
      ? new Date(t * 1000).toISOString().slice(0, 10) + " UTC" : show(t, "hour"));
    tip.hidden = false;
    tip.style.left = Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = e.clientY - tip.offsetHeight - 10 + "px";
  });
  cols.addEventListener("pointerleave", () => { tip.hidden = true; });
}
`;
