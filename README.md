# terminal

[![Build check](https://github.com/dubsector/terminal/actions/workflows/ci.yml/badge.svg)](https://github.com/dubsector/terminal/actions/workflows/ci.yml)
[![CodeQL](https://github.com/dubsector/terminal/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/dubsector/terminal/actions/workflows/github-code-scanning/codeql)
[![Dependabot](https://img.shields.io/badge/Dependabot-enabled-025E8C?logo=dependabot)](https://github.com/dubsector/terminal/network/updates)

The site at [dubsector.dev](https://dubsector.dev): a DS-220, a made-up video terminal in the
VT220 family, sitting on a desk in a room at dusk, that you can type into.

![The DS-220 terminal and keyboard turning slowly, green text on its screen](src/share/terminal.gif)

## What's on the page

**The room.** The terminal, its keyboard, the desk, a desk lamp and the room around them are
modelled and lit in Blender ([tools/blender](tools/blender)) and drawn in WebGL with three.js
([src/scene.js](src/scene.js), [src/gl](src/gl)). The lighting is baked into light maps in three
layers (the room, the desk lamp, the glow of the screen), so the page can switch the lamp and
the ceiling light on and off and brighten the room with what's on the screen without lighting
anything at run time. A visit starts with the room dark, lit only by the lamp and the screen,
until the fluorescent tube overhead flickers on the way a cold one does: it strikes, drops out,
strikes again and warms up (`CEILING_STEPS` in `src/scene.js`). Visitors who ask for reduced
motion get a plain fade instead.

**The screen.** The tube is modelled too: a curved faceplate with its own reflection of the
room, long-persistence P39 phosphor that leaves ghosts behind scrolling text, and an 80 x 25
text raster drawn from a hand-made 9 x 14 dot character ROM
([src/gl/font9x14.js](src/gl/font9x14.js)). The power button on the front works, and so does the
rocker switch on the lamp cord.

**The keyboard.** Every key goes down when the matching key on your keyboard does, a key
clicked or tapped on the model types into the terminal, and anything the terminal types by
itself presses the keys too. The view drifts with the pointer; in a tall window (a phone) it
sits closer to the screen, and a tap near the bottom looks down at the keys.

**The shell.** The page boots, logs in as root (the login is typed for you; the MOTD shows your
real IP, from the Worker) and runs a short intro that walks into the projects folder. After that
it's a bash prompt. [just-bash](https://github.com/vercel-labs/just-bash) interprets what is
typed against an in-memory disk ([src/shell](src/shell)), so pipes, quoting, variables, globs,
`if` and `for` all work, and the machine's `free`, `df`, `ps` and `uptime` agree with the
figures in the login banner. The command line in front of it is our own
([src/readline.js](src/readline.js)) and edits the way readline does: history and `!!`, Ctrl+R
search, Tab completion, word movement, kill and yank. `ls` prints folders and URLs as links you
can click. The site's links live in [src/shell/links.json](src/shell/links.json): each one is a
file at the path its URL spells, so adding a URL there is all it takes to list it. `exit` drops
you at a real login prompt with no way back in short of reloading.

**The Linux machine.** `reboot` doesn't restart that machine. It boots a real one: Alpine Linux
on a 32-bit PC emulated in the page by [v86](https://github.com/copy/v86), with the terminal on
its serial console ([src/linux.js](src/linux.js)). It has bash, nano, less, htop and tree, the
site's links laid onto its disk under `/var/www/dubsector.dev` as it starts, and no network.
`poweroff` (there or on the first machine) brings you back to the first machine's login. The
emulator and image are only downloaded when someone asks for them.

**The flat site.** Underneath the scene, xterm.js runs the real terminal: it takes the
keystrokes and owns the shell, and the scene redraws its buffer on the tube. When WebGL can't
run, the model takes too long to load, or the visitor asks for reduced motion or to save data,
that terminal is what they see, in a CSS CRT with its own power button. `?gl=0` always gives the
flat site and `?gl=1` always tries the scene.

**Link previews and search.** `index.html` carries Open Graph and Twitter cards, a JSON-LD
`WebSite` description, a canonical URL, `robots.txt` and `sitemap.xml`, and an offscreen header
that says in words what the terminal draws, with the site's links in it, for search engines and
screen readers. The preview image is the spinning GIF above (`og:image`; Discord animates it,
most apps show its first frame), with a sharper still for X (`twitter:image`).

## Layout

| Path | What it is |
|---|---|
| `src/terminal.js` | Page entry: xterm.js, boot, login, intro, power, `cmatrix`, the hand-off to Linux. |
| `src/readline.js` | The command line editor. |
| `src/shell.js`, `src/shell/` | The shell (just-bash), the machine's disk and its commands. Its own script, loaded alongside the page. |
| `src/scene.js`, `src/gl/` | The WebGL scene: tube, model loading, keys, legends, camera, desk props. |
| `src/linux.js` | The v86 machine behind `reboot`, loaded only when it is needed. |
| `src/worker.js` | Cloudflare Worker: `/api/whoami`, the Matomo proxy, the Labyrinth, then the static assets. |
| `src/labyrinth/` | Labyrinth: the trap for scanners that probe for files (`/.env`, `/.git/config`, …) that were never here, its private dashboard, and the daily job that learns from what it catches. |
| `src/analytics.js` | Matomo tracking. |
| `src/assets/` | The baked model and light maps (written by `tools/blender/build_scene.py`). |
| `src/share/` | Link-preview images (written by `tools/share/make.mjs`). |
| `build.mjs` | esbuild, plus copying assets under content-hashed names and unpacking the Linux image. |
| `tools/blender/` | Blender scripts that model, bake and export the scene and render the share preview. |
| `tools/alpine/` | Builds the Alpine image for the Linux machine. |
| `tools/share/` | Turns the share-preview frames into the GIF and still. |
| `tools/shell-check/` | Compares the shell with real bash. |

## Development

```sh
npm install
npm run dev    # esbuild --watch, writes to dist/
npm run build  # production build to dist/
```

`npx wrangler dev` serves `dist/` with the Worker in front of it, which `/api/whoami` and the
analytics endpoints need; run it alongside `npm run dev`.

The build downloads the Linux image from the GitHub release pinned in
[tools/alpine/image.json](tools/alpine/image.json), checks its hash, caches it under
`node_modules/.cache/alpine` and unpacks it into `dist/linux/`. `ALPINE_IMAGE=<path to an
image.tar>` uses a local build instead.

`npm run check:shell` runs the scripts in `tools/shell-check/cases.mjs` in real bash and in the
site's shell and reports any that print something different. It needs bash: the system's on
Linux and macOS, WSL's on Windows. CI runs it, with the build, on every pull request that
touches code.

### The 3D scene

The model and light maps in `src/assets/` are generated, not hand-made. They are rebuilt with
Blender 5.2 running headless:

```sh
blender -b --factory-startup --python tools/blender/build_scene.py -- --bake-dir <scratch dir>
```

A full bake is about 20 minutes on an RTX 3070. [tools/blender/README.md](tools/blender/README.md)
has the flags, the quick low-quality run, and the contract between the model and the page:
object names, custom properties and how the light maps are decoded.

### The Linux image

```sh
sudo tools/alpine/rootfs.sh <work dir> rootfs.tar
node tools/alpine/pack.mjs image rootfs.tar image.tar
```

`rootfs.sh` needs root on x86-64 Linux (WSL works) and `pack.mjs` needs
[uv](https://docs.astral.sh/uv/), for v86's own Python tools. Publish `image.tar` as a release
and pin its URL and SHA-256 in `tools/alpine/image.json`. The site's links are not in the image,
so changing them never needs a new one.

### The share preview

```sh
blender -b --factory-startup --python tools/blender/render_share.py -- --out <scratch dir>
node tools/share/make.mjs <scratch dir>
```

`render_share.py` renders one full turn of the terminal and keyboard (60 frames and a large
still, about ten minutes); `make.mjs` needs ffmpeg and writes `src/share/terminal.gif` and
`src/share/terminal.jpg`.

## Deploy

Deploys to Cloudflare Workers (static assets plus `src/worker.js`) through Cloudflare's git
integration, watching `main`. Build command: `npm run build`. Deploy command:
`npx wrangler deploy`. Other branches get preview versions.

## Labyrinth

Scanners spend all day asking every site for files that only exist on a
misconfigured one: `/.env`, `/.git/config`, `/wp-login.php`, dropped `.sql`
dumps and `backup.zip`. On this site none of those exist, so the request
misses every real asset and falls through to the Worker. Rather than return a
clean 404 (which just tells the scanner to move on to the next host),
[`src/labyrinth/trap.js`](src/labyrinth/trap.js) answers slowly and with decoys:

- A file probe gets an inert `.env` (or a git config, or a JSON blob) full of
  example values — Amazon's own documented `AKIA…EXAMPLE` key, all-zero
  tokens, `example.com` hosts. Nothing authenticates anything.
- A folder probe gets an "Index of …" page that always has one more folder
  inside it, so a crawler walks a line of fake directories until it gives up.
- Every response is trickled out over a few seconds, so the scanner's
  connection is tied up the whole time.

This only ever touches paths a real visitor or a search crawler never
requests — everything they load is a real asset, served before the Worker even
runs. It costs us almost nothing: the slow trickle is wall-clock time, not CPU
time, the fake tree is linear (not branching) and dead-ends after a dozen
levels, so one scanner walking the whole thing is a few dozen requests against
the free plan's 100,000/day. `LABYRINTH_DELAY_MS` sets the steady trickle length
(default 7000); setting `LABYRINTH_OFF` turns it off and restores plain 404s.

Known scanners are fingerprinted so each hit can be labelled by tool. The
[Artex](https://www.vulncheck.com/blog/hunting-for-artex) AI pentest framework
is recognised by its user agent and its `/.artex_id` marker.
[OpenHack](https://github.com/openhackai/OpenHack) stamps every request with an
`X-OpenHack-Engagement` header (by design, so a target can spot the traffic) —
any request carrying it is trapped on whatever path it asks for, not just the
bait list. Every trapped request is handed to an `onHit` callback (`{ path,
kind, tool, ip, userAgent, at }`, plus a promise for how long the scanner
stayed); it is the hook the metrics dashboard hangs off.

`trap.js` is self-contained and dependency-free, built only on standard
web APIs, so it can be lifted out and bolted onto another site in one line:

```js
import { labyrinth } from "./labyrinth/trap.js";
// after your real routes, before your own 404:
const trap = labyrinth(request, { onHit });
if (trap) return trap;       // a scanner — hand it a decoy
return env.ASSETS.fetch(request);   // everyone else, untouched
```

### Dashboard

Every trapped probe is recorded in a
[Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/)
dataset when the scanner leaves, with how long it stayed, whether it waited for
the whole decoy, and the network, country and city Cloudflare reports for it.
A private page at **`/lab`** shows the last 24 hours, 7, 30 or 90 days. The
headline is how much scanner time the traps have wasted. Below it: probes over
time, providers, countries, what the scanners were after, which tools they look
like, how the IPs behave, and sortable, filterable lists of the latest probes
and the busiest IPs. A probe is one trapped request; the count of different IPs
is shown beside it.

Time wasted is measured, not assumed: a scanner that hangs up after two seconds
counts for about two seconds. The Worker hears about a hang-up through
`request.signal` (the `enable_request_signal` flag in `wrangler.toml`), which
can lag the real disconnect by a second or so.

Login is an OpenID Connect flow against a [Pocket ID](https://pocket-id.org)
instance, handled in the Worker itself. The page is **fail-closed**: with login
unconfigured it serves nothing. Everything it shows comes from scanners, so it
is all HTML-escaped, and a Content-Security-Policy backs that up.

### Learning

Labyrinth changes with what it catches. A second page, **`/lab/learn`**, shows
what it has worked out and what it would like you to decide.

- **Pacing adjusts by itself.** Each bot (IP) is given one way of pacing doors
  (the fake folders) and one for files: steady, just under the point where that
  kind of bot starts hanging up, quick first doors that slow down deeper in, or
  as long as allowed. The time each bot stays is measured, and once a day the
  share of bots each way gets moves toward whatever wasted the most bot time
  for that kind of bot. The kind of bot is read from its first request, so
  pacing starts at once. Every delay stays between `LABYRINTH_MIN_DELAY_MS`
  (default 1000) and `LABYRINTH_MAX_DELAY_MS` (default 60000), every way keeps
  a small share so the mix can change its mind, and a switch on the page turns
  it off. `npm run check:labyrinth` runs it against simulated bots: on a usual
  mix it wastes about 1.7 times the bot time of a fixed delay.
- **Names are suggested, you approve.** Clients that no fingerprint names are
  grouped by a signature of how they present themselves (user agent, the
  headers they send, HTTP and TLS details). A group seen from enough addresses
  becomes a suggestion with its evidence. Approving it names those probes,
  past and future, and gives that kind of bot its own pacing.
- **Bait is suggested, you approve.** Requests that found nothing are recorded
  too. A path that several addresses keep asking for, and that no search
  crawler fetches, is offered as new bait. Paths browsers and crawlers ask for
  on their own (`/favicon.ico`, `/robots.txt`, `/.well-known/…`) can never
  become bait.
- **Optional research by Claude.** With an Anthropic API key in the
  `LABYRINTH_CLAUDE_KEY` secret, the daily job asks Claude what the unnamed
  clients look like: at most one run a day, none when nothing is new, and none
  once the month's estimated spend reaches `LABYRINTH_CLAUDE_BUDGET_USD`
  (default 20). It can search the web and nothing else. Its answer (a tool, a
  repository, the evidence) is a note on the suggestion, never applied by
  itself, and a repository link is shown only if it is on a known code host
  and one of the searches really returned it. No IP addresses are sent. Use a
  key from a workspace of its own with a spend limit set in the Anthropic
  Console. `LABYRINTH_CLAUDE_MODEL` picks the model (default
  `claude-opus-5-6`).

Nothing a scanner sends can teach it anything directly: names and bait wait for
your approval, and pacing only moves inside its fixed limits.

The daily job is cut into four small steps and an hourly trigger runs one at a
time, because the free plan allows 10 ms of CPU a run. What is learned lives in
a KV namespace (`LABYRINTH_KV`) as four small documents. Without it the trap
behaves as it always did, with the steady delay.

### More than one site

Every probe is tagged with the site it hit. To add a site, give its Worker the
same three bindings (`LABYRINTH_AE`, `LABYRINTH_MISS_AE`, `LABYRINTH_KV`), wire in
`src/labyrinth/index.js` the way `src/worker.js` does, and set
`LABYRINTH_ROLE = "trap"` there so that only one site serves the dashboard and
runs the daily job. The sites then share one dashboard, with a site filter,
and learn together.

### Setting it up

1. The Analytics Engine binding is already in `wrangler.toml`; the dataset is
   created on first write, so a normal deploy starts collecting straight away.
2. Create an API token with **Account › Account Analytics › Read**, then
   `npx wrangler secret put LABYRINTH_AE_TOKEN`. Add `CF_ACCOUNT_ID` as a var.
3. In Pocket ID, register an OIDC client with the callback URL
   `https://dubsector.dev/lab/callback` and PKCE enabled. Set `OIDC_ISSUER`
   (e.g. `https://auth.dubsector.dev`) and `OIDC_CLIENT_ID` as vars, and
   `npx wrangler secret put OIDC_CLIENT_SECRET`.
4. `npx wrangler secret put LABYRINTH_COOKIE_SECRET` (any long random string).
   Optionally set `LABYRINTH_ALLOWED_EMAILS` (comma-separated) to limit who may
   sign in; leave it unset to allow any Pocket ID account.

To keep your own tests out of the numbers, list your addresses (separated by
commas) in the `LABYRINTH_IGNORE_IPS` secret: `npx wrangler secret put
LABYRINTH_IGNORE_IPS`. Probes from them are still trapped but not recorded, and
what was already recorded from them is left out of the dashboard and the
learning. A secret keeps the addresses out of the code and the configuration.

Probes stored before the network was recorded kept only their address. The
hourly run looks a few of those addresses up at [RIPEstat](https://stat.ripe.net),
a public registry service, and remembers who runs their network so the
dashboard can name a provider for them. Only the bare address of a scanner is
sent. Set `LABYRINTH_LOOKUP_OFF` to stop it.

The project was first spelled "Labrynth". Settings saved as `LABRYNTH_…` are
still read, so nothing has to be set again, and the two datasets and the
stored documents keep that spelling because renaming them would lose what was
recorded.

`LABYRINTH_OFF` still disables the trap; the dashboard route stays up (locked)
regardless.

## Analytics

Cookieless, self-hosted [Matomo](https://matomo.org/). Pageviews, plus `terminal` events for
each command a visitor types by hand (`command`), each folder link they click (`click`) and each
outbound link (`outlink`). What the intro types is not counted. It only runs on `dubsector.dev`,
so branch previews and local dev stay out of the stats.

The tracker is proxied through the Worker (`/mtm/mtm.js` and `/mtm/mtm.php`) so the browser only
ever talks to `dubsector.dev`. Two Worker secrets drive it:

```sh
npx wrangler secret put MATOMO_ORIGIN   # https://analytics.example.com
npx wrangler secret put MATOMO_SITE_ID  # site id for dubsector.dev
```

With either unset, `/api/analytics` returns 204 and the client never loads the tracker. The
visitor IP is forwarded as `X-Visitor-IP`, so Matomo needs
`proxy_client_headers[] = "HTTP_X_VISITOR_IP"` under `[General]` in `config.ini.php`, otherwise
every visit is logged as whatever proxy sits in front of it. It can't ride in `X-Forwarded-For`:
the subrequest crosses Cloudflare's edge on its way to Matomo, and the edge rewrites that header
to the connecting IP of its own leg.
