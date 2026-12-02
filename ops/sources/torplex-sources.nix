{ config, lib, pkgs, ... }:
let
  cfg = config.services.torplexSources;
  policy = builtins.fromJSON (builtins.readFile ./service-policy.json);
  networkArgs = "--interface ${lib.escapeShellArg cfg.vpnInterface} --table ${toString cfg.vpnTable} --priority ${toString cfg.routePriority}";
in {
  options.services.torplexSources = {
    enable = lib.mkEnableOption "private Prowlarr source manager for Torplex";
    vpnInterface = lib.mkOption { type = lib.types.str; default = "wg-torplex"; };
    vpnTable = lib.mkOption { type = lib.types.ints.positive; default = 51820; };
    routePriority = lib.mkOption { type = lib.types.ints.positive; default = 1101; };
  };
  config = lib.mkIf cfg.enable {
    users.groups.prowlarr = {};
    users.users.prowlarr = { isSystemUser = true; group = "prowlarr"; home = "/var/lib/prowlarr"; };
    services.prowlarr = {
      enable = true;
      openFirewall = false;
      environmentFiles = [ "/var/lib/torplex-source-secrets/prowlarr.env" ];
      settings = {
        server = { bindaddress = "127.0.0.1"; port = 9696; };
        app.launchbrowser = false;
        auth = { method = "External"; required = "Enabled"; };
        log = { level = "info"; analyticsEnabled = false; };
        update = { mechanism = "external"; automatically = false; };
      };
    };
    systemd.services.torplex-sources-network = {
      description = "Private source manager VPN routing";
      requires = [ "torplex-vpn.service" ];
      after = [ "torplex-vpn.service" "firewall.service" ];
      partOf = [ "torplex-vpn.service" "firewall.service" ];
      before = [ "prowlarr.service" ];
      path = [ pkgs.iproute2 pkgs.iptables ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${pkgs.python3}/bin/python3 ${./network-policy.py} up ${networkArgs}";
        ExecStop = "${pkgs.python3}/bin/python3 ${./network-policy.py} down ${networkArgs}";
      };
    };
    systemd.services.prowlarr = {
      requires = [ "torplex-sources-network.service" ];
      after = [ "torplex-sources-network.service" ];
      partOf = [ "torplex-vpn.service" "firewall.service" ];
      serviceConfig = policy // {
        DynamicUser = lib.mkForce false;
        User = "prowlarr";
        Group = "prowlarr";
        StateDirectoryMode = "0700";
        RestartSec = 5;
        BindReadOnlyPaths = [
          "/etc/torplex/nsswitch.conf:/etc/nsswitch.conf"
          "/etc/torplex/resolv.conf:/etc/resolv.conf"
        ];
      };
    };
    # The existing Torplex services consume this file on their next controlled
    # deployment; installing Prowlarr itself never restarts them.
    systemd.services.torplex-web.serviceConfig.EnvironmentFile = lib.mkAfter [ "/var/lib/torplex-source-secrets/torplex.env" ];
    systemd.services.torplex-runner.serviceConfig.EnvironmentFile = lib.mkAfter [ "/var/lib/torplex-source-secrets/torplex.env" ];
  };
}
