// Who runs the network a request came from. Turns an AS number and its
// registered organization name into a provider people recognise (AWS, Google
// Cloud, Hetzner, ...). Part of the Labyrinth dashboard; dependency-free.
//
// The AS number says who announces the address, not who is using it: a hit from
// AWS is someone's rented server, not Amazon itself. Two entries are broader
// than one product, because the network is shared: Microsoft's also carries its
// own services besides Azure, and AS15169 is Google itself (crawlers and such)
// rather than Google Cloud, which has its own number.
//
// Lookups happen when the dashboard is read, not when a hit is stored, so
// adding a line here also relabels the hits already recorded.

// name -> AS numbers, each checked against the public routing registry.
const PROVIDERS = {
  AWS: [16509, 14618, 8987],
  "Google Cloud": [396982],
  Google: [15169, 19527],
  "Microsoft / Azure": [8075, 8068],
  "Oracle Cloud": [31898],
  DigitalOcean: [14061],
  OVH: [16276],
  Hetzner: [24940, 213230, 212317],
  "Akamai / Linode": [63949, 20940],
  Vultr: [20473],
  Cloudflare: [13335],
  "Tencent Cloud": [132203, 45090],
  "Alibaba Cloud": [45102, 37963],
  "Huawei Cloud": [136907, 55990],
  "IBM Cloud": [36351],
  Fastly: [54113],
  Contabo: [51167, 40021, 141995],
  Scaleway: [12876],
  IONOS: [8560],
  Leaseweb: [60781, 28753, 30633],
  M247: [9009],
  "Datacamp / CDN77": [60068, 212238],
  "ColoCrossing / HostPapa": [36352, 54290],
  Hostinger: [47583],
  GoDaddy: [26496],
  Namecheap: [22612],
  Zenlayer: [21859],
  UCloud: [135377],
  Techoff: [48090],
  FranTech: [53667],
  "Hurricane Electric": [6939],
  Psychz: [40676],
  Aeza: [210644],
  Selectel: [49505],
  "IP Volume": [202425],
  Censys: [398324, 398705],
  Driftnet: [211298],
};

const BY_ASN = new Map();
for (const [name, asns] of Object.entries(PROVIDERS)) for (const asn of asns) BY_ASN.set(asn, name);

// The big providers hold more AS numbers than are worth listing, so a number
// not found above is matched on the organization name.
const BY_ORG = [
  [/\bamazon\b/i, "AWS"],
  [/\bgoogle[ -]cloud\b/i, "Google Cloud"],
  [/\bgoogle\b/i, "Google"],
  [/\bmicrosoft\b/i, "Microsoft / Azure"],
  [/\boracle\b/i, "Oracle Cloud"],
  [/\bdigitalocean\b/i, "DigitalOcean"],
  [/\bovh\b/i, "OVH"],
  [/\bhetzner\b/i, "Hetzner"],
  [/\b(akamai|linode)\b/i, "Akamai / Linode"],
  [/\b(vultr|constant company)\b/i, "Vultr"],
  [/\bcloudflare\b/i, "Cloudflare"],
  [/\btencent\b/i, "Tencent Cloud"],
  [/\b(alibaba|aliyun)\b/i, "Alibaba Cloud"],
  [/\bhuawei cloud/i, "Huawei Cloud"],
  [/\bcontabo\b/i, "Contabo"],
  [/\bscaleway\b/i, "Scaleway"],
  [/\bleaseweb\b/i, "Leaseweb"],
  [/\bcensys\b/i, "Censys"],
];

// Returns { name, hosted }. `hosted` is true for a recognised provider and
// false when all we have is the network's own name (often a home or mobile ISP,
// or a host not listed here). Returns null when no network was recorded.
export function providerFor(asn, org) {
  const known = BY_ASN.get(Number(asn));
  if (known) return { name: known, hosted: true };
  const text = org == null ? "" : String(org);
  for (const [re, name] of BY_ORG) if (re.test(text)) return { name, hosted: true };
  if (text) return { name: text, hosted: false };
  return Number(asn) ? { name: `AS${Number(asn)}`, hosted: false } : null;
}
