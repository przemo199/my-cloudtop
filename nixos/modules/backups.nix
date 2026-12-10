{ config, pkgs, ... }:

{
  # Daily encrypted restic backups of /data to your Always Free OCI Object Storage bucket.
  # Reads AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, RESTIC_PASSWORD, and RESTIC_REPOSITORY
  # from /run/cloudtop-secrets/restic.env (synced from OCI Vault via Instance Principal).
  systemd.services.cloudtop-restic-backup = {
    description = "Daily encrypted restic backup of /data to OCI Object Storage";
    after = [ "network-online.target" "data.mount" "cloudtop-vault-sync.service" ];
    wants = [ "network-online.target" ];
    unitConfig.RequiresMountsFor = "/data";
    path = [ pkgs.restic pkgs.curl pkgs.coreutils ];
    serviceConfig = {
      Type = "oneshot";
      Nice = 10;
      IOSchedulingClass = "idle";
    };
    script = ''
      set -euo pipefail

      ENV_FILE="/run/cloudtop-secrets/restic.env"
      if [ ! -s "$ENV_FILE" ]; then
        echo "No $ENV_FILE found (configure OCI Vault secret 'restic-env' to enable backups); skipping."
        exit 0
      fi

      set -a
      . "$ENV_FILE"
      set +a

      # Derive S3-compatible OCI Object Storage repository URL automatically from Instance Metadata if unset
      if [ -z "''${RESTIC_REPOSITORY:-}" ]; then
        IMDS="http://169.254.169.254/opc/v2/instance/metadata"
        NS=$(curl -sf -H "Authorization: Bearer Oracle" "$IMDS/cloudtop_namespace")
        REGION=$(curl -sf -H "Authorization: Bearer Oracle" "$IMDS/cloudtop_region")
        BUCKET=$(curl -sf -H "Authorization: Bearer Oracle" "$IMDS/cloudtop_assets_bucket")
        export RESTIC_REPOSITORY="s3:https://$NS.compat.objectstorage.$REGION.oraclecloud.com/$BUCKET/restic"
      fi

      # Initialize repository on first run
      if ! restic snapshots >/dev/null 2>&1; then
        echo "Initializing new encrypted restic repository at $RESTIC_REPOSITORY..."
        restic init
      fi

      restic backup \
        /data/projects \
        /data/apps \
        /data/t3/state \
        /data/antigravity/gemini \
        /data/komodo \
        --exclude '**/node_modules' \
        --exclude '**/.next' \
        --exclude '**/dist' \
        --exclude '**/target' \
        --exclude '**/.cache' \
        --exclude '**/result' \
        --one-file-system

      # Keep backups compact inside the 20 GB Always Free Object Storage allowance
      restic forget \
        --keep-daily 7 \
        --keep-weekly 4 \
        --keep-monthly 2 \
        --prune
    '';
  };

  systemd.timers.cloudtop-restic-backup = {
    description = "Run daily encrypted restic backup at 03:30 UTC";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 03:30:00 UTC";
      RandomizedDelaySec = "15m";
      Persistent = true;
      Unit = "cloudtop-restic-backup.service";
    };
  };
}
