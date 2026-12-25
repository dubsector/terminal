// Turning what was recorded into suggestions for the owner: clients worth a
// name, and paths worth trapping. Pure logic over rows the daily job has read
// back; no platform APIs. Nothing suggested here takes effect by itself. The
// owner approves or dismisses each one on the dashboard, because all of it is
// built from what scanners chose to send.
import { cleanName, cleanBait, labelFor, learnedBait, neverBait, labelId, stackId, baitId } from "./rules.js";
import { clientFor, targetFor } from "./classify.js";

export const LIMITS = { labels: 12, bait: 15, seen: 400 };
// A client is worth naming once this many addresses, or this many probes, share it.
export const ENOUGH = { ips: 3, probes: 20, baitIps: 3, userAgents: 5 };

const text = (value, max = 400) => String(value === undefined || value === null ? "" : value).slice(0, max);
const count = (value) => Math.max(0, Math.round(Number(value) || 0));

export const emptyInbox = () => ({
  v: 1,
  at: 0,
  labels: [],
  bait: [],
  research: { month: "", spentUsd: 0, runs: 0, day: "", last: null, seen: [] },
});

// Whatever was stored, hand back an inbox in the expected shape. Everything in
// it is shown on a page, so nothing here is trusted beyond being text and numbers.
export function normalizeInbox(doc) {
  const inbox = emptyInbox();
  if (!doc || typeof doc !== "object" || doc.v !== 1) return inbox;
  inbox.at = count(doc.at);
  if (Array.isArray(doc.labels)) inbox.labels = doc.labels.filter((s) => s && typeof s === "object" && typeof s.id === "string").slice(0, LIMITS.labels * 2);
  if (Array.isArray(doc.bait)) inbox.bait = doc.bait.filter((s) => s && typeof s === "object" && typeof s.id === "string").slice(0, LIMITS.bait * 2);
  const r = doc.research && typeof doc.research === "object" ? doc.research : {};
  inbox.research = {
    month: text(r.month, 7),
    spentUsd: Number(r.spentUsd) > 0 ? Number(r.spentUsd) : 0,
    runs: count(r.runs),
    day: text(r.day, 10),
    last: r.last && typeof r.last === "object" ? r.last : null,
    seen: Array.isArray(r.seen) ? r.seen.filter((id) => typeof id === "string").slice(0, LIMITS.seen) : [],
  };
  return inbox;
}

// The suggestions still waiting: not dismissed, and not already covered by
// something the owner has approved since they were made.
export function waiting(inboxDoc, rules) {
  const inbox = normalizeInbox(inboxDoc);
  const dismissed = new Set(rules.dismissed);
  const labels = inbox.labels.filter((s) => !dismissed.has(s.id) && !labelFor(rules, s.sig, s.stack, s.kind === "stack" ? "" : s.ua));
  const bait = inbox.bait.filter((s) => !dismissed.has(s.id) && !learnedBait(rules, s.path) && cleanBait(s.path));
  return { labels, bait, total: labels.length + bait.length, inbox };
}

// Families that say "we do not really know what this is". A client already
// recognised as a particular tool needs no suggestion.
const VAGUE = new Set(["Unknown", "Generic script", "Claims to be a browser", "No user agent", "Other self-named bot"]);

// A first guess at a name, for the owner to edit: the product a user agent
// names itself as, or failing that something that at least tells clients apart.
export function nameGuess(userAgent, family, sig) {
  const product = /^([A-Za-z][A-Za-z0-9._+-]{1,30})(?:[\/ ]|$)/.exec(String(userAgent || "").trim());
  const tail = String(sig || "").slice(0, 4);
  if (product && !/^mozilla$/i.test(product[1])) {
    const name = cleanName(`${product[1]} client ${tail}`.trim());
    if (name) return name;
  }
  if (family === "Claims to be a browser") return `Browser look-alike ${tail}`;
  if (family === "No user agent") return `Nameless client ${tail}`;
  return `Unknown client ${tail}`;
}

// groups: one row per client signature that has no fingerprinted tool:
//   { sig, stack, ua, headers, transport, n, ips, paths, first, last }
// stacks: one row per software stack: { stack, uas, ips, n, first, last }
// details: { paths: [{ sig, path, n }], networks: [{ sig, name, n }], agents: [{ stack, ua, n }] }
// previous: the inbox as it was, so notes already attached to a suggestion stay.
export function labelSuggestions({ groups = [], stacks = [], details = {} }, rules, previous, now = 0) {
  const before = new Map(normalizeInbox(previous).labels.map((s) => [s.id, s]));
  const dismissed = new Set(rules.dismissed);
  const out = [];
  const keep = (suggestion) => {
    const old = before.get(suggestion.id);
    out.push({ ...suggestion, since: (old && count(old.since)) || now, ...(old && old.research ? { research: old.research } : {}) });
  };
  const top = (rows, key, value, field, max) =>
    (rows || [])
      .filter((r) => r[key] === value)
      .sort((a, b) => Number(b.n) - Number(a.n))
      .slice(0, max)
      .map((r) => text(r[field], 200));

  for (const g of groups) {
    if (out.length >= LIMITS.labels) break;
    const sig = text(g.sig, 32);
    const stack = text(g.stack, 32);
    if (!/^[0-9a-f]{8,32}$/.test(sig)) continue;
    const id = labelId(sig);
    const ua = text(g.ua);
    const family = clientFor(null, ua);
    if (!VAGUE.has(family) || dismissed.has(id) || labelFor(rules, sig, stack, ua)) continue;
    if (count(g.ips) < ENOUGH.ips && count(g.n) < ENOUGH.probes) continue;
    keep({
      id,
      kind: "sig",
      sig,
      stack,
      ua,
      family,
      name: nameGuess(ua, family, sig),
      headers: text(g.headers),
      transport: text(g.transport, 40),
      probes: count(g.n),
      ips: count(g.ips),
      distinctPaths: count(g.paths),
      first: count(g.first),
      last: count(g.last),
      paths: top(details.paths, "sig", sig, "path", 6),
      networks: top(details.networks, "sig", sig, "name", 3),
    });
  }

  // One piece of software giving many different names: a scanner that changes
  // its user agent as it goes. Named by what stays the same.
  for (const s of stacks) {
    if (out.length >= LIMITS.labels) break;
    const stack = text(s.stack, 32);
    if (!/^[0-9a-f]{8,32}$/.test(stack)) continue;
    const id = stackId(stack);
    if (dismissed.has(id) || count(s.uas) < ENOUGH.userAgents || count(s.ips) < ENOUGH.ips) continue;
    if (rules.labels.some((l) => l.stack === stack)) continue;
    keep({
      id,
      kind: "stack",
      stack,
      sig: "",
      ua: "",
      family: "Changes its user agent",
      name: `Shape-shifter ${stack.slice(0, 4)}`,
      userAgents: count(s.uas),
      probes: count(s.n),
      ips: count(s.ips),
      first: count(s.first),
      last: count(s.last),
      samples: top(details.agents, "stack", stack, "ua", 4),
    });
  }
  return out;
}

// rows: requests that found nothing, by path and by kind of client:
//   { path, type, n, ips, first, last }
// crawled: paths that a self-declared search or AI crawler also asked for.
export function baitSuggestions({ rows = [], crawled = [] }, rules, previous, now = 0) {
  const before = new Map(normalizeInbox(previous).bait.map((s) => [s.id, s]));
  const dismissed = new Set(rules.dismissed);
  const linked = new Set(crawled.map((r) => text(r.path, 200).toLowerCase()));
  const byPath = new Map();
  for (const r of rows) {
    const path = text(r.path, 200);
    if (!byPath.has(path)) byPath.set(path, { path, probes: 0, ips: 0, first: 0, last: 0, types: new Map() });
    const p = byPath.get(path);
    p.probes += count(r.n);
    // One address seen as two kinds of client is counted twice here; rare
    // enough not to matter for a suggestion the owner still has to approve.
    p.ips += count(r.ips);
    p.first = p.first ? Math.min(p.first, count(r.first) || p.first) : count(r.first);
    p.last = Math.max(p.last, count(r.last));
    const type = text(r.type, 80) || "Unknown";
    p.types.set(type, (p.types.get(type) || 0) + count(r.n));
  }
  const out = [];
  for (const p of [...byPath.values()].sort((a, b) => b.ips - a.ips || b.probes - a.probes)) {
    if (out.length >= LIMITS.bait) break;
    const clean = cleanBait(p.path);
    if (!clean || p.ips < ENOUGH.baitIps) continue;
    const id = baitId(clean.path);
    // Something links to a path that crawlers fetch, so it is not only scanners asking.
    if (dismissed.has(id) || linked.has(clean.path) || neverBait(clean.path) || learnedBait(rules, clean.path)) continue;
    const types = [...p.types].sort((a, b) => b[1] - a[1]);
    const browsers = p.types.get("Claims to be a browser") || 0;
    const old = before.get(id);
    out.push({
      id,
      path: clean.path,
      probes: p.probes,
      ips: p.ips,
      first: p.first,
      last: p.last,
      target: targetFor(clean.path),
      clients: types.slice(0, 3).map(([name, n]) => ({ name, n })),
      // Mostly browser-like clients can mean a broken link somewhere, not a scan.
      careful: p.probes > 0 && browsers / p.probes > 0.5,
      since: (old && count(old.since)) || now,
    });
  }
  return out;
}
