#!/usr/bin/env python3
"""Install only the isolated Codex runtime. Does not read/copy login credentials.

The same assets are consumed by torplex-codex.nix for the next declarative rebuild.
Activate this socket separately from Torplex, Plex, and the download runner.
"""
import argparse
import grp
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess

ASSETS = Path(__file__).resolve().parent
STATE = Path('/var/lib/torplex-ai')
ROOT = STATE / 'root'


def run(*args):
    subprocess.run(args, check=True)


def write(path, contents, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        path.unlink()
    path.write_text(contents)
    path.chmod(mode)


def directory(path, mode, uid=0, gid=0):
    path.mkdir(parents=True, exist_ok=True)
    path.chmod(mode)
    os.chown(path, uid, gid)


def symlink(target, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or path.exists():
        path.unlink()
    path.symlink_to(target)


def service_settings(args):
    settings = json.loads((ASSETS / 'service-policy.json').read_text())
    settings['ExecStart'] = '/opt/codex/bin/codex app-server --listen stdio:// --strict-config'
    settings['Environment'] = [
        'HOME=/home/torplex-ai', 'CODEX_HOME=/codex', 'SHELL=/bin/bash',
        'PATH=/bin:/tools/bin', 'TMPDIR=/tmp', 'LANG=C.UTF-8',
        'SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt',
        'CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt',
        'TORPLEX_BROKER_SOCKET=/run/torplex-ai/broker.sock',
    ]
    settings['BindPaths'] = [
        f'{STATE}/home:/home/torplex-ai',
        f'{STATE}/workspace:/workspace',
        f'{STATE}/codex:/codex',
    ]
    # Bind the broker directory, not an individual inode: Torplex recreates its socket
    # on restart, and a file bind would otherwise retain a dead socket indefinitely.
    settings['BindReadOnlyPaths'] = [
        '/nix/store',
        f'{args.codex_package}:/opt/codex',
        f'{args.tools}:/tools',
        f'{STATE}/policy/config.toml:/codex/config.toml',
        f'{STATE}/policy/AGENTS.md:/workspace/AGENTS.md',
        '/run/torplex-ai:/run/torplex-ai',
    ]
    return settings


def render_settings(settings):
    lines = []
    for key, value in settings.items():
        values = value if isinstance(value, list) else [value]
        for item in values:
            if isinstance(item, bool):
                item = 'yes' if item else 'no'
            lines.append(f'{key}={item}')
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex-package', required=True, type=Path)
    parser.add_argument('--tools', required=True, type=Path, help='Directory containing bin/bash, curl, jq, python3, etc.')
    parser.add_argument('--ca-file', required=True, type=Path)
    parser.add_argument('--cli', required=True, type=Path, help='Torplex CLI executable, installed into isolated /bin/torplex')
    parser.add_argument('--no-user', action='store_true', help='NixOS has already created the account')
    parser.add_argument('--no-units', action='store_true', help='Prepare directories; NixOS owns service definitions')
    parser.add_argument('--unit-dir', type=Path, default=Path('/etc/systemd/system.attached'), help='Persistent supplemental unit path; declarative NixOS units take precedence')
    parser.add_argument('--activate', action='store_true', help='Start socket after preparation; no other service is restarted or enabled')
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run as root; this installer writes root-owned service policy')
    for item in (args.codex_package / 'bin/codex', args.tools / 'bin/bash', args.ca_file, args.cli):
        if not item.exists():
            parser.error(f'Required runtime asset does not exist: {item}')
    for item in (args.codex_package, args.tools, args.ca_file, args.cli):
        if any(c.isspace() for c in str(item)) or ':' in str(item):
            parser.error('Runtime asset paths must not contain whitespace or colons')

    if not args.no_user:
        try:
            grp.getgrnam('torplex-ai')
        except KeyError:
            run('groupadd', '--system', 'torplex-ai')
        try:
            pwd.getpwnam('torplex-ai')
        except KeyError:
            run('useradd', '--system', '--gid', 'torplex-ai', '--home-dir', str(STATE / 'home'), '--shell', '/sbin/nologin', 'torplex-ai')
    user = pwd.getpwnam('torplex-ai')
    directory(STATE, 0o755)
    directory(ROOT, 0o755)
    for name in ('home', 'workspace', 'codex'):
        directory(STATE / name, 0o700, user.pw_uid, user.pw_gid)
    directory(STATE / 'policy', 0o755)
    for rel in ('bin', 'usr/bin', 'etc/codex', 'etc/ssl/certs', 'home/torplex-ai', 'workspace', 'codex', 'opt/codex', 'tools', 'nix/store', 'run/torplex-ai', 'proc', 'dev', 'tmp'):
        directory(ROOT / rel, 0o1777 if rel == 'tmp' else 0o755)
    directory(Path('/run/torplex-ai'), 0o2750, pwd.getpwnam('torplex').pw_uid, user.pw_gid)
    directory(Path('/run/torplex-codex'), 0o750, 0, grp.getgrnam('torplex').gr_gid)
    write(ROOT / 'etc/passwd', f'root:x:0:0:root:/root:/bin/false\ntorplex-ai:x:{user.pw_uid}:{user.pw_gid}:Torplex AI:/home/torplex-ai:/bin/bash\n')
    write(ROOT / 'etc/group', f'root:x:0:\ntorplex-ai:x:{user.pw_gid}:\n')
    write(ROOT / 'etc/nsswitch.conf', 'passwd: files\ngroup: files\nhosts: files dns\n')
    write(ROOT / 'etc/hosts', '127.0.0.1 localhost\n::1 localhost\n')
    write(ROOT / 'etc/resolv.conf', 'nameserver 1.1.1.1\nnameserver 9.9.9.9\noptions timeout:2 attempts:2\n')
    shutil.copyfile(args.ca_file, ROOT / 'etc/ssl/certs/ca-certificates.crt')
    for name in ('config.toml', 'AGENTS.md'):
        shutil.copyfile(ASSETS / name, STATE / 'policy' / name)
        (STATE / 'policy' / name).chmod(0o644)
    shutil.copyfile(ASSETS / 'requirements.toml', ROOT / 'etc/codex/requirements.toml')
    (ROOT / 'etc/codex/requirements.toml').chmod(0o644)
    # All utilities resolve through the read-only tool environment; the media CLI is
    # a root-owned script. No host application configuration or state is mounted.
    for executable in (args.tools / 'bin').iterdir():
        symlink(f'/tools/bin/{executable.name}', ROOT / 'bin' / executable.name)
    symlink('/bin/env', ROOT / 'usr/bin/env')
    shutil.copyfile(args.cli, ROOT / 'bin/torplex')
    (ROOT / 'bin/torplex').chmod(0o755)

    if not args.no_units:
        write(args.unit_dir / 'torplex-codex@.service',
              '[Unit]\nDescription=Isolated Torplex Codex connection\nAfter=network-online.target\n\n[Service]\n' + render_settings(service_settings(args)))
        write(args.unit_dir / 'torplex-codex.socket',
              '[Unit]\nDescription=Private Torplex Codex app-server socket\n\n[Socket]\n'
              'ListenStream=/run/torplex-codex/app-server.sock\nAccept=yes\nSocketMode=0660\n'
              'SocketUser=root\nSocketGroup=torplex\nDirectoryMode=0750\nMaxConnections=1\nRemoveOnStop=yes\n\n'
              '[Install]\nWantedBy=sockets.target\n')
        write(Path('/etc/tmpfiles.d/torplex-codex.conf'),
              'd /run/torplex-codex 0750 root torplex -\nd /run/torplex-ai 2750 torplex torplex-ai -\n')
        run('systemctl', 'daemon-reload')
        # Preserve tool/package closures until the declarative NixOS module owns
        # them. Existing service paths alone are not Nix garbage-collection roots.
        gcroots = Path('/nix/var/nix/gcroots/torplex-codex')
        gcroots.mkdir(parents=True, exist_ok=True)
        runtime_paths = [('tools', args.tools), ('codex', args.codex_package), ('ca', args.ca_file)]
        runtime_paths.extend((f'tool-{p.name}', p) for p in (args.tools / 'bin').iterdir())
        for name, path in runtime_paths:
            parts = path.resolve().parts
            if len(parts) >= 4 and parts[:3] == ('/', 'nix', 'store'):
                symlink(Path(*parts[:4]), gcroots / name)
    if args.activate:
        run('systemctl', 'start', 'torplex-codex.socket')
    print(json.dumps({'prepared': True, 'activated': args.activate, 'authCopied': False, 'stateDirectory': str(STATE)}))


if __name__ == '__main__':
    main()
