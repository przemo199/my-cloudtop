{ config, lib, pkgs, pkgsUnstable, ... }:

let
  repoDir = "/var/lib/cloudtop/repo";
  bunBin = "${pkgsUnstable.bun or pkgs.bun}/bin/bun";

  cloudtopAppDeploy = pkgs.writeShellScriptBin "cloudtop-app-deploy" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils pkgs.systemd pkgs.curl pkgs.nix (pkgsUnstable.bun or pkgs.bun) ]}:/run/current-system/sw/bin"
    if [ ! -f "${repoDir}/scripts/src/cloudtop-app-deploy.ts" ]; then
      echo "ERROR: ${repoDir}/scripts/src/cloudtop-app-deploy.ts not found (run cloudtop-nixos-sync first)." >&2
      exit 1
    fi
    exec ${bunBin} run "${repoDir}/scripts/src/cloudtop-app-deploy.ts" "$@"
  '';

  cloudtopAppSshGate = pkgs.writeShellScriptBin "cloudtop-app-ssh-gate" ''
    set -euo pipefail
    export PATH="${lib.makeBinPath [ pkgs.coreutils pkgs.nix (pkgsUnstable.bun or pkgs.bun) ]}:/run/wrappers/bin:/run/current-system/sw/bin"
    exec ${bunBin} run "${repoDir}/scripts/src/cloudtop-app-deploy.ts" --ssh-gate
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
      ConditionPathExists = "${repoDir}/scripts/src/cloudtop-app-deploy.ts";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "/run/current-system/sw/bin/cloudtop-app-deploy restore";
    };
  };
}
