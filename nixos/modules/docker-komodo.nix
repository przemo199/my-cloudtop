{ config, pkgs, ... }:

let
  komodoComposeFile = pkgs.writeText "komodo-compose.yml" ''
    services:
      ferretdb:
        image: ghcr.io/ferretdb/ferretdb-eval:latest
        restart: unless-stopped
        volumes:
          - /data/komodo/ferretdb:/var/lib/postgresql/data
        environment:
          - POSTGRES_USER=komodo
          - POSTGRES_PASSWORD=''${KOMODO_DB_PASSWORD:?KOMODO_DB_PASSWORD must be provided via OCI Vault secret komodo-env}
          - POSTGRES_DB=komodo

      komodo-core:
        image: ghcr.io/moghtech/komodo-core:latest
        restart: unless-stopped
        depends_on:
          - ferretdb
        ports:
          # Bound strictly to localhost; access via SSH tunnel (`ssh -L 9120:127.0.0.1:9120`)
          # or expose via Tailscale / Caddy when added later.
          - "127.0.0.1:9120:9120"
        volumes:
          - /data/komodo/backups:/backups
          - /data/komodo/syncs:/syncs
        env_file:
          - path: /run/cloudtop-secrets/komodo.env
            required: true
        environment:
          - KOMODO_DATABASE_URI=mongodb://komodo:''${KOMODO_DB_PASSWORD:?KOMODO_DB_PASSWORD must be provided via OCI Vault secret komodo-env}@ferretdb:27017/komodo?authMechanism=PLAIN
          - KOMODO_DATABASE_DB_NAME=komodo
          - KOMODO_PASSKEY=''${KOMODO_PASSKEY:?KOMODO_PASSKEY must be provided via OCI Vault secret komodo-env}
          - KOMODO_HOST=http://127.0.0.1:9120
          - KOMODO_TITLE=My Cloudtop
          - KOMODO_FIRST_SERVER=http://komodo-periphery:8120
          - KOMODO_LOCAL_AUTH=true
          - KOMODO_DISABLE_USER_REGISTRATION=true

      komodo-periphery:
        image: ghcr.io/moghtech/komodo-periphery:latest
        restart: unless-stopped
        env_file:
          - path: /run/cloudtop-secrets/komodo.env
            required: true
        environment:
          - PERIPHERY_PASSKEYS=''${KOMODO_PASSKEY:?KOMODO_PASSKEY must be provided via OCI Vault secret komodo-env}
          - PERIPHERY_ROOT_DIRECTORY=/data/komodo/periphery
          - PERIPHERY_INCLUDE_DISK_MOUNTS=/data
          - PERIPHERY_DISABLE_TERMINALS=false
          - PERIPHERY_SSL_ENABLED=false
        volumes:
          - /var/run/docker.sock:/var/run/docker.sock
          - /proc:/proc:ro
          - /etc/hostname:/etc/hostname:ro
          - /data:/data
  '';
in
{
  # Docker engine storing all layers & volumes on the 120 GB /data block volume
  virtualisation.docker = {
    enable = true;
    autoPrune = {
      enable = true;
      dates = "weekly";
      flags = [ "--all" "--filter=until=168h" ];
    };
    daemon.settings = {
      "data-root" = "/data/docker";
      "log-driver" = "json-file";
      "log-opts" = {
        "max-size" = "10m";
        "max-file" = "3";
      };
    };
  };

  # Ensure Docker NEVER starts onto the 80 GB boot disk before the 120 GB /data volume mounts
  systemd.services.docker = {
    after = [ "data.mount" ];
    wants = [ "data.mount" ];
    unitConfig.RequiresMountsFor = "/data";
  };

  environment.systemPackages = with pkgs; [
    docker-compose
  ];

  # Komodo whole-server + GitHub Docker GitOps stack managed declaratively by systemd
  systemd.services.cloudtop-komodo = {
    description = "Komodo server & GitHub Docker deployment dashboard";
    after = [ "docker.service" "data.mount" "cloudtop-vault-sync.service" ];
    requires = [ "docker.service" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig = {
      RequiresMountsFor = "/data";
      ConditionPathExists = "/run/cloudtop-secrets/komodo.env";
    };
    path = [ pkgs.docker pkgs.docker-compose pkgs.coreutils ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      WorkingDirectory = "/data/komodo";
    };
    script = ''
      set -euo pipefail
      if [ ! -s /run/cloudtop-secrets/komodo.env ]; then
        echo "Waiting for OCI Vault secret 'komodo-env' (/run/cloudtop-secrets/komodo.env); skipping Komodo startup."
        exit 0
      fi
      mkdir -p /data/komodo/ferretdb /data/komodo/backups /data/komodo/syncs /data/komodo/periphery
      set -a
      . /run/cloudtop-secrets/komodo.env
      set +a
      docker compose -p cloudtop-komodo -f ${komodoComposeFile} up -d --remove-orphans
    '';
    preStop = ''
      docker compose -p cloudtop-komodo -f ${komodoComposeFile} down || true
    '';
  };
}
