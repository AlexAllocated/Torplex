#!/usr/bin/env python3
"""Add Prowlarr's own fail-closed VPN rules without changing Torplex rules."""
import argparse
import pwd
import subprocess


def run(args, *, check=True):
    return subprocess.run(args, check=check, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def apply(action, user, interface, table, priority):
    uid = str(pwd.getpwnam(user).pw_uid)
    chain = "TORPLEX-SOURCES"
    for family, iptables in [("-4", "iptables"), ("-6", "ip6tables")]:
        owner = ["OUTPUT", "-m", "owner", "--uid-owner", uid, "-j", chain]
        rule = ["priority", str(priority), "uidrange", f"{uid}-{uid}", "lookup", str(table)]
        if action == "up":
            # Establish the rejecting firewall path before adding the route.
            run([iptables, "-w", "-N", chain], check=False)
            rules = [["-m", "mark", "--mark", str(table), "-p", "udp", "-j", "ACCEPT"],
                     ["-o", "lo", "-j", "ACCEPT"], ["-o", interface, "-j", "ACCEPT"], ["-j", "REJECT"]]
            # WireGuard's encrypted outer packets retain the originating UID;
            # allow only its privileged fwmark over the physical interface.
            for args in reversed(rules):
                if run([iptables, "-w", "-C", chain, *args], check=False).returncode:
                    run([iptables, "-w", "-I", chain, "1", *args])
            if run([iptables, "-w", "-C", *owner], check=False).returncode:
                run([iptables, "-w", "-I", "OUTPUT", "1", *owner[1:]])
            run(["ip", family, "rule", "del", *rule], check=False)
            run(["ip", family, "rule", "add", *rule])
        else:
            # The dependent application is stopped first by systemd ordering.
            run(["ip", family, "rule", "del", *rule], check=False)
            while run([iptables, "-w", "-C", *owner], check=False).returncode == 0:
                run([iptables, "-w", "-D", *owner])
            run([iptables, "-w", "-F", chain], check=False)
            run([iptables, "-w", "-X", chain], check=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["up", "down"])
    parser.add_argument("--user", default="prowlarr")
    parser.add_argument("--interface", default="wg-torplex")
    parser.add_argument("--table", type=int, default=51820)
    parser.add_argument("--priority", type=int, default=1101)
    args = parser.parse_args()
    apply(args.action, args.user, args.interface, args.table, args.priority)
