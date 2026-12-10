{ config, pkgs, ... }:

let
  repoDir = "/var/lib/cloudtop/repo";
  secretsDir = "/run/cloudtop-secrets";
  # Official GitHub SSH Ed25519 host key (SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU)
  # Pinned in the read-only Nix store so root GitOps sync enforces StrictHostKeyChecking=yes.
  githubKnownHosts = pkgs.writeText "github-known-hosts" ''
    github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
  '';
in
{
  # 1. Fetch runtime secrets from OCI Vault via Instance Principal into RAM-only tmpfs (/run/cloudtop-secrets).
  # Zero static OCI API keys exist on disk.
  systemd.services.cloudtop-vault-sync = {
    description = "Sync runtime secrets from OCI Vault via Instance Principal";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    path = [ pkgs.bun pkgs.curl pkgs.coreutils ];
    unitConfig = {
      StartLimitBurst = 5;
      StartLimitIntervalSec = 300;
    };
    serviceConfig = {
      Type = "oneshot";
      UMask = "0077";
      Restart = "on-failure";
      RestartSec = "15s";
    };
    script = ''
      set -euo pipefail
      mkdir -p ${secretsDir}
      chmod 700 ${secretsDir}

      if [ -f "${repoDir}/scripts/src/oci-vault-sync.ts" ]; then
        cd "${repoDir}"
        if [ ! -d "${repoDir}/node_modules" ]; then
          bun install --frozen-lockfile --ignore-scripts || bun install --ignore-scripts
        fi
        OCI_VAULT_SECRETS_DIR="${secretsDir}" bun run "${repoDir}/scripts/src/oci-vault-sync.ts"
        exit 0
      fi

      # First-boot bootstrap before the repo has been cloned (enables private repos on boot #1):
      # install only oci-common + oci-secrets in a tiny scratch dir and fetch github-deploy-key.
      BOOT_DIR="/var/lib/cloudtop/vault-bootstrap"
      mkdir -p "$BOOT_DIR"
      if [ ! -d "$BOOT_DIR/node_modules/oci-secrets" ]; then
        cd "$BOOT_DIR"
        [ -f package.json ] || printf '{"private":true,"type":"module"}\n' > package.json
        bun add --ignore-scripts oci-common oci-secrets
      fi
      cd "$BOOT_DIR"
      bun -e '
        import fs from "node:fs";
        import * as common from "oci-common";
        import * as secrets from "oci-secrets";
        const imds = "http://169.254.169.254/opc/v2/instance/metadata";
        const h = { Authorization: "Bearer Oracle" };
        const vaultId = await fetch(imds + "/cloudtop_vault_id", { headers: h }).then(r => r.ok ? r.text() : "");
        const region = await fetch(imds + "/cloudtop_region", { headers: h }).then(r => r.ok ? r.text() : "");
        if (!vaultId.trim()) process.exit(0);
        const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
        const client = new secrets.SecretsClient({ authenticationDetailsProvider: provider });
        if (region.trim()) client.regionId = region.trim();
        try {
          const res = await client.getSecretBundleByName({ secretName: "github-deploy-key", vaultId: vaultId.trim() });
          const c = res.secretBundle?.secretBundleContent;
          if (c && "content" in c && c.content) {
            const val = Buffer.from(c.content, "base64").toString("utf8");
            fs.writeFileSync("${secretsDir}/github-deploy-key", val.endsWith("\n") ? val : val + "\n", { mode: 0o600 });
          }
        } catch {}
      '
    '';
  };

  systemd.timers.cloudtop-vault-sync = {
    description = "Periodic OCI Vault secret refresh";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "1m";
      OnUnitActiveSec = "30m";
      Unit = "cloudtop-vault-sync.service";
    };
  };

  # 2. Pull-based NixOS GitOps sync: pulls this repo from GitHub (public HTTPS or private SSH
  # via the optional OCI Vault github-deploy-key) and applies nixosConfigurations.cloudtop
  # whenever the nixos/ flake commit changes. No SSH keys needed in GitHub Actions.
  systemd.services.cloudtop-nixos-sync = {
    description = "Pull my-cloudtop repo from GitHub and apply NixOS flake changes";
    after = [ "network-online.target" "cloudtop-vault-sync.service" ];
    wants = [ "network-online.target" ];
    path = [
      pkgs.git
      pkgs.openssh
      pkgs.curl
      pkgs.coreutils
      pkgs.nixos-rebuild
      pkgs.nix
      pkgs.systemd
    ];
    serviceConfig = {
      Type = "oneshot";
    };
    script = ''
      set -euo pipefail

      IMDS="http://169.254.169.254/opc/v2/instance/metadata"
      REPO=$(curl -sf -H "Authorization: Bearer Oracle" "$IMDS/cloudtop_github_repo" || true)
      BRANCH=$(curl -sf -H "Authorization: Bearer Oracle" "$IMDS/cloudtop_github_branch" || echo "main")

      if [ -z "$REPO" ]; then
        echo "cloudtop_github_repo metadata not set; skipping NixOS sync."
        exit 0
      fi

      DEPLOY_KEY="${secretsDir}/github-deploy-key"
      if [ -s "$DEPLOY_KEY" ]; then
        chmod 600 "$DEPLOY_KEY"
        export GIT_SSH_COMMAND="ssh -i $DEPLOY_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${githubKnownHosts}"
        REMOTE_URL="git@github.com:$REPO.git"
      else
        REMOTE_URL="https://github.com/$REPO.git"
      fi

      mkdir -p "$(dirname "${repoDir}")"
      if [ ! -d "${repoDir}/.git" ]; then
        git clone --branch "$BRANCH" --single-branch "$REMOTE_URL" "${repoDir}"
        PREV_REV=""
      else
        git -C "${repoDir}" remote set-url origin "$REMOTE_URL"
        PREV_REV=$(git -C "${repoDir}" rev-parse HEAD)
        git -C "${repoDir}" fetch origin "$BRANCH"
        git -C "${repoDir}" reset --hard "origin/$BRANCH"
      fi

      NEW_REV=$(git -C "${repoDir}" rev-parse HEAD)
      if [ "$PREV_REV" = "$NEW_REV" ] && [ -f /var/lib/cloudtop/.last-applied-rev ] && [ "$(cat /var/lib/cloudtop/.last-applied-rev)" = "$NEW_REV" ]; then
        echo "Already at revision $NEW_REV; no NixOS rebuild needed."
        exit 0
      fi

      # Refresh all OCI Vault secrets (including komodo.env and restic.env) now that the repo
      # is cloned, BEFORE nixos-rebuild switch starts Komodo or backup timers on first boot.
      systemctl start cloudtop-vault-sync.service || true

      echo "Applying NixOS configuration from $REPO@$NEW_REV..."
      nixos-rebuild switch --flake "${repoDir}/nixos#cloudtop"
      printf '%s\n' "$NEW_REV" > /var/lib/cloudtop/.last-applied-rev
    '';
  };

  systemd.timers.cloudtop-nixos-sync = {
    description = "Pull NixOS flake updates from GitHub every 15 minutes";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "3m";
      OnUnitActiveSec = "15m";
      Unit = "cloudtop-nixos-sync.service";
    };
  };
}
