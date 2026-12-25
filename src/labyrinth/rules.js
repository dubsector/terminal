// What the owner has taught Labyrinth: names for bots it did not know, extra
// bait, and what to stop suggesting. Pure logic, no platform APIs. The rules
// are one small JSON document; this file keeps it well-formed whatever was
// stored or submitted, and answers the two questions the trap asks on every
// request: is this path bait, and does this client have a name?
//
// Nothing here trusts its input. A label or a bait path starts life as text a
// scanner sent, so it is only ever compared as plain text: never compiled into
// a pattern, never made part of a query.

export const LIMITS = { labels: 200, bait: 500, dismissed: 2000, name: 40, path: 200, ua: 120 };

export const TARGETS = [
  "Passwords and keys",
  "Source code",
  "Backups and database dumps",
  "Config files",
  "Admin logins",
  "WordPress",
  "Other",
];

export const emptyRules = () => ({ v: 1, labels: [], bait: [], dismissed: [], paused: { pacing: false, learning: false } });

// Paths that browsers, search engines and well-behaved tools ask for by
// themselves. They must never become bait: slowing them down would hurt real
// visitors and the site's standing with crawlers.
const NEVER_BAIT = [
  /^\/$/,
  /^\/(index|default|home)\.(html?|php|aspx?)$/,
  /^\/favicon\.(ico|png|svg|gif)$/,
  /^\/apple-touch-icon[a-z0-9_.-]*\.png$/,
  /^\/(android-chrome|mstile|safari-pinned-tab|icon)[a-z0-9_.-]*\.(png|svg|ico)$/,
  /^\/robots\.txt$/,
  /^\/(sitemap|sitemap_index|sitemap-index|wp-sitemap|news-sitemap|sitemaps?)[a-z0-9_.-]*(\.xml(\.gz)?|\.txt)?$/,
  /^\/sitemaps?\//,
  /^\/\.well-known(\/|$)/,
  /^\/(ads|app-ads|sellers|humans|security|llms|llms-full|ai)\.(txt|json)$/,
  /^\/(manifest|site|app)\.(json|webmanifest)$/,
  /^\/browserconfig\.xml$/,
  /^\/(service-?worker|sw|workbox-[a-z0-9.-]+)\.js$/,
  /^\/(opensearch|osd|crossdomain|clientaccesspolicy)\.xml$/,
  /^\/(feed|rss|atom)(\.xml|\/)?$/,
  /^\/(keybase|pgp|pgp-key|gpg)\.txt$/,
  /^\/cdn-cgi(\/|$)/,
  /^\/(google[a-z0-9]{8,}|yandex_[a-z0-9]+|bingsiteauth|pinterest-[a-z0-9]+)\.(html|xml)$/,
  /^\/(ping|health|healthz|status|ready|live)$/,
];

export function neverBait(path) {
  const p = String(path || "").toLowerCase();
  return NEVER_BAIT.some((re) => re.test(p));
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const cleanText = (value, max) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= max && !CONTROL.test(text) ? text : null;
};

// A name the owner gives a bot. Kept to plain characters because it becomes a
// column value, a table key and a line on the dashboard.
export function cleanName(value) {
  const text = cleanText(value, LIMITS.name);
  return text && /^[A-Za-z0-9][A-Za-z0-9 ._+()/-]*$/.test(text) ? text : null;
}

// A bait path: one absolute path, optionally ending in * for "anything that
// starts with this". Returns { path, prefix } or null.
export function cleanBait(value) {
  let text = cleanText(value, LIMITS.path);
  if (!text || !text.startsWith("/") || /[\s?#\\]/.test(text)) return null;
  const prefix = text.endsWith("*");
  if (prefix) text = text.slice(0, -1);
  if (text.includes("*")) return null;
  const path = text.toLowerCase();
  // A prefix has to name something: "/" or "/a" would swallow half the site.
  if (prefix && path.replace(/\//g, "").length < 3) return null;
  if (neverBait(path) || (prefix && NEVER_BAIT.some((re) => re.test(path.replace(/\/$/, ""))))) return null;
  return { path, prefix };
}

const cleanSig = (value) => (typeof value === "string" && /^[0-9a-f]{8,32}$/.test(value) ? value : null);
const cleanId = (value) => (typeof value === "string" && /^[a-z0-9:_-]{1,80}$/.test(value) ? value : null);

// Whatever was stored, hand back rules in the expected shape.
export function normalizeRules(doc) {
  const rules = emptyRules();
  if (!doc || typeof doc !== "object" || doc.v !== 1) return rules;
  const seen = new Set();
  for (const label of Array.isArray(doc.labels) ? doc.labels : []) {
    if (!label || typeof label !== "object" || rules.labels.length >= LIMITS.labels) continue;
    const name = cleanName(label.name);
    const sig = cleanSig(label.sig);
    const stack = cleanSig(label.stack);
    const ua = label.ua === undefined || label.ua === null ? null : cleanText(String(label.ua).toLowerCase(), LIMITS.ua);
    const key = sig ? `s:${sig}` : stack ? `k:${stack}` : ua ? `u:${ua}` : null;
    if (!name || !key || seen.has(key)) continue;
    seen.add(key);
    rules.labels.push({ name, ...(sig ? { sig } : stack ? { stack } : { ua }), at: Number(label.at) || 0 });
  }
  for (const item of Array.isArray(doc.bait) ? doc.bait : []) {
    if (!item || typeof item !== "object" || rules.bait.length >= LIMITS.bait) continue;
    const bait = cleanBait(item.prefix ? `${item.path}*` : item.path);
    const key = bait && `b:${bait.prefix ? "p" : "e"}:${bait.path}`;
    if (!bait || seen.has(key)) continue;
    seen.add(key);
    rules.bait.push({ ...bait, target: TARGETS.includes(item.target) ? item.target : "Other", at: Number(item.at) || 0 });
  }
  for (const id of Array.isArray(doc.dismissed) ? doc.dismissed : []) {
    const clean = cleanId(id);
    if (clean && rules.dismissed.length < LIMITS.dismissed && !rules.dismissed.includes(clean)) rules.dismissed.push(clean);
  }
  rules.paused = { pacing: Boolean(doc.paused && doc.paused.pacing), learning: Boolean(doc.paused && doc.paused.learning) };
  return rules;
}

// The owner's name for this client, if it has one. A label matches a client's
// exact signature, its software stack, or text its user agent contains. The
// most recently approved one that matches wins.
export function labelFor(rules, sig, stack, userAgent) {
  if (!rules || !rules.labels.length) return null;
  const ua = String(userAgent || "").toLowerCase();
  for (const label of rules.labels) {
    if (label.sig ? label.sig === sig : label.stack ? label.stack === stack : ua && ua.includes(label.ua)) return label.name;
  }
  return null;
}

// Is this path one of the owner's bait paths? Returns the entry or null.
export function learnedBait(rules, pathname) {
  if (!rules || !rules.bait.length) return null;
  const path = String(pathname || "").toLowerCase();
  for (const item of rules.bait) {
    // A prefix can reach further than it was meant to; the paths browsers and
    // crawlers ask for stay out of it whatever it says.
    if (item.prefix ? path.startsWith(item.path) : path === item.path) return neverBait(path) ? null : item;
  }
  return null;
}

// The ids suggestions are known by, so a dismissed one stays dismissed.
export const labelId = (sig) => `label:${sig}`;
export const stackId = (stack) => `stack:${stack}`;
export const baitId = (path) => {
  // Paths are too long and too strange to be ids; a short hash stands in.
  let h = 0x811c9dc5;
  const text = String(path).toLowerCase();
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `bait:${(h >>> 0).toString(16).padStart(8, "0")}${text.length.toString(16)}`;
};

// Apply one thing the owner did on the dashboard. Returns { rules, error }:
// on an error the rules come back unchanged and error says why, in words that
// can be shown as they are.
export function applyAction(current, action, now = 0) {
  const rules = normalizeRules(current);
  const fail = (error) => ({ rules: normalizeRules(current), error });
  const a = action && typeof action === "object" ? action : {};
  switch (a.do) {
    case "label": {
      const name = cleanName(a.name);
      if (!name) return fail("That name won't work. Use up to 40 letters, digits, spaces and . _ + ( ) / -, starting with a letter or digit.");
      const sig = cleanSig(a.sig);
      const stack = cleanSig(a.stack);
      const ua = a.match === "ua" ? cleanText(String(a.ua || "").toLowerCase(), LIMITS.ua) : null;
      if (a.match === "ua" && (!ua || ua.length < 4)) return fail("The user-agent text to match needs at least 4 characters.");
      if (a.match === "stack" && !stack) return fail("That suggestion is no longer available.");
      if (a.match !== "ua" && a.match !== "stack" && !sig) return fail("That suggestion is no longer available.");
      if (rules.labels.length >= LIMITS.labels) return fail("There are already as many labels as Labyrinth keeps. Remove one first.");
      const rule = a.match === "ua" ? { name, ua, at: now } : a.match === "stack" ? { name, stack, at: now } : { name, sig, at: now };
      const same = (l) => (rule.sig ? l.sig === rule.sig : rule.stack ? l.stack === rule.stack : l.ua === rule.ua);
      rules.labels = rules.labels.filter((l) => !same(l));
      rules.labels.unshift(rule);
      return { rules };
    }
    case "bait": {
      const bait = cleanBait(a.path);
      if (!bait) return fail("That path can't be bait. It must start with /, have no spaces, and not be something browsers or search engines ask for on their own.");
      if (rules.bait.length >= LIMITS.bait) return fail("There is already as much bait as Labyrinth keeps. Remove some first.");
      rules.bait = rules.bait.filter((b) => !(b.path === bait.path && b.prefix === bait.prefix));
      rules.bait.unshift({ ...bait, target: TARGETS.includes(a.target) ? a.target : "Other", at: now });
      return { rules };
    }
    case "dismiss": {
      const id = cleanId(a.id);
      if (!id) return fail("That suggestion is no longer available.");
      if (!rules.dismissed.includes(id)) rules.dismissed.unshift(id);
      rules.dismissed = rules.dismissed.slice(0, LIMITS.dismissed);
      return { rules };
    }
    case "unlabel": {
      const index = Number(a.index);
      if (!Number.isInteger(index) || !rules.labels[index] || rules.labels[index].name !== a.name) return fail("That label has already changed. Reload and try again.");
      rules.labels.splice(index, 1);
      return { rules };
    }
    case "unbait": {
      const index = Number(a.index);
      if (!Number.isInteger(index) || !rules.bait[index] || rules.bait[index].path !== a.path) return fail("That bait has already changed. Reload and try again.");
      rules.bait.splice(index, 1);
      return { rules };
    }
    case "pause": {
      if (a.what !== "pacing" && a.what !== "learning") return fail("Unknown switch.");
      rules.paused[a.what] = a.on === "1" || a.on === true;
      return { rules };
    }
    default:
      return fail("Unknown action.");
  }
}
