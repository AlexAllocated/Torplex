# Torplex

Torplex is a SvelteKit and Bun LCARS operations console for managing a Plex-oriented torrent intake queue. One persistent AI conversation drives its acquisition workflow, backed by real-time transfer operations, disk and queue telemetry, Plex refresh hooks, and a tactical swarm map showing peer locations and transfer rates.

## Interface Systems

Torplex includes Galaxy Class and Intrepid Class LCARS displays. The Intrepid implementation is grounded in [TheLCARS Voyager Theme V26](https://www.thelcars.com/download.php), its [Voyager palette](https://www.thelcars.com/colors.php), and the screen-capture-based [Voyager panel archive](https://www.lcars.org.uk/lcars_Voyager_panels.htm). The exact adaptation decisions and source mapping are documented in [`docs/intrepid-interface-contract.md`](docs/intrepid-interface-contract.md).

TheLCARS and the panel archive are independent fan references, not official Paramount design specifications. Torplex preserves green and red operational state colors where clarity and safety take priority over decorative palette assignments.

Torplex does not provide media. It manages `.torrent` files, magnet links, direct `.torrent` URLs, and pages containing an extractable torrent source. An optional search integration can query administrator-installed qBittorrent Nova plugins and use an OpenAI model to resolve an approved request into a catalog and fill its missing media. Use every intake path only with media you have the legal right to download and store.

## What It Does

- Serves a real-time dashboard over server-sent events.
- Keeps one persistent conversation for new downloads, updates, questions, and source replacements. Follow-up messages steer active work at tool boundaries; approval carries forward.
- Streams assistant text, records tool activity, and preserves the conversation and work after browser reloads. Stop pauses AI work while queued downloads continue.
- Builds an episode checklist from a matching catalog and checks actual Plex episodes before searching.
- Uses configured qBittorrent Nova plugins to find series packs, season packs, or individual episodes.
- Inspects actual torrent file manifests in batches, distinguishes unknown quality from known incompatibility, and checks selected files against playback preferences.
- Runs bounded transfer trials to measure throughput and connected seeders, probes partial video headers when available, and reuses trial bytes when queueing.
- Replaces stalled sources through a durable runner-owned handoff that preserves partial data and catalog associations.
- Selects only missing approved media and routes files with canonical Plex names.
- Persists requests, retries unavailable sources, recovers after restart, and reports gaps until every requested episode is verified in Plex.
- Rejects executable and script payloads and requires a clean ClamAV scan before downloaded files leave staging; there is no UI or API bypass.
- Stores queue state in a runtime `manifest.json`.
- Runs a long-lived downloader worker that picks up new queue entries without restart.
- Persists drag-and-drop queue priority changes and safely pauses the active transfer when another item is promoted above it.
- Uses `aria2c` with post-completion seeding disabled and torrent networking
  bound to an explicitly configured VPN interface by default.
- Moves completed downloads into Movies or TV directories.
- Can replace an existing Plex copy with a validated direct-play release using a guarded backup-and-swap. The old copy is removed only after stream and malware checks pass and Plex exposes the replacement; failures restore the old copy.
- Refreshes Plex library sections after organizing media.
- Shows disk usage, queue progress, active peers, peer locations, and transfer speeds.

## Current Shape

Torplex is intentionally simple:

- One SvelteKit web app for UI and API routes.
- One separate Bun worker: `run-batch.ts`.
- Runtime state lives under `BATCH_DIR`.
- Upload authentication uses a password from environment configuration.
- It is designed for Linux hosts where Plex, `aria2c`, and the media filesystem are available.

## Requirements

- Linux server or VM.
- Bun 1.4 or newer.
- `aria2c` installed and available on `PATH`.
- Python 3 when the optional qBittorrent Nova search integration is enabled.
- `curl`, `find`, `df`, `ps`, and `ss`.
- Plex Media Server running locally or reachable over HTTP.
- A media directory writable by the user running the worker, or passwordless `sudo` for the configured ownership/mode commands.
- Optional but recommended: an HTTPS domain, reverse proxy, or tunnel URL.

Install the OS dependencies on Ubuntu/Debian:

```bash
sudo apt-get update
sudo apt-get install -y aria2 curl iproute2 procps
```

## Quick Start

Clone and install:

```bash
git clone https://github.com/AlexAllocated/Torplex.git
cd Torplex
bun install
cp .env.example .env
```

Edit `.env` for your Plex and media paths. At minimum, set:

```bash
BATCH_DIR=/media/plex/.downloads/torrent-batch
MEDIA_ROOT=/media/plex
MOVIES_DIR=/media/plex/Movies
TV_DIR="/media/plex/TV Shows"
PLEX_URL=http://127.0.0.1:32400
ORIGIN=http://SERVER_IP:8787
AUTH_PASSWORD=replace-with-a-login-password
AUTH_COOKIE_SECRET=replace-with-a-long-random-secret
```

Build and start the web app:

```bash
bun run build
set -a
source .env
set +a
bun build/index.js
```

In another shell, start the worker:

```bash
set -a
source .env
set +a
bun run-batch.ts
```

Open the app at:

```text
http://SERVER_IP:8787
```

Use the conversation above the downloads table. Approve automatic downloads once, then send requests and follow-ups in the same chat, including while the AI is working. `/add` redirects here. Tool activity is collapsible; shows expand into seasons and episodes while active sources retain their tactical-map glyphs. Cancelled and superseded research cards are hidden. Stop affects AI work; individual download controls are separate.

By default, Torplex requires password login for the dashboard, status API, live event stream, and torrent uploads. For local-only experiments, set `AUTH_REQUIRED=false`.

### Isolated UI simulation

Frontend work can run against Torplex's built-in simulation backend. Simulation mode intercepts every Torplex API route before authentication, Plex, aria2, provider search, or filesystem operations can run. It serves animated queue telemetry, VPN and peer-map data, and a streamed Find with AI proposal. A persistent **SIMULATION 47** banner identifies this mode in the interface.

```bash
bun install
TORPLEX_MOCK_UI=1 AUTH_REQUIRED=0 bun run dev -- --port 4177
```

Open `http://localhost:4177`. Never enable `TORPLEX_MOCK_UI` for the deployed service; it intentionally replaces live API behavior.

Torplex accepts the same authenticated build through LAN addresses, forwarded public IPs, and reverse-proxy hostnames. Unsafe multipart and form requests are protected by runtime same-host validation: the browser `Origin` must match the requested `Host`. This avoids embedding deployment-specific public addresses in the application while retaining cross-site request protection.

## Configuration

### Server

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Host interface for the web server. |
| `PORT` | `8787` | Port for the web server. |
| `SHUTDOWN_TIMEOUT` | `30` | Seconds adapter-node waits before closing live connections during shutdown. Torplex recommends `3` for a supervised service. |
| `TORPLEX_MOCK_UI` | disabled | Set to `1` only for isolated frontend evaluation. Replaces all Torplex API behavior with synthetic data and displays a simulation banner. |
| `BATCH_DIR` | `/media/plex/.downloads/torrent-batch` | Runtime state, torrent files, staging, and logs. |
| `ARIA2_CHECK_INTEGRITY` | disabled | Set to `true`, `yes`, or `1` to hash existing partial data before resuming. Recommended after an unclean shutdown or storage disconnect. |
| `TORPLEX_REQUIRE_VPN` | `true` | Fail closed before starting torrent payload or magnet-metadata networking unless a VPN interface is configured. Set to `false` only as an intentional opt-out. |
| `TORPLEX_VPN_INTERFACE` | empty | Required interface name used for every aria2 torrent socket, such as `wg-torplex`. Torplex refuses to start torrent networking if the interface is absent. |
| `TORPLEX_VPN_DNS` | empty | Optional VPN-provided DNS resolver passed directly to aria2, such as Mullvad's `10.64.0.1`, to keep tracker lookups off the LAN resolver. |
| `TORPLEX_VPN_PROVIDER` | `VPN` | Provider name shown in dashboard VPN health and map labels, such as `Mullvad`. |
| `TORPLEX_VPN_STATUS_URL` | empty | Optional JSON endpoint used to independently verify VPN egress and discover its live city/coordinates. Mullvad deployments can use `https://am.i.mullvad.net/json`. |
| `IGNORED_PEER_IPS` | empty | Comma-separated public IPs to hide from the peer map. |
| `MAX_CONCURRENT_DOWNLOADS` | `0` (unlimited) | Fixed maximum simultaneous torrent jobs when adaptive scheduling is disabled. |
| `ADAPTIVE_CONCURRENCY` | `false` | Dynamically open download slots based on aggregate ingress and measured block-device write activity. |
| `ADAPTIVE_MIN_CONCURRENCY` | `1` | Jobs started immediately by the adaptive scheduler. |
| `ADAPTIVE_MAX_CONCURRENCY` | `4` | Hard ceiling for the adaptive scheduler. |
| `DISK_WRITE_BUDGET_MIB` | `35` | Conservative sustained write budget used to decide whether another job may start. |
| `ADAPTIVE_INGRESS_THRESHOLD` | `0.75` | Fraction of the write budget below which ingress may open another slot. |
| `ADAPTIVE_DISK_BUSY_PERCENT` | `80` | Maximum smoothed block-device utilization allowed before opening another slot. |
| `ADAPTIVE_SETTLE_SECONDS` | `30` | Observation window after starting a job before another slot can open. |
| `ADAPTIVE_SCALE_DOWN_DISK_BUSY_PERCENT` | `95` | Sustained block-device utilization that triggers a scale-down. |
| `ADAPTIVE_SCALE_DOWN_WRITE_RATIO` | `1.0` | Fraction of the disk write budget that counts as scale-down pressure. |
| `ADAPTIVE_SCALE_DOWN_SECONDS` | `20` | Time pressure must remain high before pausing the lowest-priority active transfer. |
| `ADAPTIVE_COOLDOWN_SECONDS` | `45` | Minimum delay between concurrency changes to prevent pause/resume churn. |
| `MAX_MAP_PEERS` | `320` | Maximum aria2 connections retained for the swarm map. |
| `MAP_ORIGIN_LABEL` | `SERVER` | Label shown above the physical Torplex host on the swarm map. |
| `MAP_ORIGIN_LAT`, `MAP_ORIGIN_LON` | automatic | Optional fixed physical-host coordinates. Configure these when Torplex uses a VPN so the dashboard can distinguish the host from the live VPN exit. Without a VPN, Torplex geolocates its public IP. |
| `MAP_ORIGIN_IP` | automatic | Optional public IP metadata used with fixed map coordinates. |
| `PRIVATE_SEED_IPS` | empty | Comma-separated public IPs for private webseeds or seed hosts that should receive priority map labels. |
| `PRIVATE_SEED_LABEL` | `VM SEED` | Label shown for configured private seed connections. |

### Media Paths

| Variable | Default | Purpose |
| --- | --- | --- |
| `MEDIA_ROOT` | `/media/plex` | Base media mount. |
| `MOVIES_DIR` | `$MEDIA_ROOT/Movies` | Movie destination root. |
| `TV_DIR` | `$MEDIA_ROOT/TV Shows` | TV destination root. |
| `WATCHTHROUGHS_DIR` | `$MEDIA_ROOT/Watchthroughs` | Optional hard-link library whose aliases are repointed when their source media is replaced. |
| `DISK_USAGE_PATH` | `$MEDIA_ROOT` | Path used for dashboard disk usage. |

Torplex validates uploaded items so their destination is under `MOVIES_DIR` or `TV_DIR`. The **Replace existing media** control uses an atomic same-filesystem swap: Torplex secures the existing movie folder or TV season, installs and validates the new files, verifies that Plex can see them, repoints matching hard links under `WATCHTHROUGHS_DIR`, and only then removes the secured copy. A library root can never be selected as a replacement target.

### Smart Setup

Smart Setup is optional. Without an API key, the normal torrent inspector, per-file selection, destination controls, and queue remain fully functional.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TORPLEX_AI_BACKEND` | legacy API | Set `codex` to use the isolated, subscription-authenticated COMPUTER worker. There is no API fallback in this mode. See [worker setup](ops/codex/README.md). |
| `TORPLEX_CODEX_SOCKET` | empty | Private app-server Unix socket, normally `/run/torplex-codex/app-server.sock`. Never expose it to the browser or network. |
| `TORPLEX_CODEX_BROKER_SOCKET` | `/run/torplex-ai/broker.sock` | Scoped media command socket; available only during a user-authorized AI turn. |
| `TORPLEX_CODEX_MODEL` | `gpt-6.1-sol` | Codex conversation model, with high reasoning. |
| `CODEX_WORKSPACE` | `/workspace` | Workspace path inside the isolated worker. |
| `OPENAI_API_KEY` | empty | Optional legacy API backend only. Codex mode uses its own ChatGPT login and does not need this key. |
| `TORPLEX_AI_MODEL` | `gpt-6.1-sol` | OpenAI model for the media conversation and intake. |
| `TORPLEX_AI_REASONING_EFFORT` | `high` | Reasoning effort for conversation and intake calls. |
| `TORPLEX_AI_MAX_CALLS_PER_TURN` | `80` | Paid-call ceiling per explicitly authorized turn; hitting it preserves progress and pauses for the user. |
| `TORPLEX_METADATA_AI_MODEL` | value of `TORPLEX_AI_MODEL` | Optional OpenAI model override for post-download metadata curation. |
| `TORPLEX_AI_EXTRA_INSTRUCTIONS` | empty | Optional installation-wide rules appended to Torplex's built-in planning policy. |
| `TORPLEX_FFPROBE_BIN` | `ffprobe` | Binary used to inspect partial video headers during bounded source trials. |

Send additional instructions as follow-up messages in the conversation. They steer ongoing work while preserving path, selection, and import validation.

Smart Setup runs once automatically when source inspection succeeds. It sends the torrent filename, payload name, file paths, file sizes, automatic suggestions, configured media roots, and any additional instructions to the OpenAI API. It does not send media bytes. The model returns a draft that fills the same visible controls a user can edit manually; the button remains available for an intentional rerun. Torplex validates all selected indexes and destinations server-side before queueing.

Smart Setup only prepares a reviewable plan and does not require an attestation. Queue submission remains disabled until the user confirms that they have the rights or authorization needed for the selected content, and Torplex records that attestation timestamp in the queue manifest. This feature is not a substitute for determining whether a download is permitted in the user's jurisdiction or under applicable service terms.

### Managed torrent sources

Prowlarr can manage the torrent indexers used by COMPUTER. Configure `TORPLEX_PROWLARR_URL` (for example `http://127.0.0.1:9696`) and `TORPLEX_PROWLARR_API_KEY` in the web service's private environment. Torplex queries enabled torrent indexers individually with bounded timeouts, returns source health alongside results, and preserves partial results when an indexer fails. Prowlarr manages search only: inspection, selected-file routing, the existing download queue, and the HDD governor remain in Torplex. Usenet is not enabled.

`TORPLEX_PROWLARR_TIMEOUT_MS` defaults to 25000 (1–60 seconds) and `TORPLEX_PROWLARR_CONCURRENCY` defaults to 3 (1–4). Unsupported legacy sites can remain in the explicit `TORPLEX_PROWLARR_FALLBACK_PLUGINS` allowlist. With Prowlarr configured, `TORPLEX_SEARCH_PLUGINS` is not automatically searched too, avoiding duplicate requests to managed sites. Without Prowlarr, the existing Nova setup works unchanged.

Search health and candidates are saved together for up to one hour; partial failures are retried after one minute when another search is requested. This does not schedule background searches. Change `TORPLEX_SEARCH_GENERATION` after changing Prowlarr indexers to invalidate cached results without deleting acquisition progress. Download links that need Prowlarr authentication are stored privately under `$BATCH_DIR/prowlarr-sources`; candidates and AI tool responses contain opaque references instead of API keys. These records must survive restarts. The optional `TORPLEX_PROWLARR_SOURCE_DIR` overrides that path.

See [`ops/sources`](ops/sources) for the isolated Pi service configuration. Private trackers require a separate review of downloader seeding behavior before enabling them.

### Optional Nova search

Torplex can run the same Python search-plugin contract used by qBittorrent's Nova engine. See qBittorrent's [search-plugin repository](https://github.com/qbittorrent/search-plugins) and [plugin installation warning](https://github.com/qbittorrent/search-plugins/wiki/Install-search-plugins) before enabling it. When Prowlarr is not configured, Nova search needs the script path and an installed plugin allowlist:

| Variable | Default | Purpose |
| --- | --- | --- |
| `TORPLEX_NOVA_SCRIPT` | empty | Absolute path to qBittorrent's `nova3/nova2.py`. |
| `TORPLEX_PYTHON` | `python3` | Python 3 executable used to launch Nova in isolated mode. |
| `TORPLEX_SEARCH_PLUGINS` | empty | Comma-separated allowlist of installed Nova plugin module names. |
| `TORPLEX_SEARCH_TIMEOUT_MS` | `30000` | Per-target provider timeout, clamped to 5-120 seconds. A target is a movie, complete series, or fallback season. |
| `TORPLEX_SEARCH_CONCURRENCY` | `2` | Simultaneous movie, series, or season searches, clamped to 1-4. |
| `TORPLEX_SEARCH_METADATA_TIMEOUT_SECONDS` | `20` | Inactivity timeout for each Find with AI metadata preflight, clamped to 10-120 seconds. |
| `TORPLEX_SEARCH_METADATA_CONCURRENCY` | `3` | Simultaneous metadata preflights across requested targets, clamped to 1-6. |
| `TORPLEX_SEARCH_PROVIDER_FAILURE_LIMIT` | `8` | Consecutive unusable manifests allowed per provider and target before its remaining results are skipped, clamped to 1-10. This keeps a provider in play when its highest-ranked listings are stale. |
| `TORPLEX_SEARCH_METADATA_CANDIDATE_LIMIT` | `16` | Initial provider-diverse manifest candidates per target, clamped to 4-40. |
| `TORPLEX_SEARCH_METADATA_MAX_CANDIDATES` | `200` | Maximum candidates considered while adaptively extending a target search, clamped to the initial limit through 400. |
| `TORPLEX_SEARCH_VERIFIED_CANDIDATE_TARGET` | `2` | Number of scope-compatible manifests to collect per target before model selection, clamped to 1-8. Two normally provides a primary plus fallback without delaying the whole proposal. |
| `TORPLEX_SEARCH_METADATA_BUDGET_SECONDS` | `60` | Active manifest-discovery time per target, excluding time waiting for other targets, clamped to 30-600 seconds. Concurrent inspections of the same target share this budget. |
| `TORPLEX_METADATA_TIMEOUT_SECONDS` | `60` | Inactivity timeout for manual magnet inspection, clamped to 15-300 seconds. |

On a typical qBittorrent desktop install, Nova lives under a qBittorrent application-data directory such as `~/.local/share/qBittorrent/nova3/`. A server deployment should copy an audited Nova directory to a service-readable location and point `TORPLEX_NOVA_SCRIPT` at its `nova2.py`. Configure only plugin names that exist in that directory's `engines/` folder.

Nova plugins are executable third-party Python, not passive provider definitions. Torplex deliberately does not download, install, or update them. Review their source and provenance before placing them on the server. The Nova child receives a minimal environment without Torplex's OpenAI key, login password, cookie secret, or Plex token, but it still runs with the web service user's filesystem and network permissions.

### Plex and Torplex management

COMPUTER manages existing Plex libraries and media as well as acquiring new titles. Its broker exposes a relative Plex API interface and scoped media-file operations for metadata, season/episode ordering, artwork, subtitles, custom chronological shows, library maintenance, and explicitly requested deletion. Existing hand-built watchthroughs are supported without converting them into acquisition manifests. Stable Plex IDs preserve watched state; hardlinked aliases preserve normal-library originals. Direct host access and credentials remain outside the Codex worker.

`torplex tools` lists current schemas. `plex_request` operates only on the configured Plex server. `media_roots`, `media_list`, `media_stat`, `media_read_text`, `media_write_text`, and `media_change` operate inside configured movie, TV, and watchthrough roots; download staging is read-only through these tools. Mutations record private audit receipts and reject unsafe replay, root deletion, symlink escapes, accidental overwrite, active playback, and live import conflicts. Metadata changes must be read back before reporting success.

For full title removal, `forget_work` withdraws its catalog identity across requests, `remove_download` removes associated queue/partial data, and `purge_work_probes` removes exclusively owned trial bytes. Plex/media deletion is separate and requires the user's requested scope. Removing an unfinished request from Downloads preserves imported Plex media. A managed custom-show definition can be released with `detach_presentation` before manual changes so background maintenance cannot reapply its old layout. Library tasks finish with `finish_management`, which verifies current-turn operation results without falsely completing unrelated acquisition gaps.

### Conversational requests

The downloads page contains one persistent conversation above the expandable LCARS show, season, and episode table. Approve automatic downloads once, then send requests or follow-up messages in the same composer. Messages can add titles, extend existing manifests, change requirements, inspect progress, or request source replacements. The composer remains available during work. `/add` redirects here.

The agent researches the requested scope, saves normal Plex manifests, inspects existing coverage, searches sources, and reads their actual file lists. It may batch searches and inspections, measure promising sources with bounded trials, and map unusual filenames using researched episode metadata. Each validated source enters the queue immediately. Unknown quality requires investigation; known incompatibility is rejected. The default playback profile remains 480–1080p H.264 SDR.

Every requested released entry must be verified in Plex, queued, or explicitly marked unresolved before research can finish. Future releases are excluded until a user asks to extend the manifest. Custom presentations are additional views of the normally organized media. Plex entries appear after files arrive and the library is scanned; empty folders are not visible Plex entries.

Follow-up messages steer work at tool boundaries. **Stop AI** ends research while queued downloads and approved deterministic maintenance continue. **Resume AI**, or a new message, authorizes further model work. The browser can close without stopping the server. Interrupted paid responses pause instead of silently retrying. The per-turn call budget and repeated-no-progress guard also pause with saved progress and an explanation.

The COMPUTER composer's **Fast mode** switch defaults off and saves its choice in `conversation.json`. With the Codex backend, each new native turn explicitly selects Fast (`serviceTier: "priority"`) or Standard (`"default"`), retaining the configured model and high reasoning. Fast mode uses more subscription allowance. Saving the switch does not send a message, start research, interrupt a running turn, or change download concurrency. It applies to the next native AI turn, including a continuation; a message steered into the current turn retains that turn's speed. Codex's experimental live-turn settings are not enabled by this integration.

Background code reconciles downloads and Plex verification and can try previously tested fallback sources. It does not start new paid AI sessions or automatically expand acquisition scope. Set `TORPLEX_INGEST_WORKER=false` to disable background work in isolated tests. Pre-tool-loop requests retain their legacy scheduler behavior; new conversations use the durable tool-loop workflow below.

### Post-download checks

Torplex can run a constrained AI metadata curator after Plex scans newly organized media. When **AI metadata curator** is enabled and `OPENAI_API_KEY` is configured, it sends the requested title, destination, filenames, and the matched Plex metadata to the OpenAI Responses API. It does not send media bytes. The curator researches the title with web search and may correct only a high-confidence canonical title, summary, original release date, or year. It respects Plex field locks, requires supporting source URLs, limits each run to 20 record patches, verifies every accepted edit against Plex, and records its result in the item log and queue state.

AI curation is deliberately advisory around the deterministic pipeline. It cannot change files, file selection, paths, media type, season or episode indexes, subtitles, artwork files, malware results, or download state. A model/API error is recorded as a warning and never fails otherwise valid media. Disable the checkbox for an item when its custom metadata should remain untouched.

New queue entries always pass through ClamAV before leaving staging. The **Verify media streams** control uses `ffprobe` to reject unreadable containers, files without a video stream or duration, and executable/script attachments. BitTorrent pieces can cross file boundaries, so aria2 may materialize partial bytes for an unselected sample or text file. Torplex removes every artifact absent from the reviewed selected-path manifest before verification and organization. Verification then probes only selected media; legacy queue entries without a selected-path manifest exclude clearly labeled sample, trailer, and proof videos from the probe set. A durable payload-complete checkpoint separates downloading from post-processing, so retrying a cleanup, verification, organization, or Plex failure reuses intact staging data instead of downloading or checksumming the torrent again. The **Ensure English captions** control recognizes embedded English tracks, renames an exact same-stem sidecar such as `Episode.srt` to Plex's explicit `Episode.en.srt` convention, and can fetch a missing caption only when OpenSubtitles reports an exact file-hash match. A fetched caption is validated as timed text and scanned with ClamAV before it is kept. After the library refresh, the metadata and artwork checks query Plex by the organized file paths and record whether the matched entries contain a title, release date, description, and artwork.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENSUBTITLES_API_KEY` | empty | Enables exact-hash English subtitle search and download. |
| `OPENSUBTITLES_USER_AGENT` | `Torplex v1` | Application identifier required by OpenSubtitles. |
| `OPENSUBTITLES_USERNAME`, `OPENSUBTITLES_PASSWORD` | empty | Optional account login for authenticated download limits. Keep these only in the runtime secret environment. |
| `OPENSUBTITLES_TOKEN` | empty | Optional pre-issued token; normally leave empty and let Torplex log in. |

Without an OpenSubtitles API key, Torplex still audits embedded and sidecar captions and records missing-caption counts, but it cannot fetch replacements. Provider download quotas still apply.

### Plex

| Variable | Default | Purpose |
| --- | --- | --- |
| `PLEX_URL` | `http://127.0.0.1:32400` | Plex server URL used for library refreshes. |
| `PLEX_TOKEN` | empty | Optional Plex token. If set, this is used directly. |
| `PLEX_PREFERENCES_PATH` | `/var/lib/plexmediaserver/Library/Application Support/Plex Media Server/Preferences.xml` | Token source when `PLEX_TOKEN` is not set. |
| `PLEX_MOVIE_SECTION_ID` | `1` | Plex library section refreshed for movies. |
| `PLEX_SHOW_SECTION_ID` | `2` | Plex library section refreshed for shows. |

If `PLEX_TOKEN` is not set, the worker reads `PLEX_PREFERENCES_PATH` with `sudo sed`. For a reusable install, setting `PLEX_TOKEN` explicitly is usually cleaner.

Quote `.env` values that contain spaces when using `source .env`, for example `TV_DIR="/media/plex/TV Shows"`.

### File Ownership

| Variable | Default | Purpose |
| --- | --- | --- |
| `MEDIA_CHOWN` | empty | Ownership applied to organized media. Example: `plex:plex`. Set empty to skip `chown`. |
| `MEDIA_DIR_MODE` | `775` | Directory mode applied after organizing. Set empty to skip. |
| `MEDIA_FILE_MODE` | `664` | File mode applied after organizing. Set empty to skip. |

If these commands need `sudo`, configure the service user accordingly or set the variables empty and manage permissions another way.

### Authentication

| Variable | Default | Purpose |
| --- | --- | --- |
| `ORIGIN` | inferred as HTTPS | Exact browser-facing origin used by adapter-node for request URLs, CSRF validation, and secure session cookies. For example, `http://192.168.1.10:8787`. |
| `APP_ORIGIN` | `ORIGIN` or request origin | Legacy session-cookie origin override. Prefer `ORIGIN`, which also configures adapter-node. |
| `AUTH_REQUIRED` | `true` | Require a valid password session for the dashboard, status API, live event stream, and uploads. Set `false` only for trusted local/private installs. |
| `AUTH_PASSWORD` | empty | Password used to unlock Torplex. Required when `AUTH_REQUIRED=true`. |
| `AUTH_COOKIE_SECRET` | development fallback | Secret used to sign session cookies. Use a long random value. |

When `AUTH_REQUIRED=true`, dashboard data is locked until `AUTH_PASSWORD` is set.

## Runtime Directory

Torplex creates and uses this structure under `BATCH_DIR`:

```text
manifest.json
torrents/
staging/
logs/
state.json
batch.log
runner.pid
server.pid
```

These files are runtime state and are intentionally ignored by git.

## Queue Model

The web app writes uploaded or URL-resolved torrent files to `BATCH_DIR/torrents/` or stores magnet links directly in `BATCH_DIR/manifest.json`. During inspection, magnet links use aria2's metadata-only mode to retrieve and cache the small torrent manifest under `BATCH_DIR/torrent-metadata/`; media payload bytes are not downloaded. The intake page reports elapsed metadata-discovery time because inactive magnets may take several minutes to fail. Uploaded files and resolved magnets share the same file picker and Smart Setup flow. Selected file indexes are stored in the manifest and passed to aria2 with `--select-file`; unselected files are not downloaded. Mixed bundles can use visible folder routes to place separate titles or seasons into independent Plex destinations.

For pasted HTTP(S) URLs, Torplex fetches the URL server-side. A direct `.torrent` response is stored as a torrent file. An HTML page is scanned for the first magnet link and then for the first `.torrent` link. URL fetching rejects localhost, private network addresses, credentialed URLs, oversized torrent files, oversized HTML pages, and excessive redirects.

The worker polls the manifest every two seconds. For each item that is not completed, failed, organizing, or already running, it starts an `aria2c` process and resumes partial downloads with `--continue=true`. Set `MAX_CONCURRENT_DOWNLOADS` for a fixed cap. With `ADAPTIVE_CONCURRENCY=true`, the runner starts the minimum immediately, observes aggregate aria2 ingress plus the media block device's actual write rate and busy time, and opens at most one additional slot per settling window up to `ADAPTIVE_MAX_CONCURRENCY`. Sustained write pressure pauses the lowest-priority active transfer, preserving its partial files and aria2 resume state. Separate pressure and cooldown windows keep the scheduler from oscillating. Set `ARIA2_CHECK_INTEGRITY=true` after an unclean shutdown or storage disconnect to validate existing pieces before resuming.

Torrent payload and magnet-metadata processes use the same fail-closed network
policy. They bind to `TORPLEX_VPN_INTERFACE`, disable IPv6, disable seeding after
completion, prevent a completed hash check from entering seed mode, and cap
uploads during downloading to one byte per second. A host firewall kill switch
is still required: allow Torplex's torrent process only through the VPN interface
and allow the WireGuard endpoint itself through the physical interface. A VPN
does not grant rights to content; the intake rights attestation remains the
user's responsibility.

The dashboard checks that the configured interface exists and that Torplex's
own route uses it. When `TORPLEX_VPN_STATUS_URL` is configured, the status pill
also verifies provider egress and the swarm map follows the provider-reported
exit location. Peer streams terminate at that VPN exit, then one aggregate
encrypted-tunnel path connects the exit to the physical host coordinates from
`MAP_ORIGIN_LAT` and `MAP_ORIGIN_LON`.

Pending rows can be reordered from the dashboard with animated position changes. Moving one above an active transfer gracefully stops the displaced `aria2c` process, keeps its partial files, preserves its displayed progress, and resumes it later from the saved pieces. An item already in the organizing phase cannot be preempted.

When a download finishes, the worker:

1. Moves files from `staging/` into the configured Plex destination.
2. Applies configured ownership and modes.
3. Refreshes the matching Plex section.
4. Marks the item completed in `state.json`.

For a single-file torrent using the `moveRoot` strategy, Torplex creates the destination directory and preserves the downloaded file's original name and extension inside it.

If the media is organized successfully but Plex cannot refresh its section,
Torplex records a scan warning and still marks the item completed. This avoids
retrying a download whose staging files have already moved into the library.

## Running as Services

For a VM or home server, run the web app and worker as separate services.

Example web command:

```bash
cd /opt/torplex
set -a
source .env
set +a
bun build/index.js
```

Example worker command:

```bash
cd /opt/torplex
set -a
source .env
set +a
bun run-batch.ts
```

If you use systemd, create one service for each command so the dashboard can restart independently from the downloader.
Include `iproute2` and `procps` in the web service's `PATH`; the swarm map uses `ss` and `ps` to associate live sockets with torrent jobs.

## Development

```bash
bun install
bun run dev
```

Build check:

```bash
bun run check
bun run build
```

Live browser check:

```bash
bunx playwright install chromium
TORPLEX_E2E_URL=http://SERVER_IP:8787 \
TORPLEX_E2E_PASSWORD=your-password \
bun run test:e2e
```

Set `TORPLEX_E2E_REQUIRE_PEERS=1` when active downloads should also be required during the check, and
`TORPLEX_E2E_REQUIRE_MAPPED_ORIGIN=1` when physical-host geolocation must succeed. Set
`TORPLEX_E2E_REQUIRE_VPN=1` to require a verified VPN route and a distinct mapped relay.

## Security Notes

- Keep `AUTH_REQUIRED=true` for internet-reachable installs.
- Torrent upload APIs always require a valid password session.
- Pasted HTTP(S) URLs are fetched by the Torplex server, so keep the app behind authentication and use only sources you trust.
- Run Torplex behind HTTPS, a firewall, VPN, reverse proxy, or private network if the dashboard is reachable outside your LAN.
- Do not commit `.env`, `manifest.json`, torrent files, logs, or Plex tokens.
- Set `AUTH_COOKIE_SECRET` to a strong random value before enabling login.
- Keep `TORPLEX_REQUIRE_VPN=true`, configure `TORPLEX_VPN_INTERFACE`, and add a
  host-level kill switch before enabling Torplex on an internet connection.

## Troubleshooting

- **Dashboard says `AUTH_PASSWORD` is not configured:** set `AUTH_PASSWORD`, then restart the web app.
- **Login returns `Cross-site POST form submissions are forbidden`:** set `ORIGIN` to the exact URL origin shown in the browser (scheme, host, and port), then restart the web app.
- **Login works over HTTP but not HTTPS:** set `ORIGIN` to the public HTTPS origin and restart the web app.
- **Plex refresh fails:** set `PLEX_TOKEN` explicitly or make sure the worker can read `PLEX_PREFERENCES_PATH`.
- **Files organize but Plex cannot see them:** check `MEDIA_CHOWN`, `MEDIA_DIR_MODE`, `MEDIA_FILE_MODE`, and Plex library folder permissions.
- **No peer map data:** make sure `ss` and `ps` are installed and `aria2c` is running on the same host as the web app.
- **Downloads do not start after upload:** make sure `run-batch.ts` is running and watching the same `BATCH_DIR` as the web app.
- **Torrent networking is disabled:** connect the VPN interface named by `TORPLEX_VPN_INTERFACE`; Torplex intentionally fails closed while it is missing.
- **Pasted page URL returns a Cloudflare challenge:** open the page in a browser and paste its magnet link, or download and upload the `.torrent` file. Torplex does not bypass browser challenges.


### Tool-driven acquisition sessions

New requests use a Responses API tool loop with hosted web research and strict function schemas. Tool results (including failures) return to the model. Catalogs, mixed media, source searches, real torrent file inspection, explicit file-to-episode mappings, immediate queueing, additional Plex presentations, and follow-up manifest updates are separate tools. Server validation still controls actual media selection and normal-library destinations.

The AI must seal its researched scope and account for every released entry before the finish tool succeeds: already in Plex, queued, or explicitly unresolved. Unreleased entries are excluded. Finishing research is distinct from completed downloads or verified Plex coverage. There is no fixed two-review limit. Repeated steps without progress pause with an explanation rather than claiming success.

Requests persist in `ingest-requests.json`; complete tool transcripts, call IDs/results, candidates, inspections and research catalogs persist in `agent-sessions/<request-id>.json` with restricted permissions. Recent complete tool exchanges and durable manifest summaries bound model context without discarding the audit history. Idempotent queue IDs and reconciliation recover committed enqueues. After a process restart, saved tool work can be recovered, but another paid model call requires a new user message or **Resume AI**. Background reconciliation, Plex scans and additional-view creation make no AI calls. A new prompt can adopt and extend an existing manifest; the prior request is hidden only after the updated scope is sealed.

Custom shows are additional views under `WATCHTHROUGHS_DIR` (default `/media/plex/Watchthroughs`). Ordinary movie/show files remain in their normal libraries. The presentation worker hard-links readable verified media and captions, records stable slot mappings, requests a Plex scan, applies locked custom show/season/episode metadata, and reads that metadata back before reporting success. It never reassigns existing slots or overwrites different files. The watchthrough directory must be on the same filesystem as its sources. Existing hand-built watchthrough folders are preserved; a colliding presentation reports a block instead of taking them over. `PLEX_WATCHTHROUGH_SECTION_ID` may identify the corresponding show library; otherwise its configured location is discovered (or a separate Watchthroughs library is created on first use).

Existing pre-tool-loop requests retain their legacy behavior. New requests do not automatically grow their acquisition scope or start new AI sessions when more episodes air; submit a follow-up prompt or explicitly continue research.

### Conversation recovery and cost control

`conversation.json` stores the single transcript and durable user inbox. Agent journals retain structured tool calls, results, opaque reasoning, and consumed message IDs. The worker checkpoints consumption before acknowledging a message. New steering is read before dispatch; superseded calls receive explicit tool results without running. Context folding preserves user messages and the durable catalog. An interrupted paid response pauses for explicit continuation. Timers never start new AI research without an unread user message.

Source trials are limited to 10–90 seconds and 8–256 MiB (a soft transfer stop threshold), with graceful aria2 shutdown and retained piece state. Partial `ffprobe` results are evidence only for the sampled file; insufficient data is inconclusive. The normal post-download verification/import pipeline remains required. Transfer commands and replacement holds are applied by the runner; the web process does not rewrite live transfer state.

During user-triggered research, `register_fallbacks` can save up to eight ranked alternatives for a transfer. Each must already have an inspected manifest, a successful bounded trial that downloaded new bytes, compatible selected-file evidence, and mappings covering every original catalog entry. Unknown quality remains explicitly inconclusive; measured incompatibility rejects the source. The saved candidates, probe evidence, progress samples, and handoff attempts live in `approved-fallbacks/<request-id>.json`.

Background maintenance uses these saved alternatives without model calls, searches, or new trials. It can replace a failed source immediately, a transfer with no byte progress for ten continuous minutes, or one sustained below 16 KiB/s for ten minutes when an alternative measured at least five times faster and at least 128 KiB/s. Stale telemetry, inactive queue slots, user-paused/cancelled downloads, imports, and completed media do not trigger replacement. New user messages and active AI work take priority. Stopping AI leaves approved download maintenance available; pausing an individual download suspends its fallback monitoring.

Each alternative receives at most one durable attempt, recorded before dispatch. Recovery reconciles runner-owned handoff state rather than retrying an uncertain action. Replacement preserves the old partial data and can reuse the alternative's trial pieces; it never combines pieces from different torrents. If no unused tested alternative qualifies, the request reports that gap and waits for a user message instead of starting paid research.

Build with the project's Bun 1.4 toolchain. `bun ops/package-release.ts /path/to/release` packages the built UI/server plus a bundled runner so a deployment does not depend on the host's older framework/package-import support. Back up the application and runtime manifests before switching releases; never overwrite the runtime download directory with application artifacts.
