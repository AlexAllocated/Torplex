# Isolated Codex runtime

The Torplex web process connects to `/run/torplex-codex/app-server.sock` using the
normal app-server JSONL protocol. A socket-activated service runs stock Codex as
`torplex-ai` in a minimal root filesystem. The control socket itself is not mounted
inside that filesystem. Only the media operation broker directory is shared with
the worker. The service never receives Torplex's environment file or media-state
write access.

Native tools run under the managed `torplex` permissions profile. The workspace
and temporary directory are writable; the subscription login and connected-account
credential files under `/codex` are denied to tool processes. Other runtime files
are read-only to tools, allowing Codex's generated helper aliases to execute.
Codex itself can read and refresh its login. Managed requirements prevent switching
to a more permissive profile. Linux sandbox PID
namespaces prevent reading the parent app-server's files through `/proc`.

The service's cgroup IP policy denies loopback, RFC1918, carrier-grade NAT,
link-local, and all IPv6 routes, including globally addressed local networks.
Public IPv4 DNS and HTTPS remain available for research and OpenAI. This is enforced outside the AI's
instructions. Read-only Nix store packages supply the utilities; no system service
manager socket, Nix daemon socket, SSH key, or host home is mounted.
`AF_NETLINK` is available so bubblewrap can configure loopback in its own isolated
network namespace. The worker has no host network-administration capability, and
the cgroup IP policy still applies to its public network traffic.

## Installation

Keep this entire directory together. The installer requires:

- A full official ARM64 Codex package directory, with `bin/codex`, its code-mode
  host, and `codex-resources` (the bare Codex binary alone is insufficient).
- A tool environment directory containing `bin/bash`, `bin/python3`, `bin/curl`,
  `bin/jq`, core utilities, and optionally `ffprobe`, `rg`, and `bwrap`.
- The system CA bundle and the `torplex` CLI in this directory.

`install-runtime.py --codex-package DIR --tools DIR --ca-file FILE --cli FILE
--activate` prepares the runtime and starts only the new socket. It does not read
or copy credentials and does not restart Plex, Torplex, or the download runner.
The initial installer writes supplemental units to `/etc/systemd/system.attached`,
which avoids NixOS's read-only generated unit directory and yields precedence to
the declarative units after a rebuild. It starts the socket without changing enable
symlinks. Until the declarative rebuild, the web service's persistent supplemental
drop-in must have `Wants=torplex-codex.socket` to start the socket at boot.
Copy an authorized login separately to `/var/lib/torplex-ai/codex/auth.json`, owned
by `torplex-ai:torplex-ai` with mode `0600`; never add it to source control.

The Torplex web service needs `SupplementaryGroups=torplex-ai` to create its broker
socket with that group and mode `0660`. Start or restart that web service only after
the current AI turn has been stopped and durable state has been saved.

Import `torplex-codex.nix` from the Pi's NixOS configuration and set
`services.torplexCodex.enable = true` for subsequent declarative rebuilds. The module
pins Codex 0.163.0 and the full package checksum. Immediate activation records Nix
GC roots for Nix-store packages before the declarative rebuild owns them.

The app-server client must use `permissions: "torplex"`, `approvalPolicy: "never"`,
and must reject any permission expansion or unsupported client-side tool request.
It should not send legacy `sandbox` options alongside the named profile.

## Deployment acceptance checks

Before moving a live AI turn to this runtime, verify these independent layers:

1. `systemd-analyze verify` accepts the generated service and socket. Kernel cgroup
   BPF support is present; no service journal warning reports an ignored IP policy.
2. A native sandbox command can write `/workspace` and use `torplex tools`.
3. The same command cannot read `/codex/auth.json`, the Torplex environment file,
   or a host home, including through `/proc` aliases, and cannot access the
   app-server control socket. Do not print credentials while testing.
4. A native command cannot connect to known-live Pi loopback/LAN ports or
   link-local metadata services, while public HTTPS succeeds. A refused port
   alone does not prove the network policy; use a known-live endpoint.
5. The managed profile rejects a requested full-access or alternate profile.
6. `account/read` reports ChatGPT authentication without exposing tokens; a small
   AI turn completes using the configured model and the scoped broker.
7. Conversation stop, steering, and resume preserve the durable manifest/journal;
   completed and intentionally removed items remain excluded from downloads.

Do not fall back to unsandboxed execution, API-key billing, or a more permissive
profile when a check fails. Correct the runtime or report the precise blocker.

## Library management tools

The worker remains isolated; broad Plex/Torplex management is brokered through the
existing authenticated Unix socket. Library files are not mounted into the worker.
The backend supplies Plex credentials privately and restricts file operations to
configured media roots. This includes pre-existing fake chronological shows.
`plex_request` and `media_*` provide general library primitives; `forget_work`,
`remove_download`, `purge_work_probes`, and `detach_presentation` keep Torplex state
consistent with user-requested changes. Durable receipts make mutation retries
explicit; ambiguous outcomes require inspection rather than blind repetition.

Ship the updated root-owned `policy/AGENTS.md` alongside the web build. Keep the
Codex permission profile, denied credential paths, namespace and host service
isolation unchanged. Management tasks use `finish_management` with read-back call
IDs; acquisition completeness continues to use the existing `finish` contract.
