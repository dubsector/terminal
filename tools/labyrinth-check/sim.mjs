// A small world of made-up bots, for checking that the pacing really learns.
// Each kind of bot behaves the way a real family of tools does: it waits so
// long, follows links or not, gives up on a host or not. Nothing here knows how
// the pacing works; a bot only sees how long each answer took.
import { pace, learn, defaultPolicy, DEFAULTS } from "../../src/labyrinth/pacing.js";

export function random(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

// A hang-up is noticed this long after it happens (measured in a local Worker).
export const LAG_MS = 1200;

// One request: the bot waits up to patienceMs for the whole answer.
function ask(visit, kind, steps, patienceMs) {
  const delayMs = visit.delay(kind, steps);
  const finished = delayMs <= patienceMs;
  const wasted = Math.min(delayMs, patienceMs);
  // What the trap records: a hang-up shows late, and one that close to the end
  // looks like a finished answer.
  const held = finished ? delayMs : Math.min(delayMs, patienceMs + LAG_MS);
  visit.probes.push({ plannedMs: delayMs, heldMs: held, completed: finished || held >= delayMs, wastedMs: wasted });
  return finished;
}

export const BOTS = {
  // Asks for a fixed list of files, each with a total timeout.
  oneshot(r, visit, p) {
    const count = p.count ?? 1 + Math.floor(r() * 6);
    for (let i = 0; i < count; i++) ask(visit, r() < 0.2 ? "door" : "file", 0, p.timeoutMs);
  },
  // Its timeout restarts whenever bytes arrive, so it stays while they trickle.
  patient(r, visit, p) {
    const count = p.count ?? 1 + Math.floor(r() * 4);
    for (let i = 0; i < count; i++) ask(visit, "file", 0, p.timeoutMs ?? 600000);
  },
  // Walks the maze: it only sees the next door if this one finishes in time.
  crawler(r, visit, p) {
    for (let steps = 0; steps < 11; steps++) {
      if (!ask(visit, "door", steps, p.timeoutMs)) break;
      for (let k = 0; k < 5; k++) if (r() < (p.fileShare ?? 0.6)) ask(visit, "file", steps, p.timeoutMs);
    }
  },
  // Works through a word list and drops the host after a few timeouts.
  quitter(r, visit, p) {
    const count = p.count ?? 8 + Math.floor(r() * 8);
    let errors = 0;
    for (let i = 0; i < count && errors < p.maxErrors; i++) if (!ask(visit, "file", 0, p.timeoutMs)) errors++;
  },
  // Something with a model in the loop: a slow first answer and it moves on,
  // a quick one and it digs.
  agent(r, visit, p) {
    const first = visit.delay("door", 0);
    ask(visit, "door", 0, p.timeoutMs);
    if (first > p.tasteMs) return;
    const more = 3 + Math.floor(r() * 6);
    for (let i = 1; i <= more; i++) {
      if (!ask(visit, r() < 0.5 ? "door" : "file", Math.min(i, 6), p.timeoutMs) && r() < 0.5) break;
    }
  },
  // Reads the first bytes and closes, whatever the trap does.
  peeker(r, visit) {
    ask(visit, "file", 0, 300);
  },
  // Tries to teach the trap that long delays do not pay.
  gamer(r, visit) {
    for (let i = 0; i < 3; i++) {
      const delayMs = visit.delay("file", 0);
      const leaves = delayMs >= 10000;
      visit.probes.push({ plannedMs: delayMs, heldMs: leaves ? Math.min(delayMs, 300 + LAG_MS) : delayMs, completed: !leaves, wastedMs: leaves ? 300 : delayMs });
    }
  },
};

// The usual mix. volume is bots a day; each kind of bot is a blend of behaviours.
export const USUAL = {
  ZGrab: { volume: 12, mix: [[1, "oneshot", { timeoutMs: 10000, count: 2 }]] },
  Nuclei: { volume: 6, mix: [[1, "quitter", { timeoutMs: 10000, maxErrors: 3 }]] },
  "Generic script": {
    volume: 20,
    mix: [[0.35, "patient", {}], [0.25, "oneshot", { timeoutMs: 5000 }], [0.2, "oneshot", { timeoutMs: 30000 }], [0.2, "peeker", {}]],
  },
  "Claims to be a browser": {
    volume: 10,
    mix: [[0.4, "crawler", { timeoutMs: 8000 }], [0.3, "oneshot", { timeoutMs: 15000 }], [0.3, "agent", { timeoutMs: 20000, tasteMs: 4000 }]],
  },
  Unknown: { volume: 6, mix: [[0.5, "oneshot", { timeoutMs: 3000 }], [0.5, "patient", {}]] },
  Artex: { volume: 2, mix: [[1, "agent", { timeoutMs: 30000, tasteMs: 5000 }]] },
};

function poisson(r, mean) {
  const limit = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= r();
  } while (p > limit);
  return k - 1;
}

// Run `days` days. world(day) gives that day's bots. learning: false pins every
// bot to the steady delay, which is what the trap did before it could learn.
// Returns the seconds really wasted per bot, day by day, and the final policy.
export function simulate({ world, days, seed, learning = true, scale = 1, windowDays = 28, options = {} }) {
  const r = random(seed * 7919 + 13);
  let policy = defaultPolicy(options);
  const history = [];
  const perDay = [];
  let serial = 0;
  for (let day = 0; day < days; day++) {
    const today = [];
    const types = world(day);
    for (const type of Object.keys(types)) {
      const count = poisson(r, types[type].volume * scale);
      for (let i = 0; i < count; i++) {
        const ip = `10.${(serial >> 16) & 255}.${(serial >> 8) & 255}.${serial++ & 255}`;
        const visit = { probes: [], tag: learning ? "" : "steady:steady" };
        visit.delay = (kind, steps) => {
          if (!learning) return policy.baseMs;
          const chosen = pace(policy, { type, ip, kind, steps });
          visit.tag = chosen.tag;
          return chosen.delayMs;
        };
        let u = r();
        let behaviour = types[type].mix[types[type].mix.length - 1];
        for (const m of types[type].mix) {
          if (u < m[0]) {
            behaviour = m;
            break;
          }
          u -= m[0];
        }
        BOTS[behaviour[1]](r, visit, behaviour[2]);
        today.push({ type, tag: visit.tag, probes: visit.probes });
      }
    }
    history.push(today);
    perDay.push(today.map((bot) => bot.probes.reduce((sum, p) => sum + p.wastedMs, 0) / 1000));
    if (learning) policy = learn(policy, statsFrom(history.slice(-windowDays).flat()), { ...options, now: (day + 1) * 86400, seed: seed * 1000 + day });
  }
  return { perDay, policy };
}

// The same two tables the daily job reads back from the recorded probes.
export function statsFrom(bots, capMs = DEFAULTS.capMs) {
  const arms = new Map();
  const waits = new Map();
  for (const bot of bots) {
    if (!bot.probes.length) continue;
    const key = `${bot.type}\n${bot.tag}`;
    if (!arms.has(key)) arms.set(key, { type: bot.type, tag: bot.tag, bots: 0, sum: 0, sq: 0 });
    const total = Math.min(capMs, bot.probes.reduce((sum, p) => sum + p.heldMs, 0));
    const arm = arms.get(key);
    arm.bots++;
    arm.sum += total;
    arm.sq += total * total;
    for (const p of bot.probes) {
      const sec = Math.floor((p.completed ? p.plannedMs : p.heldMs) / 1000);
      const wkey = `${bot.type}\n${p.completed ? 1 : 0}\n${sec}`;
      if (!waits.has(wkey)) waits.set(wkey, { type: bot.type, completed: p.completed ? 1 : 0, sec, n: 0 });
      waits.get(wkey).n++;
    }
  }
  return { arms: [...arms.values()], waits: [...waits.values()] };
}

export const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
// Average seconds wasted per bot over days [from, to), across several runs.
export const average = (runs, from, to) => mean(runs.flatMap((run) => run.perDay.slice(from, to).flat()));
