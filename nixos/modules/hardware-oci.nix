{ config, lib, pkgs, modulesPath, ... }:

{
  imports = [
    "${toString modulesPath}/profiles/qemu-guest.nix"
  ];

  # Match nixos-generators qcow-efi partition labels so live `nixos-rebuild switch`
  # stays 100% compatible with the initial OCI custom image.
  fileSystems."/" = lib.mkDefault {
    device = "/dev/disk/by-label/nixos";
    fsType = "ext4";
    autoResize = true;
  };

  fileSystems."/boot" = lib.mkDefault {
    device = "/dev/disk/by-label/ESP";
    fsType = "vfat";
    options = [ "fmask=0077" "dmask=0077" ];
  };

  # OCI ARM64 Ampere A1.Flex boots strictly via UEFI (systemd-boot installs fallback /EFI/BOOT/BOOTAA64.EFI)
  boot.growPartition = lib.mkDefault true;
  boot.kernelParams = lib.mkDefault [
    "console=ttyS0,115200"
    "console=ttyAMA0,115200"
  ];
  boot.loader.systemd-boot.enable = lib.mkDefault true;
  boot.loader.efi.canTouchEfiVariables = lib.mkDefault false;
  boot.loader.timeout = lib.mkDefault 1;

  # Register pre-populated /nix/store paths on first boot of the systemd-repart OCI image
  # so `nixos-rebuild switch` and `nix store gc` work identically to a normal NixOS install.
  boot.postBootCommands = ''
    if [ -f /nix-path-registration ]; then
      ${config.nix.package.out}/bin/nix-store --load-db < /nix-path-registration
      rm -f /nix-path-registration
    fi
  '';

  # Accept OCI DHCP + SSH public key injection via cloud-init metadata
  networking.hostName = lib.mkDefault "cloudtop";
  networking.useDHCP = lib.mkDefault true;

  services.cloud-init = {
    enable = true;
    network.enable = false; # Let systemd-networkd / DHCP handle OCI primary VNIC cleanly
  };

  # Sync SSH public key from OCI Instance Metadata so no keys are hardcoded in Git
  # (shared by both the minimal OCI bootstrap image and full nixosConfigurations.cloudtop).
  systemd.services.cloudtop-import-ssh-keys = {
    description = "Import SSH authorized keys from OCI Instance Metadata for user cloudtop";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    path = [ pkgs.curl pkgs.coreutils ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      KEYS=$(curl -sf -H "Authorization: Bearer Oracle" \
        http://169.254.169.254/opc/v2/instance/metadata/ssh_authorized_keys || true)
      if [ -n "$KEYS" ]; then
        install -d -m 700 -o cloudtop -g users /home/cloudtop/.ssh
        printf '%s\n' "$KEYS" > /home/cloudtop/.ssh/authorized_keys
        chown cloudtop:users /home/cloudtop/.ssh/authorized_keys
        chmod 600 /home/cloudtop/.ssh/authorized_keys
      fi
    '';
  };

  # Format (if brand new) and mount the 120 GB protected OCI Block Volume at /data.
  # Using nofail ensures the VM still boots cleanly even if the data volume is detached.
  systemd.services.cloudtop-format-data-volume = {
    description = "Initialize ext4 filesystem on 120 GB OCI data block volume if unformatted";
    wantedBy = [ "local-fs-pre.target" ];
    after = [ "systemd-udevd.service" ];
    wants = [ "systemd-udevd.service" ];
    before = [ "data.mount" "local-fs.target" ];
    unitConfig.DefaultDependencies = false;
    path = [ pkgs.util-linux pkgs.e2fsprogs pkgs.coreutils pkgs.systemd ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      DEV=""
      # Wait briefly for OCI paravirtualized block volume (/dev/oracleoci/oraclevdb or /dev/sdb)
      for _ in $(seq 1 15); do
        if [ -b /dev/oracleoci/oraclevdb ]; then
          DEV="/dev/oracleoci/oraclevdb"
          break
        elif [ -b /dev/sdb ]; then
          DEV="/dev/sdb"
          break
        fi
        sleep 1
      done
      if [ -z "$DEV" ]; then
        echo "OCI data block volume not attached yet; skipping format."
        exit 0
      fi
      if ! blkid "$DEV" >/dev/null 2>&1; then
        echo "Formatting new OCI data volume $DEV as ext4 (label: cloudtop-data)..."
        mkfs.ext4 -L cloudtop-data "$DEV"
        udevadm trigger --subsystem-match=block
        udevadm settle --timeout=10
      fi
    '';
  };

  fileSystems."/data" = {
    device = "/dev/disk/by-label/cloudtop-data";
    fsType = "ext4";
    options = [ "nofail" "noatime" "x-systemd.device-timeout=20s" ];
  };

  # Ensure persistent directories exist on /data once mounted
  systemd.tmpfiles.rules = [
    "d /data 0755 root root -"
    "d /data/projects 0755 cloudtop users -"
    "d /data/apps 0755 cloudtop users -"
    "d /data/t3 0700 cloudtop users -"
    "d /data/t3/bin 0755 cloudtop users -"
    "d /data/t3/state 0700 cloudtop users -"
    "d /data/antigravity 0700 cloudtop users -"
    "d /data/antigravity/bin 0755 cloudtop users -"
    "d /data/antigravity/gemini 0700 cloudtop users -"
    "d /data/cache 0755 cloudtop users -"
    "d /data/cache/kotlin 0755 cloudtop users -"
    "d /data/cache/gradle 0755 cloudtop users -"
    "d /data/cache/m2 0755 cloudtop users -"
    "d /data/cache/cargo 0755 cloudtop users -"
    "d /data/cache/bun 0755 cloudtop users -"
    "d /data/cache/uv 0755 cloudtop users -"
    "d /data/docker 0711 root root -"
    "d /data/komodo 0750 root root -"
    "d /run/cloudtop-secrets 0700 root root -"
    "d /var/lib/cloudtop 0755 root root -"
  ];

  # Keep the 80 GB boot volume clean automatically
  nix.settings.experimental-features = [ "nix-command" "flakes" ];
  nix.settings.auto-optimise-store = true;
  nix.gc = {
    automatic = true;
    dates = "weekly";
    options = "--delete-older-than 14d";
  };

  system.stateVersion = "26.11";
}
