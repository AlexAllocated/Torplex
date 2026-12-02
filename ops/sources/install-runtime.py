#!/usr/bin/env python3
"""Add Prowlarr without switching NixOS or restarting existing services.

Requires an already realized Nix package. This intentionally does not create or
configure Usenet services. Credentials are generated locally and never printed.
"""
import argparse
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import subprocess
import tarfile
import time
import urllib.error
import urllib.request


def command(*args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs)


def write(path, content, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(content)
    tmp.chmod(mode)
    tmp.replace(path)


def pids():
    return {s: command("systemctl", "show", s, "--property=MainPID", "--value").stdout.strip()
            for s in ["plex", "torplex-web", "torplex-runner"]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", required=True)
    parser.add_argument("--nixos-root", default="/home/alex/pi-plex-nixos")
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise SystemExit("Run as root")
    package = Path(args.package).resolve(strict=True)
    if not str(package).startswith("/nix/store/") or not (package / "bin/Prowlarr").exists():
        raise SystemExit("Expected a realized Nix Prowlarr package")
    if any(Path(p).exists() for p in ["/etc/systemd/system/prowlarr.service", "/etc/systemd/system.attached/prowlarr.service"]):
        raise SystemExit("Prowlarr already installed; inspect before updating it")
    before = pids()
    source = Path(__file__).resolve().parent
    root = Path("/opt/torplex-sources")
    nixos = Path(args.nixos_root)
    backup = Path("/var/lib/torplex/operations") / ("sources-" + time.strftime("%Y%m%d-%H%M%S"))
    backup.mkdir(parents=True, mode=0o700)
    config = nixos / "configuration.nix"
    with tarfile.open(backup / "before.tar.gz", "w:gz") as archive:
        archive.add(config, arcname="configuration.nix")
        if (nixos / "torplex-sources").exists():
            archive.add(nixos / "torplex-sources", arcname="torplex-sources")
    write(backup / "pids.json", json.dumps(before), 0o600)
    shutil.copytree(source, root, dirs_exist_ok=True)
    shutil.copytree(source, nixos / "torplex-sources", dirs_exist_ok=True)
    current = config.read_text()
    marker = "imports = [ ./torplex-codex/torplex-codex.nix ];"
    if "./torplex-sources/torplex-sources.nix" not in current:
        if marker not in current:
            raise SystemExit("Unexpected NixOS imports; no configuration changed")
        current = current.replace(marker, "imports = [ ./torplex-codex/torplex-codex.nix ./torplex-sources/torplex-sources.nix ];\n\n  services.torplexSources.enable = true;", 1)
        write(config, current)
    write(root / "prowlarr.sysusers", 'u prowlarr - "Torplex source manager" /var/lib/prowlarr\n')
    command("systemd-sysusers", str(root / "prowlarr.sysusers"))
    account = pwd.getpwnam("prowlarr")
    state = Path("/var/lib/prowlarr")
    state.mkdir(exist_ok=True, mode=0o700)
    state.chmod(0o700)
    os.chown(state, account.pw_uid, account.pw_gid)
    secret = Path("/var/lib/torplex-source-secrets")
    secret.mkdir(exist_ok=True, mode=0o700)
    key = secrets.token_hex(16)
    write(secret / "prowlarr.env", "PROWLARR__AUTH__APIKEY=" + key + "\n", 0o600)
    write(secret / "torplex.env", "TORPLEX_PROWLARR_URL=http://127.0.0.1:9696\nTORPLEX_PROWLARR_API_KEY=" + key + "\n", 0o600)
    env = {
        "PROWLARR__SERVER__BINDADDRESS": "127.0.0.1", "PROWLARR__SERVER__PORT": "9696",
        "PROWLARR__APP__LAUNCHBROWSER": "false", "PROWLARR__AUTH__METHOD": "External",
        "PROWLARR__AUTH__REQUIRED": "Enabled", "PROWLARR__LOG__LEVEL": "info",
        "PROWLARR__LOG__ANALYTICSENABLED": "false", "PROWLARR__UPDATE__MECHANISM": "external",
        "PROWLARR__UPDATE__AUTOMATICALLY": "false", "HOME": "/var/lib/prowlarr",
    }
    policy = json.loads((source / "service-policy.json").read_text())
    directives = []
    for name, value in policy.items():
        if isinstance(value, bool):
            value = "yes" if value else "no"
        for item in value if isinstance(value, list) else [value]:
            directives.append(f"{name}={item}")
    app_unit = "\n".join([
        "[Unit]", "Description=Private Torplex Prowlarr source manager",
        "Requires=torplex-sources-network.service", "After=torplex-sources-network.service",
        "PartOf=torplex-vpn.service firewall.service", "[Service]", "Type=simple", "User=prowlarr", "Group=prowlarr",
        "StateDirectory=prowlarr", "StateDirectoryMode=0700", "Restart=on-failure", "RestartSec=5",
        f"ExecStart={package}/bin/Prowlarr -nobrowser -data=/var/lib/prowlarr",
        "EnvironmentFile=/var/lib/torplex-source-secrets/prowlarr.env",
        *[f'Environment="{name}={value}"' for name, value in env.items()],
        "BindReadOnlyPaths=/etc/torplex/nsswitch.conf:/etc/nsswitch.conf",
        "BindReadOnlyPaths=/etc/torplex/resolv.conf:/etc/resolv.conf", *directives,
        "[Install]", "WantedBy=multi-user.target", "",
    ])
    network_unit = "\n".join([
        "[Unit]", "Description=Private source manager VPN routing", "Requires=torplex-vpn.service",
        "After=torplex-vpn.service firewall.service", "PartOf=torplex-vpn.service firewall.service",
        "Before=prowlarr.service", "[Service]", "Type=oneshot", "RemainAfterExit=yes",
        "Environment=PATH=/run/current-system/sw/bin",
        f"ExecStart=/run/current-system/sw/bin/python3 {root}/network-policy.py up",
        f"ExecStop=/run/current-system/sw/bin/python3 {root}/network-policy.py down", "",
    ])
    units = root / "systemd"
    write(units / "prowlarr.service", app_unit)
    write(units / "torplex-sources-network.service", network_unit)
    command("systemd-analyze", "verify", str(units / "prowlarr.service"), str(units / "torplex-sources-network.service"))
    gcroot = Path("/nix/var/nix/gcroots/torplex-prowlarr")
    gcroot.unlink(missing_ok=True)
    gcroot.symlink_to(package)
    # NixOS owns /etc/systemd/system as an immutable store symlink. The attached
    # search path supports additive units until the declarative module is used.
    attached = Path("/etc/systemd/system.attached")
    attached.mkdir(exist_ok=True)
    for name in ["prowlarr.service", "torplex-sources-network.service"]:
        (attached / name).symlink_to(units / name)
    wants = attached / "multi-user.target.wants"
    wants.mkdir(exist_ok=True)
    (wants / "prowlarr.service").symlink_to(units / "prowlarr.service")
    command("systemctl", "daemon-reload")
    command("systemctl", "start", "prowlarr.service")
    result = None
    for _ in range(120):
        try:
            req = urllib.request.Request("http://127.0.0.1:9696/api/v1/system/status", headers={"X-Api-Key": key})
            result = json.load(urllib.request.urlopen(req, timeout=2))
            break
        except Exception:
            time.sleep(.5)
    if not result:
        command("systemctl", "stop", "prowlarr.service", "torplex-sources-network.service")
        raise SystemExit("Prowlarr did not become healthy; new services stopped. Existing services were not touched.")
    try:
        urllib.request.urlopen("http://127.0.0.1:9696/api/v1/system/status", timeout=3)
    except urllib.error.HTTPError as error:
        assert error.code == 401, "Unexpected unauthenticated API result"
    else:
        raise AssertionError("Unauthenticated API request was accepted")
    after = pids()
    assert before == after, "An existing service PID changed during installation"
    proof = {"version": result.get("version"), "apiAuthenticated": True, "existingPids": after, "backup": str(backup)}
    write(backup / "installed.json", json.dumps(proof, indent=2), 0o600)
    print(json.dumps(proof))


if __name__ == "__main__":
    main()
