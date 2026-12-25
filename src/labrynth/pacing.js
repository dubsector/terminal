// Pacing: how long each decoy takes to arrive, for each kind of bot, and how
// that is learned from what the bots do. Pure logic, no platform APIs: the
// trap asks pace() for a delay, and once a day learn() reads back how long
// bots really stayed and shifts the mix.
//
// Why not simply answer as slowly as possible? For one request, slower never
// loses: a bot is held for the delay or for its own timeout, whichever is
// shorter. What changes the total is what the bot does next. A crawler only
// finds the next door if this one finishes before its timeout. Some scanners
// drop a host after a few timeouts. An agent that gets a quick first answer
// tends to keep digging. So there are a few ways to pace a bot, and which one
// wastes the most of its time depends on the bot.
//
// The ways, chosen separately for doors (fake folder listings) and for files:
//   steady  the plain delay the trap has always used (the yardstick)
//   under   just under the point where this kind of bot starts hanging up,
//           so the answer completes and the bot carries on
//   quick   doors only: the first door opens fast and each one after it is
//           slower, up to "under"
//   long    as long as allowed, to hold a patient bot for all it will give
//
// Each bot (IP) gets one door way and one file way, picked by hashing its
// address, so it sees consistent pacing and its total time can be credited to
// them. The share of bots each way gets follows how likely it is to be the best
// one for that kind of bot (Thompson sampling on time held per bot), with a
// floor so that every way keeps being tried and the mix can change its mind.
// Everything stays between a fixed shortest and longest delay.

export const DOORS = ["steady", "under", "quick", "long"];
export const FILES = ["steady", "under", "long"];
// The policy shared by every kind of bot that has no policy of its own yet.
export const ANY = "*";

export const DEFAULTS = {
  baseMs: 7000, // the steady delay
  minMs: 1000,
  maxMs: 60000,
  // A way never drops below this share of bots, so it can win later.
  floor: 0.05,
  steadyFloor: 0.1,
  // A kind of bot gets its own mix once this many of its bots are in the window.
  minBots: 12,
  maxTypes: 24,
  // Its own results count for this many bots' worth before they outweigh the
  // shared ones.
  priorBots: 8,
  // Hang-ups sooner than this are bots that leave whatever we do (they read a
  // few bytes and close); they say nothing about patience.
  earlySec: 3,
  // "Under" sits where this share of the remaining bots have hung up.
  quitShare: 0.15,
  minHangups: 12,
  minAtRisk: 10,
  // A hang-up is noticed late; allow for that, then leave a margin.
  lagMs: 1500,
  margin: 0.9,
  draws: 300,
  // One bot's time counts up to this much, so a single stuck crawler cannot
  // decide the outcome on its own.
  capMs: 600000,
  logSize: 30,
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
// Names that must never become a key of the policy's table of bot kinds.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const even = (names) => Object.fromEntries(names.map((n) => [n, 1 / names.length]));

// FNV-1a over the text, as a number in [0, 1). Spreads bots across the ways.
export function hashUnit(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // A final scramble, so that addresses differing in one character land apart.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function pick(names, weights, u) {
  for (const name of names) {
    const w = Number(weights && weights[name]) || 0;
    if (u < w) return name;
    u -= w;
  }
  return names[0];
}

export function defaultPolicy(options = {}) {
  const baseMs = Number(options.baseMs) || DEFAULTS.baseMs;
  const minMs = Number(options.minMs) || DEFAULTS.minMs;
  const maxMs = Math.max(minMs, Number(options.maxMs) || DEFAULTS.maxMs);
  return {
    v: 1,
    at: 0,
    baseMs: clamp(baseMs, minMs, maxMs),
    minMs,
    maxMs,
    types: { [ANY]: { underMs: Math.round(clamp(baseMs * 0.6, minMs, maxMs)), door: even(DOORS), file: even(FILES), bots: 0 } },
    log: [],
  };
}

// Make whatever was stored safe to use: anything missing or out of range falls
// back to the default, so a damaged document can never stall the trap.
export function normalizePolicy(doc, options = {}) {
  const base = defaultPolicy(options);
  if (!doc || typeof doc !== "object" || doc.v !== 1 || !doc.types || typeof doc.types !== "object") return base;
  const out = { ...base, at: Number(doc.at) || 0, types: {}, log: Array.isArray(doc.log) ? doc.log.slice(0, DEFAULTS.logSize) : [] };
  const weights = (names, w) => {
    if (!w || typeof w !== "object") return even(names);
    const clean = {};
    let total = 0;
    for (const n of names) {
      clean[n] = Number.isFinite(Number(w[n])) && Number(w[n]) > 0 ? Number(w[n]) : 0;
      total += clean[n];
    }
    if (!(total > 0)) return even(names);
    for (const n of names) clean[n] /= total;
    return clean;
  };
  let kept = 0;
  for (const [type, entry] of Object.entries(doc.types)) {
    if (!entry || typeof entry !== "object" || type.length > 80 || UNSAFE_KEYS.has(type)) continue;
    if (type !== ANY && kept++ >= DEFAULTS.maxTypes) continue;
    out.types[type] = {
      underMs: Math.round(clamp(Number(entry.underMs) || base.types[ANY].underMs, out.minMs, out.maxMs)),
      door: weights(DOORS, entry.door),
      file: weights(FILES, entry.file),
      bots: Number(entry.bots) || 0,
      stats: entry.stats && typeof entry.stats === "object" ? entry.stats : undefined,
      patience: entry.patience && typeof entry.patience === "object" ? entry.patience : undefined,
    };
  }
  if (!out.types[ANY]) out.types[ANY] = base.types[ANY];
  return out;
}

// The delays one pair of ways stands for.
export function planFor(policy, underMs, door, file) {
  const { baseMs, minMs, maxMs } = policy;
  const under = clamp(underMs, minMs, maxMs);
  const flat = (ms) => ({ first: ms, grow: 1, cap: ms });
  const doors = {
    steady: flat(baseMs),
    under: flat(under),
    long: flat(maxMs),
    // Opens fast, then each door takes 1.6 times longer than the one before.
    quick: { first: Math.max(minMs, Math.min(2000, under / 4)), grow: 1.6, cap: under },
  };
  const files = { steady: baseMs, under, long: maxMs };
  return { door: doors[door] || doors.steady, file: files[file] === undefined ? files.steady : files[file] };
}

// kind is "door" or "file"; steps is how many doors the bot has already come through.
export function delayFor(plan, kind, steps, policy) {
  const ms = kind === "door" ? Math.min(plan.door.cap, plan.door.first * Math.pow(plan.door.grow, Math.max(0, steps || 0))) : plan.file;
  return Math.round(clamp(ms, policy.minMs, policy.maxMs));
}

// The delay for one request, and the tag that says which ways it came from.
export function pace(policy, { type, ip, kind, steps }) {
  const entry = (Object.hasOwn(policy.types, type) && policy.types[type]) || policy.types[ANY];
  const who = `${ip || "unknown"}|${type || ""}`;
  const door = pick(DOORS, entry.door, hashUnit(`${who}|door`));
  const file = pick(FILES, entry.file, hashUnit(`${who}|file`));
  const plan = planFor(policy, entry.underMs, door, file);
  return { delayMs: delayFor(plan, kind, steps, policy), tag: `${door}:${file}` };
}

// ---- learning ------------------------------------------------------------

// A small seeded generator, so a given day's update can be reproduced.
function generator(seed) {
  let s = (Number(seed) >>> 0) || 0x9e3779b9;
  const uniform = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
  return () => {
    let u = 0;
    while (u === 0) u = uniform();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * uniform());
  };
}

// How long this kind of bot waits. rows are [{ sec, completed, n }]: n requests
// that either finished after a planned `sec` seconds (the bot was still there,
// so its patience is at least that) or were hung up on after `sec` seconds.
// This is a Kaplan-Meier estimate among the bots still there after earlySec.
// Returns { underSec, hangups, known }: underSec is the delay most of them will
// still sit through, or null if there is not enough to go on.
export function patience(rows, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const quit = new Map();
  const stayed = new Map();
  let total = 0;
  let hangups = 0;
  let last = 0;
  for (const row of rows) {
    const sec = Math.floor(Number(row.sec));
    const n = Number(row.n) || 0;
    if (!(sec >= o.earlySec) || !(n > 0)) continue;
    const into = Number(row.completed) ? stayed : quit;
    into.set(sec, (into.get(sec) || 0) + n);
    total += n;
    if (!Number(row.completed)) hangups += n;
    if (sec > last) last = sec;
  }
  if (!total) return { underSec: null, hangups: 0, known: false };
  let atRisk = total;
  let surviving = 1;
  let covered = null; // the longest wait that enough bots were still around to test
  for (let sec = o.earlySec; sec <= last; sec++) {
    if (atRisk < o.minAtRisk) break;
    const q = quit.get(sec) || 0;
    if (q) surviving *= 1 - q / atRisk;
    if (surviving <= 1 - o.quitShare) {
      // Too few hang-ups to trust a cliff this early.
      if (hangups < o.minHangups) return { underSec: null, hangups, known: false };
      return { underSec: sec, hangups, known: true, cliff: true };
    }
    covered = sec;
    atRisk -= q + (stayed.get(sec) || 0);
  }
  // No cliff: they sat through everything tried, as far as it was really tried.
  if (covered === null) return { underSec: null, hangups, known: false };
  return { underSec: covered, hangups, known: true, cliff: false };
}

function underFrom(found, policy, o) {
  if (!found.known) return null;
  // A cliff was seen at underSec: stay clear of it, allowing for late notice.
  // No cliff: they waited that long, so that long is safe as it is.
  const ms = found.cliff ? (found.underSec * 1000 - o.lagMs) * o.margin : found.underSec * 1000;
  return Math.round(clamp(ms, policy.minMs, policy.maxMs));
}

// Add up results per way: each bot's time counts for the door way and for the
// file way it was given.
function marginals(arms, index, names) {
  const sums = Object.fromEntries(names.map((n) => [n, { bots: 0, sum: 0, sq: 0, hasSq: true }]));
  for (const arm of arms) {
    const name = String(arm.tag || "").split(":")[index];
    const into = sums[name];
    const bots = Number(arm.bots) || 0;
    if (!into || !(bots > 0)) continue;
    into.bots += bots;
    into.sum += Number(arm.sum) || 0;
    if (arm.sq === undefined || arm.sq === null) into.hasSq = false;
    else into.sq += Number(arm.sq) || 0;
  }
  return sums;
}

function spread(a) {
  if (a.hasSq && a.bots > 1) return Math.max(0, (a.sq - (a.sum * a.sum) / a.bots) / (a.bots - 1));
  // No spread measured: time per bot is very uneven, so assume it is wide.
  const mean = a.bots ? a.sum / a.bots : 0;
  return mean * mean * 2.25;
}

function shares(names, mine, shared, o, gauss) {
  // What a bot is worth on average here, whatever way it got: the starting
  // guess for a way nothing is known about yet.
  let allBots = 0;
  let allSum = 0;
  for (const name of names) {
    for (const side of [mine, shared]) {
      if (!side) continue;
      allBots += side[name].bots;
      allSum += side[name].sum;
    }
  }
  if (!(allBots > 0)) return { weights: even(names), beliefs: [] };
  const typical = allSum / allBots;
  const beliefs = names.map((name) => {
    const a = mine[name];
    const p = shared && shared[name].bots > 0 ? shared[name] : null;
    const priorBots = p ? o.priorBots : 0;
    const bots = a.bots + priorBots;
    // Untried: as likely to be good as anything, and very uncertain.
    if (!(bots > 0)) return { name, mean: typical, error: Math.max(typical, 1000) };
    const mean = (a.sum + priorBots * (p ? p.sum / p.bots : 0)) / bots;
    const variance = (a.bots * spread(a) + priorBots * (p ? spread(p) : 0)) / bots;
    // Never be surer than a quarter of the mean with this few bots.
    return { name, mean, error: Math.sqrt(Math.max(variance, (0.25 * mean) ** 2) / bots) };
  });
  const wins = Object.fromEntries(names.map((n) => [n, 0]));
  for (let i = 0; i < o.draws; i++) {
    let best = names[0];
    let bestValue = -Infinity;
    for (const b of beliefs) {
      const value = b.mean + b.error * gauss();
      if (value > bestValue) {
        bestValue = value;
        best = b.name;
      }
    }
    wins[best]++;
  }
  const out = {};
  let total = 0;
  for (const name of names) {
    out[name] = Math.max(wins[name] / o.draws, name === "steady" ? o.steadyFloor : o.floor);
    total += out[name];
  }
  for (const name of names) out[name] = Math.round((out[name] / total) * 10000) / 10000;
  return { weights: out, beliefs };
}

const leader = (weights) => Object.keys(weights).reduce((a, b) => (weights[b] > weights[a] ? b : a));
const WAYS = { steady: "steady", under: "just under their patience", quick: "quick first doors", long: "as long as allowed" };
export const wayName = (name) => WAYS[name] || name;

// One day's update. stats = {
//   arms:  [{ type, tag, bots, sum, sq }]  time held per bot, by the ways it got
//   waits: [{ type, completed, sec, n }]   how long requests lasted
// } over the recent window. Returns the next policy; the old one is not changed.
export function learn(policy, stats, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const now = Number(options.now) || 0;
  const gauss = generator(options.seed === undefined ? now : options.seed);
  const arms = Array.isArray(stats && stats.arms) ? stats.arms.filter((a) => a && typeof a.tag === "string" && a.tag.includes(":")) : [];
  const waits = Array.isArray(stats && stats.waits) ? stats.waits : [];

  const byType = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const type = String(row.type === undefined || row.type === null ? "" : row.type);
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(row);
    }
    return map;
  };
  const armsByType = byType(arms);
  const waitsByType = byType(waits);

  // Which kinds of bot have enough bots to get a mix of their own.
  const botCount = (rows) => rows.reduce((sum, a) => sum + (Number(a.bots) || 0), 0);
  const own = [...armsByType.entries()]
    .map(([type, rows]) => ({ type, bots: botCount(rows) }))
    .filter((t) => t.type && t.type !== ANY && !UNSAFE_KEYS.has(t.type) && t.type.length <= 80 && t.bots >= o.minBots)
    .sort((a, b) => b.bots - a.bots)
    .slice(0, o.maxTypes);

  const next = { ...policy, at: now, types: {}, log: [...(policy.log || [])] };
  const sharedUnder = underFrom(patience(waits, o), policy, o);
  const sharedDoor = marginals(arms, 0, DOORS);
  const sharedFile = marginals(arms, 1, FILES);
  const before = (type) => (Object.hasOwn(policy.types, type) && policy.types[type]) || policy.types[ANY];

  const build = (type, rows, waitRows, shared) => {
    const found = patience(waitRows, o);
    const underMs = underFrom(found, policy, o) ?? (shared ? sharedUnder : null) ?? before(type).underMs;
    const door = shares(DOORS, marginals(rows, 0, DOORS), shared ? sharedDoor : null, o, gauss);
    const file = shares(FILES, marginals(rows, 1, FILES), shared ? sharedFile : null, o, gauss);
    const summary = (names, mine) =>
      Object.fromEntries(names.map((n) => [n, { bots: mine[n].bots, avgMs: mine[n].bots ? Math.round(mine[n].sum / mine[n].bots) : 0 }]));
    return {
      underMs,
      door: door.weights,
      file: file.weights,
      bots: botCount(rows),
      stats: { door: summary(DOORS, marginals(rows, 0, DOORS)), file: summary(FILES, marginals(rows, 1, FILES)) },
      patience: { known: found.known, cliff: Boolean(found.cliff), sec: found.underSec, hangups: found.hangups },
    };
  };

  next.types[ANY] = build(ANY, arms, waits, false);
  for (const { type } of own) next.types[type] = build(type, armsByType.get(type), waitsByType.get(type) || [], true);

  // Say what changed, in words the dashboard can show as they are.
  const notes = [];
  for (const [type, entry] of Object.entries(next.types)) {
    const old = Object.hasOwn(policy.types, type) ? policy.types[type] : null;
    const who = type === ANY ? "All bots" : type;
    if (!old) {
      notes.push(`${who}: now paced on its own, from ${entry.bots} bots.`);
      continue;
    }
    for (const [factor, label] of [["door", "doors"], ["file", "files"]]) {
      const from = leader(old[factor]);
      const to = leader(entry[factor]);
      if (from === to) continue;
      const s = entry.stats[factor];
      const seconds = (name) => (s[name].bots ? `${Math.round(s[name].avgMs / 1000)} s per bot over ${s[name].bots} bots` : "no bots yet");
      notes.push(`${who}: ${label} now mostly ${wayName(to)} (${seconds(to)}) instead of ${wayName(from)} (${seconds(from)}).`);
    }
    if (Math.abs(entry.underMs - old.underMs) > Math.max(500, 0.2 * old.underMs)) {
      notes.push(`${who}: "just under their patience" moved from ${(old.underMs / 1000).toFixed(1)} s to ${(entry.underMs / 1000).toFixed(1)} s.`);
    }
  }
  next.log = [...notes.map((text) => ({ at: now, text })), ...next.log].slice(0, o.logSize);
  return next;
}
