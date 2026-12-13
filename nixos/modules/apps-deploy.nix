{ config, lib, pkgs, pkgsUnstable, ... }:

let
  bunBin = "${pkgsUnstable.bun or pkgs.bun}/bin/bun";
  # Zero-dependency TypeScript deployer & SSH gate baked immutably into /nix/store.
  # Never reads the mutable git checkout or node_modules at runtime (survives UMask=0077 & rolls back with NixOS).
  appDeployScript = ../scripts/cloudtop-app-deploy.ts;

  cloudtopAppDeploy = pkgs.writeShellScriptBin "cloudtop-app-deploy" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils pkgs.systemd pkgs.curl pkgs.nix (pkgsUnstable.bun or pkgs.bun) ]}:/run/current-system/sw/bin"
    exec ${bunBin} run "${appDeployScript}" "$@"
  '';

  cloudtopAppSshGate = pkgs.writeShellScriptBin "cloudtop-app-ssh-gate" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils pkgs.nix (pkgsUnstable.bun or pkgs.bun) ]}:/run/wrappers/bin:/run/current-system/sw/bin"
    exec ${bunBin} run "${appDeployScript}" --ssh-gate
  '';
in
{
  # Unprivileged runtime user for deployed public apps.
  # Individual app units isolate each app's state via TemporaryFileSystem=/data/apps + BindPaths=/data/apps/<name>/state.
  users.groups.cloudtop-apps = { };
  users.users.cloudtop-apps = {
    isSystemUser = true;
    group = "cloudtop-apps";
    description = "Unprivileged runtime user for deployed Cloudtop apps";
    home = "/data/apps";
    createHome = false;
  };

  # Restricted CI push account used exclusively by `nix copy` + `cloudtop-app-deploy`.
  users.groups.appdeploy = { };
  users.users.appdeploy = {
    isSystemUser = true;
    group = "appdeploy";
    description = "Restricted SSH user for CI app deployments";
    home = "/var/lib/cloudtop/appdeploy";
    createHome = true;
    shell = pkgs.bashInteractive;
  };

  # Allow `nix copy --to ssh://appdeploy@<host>` to upload built app closures into /nix/store.
  nix.settings.trusted-users = [
    "root"
    "@wheel"
    "appdeploy"
  ];

  # Persistent GC roots directory so weekly `nix.gc` never deletes active or rollback app closures.
  systemd.tmpfiles.rules = [
    "d /nix/var/nix/gcroots/cloudtop-apps 0755 root root -"
    "d /run/cloudtop-secrets/apps 0700 root root -"
  ];

  environment.systemPackages = [
    cloudtopAppDeploy
    cloudtopAppSshGate
  ];

  # Lock `appdeploy` down at sshd level: no shell, no TTY, no forwarding, ForceCommand gate only.
  # Public keys come from OCI Vault secret `app-deploy-pubkey` synced into RAM-only tmpfs.
  services.openssh.extraConfig = ''
    Match User appdeploy
      AuthorizedKeysFile /run/cloudtop-secrets/app-deploy-authorized-keys
      ForceCommand /run/current-system/sw/bin/cloudtop-app-ssh-gate
      AllowTcpForwarding no
      AllowAgentForwarding no
      X11Forwarding no
      PermitTunnel no
      PermitTTY no
  '';

  # Narrowest possible sudo privilege: `appdeploy` can ONLY invoke the Nix-store-pinned
  # `cloudtop-app-deploy` wrapper (validated first by `cloudtop-app-ssh-gate`).
  security.sudo.extraRules = [
    {
      users = [ "appdeploy" ];
      commands = [
        {
          command = "/run/current-system/sw/bin/cloudtop-app-deploy";
          options = [ "NOPASSWD" ];
        }
      ];
    }
  ];

  # Host-level egress firewall for public apps, Ferron, and the restricted CI deploy user:
  # 1. Block OCI Instance Metadata Service (169.254.169.254:80 and all non-DNS link-local traffic)
  #    so compromised apps or proxy processes cannot steal Instance Principal credentials / Vault secrets,
  #    while preserving OCI VCN DNS (169.254.169.254 UDP/TCP port 53).
  # 2. Block outbound TCP SYN on loopback (IPv4 + IPv6) for `cloudtop-apps` and `appdeploy` so
  #    compromised apps cannot reach host-private localhost services (T3 Code :3773, Komodo :9120,
  #    XRDP :3389, cloudflared, sshd :22) or sibling apps' internal endpoints.
  networking.firewall = {
    extraCommands = ''
      iptables -N CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      iptables -F CLOUDTOP-APP-OUTPUT

      for uid in cloudtop-apps ferron appdeploy; do
        if ${pkgs.coreutils}/bin/id -u "$uid" >/dev/null 2>&1; then
          iptables -A CLOUDTOP-APP-OUTPUT -m owner --uid-owner "$uid" -d 169.254.169.254/32 -p udp --dport 53 -j RETURN
          iptables -A CLOUDTOP-APP-OUTPUT -m owner --uid-owner "$uid" -d 169.254.169.254/32 -p tcp --dport 53 -j RETURN
          iptables -A CLOUDTOP-APP-OUTPUT -m owner --uid-owner "$uid" -d 169.254.0.0/16 -j REJECT --reject-with icmp-net-prohibited
        fi
      done

      for uid in cloudtop-apps appdeploy; do
        if ${pkgs.coreutils}/bin/id -u "$uid" >/dev/null 2>&1; then
          iptables -A CLOUDTOP-APP-OUTPUT -o lo -m owner --uid-owner "$uid" -p tcp --syn -j REJECT --reject-with tcp-reset
        fi
      done

      iptables -C OUTPUT -j CLOUDTOP-APP-OUTPUT 2>/dev/null || iptables -I OUTPUT 1 -j CLOUDTOP-APP-OUTPUT

      ip6tables -N CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      ip6tables -F CLOUDTOP-APP-OUTPUT

      for uid in cloudtop-apps appdeploy; do
        if ${pkgs.coreutils}/bin/id -u "$uid" >/dev/null 2>&1; then
          ip6tables -A CLOUDTOP-APP-OUTPUT -o lo -m owner --uid-owner "$uid" -p tcp --syn -j REJECT --reject-with tcp-reset
        fi
      done

      ip6tables -C OUTPUT -j CLOUDTOP-APP-OUTPUT 2>/dev/null || ip6tables -I OUTPUT 1 -j CLOUDTOP-APP-OUTPUT
    '';
    extraStopCommands = ''
      iptables -D OUTPUT -j CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      iptables -F CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      iptables -X CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      ip6tables -D OUTPUT -j CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      ip6tables -F CLOUDTOP-APP-OUTPUT 2>/dev/null || true
      ip6tables -X CLOUDTOP-APP-OUTPUT 2>/dev/null || true
    '';
  };

  # Rehydrate dynamic app runtime units in /run/systemd/system/ after reboot.
  # Idempotent: if an app's runtime unit is already active with identical config, it is NOT restarted.
  systemd.services.cloudtop-apps-restore = {
    description = "Restore deployed Cloudtop apps into /run/systemd/system after boot";
    after = [
      "network-online.target"
      "data.mount"
      "cloudtop-vault-sync.service"
    ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig = {
      RequiresMountsFor = "/data";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "/run/current-system/sw/bin/cloudtop-app-deploy restore";
    };
  };
}
