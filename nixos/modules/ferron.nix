{ config, lib, pkgs, pkgsUnstable, ... }:

let
  ferronPkg = pkgsUnstable.ferron or pkgs.ferron;
in
{
  # Dedicated unprivileged system account for Ferron (Rust HTTP/HTTPS reverse proxy)
  users.groups.ferron = { };
  users.users.ferron = {
    isSystemUser = true;
    group = "ferron";
    description = "Ferron reverse proxy service user";
    home = "/data/ferron";
    createHome = false;
  };

  # Persist ACME/Let's Encrypt certificates and dynamic app site configs on the 120 GB /data volume
  # so OS rebuilds and VM replacements never lose certs or route definitions.
  systemd.tmpfiles.rules = [
    "d /data/ferron 0750 ferron ferron -"
    "d /data/ferron/acme 0700 ferron ferron -"
    "d /data/apps/.ferron 0755 root ferron -"
    "d /data/apps/.ferron/sites 0755 root ferron -"
  ];

  # Base Ferron 2.8 KDL configuration. Per-app sites are managed independently in
  # /data/apps/.ferron/sites/*.kdl by cloudtop-app-deploy and reloaded via SIGHUP.
  environment.etc."ferron/ferron.kdl".text = ''
    // Managed declaratively by my-cloudtop (nixos/modules/ferron.nix).
    // Per-app virtual hosts live in /data/apps/.ferron/sites/*.kdl and are reloaded via SIGHUP.
    globals {
      default_http_port 80
      default_https_port 443
    }

    include "/data/apps/.ferron/sites/*.kdl"
  '';

  # Open HTTP/HTTPS (80/443) and optional IP+port app range (8080-8099) on the NixOS host firewall.
  # Public internet ingress remains gated at the OCI NSG layer by CLOUDTOP_EXPOSE_WEB and CLOUDTOP_EXPOSE_APP_PORTS,
  # and nothing listens on 8080-8099 unless an app explicitly configures publicPort in cloudtop-app.json.
  networking.firewall.allowedTCPPorts = [
    80
    443
  ];
  networking.firewall.allowedTCPPortRanges = [
    { from = 8080; to = 8099; }
  ];

  # Ferron stays dormant until at least one public app site config is deployed.
  # cloudtop-app-deploy invokes `systemctl reload-or-restart cloudtop-ferron.service`,
  # which starts Ferron on the first app and sends SIGHUP (zero-downtime reload) thereafter.
  systemd.services.cloudtop-ferron = {
    description = "Ferron Rust reverse proxy with automatic HTTPS for public Cloudtop apps";
    after = [
      "network-online.target"
      "data.mount"
      "cloudtop-apps-restore.service"
    ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig = {
      RequiresMountsFor = "/data";
      ConditionPathExistsGlob = "/data/apps/.ferron/sites/*.kdl";
    };
    serviceConfig = {
      Type = "simple";
      User = "ferron";
      Group = "ferron";
      Environment = [ "XDG_DATA_HOME=/data/ferron" ];
      ExecStart = "${ferronPkg}/bin/ferron -c /etc/ferron/ferron.kdl --config-adapter kdl";
      ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
      Restart = "on-failure";
      RestartSec = "5s";
      AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ];
      CapabilityBoundingSet = [ "CAP_NET_BIND_SERVICE" ];
      NoNewPrivileges = true;
      PrivateTmp = true;
      PrivateDevices = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      ProtectClock = true;
      ProtectKernelLogs = true;
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      ProtectControlGroups = true;
      ProtectProc = "invisible";
      ProcSubset = "pid";
      RestrictSUIDSGID = true;
      RestrictRealtime = true;
      LockPersonality = true;
      RestrictNamespaces = true;
      SystemCallArchitectures = "native";
      ReadWritePaths = [ "/data/ferron" ];
      LimitNOFILE = 65536;
    };
  };
}
