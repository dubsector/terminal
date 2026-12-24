// Sorts Labrynth probes by what they were after, what sent them, and how the
// IP behaved. Part of the Labrynth dashboard; dependency-free. Like the provider
// lookup it runs when the dashboard is read, so changing a rule here also
// relabels the probes already recorded. These are readings of what little a
// request gives away, so the labels claim no more than that.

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
export function clientFor(tool, userAgent) {
  if (tool) return Object.hasOwn(NAMED, tool) ? NAMED[tool] : String(tool);
  if (!userAgent) return "No user agent";
  const hit = CLIENTS.find(([re]) => re.test(userAgent));
  return hit ? hit[1] : "Unknown";
}

// From one IP's probe count and its first and last times (unix seconds), within
// whatever time range is being looked at.
export function behaviorFor({ n, first, last }) {
  if (Number(n) <= 1) return "One-off";
  return Number(last) - Number(first) <= 3600 ? "Burst" : "Repeat visitor";
}
