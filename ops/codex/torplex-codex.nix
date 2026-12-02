{ config, lib, pkgs, ... }:
let
  cfg = config.services.torplexCodex;
  state = "/var/lib/torplex-ai";
  assets = ./.;
  policy = builtins.fromJSON (builtins.readFile ./service-policy.json);
  pinnedCodex = pkgs.stdenvNoCC.mkDerivation {
    pname = "torplex-codex";
    version = "0.163.0";
    src = pkgs.fetchurl {
      url = "https://github.com/openai/codex/releases/download/rust-v0.163.0/codex-package-aarch64-unknown-linux-musl.tar.gz";
      sha256 = "9d8ecf2d19d3e184877983902d6c85de48b3888dcb72c382a8a0c975845927fb";
    };
    sourceRoot = ".";
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      mkdir -p "$out"
      cp -R bin codex-path codex-resources codex-package.json "$out/"
      test -x "$out/bin/codex"
    '';
    meta.platforms = [ "aarch64-linux" ];
  };
  tools = pkgs.buildEnv {
    name = "torplex-codex-tools";
    paths = with pkgs; [ bash coreutils curl jq python3 ripgrep findutils gnugrep gnused gawk gnutar gzip unzip gitMinimal ffmpeg-headless bubblewrap ];
    pathsToLink = [ "/bin" ];
    ignoreCollisions = true;
  };
in {
  options.services.torplexCodex = {
    enable = lib.mkEnableOption "isolated subscription-backed Codex worker for Torplex";
    package = lib.mkOption { type = lib.types.package; default = pinnedCodex; };
    toolsPackage = lib.mkOption { type = lib.types.package; default = tools; };
    cliFile = lib.mkOption { type = lib.types.path; default = ./torplex; };
  };

  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = pkgs.stdenv.hostPlatform.system == "aarch64-linux";
      message = "The bundled Torplex Codex pin currently targets aarch64-linux.";
    }];
    users.groups.torplex-ai = {};
    users.users.torplex-ai = {
      isSystemUser = true;
      group = "torplex-ai";
      home = "${state}/home";
      description = "Isolated Torplex AI worker";
    };
    systemd.tmpfiles.rules = [
      "d /run/torplex-codex 0750 root torplex -"
      "d /run/torplex-ai 2750 torplex torplex-ai -"
    ];
    systemd.services.torplex-web = {
      wants = [ "torplex-codex.socket" ];
      after = [ "torplex-codex.socket" ];
      environment = {
        TORPLEX_AI_BACKEND = "codex";
        TORPLEX_CODEX_SOCKET = "/run/torplex-codex/app-server.sock";
        TORPLEX_CODEX_BROKER_SOCKET = "/run/torplex-ai/broker.sock";
        TORPLEX_CODEX_MODEL = "gpt-6.1-sol";
        CODEX_WORKSPACE = "/workspace";
      };
      serviceConfig = {
        SupplementaryGroups = [ "torplex-ai" ];
        UnsetEnvironment = [ "OPENAI_API_KEY" ];
      };
    };
    systemd.services.torplex-codex-prepare = {
      description = "Prepare isolated Torplex Codex filesystem";
      before = [ "torplex-codex.socket" ];
      after = [ "systemd-tmpfiles-setup.service" ];
      requiredBy = [ "torplex-codex.socket" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${pkgs.python3}/bin/python3 ${assets}/install-runtime.py --no-user --no-units --codex-package ${cfg.package} --tools ${cfg.toolsPackage} --ca-file ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt --cli ${cfg.cliFile}";
      };
      restartTriggers = [ assets cfg.package cfg.toolsPackage cfg.cliFile ];
    };
    systemd.sockets.torplex-codex = {
      description = "Private Torplex Codex app-server socket";
      wantedBy = [ "sockets.target" ];
      socketConfig = {
        ListenStream = "/run/torplex-codex/app-server.sock";
        Accept = true;
        SocketMode = "0660";
        SocketUser = "root";
        SocketGroup = "torplex";
        DirectoryMode = "0750";
        MaxConnections = 1;
        RemoveOnStop = true;
      };
    };
    systemd.services."torplex-codex@" = {
      description = "Isolated Torplex Codex connection";
      after = [ "network-online.target" ];
      serviceConfig = policy // {
        ExecStart = "/opt/codex/bin/codex app-server --listen stdio:// --strict-config";
        Environment = [
          "HOME=/home/torplex-ai" "CODEX_HOME=/codex" "SHELL=/bin/bash"
          "PATH=/bin:/tools/bin" "TMPDIR=/tmp" "LANG=C.UTF-8"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt"
          "CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt"
          "TORPLEX_BROKER_SOCKET=/run/torplex-ai/broker.sock"
        ];
        BindPaths = [ "${state}/home:/home/torplex-ai" "${state}/workspace:/workspace" "${state}/codex:/codex" ];
        BindReadOnlyPaths = [
          "/nix/store" "${cfg.package}:/opt/codex" "${cfg.toolsPackage}:/tools"
          "${state}/policy/config.toml:/codex/config.toml"
          "${state}/policy/AGENTS.md:/workspace/AGENTS.md"
          "/run/torplex-ai:/run/torplex-ai"
        ];
      };
    };
  };
}
