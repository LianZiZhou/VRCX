# VRCX Hub

A headless VRCX backend. It runs on a always-on machine (a Raspberry Pi, a NAS,
a spare box), holds the database and the VRChat session, and keeps collecting
friend activity 24/7 whether or not any desktop client is open. Desktop VRCX
clients on the same LAN attach to it and become mirrors: same UI, same features,
but reading and writing the Hub's data instead of their own.

This is a fork feature. It lives almost entirely in `src/hub/`, and touches the
upstream tree in a handful of small guarded places so that rebasing onto
upstream stays cheap.

---

## How it fits together

```
Raspberry Pi (Hub, Node)                  Desktop PC (mirror)
┌──────────────────────────┐              ┌──────────────────────────┐
│ happy-dom shim           │              │ CefSharp / Electron      │
│ the same src/ data core, │              │ the same src/ data core, │
│ with no UI mounted       │              │ with the full UI         │
│                          │              │ derived writes suppressed│
│ .NET via node-api-dotnet │              │ local AppApi, LogWatcher,│
│  ├ SQLite   → VRCX.sqlite3              │  Discord, VRCXStorage    │
│  ├ WebApi   → VRChat API │◄── ws + ────►│ SQLite / WebApi → remote │
│  └ VRCXStorage (local)   │   AES-GCM    │                          │
│ VRChat pipeline (the one) │──relay────► │ handlePipeline()         │
│ status page :9002        │◄──uplink─────│ game log, Photon, state  │
└──────────────────────────┘              └──────────────────────────┘
```

Both sides run **the same `src/` code**. That is the central design decision:
the Hub needs the full data core (it must process pipeline events and write
rows on its own), and a client must be able to run standalone when the Hub is
away. Maintaining two implementations of that logic would guarantee they drift,
so instead the Hub boots the real store graph headlessly.

### Three run modes

| Mode         | Where                                  | Native bindings                      | Pipeline socket  | Derived writes |
| ------------ | -------------------------------------- | ------------------------------------ | ---------------- | -------------- |
| `standalone` | today's VRCX, and the offline fallback | all local                            | its own          | its own        |
| `hub`        | the always-on box                      | all local                            | **the only one** | its own        |
| `mirror`     | a client attached to a Hub             | `SQLite`/`WebApi` remote, rest local | none — relayed   | suppressed     |

`VRCXStorage` deliberately stays local in mirror mode. It backs `VRCX.json`,
which holds per-machine things — window geometry, GPU flags, database path,
proxy — and the Hub connection settings themselves, which have to be readable
before any remote binding exists. Application settings (theme, sort orders,
filters, saved credentials) live in the SQLite `configs` table and therefore
follow the database to the Hub, which is the intended behaviour.

---

## Running the Hub

### From a release zip

`npm run package-hub` builds archives that unpack and run with nothing else
installed, six platforms with two variants each:

|           |                                                                       |
| --------- | --------------------------------------------------------------------- |
| Platforms | `linux-x64` `linux-arm64` `win-x64` `win-arm64` `osx-x64` `osx-arm64` |
| `full`    | bundles Node too, so nothing at all is required (~82-98 MB)           |
| `slim`    | expects Node 24.15+ on `PATH` (~50-55 MB)                             |

```bash
npm run package-hub                               # all twelve, into build/dist/
npm run package-hub -- --platforms=linux-arm64    # or just one
npm run package-hub -- --variants=slim
```

Unpack it and run `./start-hub.sh`, or `start-hub.cmd` on Windows. The launcher
changes into its own directory first, because the Hub resolves `dotnet/` and
`dotnet-runtime/` relative to the working directory.

Both variants carry a private .NET runtime, which the Hub prefers over any
system install. What .NET does not bring along is TLS: on Linux it uses the
system OpenSSL, and on OpenSSL 3.5 (Debian 13, Raspberry Pi OS Trixie) .NET
10's TLS session resumption is broken -- every HTTPS response fails with
`Decrypt failed with OpenSSL error - SSL_ERROR_SSL` while curl on the same box
works. The Hub therefore sets `DOTNET_SYSTEM_NET_SECURITY_DISABLETLSRESUME=1`
for its own process on Linux before the CLR starts (`server/nativeBridge.js`),
unless you have set that variable yourself. The startup log says which
runtimes it actually got, and which switches it set:

```
[hub] Node 24.20.0 on win32-x64
[hub] .NET bridge ready (SQLite, WebApi, VRCXStorage) on .NET 10.0.12 [bundled]
```

That private runtime is a requirement, not a convenience: `node-api-dotnet`
starts the CLR through hostfxr instead of launching a .NET executable, so the
runtime files a `--self-contained` publish leaves next to `VRCX.dll` are never
read. hostfxr does honour `DOTNET_ROOT`, and `server/nativeBridge.js` points it
at the bundled copy.

One machine cross-builds all six platforms, so `package-hub.js` verifies what
it cannot run: the right native SQLite for the RID (and its architecture, read
from the file header -- System.Data.SQLite 1.0.119 has no arm64 native library,
so the arm64 zips are published with 2.0.3; upstream's csproj does that for
linux-arm64 and `build-scripts/hub-sqlite-arm64.targets` for win-arm64 and
osx-arm64), the generated interop shim,
the other five platforms' native hosts pruned, the bundled Node's ELF/Mach-O/PE
header matching the target architecture, and -- by reading the finished zip
back -- `start-hub.sh` keeping its executable bit.

To build them in CI instead, push a tag:

```bash
git tag hub-v2026.07.18 && git push origin hub-v2026.07.18
```

`.github/workflows/hub-release.yml` picks that up and uploads the archives as
run artifacts. It also declares `workflow_dispatch`, but GitHub only offers
that button for workflows that exist on the repository's default branch, so
while this lives only on `hub` the tag is the way in.

### Prerequisites (running from a checkout)

- Node 24+
- The .NET 10 runtime
- VRCX's .NET assemblies built for the target: `dotnet build
Dotnet/VRCX-Electron.csproj -c Release -p:Platform=ARM64 -r linux-arm64`,
  giving `build/Electron/linux-arm64/`

### Build and run

```bash
npm run build-hub
# then on the target machine, with build/hub/ and build/Electron/ in place:
npm install --omit=dev
node main.js
```

Or with Docker (see `docker/Dockerfile.hub`), or under systemd (see
`docker/vrcx-hub.service`).

To try it without a database or a VRChat session:

```bash
node build/hub/main.js --dry-run --config=/tmp/hub-demo
```

### Options

```
--config=<dir>        data directory (default: the platform VRCX config dir)
--port=<n>            client port (default 9001)
--host=<addr>         bind address (default 0.0.0.0)
--status-port=<n>     read-only status page (default 9002, 0 disables)
--token=<secret>      override the stored token
--tls-cert=<file>     optional TLS, on top of the built-in encryption
--tls-key=<file>
--dry-run             boot against stubs; touches no real data
--verbose             log every interop call
```

The shared token is generated on first run into `<config>/hub-token`. Clients
need the host, the port and that token.

---

## Connecting a client

The Hub settings live in the client's `VRCX.json` (not in the database — see
above):

```json
{
    "VRCX_HubEnabled": "true",
    "VRCX_HubUrl": "ws://192.168.1.50:9001",
    "VRCX_HubToken": "<the token from the Hub>"
}
```

On startup the client tries the Hub for three seconds. If it connects and the
database schema versions match, it becomes a mirror. If anything fails — no
settings, unreachable, wrong token, schema or protocol mismatch — it runs as an
ordinary standalone VRCX against its own local database, and says so in the
console.

**Upgrade the Hub first.** The wire protocol is versioned and a mismatched
pair is refused outright, and a refused mirror falls back to standalone and
starts writing to its own local database. So: close the mirror, replace and
start the Hub, then update and start the mirror. The same holds for the
database schema, which the Hub migrates on its first start after an upgrade
(17 to 18 with upstream's bio diff); back up `VRCX.sqlite3` first.

Unpack a new Hub zip into a fresh directory rather than over the old one:
`dotnet/` must hold only that release's assemblies, and since upstream dropped
`VRCX-Electron-arm64.csproj` an old `VRCX-Electron-arm64.cjs` left beside the
new files would be dead weight at best.

**Clients do not update themselves.** Upstream's updater would install plain
VRCX over the fork, which drops mirror mode, so a Hub client never checks for
updates. Install the `Cef-Setup` artifact from the Hub release run instead.

**Signing in is done from a client.** The Hub has no login UI on purpose. Attach
a client, sign in as usual (the request travels to the Hub, whose cookie jar it
establishes), and from then on the Hub holds the session. Other clients that
attach afterwards find themselves already signed in.

**Signing out from a mirror client signs out the Hub** and therefore every other
client, and stops collection. If you only want to detach this machine, turn off
`VRCX_HubEnabled` instead. That is the person's own "Log out" only: the sign-outs
upstream does by itself (the friend list failing to load, `config` answering 403) report on the Hub's session, which the Hub repairs, so on a mirror they
are skipped and the mirror reloads once the Hub answers `auth/user` again
(`client/sessionGuard.js`): at most three times in ten minutes, and past that
it waits for a slot rather than giving up.

**The VRChat session never leaves the Hub.** VRChat revokes a session token
that a second client uses: one avatar fetched from a Windows mirror with a
copy of the Hub's cookies (the .NET `ImageCache` sends them to
`api.vrchat.cloud`) signed the Hub out within thirty seconds, and the Hub's
next sign-in asked for a two-factor code, which then popped up on the mirror.
So the Hub no longer sends its cookies to clients, a mirror clears its own
WebApi's cookies when it attaches, and an upload to VRChat from a mirror is
refused (it used to run locally with that copy; the Hub cannot run uploads,
see `client/remoteInterop.js`).

---

## Security

The link is `ws://` carrying application-layer encryption rather than `wss://`.

That is not a shortcut. A mirror client's socket is created in the VRCX renderer
with the browser `WebSocket` API; browsers refuse `wss://` to a self-signed
certificate and give JavaScript no way to inspect or pin a fingerprint, so
trust-on-first-use cannot be implemented where it would need to live. Doing it
at the host layer would mean patching `src-electron/main.js` _and_ the CefSharp
request handler in `Dotnet/` — exactly the kind of upstream surface this fork is
trying not to grow.

So instead:

- Client and server each send a random nonce in the clear. The client's
  `hello` also carries a random `clientId`, generated once per process, so the
  Hub can tell a reconnect from a second machine; it is an identifier, not a
  credential.
- Both derive two AES-256-GCM keys with HKDF-SHA256 over the shared token,
  salted with both nonces — one key per direction.
- The client proves it holds the token by sending a sealed frame. The token
  itself never goes on the wire.
- Every subsequent frame is sealed. Per-message IVs come from a counter that is
  unique per key, and keys are fresh per connection, so IV reuse cannot happen.
  Receivers require strictly increasing counters, which makes replay and
  reordering detectable.
- A plaintext frame on an established connection closes it.

Pass `--tls-cert`/`--tls-key` to add TLS underneath if you want defence in
depth.

The call surface is a strict class+method allowlist: `SQLite.{Execute,
ExecuteJson, ExecuteNonQuery, ExecuteInsert}` and `WebApi.{Execute, ExecuteJson, GetCookies,
SetCookies, ClearCookies}`. Nothing else is reachable. (The in-process Electron
bridge can construct any public class in the `VRCX` namespace by name; that is
fine for same-process IPC and not fine for a network.)

---

## Behaviour worth knowing about

**Who writes what.** The Hub is the only writer of derived rows — feed entries,
friend log, notifications, game log, Photon-derived moderation. Mirror clients
have those suppressed at the single point where the `database` object is
exported. User-initiated writes (memos, notes, tags, local favourites,
deletions, settings) still go through to the Hub's database as normal. A few
methods serve both kinds of caller and are decided per call
(`shared/derivedWrites.js`): a friend request the person sent is written, a
friendship the pipeline reported is not.

**Local data goes up, not sideways.** Game log lines, the start-up backlog
(what VRChat logged while VRCX was closed), Photon events and game-running
state can only be collected on the machine actually running VRChat. Clients
uplink them; the Hub processes each once and echoes the result to every other
client, and acknowledges it to the sender once it is handled, which is when
the sender handles its own copy. That way there is one writer and one code
path, and a sender whose link dropped before the echo does not lose it. The
uplink hooks sit in the coordinators, because on Windows the C# side calls
`$pinia.gameLog.addGameLogEvent` directly rather than going through the update
loop. While the link is down, what a client collects is queued (bounded) and
sent, in order, when the link is back. What went out on a link that then died
is kept until the Hub acknowledges it and sent again; the Hub drops what it
already took. On a reconnect a running game is announced ahead of all of
that and a stopped one after it, so a fresh Hub does not handle the lines as
a stopped game's. A client pings the Hub and treats a link it has heard
nothing on for 30 seconds as closed. The Hub processes uplinked data and game
state changes, and a mirror the echoes, one batch and one line at a time in
arrival order (`shared/gameLogReplay.js`); a Hub that is shut down gives what
it has queued up to 10 seconds to finish. Machine-only IPC — `vrcx://` links,
custom tags — stays on the machine (`shared/ipcRouting.js`).

**The Hub keeps the bio log.** VRChat no longer sends bios in pipeline
updates, so upstream logs a bio change when it fetches a public profile and
finds it differs from the copy it keeps. The Hub processes every profile a
client fetches through it, writes the change once, and sends the row to the
mirrors as a `feed` event; a mirror runs no diff of its own. The Hub also
refreshes a friend's profile when the friend shows up in the pipeline and was
last fetched more than two hours ago, a few seconds apart
(`server/profileWatch.js`).

**Game state is per client.** Whether VRChat is running is a fact about a
machine. The Hub keeps one entry per attached client, keyed by its `clientId`,
and its own `isGameRunning` — which opens and closes the session the activity
views are built on and gates the game log handlers — is the OR over them. A
client whose link drops keeps its entry for 90 seconds, so a Wi-Fi blip is not
recorded as leaving the instance, and a client re-announces its state on every
(re)connect. The aggregate is broadcast as `game-state`, but a mirror never
applies it to its own game store: a laptop attached to the Hub does not
believe the game is running because the desktop's is.

**A mirror starts late, on purpose.** The link is up before the app is.
Relayed pipeline messages are dropped until the friends list is loaded —
upstream opens its socket only then, and the REST snapshot taken at login is
the truth — while the Hub's echoes of machine-local data are held until the
stores exist and then replayed in order. After a link outage the mirror
refreshes notifications and friends, the same repair upstream does after an
unclean socket close.

**Settings follow the database, and the Hub follows the settings.** Every
store reads `configs` once at construction; the Hub watches the `configs`
writes that arrive over the link and re-reads the keys that decide what it
writes (game log on or off, auto status change, the logging toggles), so a
switch flipped on a mirror takes effect on the Hub without a restart
(`server/configSync.js`). The status page shows the effective values. It also
tells the other clients which of those keys was written (a `config` event, the
key and never the value), and they re-read it too (`client/configFollow.js`):
a setter writes the whole value from the store's copy, so a mirror still
holding what it read at boot undid a change made on another machine. Keys
outside that table are still read once, at boot.

**Schema is Hub-owned.** Migrations and `PRAGMA optimize` run only on the Hub.
C# holds a single SQLite connection behind one lock, so several clients
migrating the same database would stall each other at best. The handshake
compares schema versions and refuses to attach on a mismatch rather than
writing malformed rows. On that one connection, `BEGIN … COMMIT` sequences
from different processes would interleave, so the Hub leases the connection to
whoever began a transaction until they end it (`server/sqliteGate.js`), and
rolls back a lease nobody released after 30 seconds; the rest of a transaction
rolled back that way is refused rather than autocommitted, and a statement
whose link closed while it waited is never run.

**Rate limits.** Every client runs its own update loop and its own pipeline
handling, so one event can make N clients fetch the same resource on one shared
VRChat session. The Hub coalesces concurrent identical GETs. Auth endpoints are
never shared. A short response cache exists but is off by default; turn it on
only if 429s actually appear. Only `*.vrchat.cloud` (and the Hub's API
endpoint) is routed through the Hub; third-party requests — the update check,
avatar providers, image previews — run on the client. The account's automatic
status change runs on the Hub only.

**Offline fallback.** A client that loses the Hub can fall back to standalone.
It then signs in as a client of its own, with its own session, which may mean
a two-factor prompt; borrowing the Hub's session would have revoked it. A 401
on a mirror is left to the Hub to repair -- the session is the Hub's -- and the
mirror re-fetches the user once the Hub says it is back. Switching modes
reloads the window rather than swapping the database underneath a running app
— the two databases hold different content and different per-user table
prefixes.

**Socket Inspect.** The tray icon's menu has a "Socket Inspect" entry beside
DevTools (Windows). It opens a window that shows the main window's socket
traffic live -- the VRChat pipeline as this client received it, the Hub
link's events, and this machine's uplinks -- with filters by channel, type
and text, pause, and a pretty-printed detail pane. A second view, "All
frames", shows what the wire actually carries: every frame of the Hub link
decoded -- the handshake, each `call` (every SQLite query and HTTP request a
mirror makes) with its `result` and the round-trip time, events, uplinks,
ping/pong -- which is what DevTools' network tab shows as opaque binary.
Session cookies are masked. The main window records the last 500 messages and
1000 frames regardless (`client/socketInspector.js`, tapped in
`shared/pipelineRelay.js` and `client/connection.js`), so the window opens
with history; the tap into the window is only on while it is open. The page is `src/socket-inspect.html`
and the window `Dotnet/Cef/SocketInspectForm.cs`; the Electron build has no
tray entry for it yet.

**Known limits.** `initUserTables` still runs on every mirror at login (some
forty idempotent `CREATE … IF NOT EXISTS` statements; a mirror may be the
first to sign in a user the Hub has never seen). VRChat registry backups are
per machine but keep their bookkeeping in the shared `configs` table, so with
more than one mirror only one of them will back up. The primary password
setting and a two-factor prompt both block the Hub's own sign-in; the Hub says
so in its log and keeps retrying, and a client signing in wakes it. The Hub
then resumes the session that client left in its cookie jar rather than
signing in with the password again, which could ask for another code. Every
sign-in, two-factor verification and change to the cookie jar gets one log
line saying who did it (the Hub or a named client) and how VRChat answered
(`server/sessionAudit.js`), and every log line carries the local time.

**One authority over the session.** On a shared cookie jar, upstream's
recovery from a 401 destroyed every new session within seconds. The root is
in the C# `WebApi.ClearCookies()`, which installs a new `CookieContainer` and
`HttpClient` instead of emptying the jar: a sign-in in flight when the jar is
cleared stores its fresh `auth` in the discarded container, says 200, and
leaves every later request with no cookie ("Missing Credentials"). Upstream
then made the overlap routine: one failing friends page starts both a
password sign-in (`handleAutoLogin`) and a sign-out that clears the jar
without awaiting it, and the sign-out resets the three-per-hour counter, so
the loop never stops. `server/signInAuthority.js` puts every session change --
re-login, sign-out, clearing or setting cookies, a client's sign-in or
two-factor verification -- under one FIFO lock (not re-entrant: a context-based
version leaked into timers started inside a locked task, which then skipped
the queue); a jar clear waits for the requests in flight and keeps the
two-factor device cookie, and the task that caused it waits for the clear;
the Hub's re-login after a 401 is its own, not upstream's auto-login flow,
which signs out from inside itself; a 401 or an automatic sign-out acts
only if `auth/user` and an endpoint outside it both fail; saved cookies never
overwrite the jar; and while VRChat waits for a second factor nothing signs
in with the password. `services/request.js` no longer merges a sign-in (its
Authorization header is not in the URL) with a plain GET of `auth/user`.

Clients cannot touch the session: `GetCookies` hands them only the device
cookie, `SetCookies` is refused, `ClearCookies` goes through only for the
person's own "Log out" (marked by `client/sessionGuard.js` once they
confirm), and a client's password sign-in is answered with the Hub's session
while the Hub is signed in. A mirror on the login page while the Hub is signed in takes over the
Hub's session by itself, except while the person's own Log out is under way;
there is nothing to sign in to.

**Staying signed in.** Upstream's answer to a dead session is the login
dialog: a 401 triggers an automatic re-login, and after three of those in an
hour it logs out and waits for a click. A Hub has nobody to click, so
`bootstrap/core.js` keeps the session itself. At start-up the first sign-in is
awaited and further attempts back off from 30 s to 5 min. If the Hub is signed
out later -- VRChat invalidated the cookie, upstream's guard gave up -- the same
loop signs back in from the saved credentials, since upstream's logout flow
drops `lastUserLoggedIn` and the cookies but keeps the saved login; the
back-off stands in for the three-per-hour rule. A Hub that signs itself out
(or starts up with a stored session, which a failed re-login erases) writes
`VRCX_hubResumeUser` to the shared `configs` table and clears it once back
in, so a restart in between still knows whom to resume. A person signing out
from a client sets `VRCX_hubSignedOutByPerson` instead, and the Hub stays
signed out, restarts included, until someone signs in from a client.
`lastUserLoggedIn` decides neither: a mirror that stays signed in writes it
again from its update loop. Whether a client signed in is counted from the
sign-ins themselves (`server/signInAuthority.js`). The hourly brake counts
only sign-ins VRChat answered, and after a session check VRChat would not
answer (a 429, a 5xx) the next one waits, backing off from 15 s. The VRChat
pipeline socket is watched too: `services/websocket.js` now retries a failed
token fetch (upstream gave up after one, and a network blip that outlasted its
five-second close-retry left the pipeline down until the hourly friends refresh
or a click on it), and the Hub's watchdog calls `reconnectWebSocket()` when the
socket has been down for 90 s while signed in, for the cases that retry cannot
see: a socket that never opens, or a token response that was not `ok`. A
reconnect after a close backs off from 5 s to 5 min while sockets keep dropping
(upstream's fixed five seconds reopened, and refreshed every friend, around the
clock when VRChat kept dropping them), the watchdog standing down while it
waits, and the Hub's sockets use TCP keep-alive as Chromium's do, so a link that
died silently closes within a minute instead of looking connected until the
hourly refresh.

**Data written offline diverges.** A client running standalone writes to its own
local database, and nothing merges that back on its own. To fold it in, copy the
client's `VRCX.sqlite3` to the Hub machine (or take one with
`vrcx-hub-migrate backup`), stop the Hub, and run:

```bash
npm run hub-merge-offline -- --client-db=/tmp/offline-VRCX.sqlite3
```

That wraps `Dotnet/DBMerger` (build it with `dotnet publish
Dotnet/DBMerger/DBMerger.csproj -c Release -r linux-arm64`). It refuses to run
while the Hub is listening — DBMerger opens both files directly and would race
the Hub's writes — and it always takes a timestamped backup of the Hub database
into `backups/` before touching anything.

---

## Moving your data in, and backups

A freshly started Hub has an empty database and no VRChat session. Rather than
signing in again and starting the friend log from zero, move the desktop VRCX's
data onto it. `vrcx-hub-migrate` does that, and doubles as the backup tool for
both a desktop VRCX and a Hub. It ships in every Hub release zip (`migrate.js`
with a `vrcx-hub-migrate.sh`/`.cmd` launcher), on its own as
`vrcx-hub-migrate-<version>-any.zip` (needs Node 24.15+) and
`vrcx-hub-migrate-<version>-<platform>-full.zip` (bundles Node) from the same
release run, and runs from a checkout with `npm run hub-migrate -- <command>`.
The `any` zip is also produced by Hub CI on every push.

The whole of a VRCX install that is worth moving is one file, `VRCX.sqlite3`.
The VRChat session cookies live in it too (`WebApi` keeps them in the `cookies`
table), so a migrated Hub comes up already signed in as you. `VRCX.json` holds
per-machine settings and stays where it is.

### Migrate

On the PC where VRCX lives, with the Hub running:

```bash
vrcx-hub-migrate migrate --hub=192.168.1.50 --token=<the Hub's token> --configure-client
```

That takes a consistent snapshot of the local database (VRCX may be running,
though closing it first avoids losing whatever it writes afterwards), uploads it
over the encrypted Hub link, and the Hub:

1. stages the file in `<config>/import-pending/`,
2. exits with code 75, which the release launchers, systemd's `Restart=always`
   and a Docker `--restart` policy all treat as "start me again",
3. on the way back up, moves its previous database into `<config>/backups/`,
   puts the upload in its place, opens it, runs any schema migrations, and
   signs in with the stored session.

The tool waits for the Hub to come back and reports who it signed in as. Run by
hand without a supervisor, the Hub simply exits and applies the import on its
next start; the tool says so.

`--configure-client` writes the Hub address and token into the local `VRCX.json`
so that VRCX attaches to the Hub on its next start. VRCX must be closed for
that, because it rewrites `VRCX.json` on exit; the tool checks, and prints the
three keys to add by hand if it cannot write them.

The Hub refuses a database whose schema is newer than it can migrate. An older
one is fine: the Hub migrates it on boot, as it owns the schema.

### The browser page

The same four operations are available as a page in the browser, for people
who would rather not use a terminal:

```bash
vrcx-hub-migrate gui
```

The release launchers open it when run with no arguments, so on Windows a
double-click on `vrcx-hub-migrate.cmd` is all it takes. It is `node:http`
serving one inline page on `127.0.0.1` and opening the system browser on it --
no Electron, no dependencies, ~30 KB. Progress and the yes/no questions come
over Server-Sent Events. The page is in English or Chinese, following the
browser's language.

Every request needs a random token minted at launch (in the page's URL, and
in a header on the API), so a web page in the same browser cannot drive it;
the `Host` header is checked against the loopback address to defeat DNS
rebinding; and the process exits after fifteen idle minutes or from the page's
Quit button. `migrate/gui/server.js` is the whole of it.

### Backups

```bash
vrcx-hub-migrate backup                                       # this machine's VRCX
vrcx-hub-migrate backup --hub=192.168.1.50 --token=<token>    # the Hub, over the network
vrcx-hub-migrate backup --from=/var/lib/vrcx-hub              # a Hub, on the Hub box
```

A backup is a directory, not an archive: `VRCX.sqlite3` (a self-contained
snapshot, taken with SQLite's online backup API so it is consistent even while
the source is being written to), `manifest.json` (source, digests, schema
version, users), and for reference `VRCX.json` and, from a Hub, `hub-token`.
Restoring by hand is copying the one file back.

With the tool:

```bash
vrcx-hub-migrate restore --from=<backup>                      # into this machine's VRCX (closed)
vrcx-hub-migrate restore --from=<backup> --to=/var/lib/vrcx-hub --with-token   # a Hub, stopped
vrcx-hub-migrate migrate --from=<backup> --hub=<addr>         # onto a running Hub
```

`restore` keeps whatever it replaces in `backups/` beside the database, with its
`-wal` and `-shm`, as does the Hub when it applies an import. The new file is
put beside the database before the old one moves, so a database on another
drive (`VRCX_DatabaseLocation`) or a full disk never leaves none; an import
the Hub cannot put in place is set aside and the Hub starts on the old one. `info` shows what a data directory or backup
holds and, given `--hub`, what the Hub is running:

```bash
vrcx-hub-migrate info --hub=192.168.1.50 --token=<token>
```

### Address and token defaults

`--hub` accepts a host, `host:port` or a full `ws://` URL. When it is omitted the
tool uses `VRCX_HUB_URL`, then `VRCX_HubUrl` from the local `VRCX.json`; the
token comes from `--token`, `--token-file`, `VRCX_HUB_TOKEN`, then
`VRCX_HubToken` from the same file. A VRCX that is already attached to a Hub
therefore needs no flags at all.

### How it is wired

The transfers ride the existing sealed channel as a new `admin` frame
(`shared/protocol.js`, `AdminOp`), handled by `server/adminHandler.js`. It needs
no second credential: a holder of the token already has unrestricted SQL
through `call`. The Hub advertises `admin: true` in its `welcome` frame and the
tool refuses a Hub that does not.

Applying an import at boot rather than in place is deliberate. The .NET side
holds one connection for the life of the process and the data core has the
file's contents loaded into its stores; swapping underneath both would mean
reaching into upstream initialisation paths. `server/pendingImport.js` runs
before anything opens the database, and `RESTART_EXIT_CODE` in
`server/config.js` is the contract with the launchers.

Snapshots use Node's built-in `node:sqlite` (`migrate/snapshot.js`), loaded
lazily and only there. It is what allows a backup of a running VRCX and a
snapshot of a collecting Hub without stopping either. The Hub takes its own in
a child process (`snapshot-child.js` beside `main.js`; `server/databaseCopy.js`):
in the Hub's process it would be a second SQLite on an open file, and through
the .NET connection one synchronous call that stops the Hub, links and all, for
as long as the copy takes.

---

## Development

```bash
npm run test:hub     # the Hub suite, in the node environment
npm run build-hub    # bundle for deployment
```

`vitest.hub.config.js` runs in Node with happy-dom and the same module aliases
the production bundle uses, so a green run there means the alias set is
complete.

`boot.spike.test.js` is the load-bearing one: it boots the entire store graph
headlessly and is what catches an upstream change that reaches for a browser API
the shim does not cover.

### Upstream footprint

Everything else is new files. The upstream tree is touched in eleven places,
each a small guarded block marked `// [hub]`:

| File                                       | What                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `src/plugins/interopApi.js`                | attempt the Hub, rebind `SQLite`/`WebApi`                                                  |
| `src/coordinators/gameLogCoordinator.js`   | mirror: send lines and the start-up backlog up                                             |
| `src/coordinators/gameCoordinator.js`      | mirror: tell the Hub the game state; crash row goes up                                     |
| `src/coordinators/locationCoordinator.js`  | mirror: last location from memory, not the Hub's DB                                        |
| `src/coordinators/userEventCoordinator.js` | keep the GPS for the first stop after coming online while traveling                        |
| `src/services/database/index.js`           | wrap the export in the suppression proxy                                                   |
| `src/services/request.js`                  | report an Error's message, not `{}`; 401 is the Hub's                                      |
| `src/services/websocket.js`                | relay pipeline messages; mirrors do not connect; back off token and reconnect retries      |
| `src/stores/updateLoop.js`                 | gate timers by mode: no Discord on the Hub, no status change or cache eviction on a mirror |
| `src/stores/vrcx.js`                       | Hub owns the schema; uplink Photon events before login too                                 |
| `src/stores/vrcxUpdater.js`                | never auto-update to upstream's build, which would replace the fork                        |
| `vitest.config.js`                         | exclude the Hub suite (it has its own config)                                              |
| `package.json`                             | three scripts, four dev dependencies                                                       |

`git log -S'[hub]'` finds all of them. `Dotnet/` is untouched.
