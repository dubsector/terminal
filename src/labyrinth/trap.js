// Labyrinth - a drop-in trap for the scanners that probe every site on the
// internet for files that only exist on a misconfigured one: /.env,
// /.git/config, /wp-login.php, dropped .sql dumps, backup.zip. On a site where
// none of those exist, the honest answer is a 404, which just tells the
// scanner to move on to the next host. Labyrinth answers slowly and with
// decoys instead, so the scanner wastes its time here and carries away nothing
// but junk.
//
// It is dependency-free and built only on standard web APIs (Request,
// Response, ReadableStream, TextEncoder, setTimeout), so the same file runs on
// Cloudflare Workers, Deno, Bun, or anywhere else with fetch. Bolt it onto a
// site in one line, after your real routes and before your own 404:
//
//     import { labyrinth } from "./labyrinth/trap.js";
//     // ... inside your fetch handler:
//     const trap = labyrinth(request, { onHit });
//     if (trap) return trap;
//     return env.ASSETS.fetch(request);   // your normal response
//
// labyrinth(request, options?) returns a Response when the request is a GET for
// a path only a scanner would ask for, and null for everything else - so real
// visitors and search crawlers pass straight through, untouched.
//
// It is a trap, not a weapon: every response is small and inert. Nothing it
// sends back can harm the machine on the other end. It is also cheap to run -
// the slow trickle is wall-clock time, not CPU, and the fake directory tree is
// linear (one child per level) and dead-ends, so one scanner walking the whole
// thing is a few dozen requests, not thousands.
//
// Options (all optional):
//   delayMs   how long to trickle each decoy over, in ms (default 7000)
//   pace      function that picks the delay for this one request instead. It
//             gets { kind: "door" | "file", steps, tool, path } - a door is a
//             fake folder listing, steps is how many doors of the maze the
//             request has already come through - and returns { delayMs } plus
//             anything else it wants handed back in the hit record as
//             hit.pace. If it throws or returns nothing usable, delayMs is used.
//   maxDepth  how deep the fake directory tree goes before it dead-ends (12)
//   patterns  array of extra RegExp (tested against the lowercased path) to
//             treat as bait, on top of the built-in list
//   isBait    function (pathname) => boolean, for bait that is not a pattern
//             (a list kept somewhere, say); also on top of the built-in list
//   disabled  true to turn Labyrinth off and let every request fall through
//   onHit     function called once per trapped request with a plain record:
//             { path, kind, tool, ip, userAgent, at, site, steps, delayMs,
//             pace } - wire it to your logs, analytics, or a metrics store.
//             Errors thrown here are swallowed.
//             Its second argument is a promise for how long the scanner stayed:
//             { heldMs, completed }, settled when the decoy has been sent in
//             full or the scanner hangs up. It never rejects. On a platform
//             that stops work once the response ends (Cloudflare Workers),
//             hand it to waitUntil. Noticing a hang-up early relies on
//             request.signal, which on Workers needs a compatibility date of
//             2026-11-17 or the enable_request_signal flag.

export const DEFAULTS = { delayMs: 7000, maxDepth: 12 };

// Paths that only a scanner would ever ask for. Matched against the lowercased
// pathname. Kept deliberately narrow: an honest typo for a real page should
// still get an ordinary 404, not the Labyrinth.
const BAIT = [
  /(^|\/)\.env(\.[a-z]+)?$/, //          .env, .env.local, .env.production
  /(^|\/)\.git(\/|$)/, //                .git/, .git/config, .git/HEAD
  /(^|\/)\.(aws|ssh|docker|svn|hg)(\/|$)/,
  /(^|\/)\.(htpasswd|htaccess|netrc|npmrc|pgpass)$/,
  /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/,
  /(^|\/)(credentials|secrets?|passwords?)(\.[a-z0-9]+)?$/,
  /(^|\/)(wp-login\.php|wp-admin|wp-content|wp-includes|xmlrpc\.php)(\/|$)/,
  /(^|\/)wp-config\.php(\.(bak|old|save|txt))?$/,
  /(^|\/)(config|configuration|settings|database|db)\.(php|ya?ml|json|ini|xml)$/,
  /(^|\/)(administrator|admin|phpmyadmin|pma|adminer|dbadmin|mysql)(\/|$)/,
  /(^|\/)(vendor|\.vscode|\.idea|\.well-known\/security)(\/|$)/,
  /(^|\/)(backup|backups|dump|db|database|site|www|web|public_html)\.(zip|tar|tar\.gz|tgz|rar|7z|sql|sql\.gz|gz|bak)$/,
  /\.(bak|old|orig|save|swp|sql|sql\.gz|dump)$/,
  /(^|\/)\.artex_id$/, //                dropped by the Artex pentest framework
];

// Known scanner fingerprints. A matching request is already caught by the bait
// list (its marker paths are in BAIT); the fingerprint only *labels* the hit,
// so onHit can tell you which tool it was and a dashboard can break activity
// down by tool. A fingerprint never traps a non-bait path on its own - a
// renamed scanner just shows up as a generic probe, which is the point, since
// user-agent strings are the first thing an operator changes.
const FINGERPRINTS = [
  {
    tool: "artex",
    ua: /artex|norma\/0\.4/i, //        artex-agent, artex-judge-*, ArtexFleet-Recon/1.0, ...
    paths: [/\/\.artex_id$/],
  },
  {
    // OpenHack stamps every pentest request with this header, by design, so a
    // target's owner can recognise the traffic. We take it at its word: a
    // request carrying the header is trapped on any path (marker: true), the
    // strongest and least-spoofable signal we have. Its recon probe also sends
    // a generic "...security-assessment" user agent, kept as a softer hint.
    tool: "openhack",
    header: "x-openhack-engagement",
    ua: /security-assessment/i,
    marker: true,
  },
];

// Which known tool, if any, does this request look like? By a self-identifying
// header, a user-agent, or a tool-specific marker path. Returns the name or null.
export function toolFor(request, pathname) {
  const ua = (request.headers.get("user-agent") || "").toLowerCase();
  const p = pathname.toLowerCase();
  for (const f of FINGERPRINTS) {
    if (
      (f.header && request.headers.get(f.header)) ||
      (f.ua && f.ua.test(ua)) ||
      (f.paths && f.paths.some((re) => re.test(p)))
    )
      return f.tool;
  }
  return null;
}

// A request carrying a tool's own self-identifying header is trapped whatever
// the path, not just on the bait list - the request has announced itself as a
// scanner. Returns the tool name or null.
export function markedTool(request) {
  for (const f of FINGERPRINTS) {
    if (f.marker && f.header && request.headers.get(f.header)) return f.tool;
  }
  return null;
}

export function isBait(pathname, extra = []) {
  const p = pathname.toLowerCase();
  return BAIT.concat(extra).some((re) => re.test(p));
}

// Known file names that carry no extension but that a scanner still expects to
// be a file, not a folder: git plumbing, cloud-credential files, SSH keys.
const KNOWN_FILES = /(^|\/)(config|credentials|head|id_rsa|id_dsa|id_ecdsa|id_ed25519|authorized_keys|known_hosts)$/;

// Does this path name a file (serve a decoy document) or a place to list
// (serve a directory index)? A known extension, or one of the extensionless
// names above, counts as a file; everything else is indexed as a directory.
function looksLikeFile(pathname) {
  const lower = pathname.toLowerCase();
  return /\.[a-z0-9]{1,6}$/i.test(pathname) || KNOWN_FILES.test(lower);
}

// A dotenv of plausible-looking but inert values. The AWS pair is Amazon's own
// documented example key, recognised everywhere as a non-working placeholder;
// the rest are all-zero or example.com throwaways. None of these authenticate
// anything or belong to any real account - they exist only to be harvested and
// to go nowhere.
function decoyEnv() {
  return [
    "APP_ENV=production",
    "APP_DEBUG=false",
    "APP_KEY=base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "APP_URL=https://example.com",
    "",
    "DB_CONNECTION=mysql",
    "DB_HOST=127.0.0.1",
    "DB_PORT=3306",
    "DB_DATABASE=app",
    "DB_USERNAME=app",
    "DB_PASSWORD=changeme",
    "",
    "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "AWS_DEFAULT_REGION=us-east-1",
    "AWS_BUCKET=example-bucket",
    "",
    "MAIL_HOST=smtp.example.com",
    "MAIL_PORT=587",
    "MAIL_USERNAME=null",
    "MAIL_PASSWORD=null",
    "",
    "REDIS_HOST=127.0.0.1",
    "REDIS_PASSWORD=null",
    "REDIS_PORT=6379",
    "",
    "STRIPE_KEY=pk_live_EXAMPLE_not_a_real_key",
    "STRIPE_SECRET=sk_live_EXAMPLE_not_a_real_key",
    "JWT_SECRET=00000000000000000000000000000000",
    "",
  ].join("\n");
}

// A git config pointing nowhere, for /.git/config probes.
function decoyGitConfig() {
  return [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tfilemode = true",
    "\tbare = false",
    "\tlogallrefupdates = true",
    '[remote "origin"]',
    "\turl = https://git.example.com/app.git",
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    '[branch "main"]',
    "\tremote = origin",
    "\tmerge = refs/heads/main",
    "",
  ].join("\n");
}

// The folders of the maze, in the order a walk through it meets them: the
// folder offered at a given depth is always the same one.
const MAZE_DIRS = ["app", "config", "backup", "storage", "private", "secrets", "db", "old", "data", "admin", "logs", "tmp"];

// How many doors of the maze this path has already come through: the run of
// folders at its end that are the ones the maze itself would have offered
// there. Read from the path alone, so nothing has to be remembered about a
// scanner between its requests. A leaf file counts as its folder.
export function mazeSteps(pathname) {
  const segments = pathname.split("/").filter(Boolean);
  let end = segments.length;
  if (end && looksLikeFile(pathname)) end--;
  let steps = 0;
  for (let i = end - 1; i >= 0 && segments[i] === MAZE_DIRS[i % MAZE_DIRS.length]; i--) steps++;
  return steps;
}

// An Apache-style directory index. It always offers exactly one folder to go
// deeper into (so a crawler walks a line, not an exploding tree) plus a few
// leaf files that are themselves bait. The deeper folder's name is derived from
// the current depth, so each level looks a little different.
function decoyIndex(pathname, depth, maxDepth) {
  const base = pathname.endsWith("/") ? pathname : pathname + "/";
  const rows = [`<a href="../">../</a>`];
  if (depth < maxDepth) {
    const next = MAZE_DIRS[depth % MAZE_DIRS.length];
    rows.push(`<a href="${base}${next}/">${next}/</a>`);
  }
  for (const f of [".env", "config.php", "backup.sql", "credentials.json", "id_rsa"]) {
    rows.push(`<a href="${base}${f}">${f}</a>`);
  }
  return (
    `<!DOCTYPE html>\n<html><head><title>Index of ${pathname}</title></head><body>\n` +
    `<h1>Index of ${pathname}</h1><hr><pre>\n` +
    rows.join("\n") +
    `\n</pre><hr></body></html>\n`
  );
}

// Break a string into n roughly equal pieces so it can be trickled out.
function chunk(text, n) {
  const size = Math.max(1, Math.ceil(text.length / n));
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Emit the pieces spread evenly across totalMs. Each sleep is wall-clock only,
// so a held-open connection costs no CPU budget. If the client gives up and
// disconnects, the next enqueue throws and the stream just ends.
function trickle(parts, totalMs, stay) {
  const enc = new TextEncoder();
  const gap = Math.floor(totalMs / (parts.length + 1));
  const pause = async () => {
    await sleep(gap);
    stay.waited += gap;
  };
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i === 0) await pause();
      if (i >= parts.length) {
        stay.end(true);
        controller.close();
        return;
      }
      try {
        controller.enqueue(enc.encode(parts[i++]));
        await pause();
      } catch {
        stay.end(false);
        controller.close();
      }
    },
    cancel() {
      stay.end(false);
    },
  });
}

// Times one scanner's stay, from the request arriving to the decoy finishing or
// the scanner hanging up, whichever comes first.
function timeStay(signal, totalMs) {
  const start = Date.now();
  const stay = { waited: 0 };
  stay.done = new Promise((resolve) => {
    // If a hang-up is never reported, settle anyway on the pauses that are known
    // to have run, so the hit is still counted and its time is not overstated.
    const backstop = setTimeout(() => resolve({ heldMs: stay.waited, completed: false }), totalMs + 5000);
    stay.end = (completed) => {
      clearTimeout(backstop);
      // Some runtimes freeze the clock between I/O events; the pauses that have
      // run are a floor under whatever it reads.
      resolve({ heldMs: Math.max(Date.now() - start, stay.waited), completed });
    };
  });
  if (signal) {
    if (signal.aborted) stay.end(false);
    else signal.addEventListener("abort", () => stay.end(false), { once: true });
  }
  return stay;
}

// How many pieces to send a decoy in. A scanner whose timeout restarts whenever
// bytes arrive stays for as long as they keep coming, so a long delay needs
// more pieces, not longer gaps: aim for one every two seconds or so.
const pieces = (delayMs) => Math.max(16, Math.min(64, Math.ceil(delayMs / 2000)));

export function labyrinth(request, options = {}) {
  const { maxDepth = DEFAULTS.maxDepth, patterns = [], disabled = false, onHit, pace } = options;
  const flatDelay = Number(options.delayMs) > 0 ? Number(options.delayMs) : DEFAULTS.delayMs;
  if (disabled || request.method !== "GET") return null;

  const url = new URL(request.url);
  const pathname = url.pathname;
  const more = typeof options.isBait === "function" && options.isBait(pathname);
  if (!isBait(pathname, patterns) && !more && !markedTool(request)) return null;

  const lower = pathname.toLowerCase();
  let body;
  let kind;
  let contentType;

  if (looksLikeFile(pathname)) {
    if (/\/head$/.test(lower) && /\.git\//.test(lower)) {
      kind = "git";
      body = "ref: refs/heads/main\n";
      contentType = "text/plain; charset=utf-8";
    } else if (/\.git\//.test(lower)) {
      kind = "git";
      body = decoyGitConfig();
      contentType = "text/plain; charset=utf-8";
    } else if (/\.json$/.test(lower)) {
      kind = "json";
      body = JSON.stringify({ username: "app", password: "changeme", token: "0".repeat(40) }, null, 2) + "\n";
      contentType = "application/json; charset=utf-8";
    } else {
      // .env, wp-config.php, credentials, keys, backups, dumps - all get the
      // same inert dotenv. A scanner grepping for KEY=VALUE finds plenty.
      kind = "env";
      body = decoyEnv();
      contentType = "text/plain; charset=utf-8";
    }
  } else {
    kind = "index";
    const depth = pathname.split("/").filter(Boolean).length;
    body = decoyIndex(pathname, depth, maxDepth);
    contentType = "text/html; charset=utf-8";
  }

  const tool = toolFor(request, pathname);
  const steps = mazeSteps(pathname);
  let delayMs = flatDelay;
  let paced = null;
  if (typeof pace === "function") {
    try {
      const chosen = pace({ kind: kind === "index" ? "door" : "file", steps, tool, path: pathname });
      if (chosen && Number(chosen.delayMs) > 0) {
        delayMs = Number(chosen.delayMs);
        paced = chosen;
      }
    } catch {
      // A broken pacer must not stop the trap; the flat delay stands.
    }
  }

  const stay = timeStay(request.signal, delayMs);
  if (typeof onHit === "function") {
    try {
      onHit(
        {
          path: pathname,
          kind,
          tool,
          ip: request.headers.get("cf-connecting-ip") || null,
          userAgent: request.headers.get("user-agent") || null,
          at: new Date().toISOString(),
          site: url.hostname,
          steps,
          delayMs,
          pace: paced,
        },
        stay.done
      );
    } catch {
      // A broken hook must never take the response down with it.
    }
  }

  return new Response(trickle(chunk(body, pieces(delayMs)), delayMs, stay), {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
    },
  });
}
