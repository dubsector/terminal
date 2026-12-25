// Labyrinth on Cloudflare Workers: the three calls a site's Worker makes.
//
//     import { labyrinthFetch, labyrinthMiss, labyrinthScheduled } from "./labyrinth/index.js";
//
//     export default {
//       async fetch(request, env, ctx) {
//         // ... the site's own routes first ...
//         const trapped = await labyrinthFetch(request, env, ctx);
//         if (trapped) return trapped;
//         const response = await env.ASSETS.fetch(request);   // the site's own answer
//         if (response.status === 404) labyrinthMiss(request, env);
//         return response;
//       },
//       scheduled: labyrinthScheduled,
//     };
//
// labyrinthFetch serves the private dashboard and springs the trap; it returns
// null for everything that is neither, so real visitors pass straight through.
// labyrinthMiss notes a request that found nothing, which is how new bait is
// discovered. labyrinthScheduled runs the daily learning job a step at a time.
//
// Everything is optional. With no bindings at all the trap still works, with a
// flat delay, exactly as trap.js does on its own. Each binding adds a part:
//   LABYRINTH_AE        Analytics Engine dataset: probes are recorded
//   LABYRINTH_MISS_AE   Analytics Engine dataset: misses are recorded
//   LABYRINTH_KV        KV namespace: what has been learned (names, bait, pacing)
// Several sites can share the same three and so feed one dashboard and learn
// together. Set LABYRINTH_ROLE = "trap" on every site but the one that serves
// the dashboard and runs the daily job.
//
// Only the trap and what it needs on every request are loaded up front. The
// dashboard and the daily job are imported when they are first asked for, so a
// scanner's request, or a visitor's, never pays for code it does not use.
import { labyrinth, isBait, markedTool } from "./trap.js";
import { pace, normalizePolicy } from "./pacing.js";
import { normalizeRules, emptyRules, learnedBait, neverBait } from "./rules.js";
import { clientFor } from "./classify.js";
import { clientOf, recordHit, recordMiss } from "./record.js";
import { KEYS, isIgnored } from "./store.js";

export const DASHBOARD = "/lab";

// Settings saved under the project's first spelling (LABRYNTH_...) still count,
// so a secret set before the name was corrected does not have to be set again.
// The corrected name wins when both exist.
export function settings(env) {
  if (!env) return env;
  const out = {};
  for (const key of Object.keys(env)) out[key] = env[key];
  for (const key of Object.keys(env)) {
    if (!key.startsWith("LABRYNTH_")) continue;
    const now = `LABYRINTH_${key.slice(9)}`;
    if (out[now] === undefined || out[now] === null || out[now] === "") out[now] = env[key];
  }
  return out;
}

const number = (value) => (Number(value) > 0 ? Number(value) : undefined);
// The delays the owner allows, from the Worker's settings.
export const bounds = (env) => ({
  baseMs: number(env.LABYRINTH_DELAY_MS),
  minMs: number(env.LABYRINTH_MIN_DELAY_MS),
  maxMs: number(env.LABYRINTH_MAX_DELAY_MS),
});

// What has been learned, kept in memory between requests for a few minutes so
// that most requests read nothing. Anything that goes wrong reading it (no
// namespace, a daily limit reached, a damaged document) leaves the trap running
// on what it had, or on nothing learned at all.
const FRESH_MS = 5 * 60 * 1000;
let held = { at: 0, kv: null, rules: null, policy: null };

export async function learned(env, { fresh = false } = {}) {
  const kv = env && env.LABYRINTH_KV;
  if (!kv) return { rules: emptyRules(), policy: null };
  const now = Date.now();
  if (!fresh && held.kv === kv && held.rules && now - held.at < FRESH_MS) return held;
  try {
    const options = fresh ? { type: "json" } : { type: "json", cacheTtl: 300 };
    const [rules, policy] = await Promise.all([kv.get(KEYS.rules, options), kv.get(KEYS.pacing, options)]);
    held = { at: now, kv, rules: normalizeRules(rules), policy: normalizePolicy(policy, bounds(env)) };
  } catch (err) {
    console.log("labyrinth", "could not read what was learned:", String(err && err.message));
    if (held.kv !== kv || !held.rules) held = { at: now, kv, rules: emptyRules(), policy: null };
    else held = { ...held, at: now };
  }
  return held;
}
// After the dashboard changes the rules, this isolate should use them at once.
export function forget() {
  held = { at: 0, kv: null, rules: null, policy: null };
}

const isDashboard = (pathname) => pathname === DASHBOARD || pathname.startsWith(`${DASHBOARD}/`);

export async function labyrinthFetch(request, rawEnv, ctx) {
  const env = settings(rawEnv);
  const url = new URL(request.url);
  if (env.LABYRINTH_ROLE !== "trap" && isDashboard(url.pathname)) {
    const { dashboard } = await import("./dashboard.js");
    const page = await dashboard(request, env, ctx);
    if (page) return page;
  }
  if (env.LABYRINTH_OFF || request.method !== "GET") return null;

  // Paths that browsers and crawlers ask for on their own can never be bait,
  // so the common misses (a favicon, robots.txt) cost no lookup at all.
  const builtIn = isBait(url.pathname);
  if (!builtIn && neverBait(url.pathname) && !markedTool(request)) return null;

  const { rules, policy } = await learned(env);
  let client;
  const who = () => (client ||= clientOf(request));
  const ip = request.headers.get("cf-connecting-ip") || "";

  return labyrinth(request, {
    delayMs: bounds(env).baseMs,
    isBait: builtIn ? undefined : (pathname) => Boolean(learnedBait(rules, pathname)),
    // With nothing to learn into, or with pacing switched off, every decoy
    // takes the flat delay as before.
    pace:
      policy && !rules.paused.pacing
        ? ({ kind, steps, tool }) => {
            const c = who();
            const type = clientFor(tool, c.userAgent, rules, c.sig, c.stack);
            return { ...pace(policy, { type, ip, kind, steps }), type };
          }
        : undefined,
    onHit: (hit, stay) => {
      console.log("labyrinth", JSON.stringify({ path: hit.path, kind: hit.kind, tool: hit.tool, ip: hit.ip, site: hit.site, delayMs: hit.delayMs }));
      const c = who();
      // Without pacing the kind of bot is still worth recording.
      if (!hit.pace) hit.pace = { type: clientFor(hit.tool, c.userAgent, rules, c.sig, c.stack), tag: "" };
      // The owner testing the trap is not a scanner: trapped, but not counted.
      if (isIgnored(env, hit.ip)) return;
      // Stored once the scanner has left, so the row says how long it stayed.
      ctx.waitUntil(stay.then((how) => recordHit(env, { ...hit, ...how }, request, c)));
    },
  });
}

// A request nothing answered. Its path may be tomorrow's bait.
export function labyrinthMiss(request, rawEnv) {
  const env = settings(rawEnv);
  if (!env || !env.LABYRINTH_MISS_AE || env.LABYRINTH_OFF) return;
  try {
    const url = new URL(request.url);
    if (neverBait(url.pathname) || isDashboard(url.pathname) || isIgnored(env, request.headers.get("cf-connecting-ip"))) return;
    const client = clientOf(request);
    const rules = held.rules || emptyRules();
    recordMiss(env, request, client, clientFor(null, client.userAgent, rules, client.sig, client.stack));
  } catch {
    // Bookkeeping must never break the site's own 404.
  }
}

export async function labyrinthScheduled(controller, rawEnv, ctx) {
  const env = settings(rawEnv);
  if (env.LABYRINTH_ROLE === "trap" || !env.LABYRINTH_KV) return;
  const { tick, fillNetworks } = await import("./daily.js");
  const now = controller.scheduledTime || Date.now();
  await tick(env, { now });
  try {
    await fillNetworks(env, { now });
  } catch (err) {
    console.log("labyrinth", "network lookup failed:", String(err && err.message));
  }
}
