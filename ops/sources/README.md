# Private source manager

Prowlarr manages supported, working search providers. Torplex still selects,
inspects and downloads releases, and retains explicit Nova fallbacks where
Prowlarr support or live access is missing. No Prowlarr download clients are
configured. The profile enables interactive searches only; there is no RSS or
automatic-search acquisition loop. Usenet was deferred and is not installed.

The Pi uses its existing pinned NixOS package, Prowlarr 2.4.0.5397. Public
definitions update through Prowlarr. `torplex-sources.nix` is copied into the
Pi's `/home/alex/pi-plex-nixos/torplex-sources/` and imported by its existing
configuration. No whole-system switch is required for the initial rollout.

## Isolation

- API listens only on `127.0.0.1:9696` and requires its generated key.
- Prowlarr uses a separate system account, private state, and cannot read media,
  Torplex state or credentials, Codex state, or Plex state.
- Its own `TORPLEX-SOURCES` firewall chain and UID routing rule use the existing
  `wg-torplex` tunnel and table 51820. The service can use loopback and the VPN;
  direct WAN traffic is rejected. The privileged WireGuard outer-packet mark
  is permitted so the encrypted tunnel packets can leave the physical adapter.
- The helper never flushes existing `TORPLEX-OUT` or WireGuard rules. Stopping the
  new network unit first stops its dependent Prowlarr service.
- Credentials remain in root-only `/var/lib/torplex-source-secrets/`. The
  separate `prowlarr.env` and `torplex.env` files are read by systemd. Do not
  print them or place their contents in the Nix store or repository.

## Initial deployment

Realize the package from the Pi's pinned nixpkgs, then run the installer with
`--package /nix/store/<realized-prowlarr-package>` as root. The helper snapshots
the existing NixOS configuration and existing service PIDs, creates only the
new service and routing unit, validates authenticated and unauthenticated API
access, and confirms Plex, Torplex web, and the runner PIDs stayed unchanged.
Supplemental units live in `/etc/systemd/system.attached`, because NixOS owns
the immutable `/etc/systemd/system` tree. The Nix module takes precedence on a
future system activation. A GC root keeps the additive package available.

`configure-indexers.py` configures only the reviewed source names and performs
bounded searches, with two concurrent requests and no downloads. Failed
providers are saved disabled. A provider returning zero search results while
entering failure cooldown is reported as a failed source, not an empty catalog.
Re-enabling disabled providers is an explicit maintenance step after a
successful test.

For the controlled Torplex web deployment, add
`EnvironmentFile=/var/lib/torplex-source-secrets/torplex.env` to its service.
This file includes `TORPLEX_PROWLARR_URL`, `TORPLEX_PROWLARR_API_KEY`, the
explicit `TORPLEX_PROWLARR_FALLBACK_PLUGINS` list, and a
`TORPLEX_SEARCH_GENERATION` value to invalidate old provider caches. The
declarative module also adds the same environment file for future rebuilds.

## Verification on 2026-10-25

Search: **Halloween Baking Championship**. Counts are raw provider results;
they do not establish source completeness, quality, unique coverage, or seed
availability.

| Provider | State | Result |
| --- | --- | --- |
| Torrent Downloads | Active in Prowlarr | 50 results |
| LimeTorrents | Active in Prowlarr | 40 results |
| The Pirate Bay | Active in Prowlarr | 100 results |
| TorrentsCSV | Active in Prowlarr | 22 results |
| 1337x | Saved disabled | Primary domain Cloudflare blocked; official alternate returned HTTP 403 |
| EZTV | Saved disabled; Nova retained | Both tested official domains Cloudflare blocked |
| TorrentProject2 | Saved disabled; Nova retained | Provider setup passed; search failed and entered cooldown |
| SolidTorrents, TorLock | Nova retained | Not present among installed Prowlarr definitions |

The deployed Torplex search wrapper subsequently returned **198 distinct candidate
hashes** across the four working managed sources and successfully resolved a
Torrent Downloads proxy link to its magnet. TorrentsCSV hash-only results are
supported. The combined legacy Nova fallback timed out during this check and
is not counted among the verified working sources. These were search/metadata
checks only; no new media download was started. The existing acquisition had
already reached its AI turn limit and remains paused with progress preserved.

Live evidence is stored privately at
`/var/lib/torplex/operations/prowlarr-source-health.json`. The initial service
backup is under `/var/lib/torplex/operations/sources-20261025-210812/`.
Verified: API without key returns 401; listener is loopback only; Prowlarr's
public traffic uses the VPN; forcing a physical-interface request is rejected;
Prowlarr cannot read Torplex's credential file. Plex and download runner stayed
running throughout installation.

FlareSolverr was assessed but not installed. The pinned 3.5.0 package supports
ARM64 and would fetch 329.6 MiB / add 1.0 GiB of dependencies on this Pi. It
launches a browser for each request, and current upstream reports still show
1337x challenges timing out. A future experiment should use the same VPN,
loopback-only access, one browser request at a time, RAM-backed temporary
profiles, a hard timeout, and actual successful search results before enabling
1337x. See the [project README](https://github.com/FlareSolverr/FlareSolverr) and
[upstream October report](https://github.com/FlareSolverr/FlareSolverr/issues/1794).

## Recovery

Stop only `prowlarr.service` and `torplex-sources-network.service` to remove the
new routing rules. Remove their supplemental unit links and Prowlarr's
`multi-user.target.wants` link, then reload systemd. Restore only the backed-up
NixOS configuration if reverting its import; preserve subsequent edits. Keep
the new Prowlarr state and secrets for recovery unless removal is intentional.
Torplex's service environment and application rollback belong to its separate
checkpointed deployment; do not restart Plex, the runner or the VPN to undo
this source manager.

References: [Prowlarr definitions](https://github.com/Prowlarr/Indexers),
[Prowlarr NixOS module](https://github.com/NixOS/nixpkgs/blob/nixos-26.05/nixos/modules/services/misc/servarr/prowlarr.nix).
