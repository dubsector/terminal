// Sorts Labyrinth probes by what they were after, what sent them, and how the
// IP behaved. Dependency-free. It runs when the dashboard is read, so changing
// a rule here also relabels the probes already recorded, and when a probe
// arrives, where the kind of bot decides how it is paced. These are readings of
// what little a request gives away, so the labels claim no more than that.
import { labelFor } from "./rules.js";

// First match wins, so the more telling patterns come first.
const TARGETS = [
  [/(^|\/)\.(git|svn|hg|vscode|idea)(\/|$)/, "Source code"],
  [/(^|\/)(wp-|xmlrpc\.php)/, "WordPress"],
  [
    /(^|\/)(\.env(\.[a-z]+)?$|\.(aws|ssh|docker)(\/|$)|\.(htpasswd|htaccess|netrc|npmrc|pgpass)$|id_(rsa|dsa|ecdsa|ed25519)|(credentials|secrets?|passwords?)(\.[a-z0-9]+)?$)/,
    "Passwords and keys",
  ],
  [/\.(zip|tar|tgz|gz|rar|7z|sql|bak|old|orig|save|swp|dump)$/, "Backups and database dumps"],
  [/(^|\/)(config|configuration|settings|database|db)\.(php|ya?ml|json|ini|xml)$/, "Config files"],
  [/(^|\/)(administrator|admin|phpmyadmin|pma|adminer|dbadmin|mysql)(\/|$)/, "Admin logins"],
];
export function targetFor(path) {
  const p = String(path || "").toLowerCase();
  const hit = TARGETS.find(([re]) => re.test(p));
  return hit ? hit[1] : "Other";
}

const NAMED = { artex: "Artex", openhack: "OpenHack" };
const CLIENTS = [
  [/zgrab/i, "ZGrab"],
  [/nuclei/i, "Nuclei"],
  [/masscan/i, "masscan"],
  [/nmap/i, "Nmap"],
  [/sqlmap/i, "sqlmap"],
  [/nikto/i, "Nikto"],
  [/(gobuster|dirbuster|feroxbuster|ffuf|wfuzz)/i, "Path brute-forcer"],
  [/censys/i, "Censys"],
  [/(curl|wget|python|aiohttp|httpx|go-http-client|okhttp|java|libwww|perl|ruby|axios|node|undici|php|guzzle|scrapy|rust|reqwest)/i, "Generic script"],
  [/(bot|crawl|spider|scan)/i, "Other self-named bot"],
  [/^mozilla\//i, "Claims to be a browser"],
];
// The kind of bot: a tool the trap fingerprinted, else a name the owner has
// approved for this client (rules and its signatures are optional), else the
// family its user agent puts it in.
export function clientFor(tool, userAgent, rules, sig, stack) {
  if (tool) return Object.hasOwn(NAMED, tool) ? NAMED[tool] : String(tool);
  const learned = rules ? labelFor(rules, sig, stack, userAgent) : null;
  if (learned) return learned;
  if (!userAgent) return "No user agent";
  const hit = CLIENTS.find(([re]) => re.test(userAgent));
  return hit ? hit[1] : "Unknown";
}

// Search engines and other crawlers that say who they are. A path one of them
// asks for is never suggested as bait: if it is being crawled, something links
// to it.
const CRAWLERS =
  /(googlebot|google-inspectiontool|googleother|google-extended|storebot-google|apis-google|adsbot-google|mediapartners-google|feedfetcher-google|bingbot|bingpreview|msnbot|adidxbot|duckduckbot|duckassistbot|yandex(bot|images|mobilebot|accessibilitybot)|baiduspider|applebot|slurp|sogou|seznambot|petalbot|qwant|naverbot|yeti\/|gptbot|chatgpt-user|oai-searchbot|claudebot|claude-user|claude-searchbot|anthropic-ai|perplexitybot|perplexity-user|ccbot|bytespider|amazonbot|meta-externalagent|facebookexternalhit|facebookbot|twitterbot|linkedinbot|slackbot|slack-imgproxy|discordbot|telegrambot|whatsapp|pinterestbot|redditbot|ahrefsbot|semrushbot|mj12bot|dotbot|rogerbot|blexbot|dataforseobot|archive\.org_bot|ia_archiver|uptimerobot|pingdom|statuscake|site24x7|betteruptime|better uptime|hetrixtools|freshping|cloudflare-healthchecks|w3c_validator|lighthouse|pagespeed|gtmetrix)/i;
export const isCrawler = (userAgent) => CRAWLERS.test(String(userAgent || ""));

// A short fingerprint of how a client presents itself. FNV-1a, run twice with
// different starting values to give 16 hex digits. It is made here from text a
// scanner sent, and what comes out is hex only, so it is safe wherever it goes.
function hex16(text) {
  let a = 0x811c9dc5;
  let b = 0x01234567;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

// Two fingerprints of one request: `stack` is the software underneath (which
// headers it sends, its HTTP version, how it greets a TLS server), and `sig` is
// that plus the user agent. A tool that changes its user agent on every request
// keeps its stack; two tools built on the same library share a stack but not a
// sig.
export function signatures({ userAgent, headerNames, protocol, tls }) {
  const stack = hex16([headerNames || "", protocol || "", tls || ""].join("\n"));
  return { stack, sig: hex16(`${stack}\n${userAgent || ""}`) };
}

// From one IP's probe count and its first and last times (unix seconds), within
// whatever time range is being looked at.
export function behaviorFor({ n, first, last }) {
  if (Number(n) <= 1) return "One-off";
  return Number(last) - Number(first) <= 3600 ? "Burst" : "Repeat visitor";
}
