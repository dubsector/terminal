// The daily learning job. Once a day it reads back what was recorded and
//   1. suggests names for clients nobody has named ("names")
//   2. suggests bait from paths scanners asked for that nothing trapped ("bait")
//   3. shifts the pacing mix toward what wasted the most bot time ("pacing")
//   4. optionally asks Claude what the unnamed clients look like ("research")
//
// The free plan allows very little CPU per run, so the job is a list of small
// steps and each scheduled run does exactly one: an hourly trigger walks
// through the day's steps, each with a run to itself, and a step that fails is
// tried again the next hour. The heavy lifting is done by the queries; the
// code here only handles tens of rows.
import { sql, canQuery, readDoc, writeDoc, literal, withoutIgnored, KEYS, DATASET, MISSES } from "./store.js";
import { normalizeRules } from "./rules.js";
import { normalizeInbox, labelSuggestions, baitSuggestions, waiting } from "./suggest.js";
import { learn, normalizePolicy, DEFAULTS } from "./pacing.js";
import { providerFor } from "./providers.js";
import { bounds } from "./index.js";

export const STEPS = ["names", "bait", "pacing", "research"];
const TRIES = 3;
const WINDOW_DAYS = 14;
const PACING_DAYS = 28;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const emptyJob = () => ({ v: 1, day: "", step: 0, tries: 0, log: [] });
export function normalizeJob(doc) {
  if (!doc || typeof doc !== "object" || doc.v !== 1) return emptyJob();
  return {
    v: 1,
    day: typeof doc.day === "string" ? doc.day.slice(0, 10) : "",
    step: Math.max(0, Math.min(STEPS.length, Math.round(Number(doc.step) || 0))),
    tries: Math.max(0, Math.round(Number(doc.tries) || 0)),
    log: Array.isArray(doc.log) ? doc.log.filter((e) => e && typeof e === "object").slice(0, 40) : [],
  };
}

// The documents one run works on: each is read at most once and written at
// most once, however many steps touch it.
function workspace(env) {
  const docs = new Map();
  const changed = new Set();
  return {
    async get(key) {
      if (!docs.has(key)) docs.set(key, await readDoc(env, key));
      return docs.get(key);
    },
    set(key, doc) {
      docs.set(key, doc);
      changed.add(key);
    },
    async save() {
      for (const key of changed) await writeDoc(env, key, docs.get(key));
      changed.clear();
    },
  };
}

// Recent rows, minus anything from the owner's own addresses.
const since = (env, days) => `timestamp > NOW() - INTERVAL '${days}' DAY${withoutIgnored(env)}`;
const hexList = (values) => values.map(literal).join(", ");

const steps = {
  async names(env, work, now) {
    const rules = normalizeRules(await work.get(KEYS.rules));
    // blob3 is the fingerprinted tool; blob12 and blob13 are the client's signatures.
    const unnamed = `FROM ${DATASET} WHERE ${since(env, WINDOW_DAYS)} AND blob3 = '' AND blob12 != ''`;
    const [groups, stacks] = await Promise.all([
      sql(
        env,
        `SELECT blob12 AS sig, blob13 AS stack, blob4 AS ua, blob14 AS headers, blob15 AS transport, sum(_sample_interval) AS n, ` +
          `count(DISTINCT index1) AS ips, count(DISTINCT blob1) AS paths, min(toUnixTimestamp(timestamp)) AS first, max(toUnixTimestamp(timestamp)) AS last ` +
          `${unnamed} GROUP BY sig, stack, ua, headers, transport ORDER BY ips DESC, n DESC LIMIT 60`
      ),
      sql(
        env,
        `SELECT blob13 AS stack, count(DISTINCT blob4) AS uas, count(DISTINCT index1) AS ips, sum(_sample_interval) AS n, ` +
          `min(toUnixTimestamp(timestamp)) AS first, max(toUnixTimestamp(timestamp)) AS last ` +
          `${unnamed} GROUP BY stack ORDER BY uas DESC, ips DESC LIMIT 20`
      ),
    ]);
    const previous = await work.get(KEYS.inbox);
    // A first pass decides which clients are worth a suggestion; only those get
    // their paths and networks looked up.
    const first = labelSuggestions({ groups, stacks }, rules, previous, now);
    const hex = (value) => /^[0-9a-f]{8,32}$/.test(String(value));
    const sigs = first.filter((s) => s.kind === "sig" && hex(s.sig)).map((s) => s.sig);
    const rotating = first.filter((s) => s.kind === "stack" && hex(s.stack)).map((s) => s.stack);
    const details = { paths: [], networks: [], agents: [] };
    if (sigs.length) {
      const these = `${unnamed} AND blob12 IN (${hexList(sigs)})`;
      const [paths, networks] = await Promise.all([
        sql(env, `SELECT blob12 AS sig, blob1 AS path, sum(_sample_interval) AS n ${these} GROUP BY sig, path ORDER BY n DESC LIMIT 300`),
        sql(env, `SELECT blob12 AS sig, blob5 AS asn, blob6 AS org, sum(_sample_interval) AS n ${these} GROUP BY sig, asn, org ORDER BY n DESC LIMIT 200`),
      ]);
      details.paths = paths;
      details.networks = networks.map((r) => ({ sig: r.sig, n: r.n, name: (providerFor(r.asn, r.org) || { name: "" }).name })).filter((r) => r.name);
    }
    if (rotating.length) {
      details.agents = await sql(
        env,
        `SELECT blob13 AS stack, blob4 AS ua, sum(_sample_interval) AS n ${unnamed} AND blob13 IN (${hexList(rotating)}) GROUP BY stack, ua ORDER BY n DESC LIMIT 100`
      );
    }
    const inbox = normalizeInbox(previous);
    inbox.labels = labelSuggestions({ groups, stacks, details }, rules, previous, now);
    inbox.at = now;
    work.set(KEYS.inbox, inbox);
    return `${inbox.labels.length} clients worth a name`;
  },

  async bait(env, work, now) {
    const rules = normalizeRules(await work.get(KEYS.rules));
    // In the misses dataset blob1 is the path, blob2 the method, blob3 the kind
    // of client, and blob11 is "1" when it says it is a search or AI crawler.
    const missed = `FROM ${MISSES} WHERE ${since(env, WINDOW_DAYS)} AND blob2 = 'GET'`;
    const [rows, crawled] = await Promise.all([
      sql(
        env,
        `SELECT blob1 AS path, blob3 AS type, sum(_sample_interval) AS n, count(DISTINCT index1) AS ips, ` +
          `min(toUnixTimestamp(timestamp)) AS first, max(toUnixTimestamp(timestamp)) AS last ` +
          `${missed} AND blob11 = '' GROUP BY path, type ORDER BY ips DESC, n DESC LIMIT 400`
      ),
      sql(env, `SELECT blob1 AS path, sum(_sample_interval) AS n ${missed} AND blob11 = '1' GROUP BY path ORDER BY n DESC LIMIT 500`),
    ]);
    const previous = await work.get(KEYS.inbox);
    const inbox = normalizeInbox(previous);
    inbox.bait = baitSuggestions({ rows, crawled }, rules, previous, now);
    inbox.at = now;
    work.set(KEYS.inbox, inbox);
    return `${inbox.bait.length} paths worth trapping`;
  },

  async pacing(env, work, now) {
    const rules = normalizeRules(await work.get(KEYS.rules));
    if (rules.paused.pacing) return "pacing is switched off";
    // blob10 is the kind of bot, blob11 the pacing it was given. double2 is ms
    // held, double3 whether it stayed to the end, double4 the ms planned.
    const paced = `FROM ${DATASET} WHERE ${since(env, PACING_DAYS)} AND blob11 != '' AND double2 > 0`;
    const cap = DEFAULTS.capMs;
    const capped = `if(ms > ${cap}, ${cap}, ms)`;
    let arms;
    try {
      // Time held per bot first, then bots and totals per way of pacing.
      arms = await sql(
        env,
        `SELECT type, tag, count() AS bots, sum(${capped}) AS total, sum(${capped} * ${capped}) AS sq FROM (` +
          `SELECT blob10 AS type, blob11 AS tag, index1 AS ip, sum(double2 * _sample_interval) AS ms ${paced} GROUP BY type, tag, ip` +
          `) GROUP BY type, tag ORDER BY bots DESC LIMIT 2000`
      );
      arms = arms.map((r) => ({ type: r.type, tag: r.tag, bots: Number(r.bots), sum: Number(r.total), sq: Number(r.sq) }));
    } catch (err) {
      // The simpler form of the same question, without the spread between bots.
      console.log("labyrinth", "pacing fell back to the simpler query:", String(err && err.message));
      arms = await sql(
        env,
        `SELECT blob10 AS type, blob11 AS tag, count(DISTINCT index1) AS bots, sum(double2 * _sample_interval) AS total ${paced} GROUP BY type, tag ORDER BY bots DESC LIMIT 2000`
      );
      arms = arms.map((r) => ({ type: r.type, tag: r.tag, bots: Number(r.bots), sum: Number(r.total) }));
    }
    const waits = await sql(
      env,
      `SELECT blob10 AS type, double3 AS completed, floor(if(double3 > 0, double4, double2) / 1000) AS sec, sum(_sample_interval) AS n ` +
        `${paced} AND double4 > 0 GROUP BY type, completed, sec ORDER BY n DESC LIMIT 5000`
    );
    const before = normalizePolicy(await work.get(KEYS.pacing), bounds(env));
    const next = learn(before, { arms, waits }, { now: Math.floor(now / 1000), seed: Math.floor(now / 86400000) });
    work.set(KEYS.pacing, next);
    return `${next.types["*"].bots} bots looked at, ${Object.keys(next.types).length - 1} kinds of bot paced on their own`;
  },

  async research(env, work, now) {
    if (!env.LABYRINTH_CLAUDE_KEY) return "no Claude key set, skipped";
    const rules = normalizeRules(await work.get(KEYS.rules));
    const { labels, inbox } = waiting(await work.get(KEYS.inbox), rules);
    const state = inbox.research;
    const today = dayOf(now);
    const month = today.slice(0, 7);
    if (state.month !== month) Object.assign(state, { month, spentUsd: 0, runs: 0 });
    if (state.day === today) return "already ran today";
    const seen = new Set(state.seen);
    const fresh = labels.filter((s) => !seen.has(s.id));
    if (!fresh.length) return "nothing new to look up";
    const { research, DEFAULT_MODEL, DEFAULT_BUDGET_USD, MAX_GROUPS, RUN_RESERVE_USD } = await import("./research.js");
    const budget = Number(env.LABYRINTH_CLAUDE_BUDGET_USD) > 0 ? Number(env.LABYRINTH_CLAUDE_BUDGET_USD) : DEFAULT_BUDGET_USD;
    if (state.spentUsd + RUN_RESERVE_USD > budget) {
      state.last = { at: now, status: "blocked", note: `This month's budget of $${budget} is used up.` };
      work.set(KEYS.inbox, inbox);
      return "monthly budget reached, skipped";
    }
    const asked = fresh.slice(0, MAX_GROUPS);
    const model = String(env.LABYRINTH_CLAUDE_MODEL || DEFAULT_MODEL);
    // The day is marked before the call, so that whatever happens next there is
    // no second paid request today.
    state.day = today;
    state.runs += 1;
    work.set(KEYS.inbox, inbox);
    await work.save();
    let result;
    try {
      result = await research(env.LABYRINTH_CLAUDE_KEY, model, asked);
    } catch (err) {
      result = { status: "failed", note: String(err && err.message).slice(0, 200), usd: 0, searches: 0 };
    }
    state.spentUsd = Math.round((state.spentUsd + (result.usd || 0)) * 10000) / 10000;
    state.last = { at: now, status: result.status, note: String(result.note || "").slice(0, 400), usd: result.usd || 0, searches: result.searches || 0, asked: asked.length, model, suspect: Boolean(result.suspect) };
    if (result.status === "done" || result.status === "declined") {
      // Asked and answered (or refused): do not pay to ask about these again.
      state.seen = [...asked.map((s) => s.id), ...state.seen].slice(0, 400);
      for (const s of inbox.labels) {
        const finding = result.findings && result.findings[s.id];
        if (finding) s.research = { ...finding, at: now, suspect: Boolean(result.suspect) };
      }
    }
    work.set(KEYS.inbox, inbox);
    return `${result.status}: asked about ${asked.length}, about $${(result.usd || 0).toFixed(2)}`;
  },
};

// Do one piece of the day's work. options: { now, all } - all runs every step
// that does not cost money, for the "check now" button. Returns what happened.
export async function tick(env, options = {}) {
  const now = Number(options.now) || Date.now();
  if (!env.LABYRINTH_KV) return { ok: false, note: "No LABYRINTH_KV namespace is bound, so there is nowhere to keep what is learned." };
  if (!canQuery(env)) return { ok: false, note: "CF_ACCOUNT_ID and LABYRINTH_AE_TOKEN are needed to read the recorded probes." };
  const work = workspace(env);
  const rules = normalizeRules(await work.get(KEYS.rules));
  const job = normalizeJob(await work.get(KEYS.job));
  const today = dayOf(now);
  const notes = [];

  const run = async (name) => {
    const entry = { at: now, step: name, ok: true, note: "" };
    try {
      entry.note = String(await steps[name](env, work, now)).slice(0, 200);
    } catch (err) {
      entry.ok = false;
      entry.note = String(err && err.message).slice(0, 200);
    }
    job.log = [entry, ...job.log].slice(0, 40);
    notes.push(`${name}: ${entry.note}`);
    return entry.ok;
  };

  if (options.all) {
    // On request: everything but the paid step, in one go.
    if (rules.paused.learning) return { ok: false, note: "Learning is switched off." };
    let ok = true;
    for (const name of STEPS) if (name !== "research") ok = (await run(name)) && ok;
    work.set(KEYS.job, job);
    await work.save();
    return { ok, note: notes.join("; ") };
  }

  if (options.only) {
    const ok = await run(options.only);
    work.set(KEYS.job, job);
    await work.save();
    return { ok, note: notes.join("; ") };
  }

  if (job.day !== today) Object.assign(job, { day: today, step: 0, tries: 0 });
  if (job.step >= STEPS.length) return { ok: true, note: "Today's run is finished." };
  if (rules.paused.learning) {
    Object.assign(job, { step: STEPS.length, tries: 0 });
    job.log = [{ at: now, step: "all", ok: true, note: "learning is switched off, skipped" }, ...job.log].slice(0, 40);
    work.set(KEYS.job, job);
    await work.save();
    return { ok: true, note: "Learning is switched off." };
  }
  const ok = await run(STEPS[job.step]);
  // A step that keeps failing is passed over, so one broken query cannot hold
  // up the rest of the day.
  if (ok || job.tries + 1 >= TRIES) Object.assign(job, { step: job.step + 1, tries: 0 });
  else job.tries += 1;
  work.set(KEYS.job, job);
  await work.save();
  return { ok, note: notes.join("; ") };
}

// ---- networks for older probes ---------------------------------------------

// Probes stored before the network was recorded kept their address. Each
// hourly run looks a few of those addresses up at RIPEstat, the public
// registry service of the European internet registry, and remembers who runs
// their network, so the dashboard can show a provider for them. This is the
// one place Labyrinth sends anything to an outside service besides the optional
// research: the bare address of a scanner, nothing else. Twenty an hour keeps
// well inside the free plan's limit on outgoing requests.
const LOOKUPS_PER_RUN = 20;
const REMEMBERED = 3000;
const ADDRESS = /^[0-9a-f:.]{3,45}$/;

export function normalizeNetworks(doc) {
  const ips = {};
  if (doc && typeof doc === "object" && doc.v === 1 && doc.ips && typeof doc.ips === "object") {
    for (const [ip, e] of Object.entries(doc.ips)) {
      if (ADDRESS.test(ip) && e && typeof e === "object") ips[ip] = { a: Math.max(0, Math.round(Number(e.a) || 0)), o: String(e.o || "").slice(0, 120), t: Number(e.t) || 0 };
    }
  }
  return { v: 1, ips };
}

export async function fillNetworks(env, options = {}) {
  if (!env.LABYRINTH_KV || !canQuery(env) || env.LABYRINTH_LOOKUP_OFF) return "skipped";
  const send = options.fetch || fetch;
  const now = Math.floor((Number(options.now) || Date.now()) / 1000);
  const rows = await sql(env, `SELECT index1 AS ip, sum(_sample_interval) AS n FROM ${DATASET} WHERE ${since(env, 90)} AND blob5 = '' GROUP BY ip ORDER BY n DESC LIMIT 400`);
  const doc = normalizeNetworks(await readDoc(env, KEYS.networks));
  const todo = rows.map((r) => String(r.ip || "").toLowerCase()).filter((ip) => ADDRESS.test(ip) && !Object.hasOwn(doc.ips, ip)).slice(0, LOOKUPS_PER_RUN);
  if (!todo.length) return "nothing to look up";
  let found = 0;
  await Promise.all(
    todo.map(async (ip) => {
      try {
        const res = await send(`https://stat.ripe.net/data/prefix-overview/data.json?resource=${encodeURIComponent(ip)}&sourceapp=labyrinth`, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) return; // Try this one again on a later run.
        const body = await res.json();
        const first = body && body.data && Array.isArray(body.data.asns) ? body.data.asns[0] : null;
        // No network announces it: remembered as such, so it is not asked about again.
        doc.ips[ip] = first && Number(first.asn) > 0 ? { a: Math.round(Number(first.asn)), o: String(first.holder || "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120), t: now } : { a: 0, o: "", t: now };
        if (doc.ips[ip].a) found++;
      } catch {
        // The registry was slow or unreachable; a later run will ask again.
      }
    })
  );
  const kept = Object.entries(doc.ips).sort((a, b) => b[1].t - a[1].t).slice(0, REMEMBERED);
  await writeDoc(env, KEYS.networks, { v: 1, ips: Object.fromEntries(kept) });
  return `looked up ${todo.length}, found ${found}`;
}
