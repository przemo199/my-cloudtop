{ lib, ... }:

{
  # Use disko strictly for one-time `nixos-anywhere` partitioning/formatting of the OCI boot disk,
  # while keeping label-based `fileSystems` in `hardware-oci.nix` (`/dev/disk/by-label/nixos` and
  # `/dev/disk/by-label/ESP`). This guarantees 100% live-rebuild compatibility across BOTH
  # `nixos-anywhere`-installed VMs and legacy custom-image (`systemd-repart`) VMs, and ensures
  # `disko` NEVER touches the protected 120 GB `/data` OCI Block Volume (`/dev/oracleoci/oraclevdb`).
  disko.enableConfig = false;

  disko.devices = {
    disk.boot = {
      type = "disk";
      device = lib.mkDefault "/dev/sda";
      content = {
        type = "gpt";
        partitions = {
          ESP = {
            size = "512M";
            type = "EF00";
            content = {
              type = "filesystem";
              format = "vfat";
              extraArgs = [ "-n" "ESP" ];
              mountpoint = "/boot";
              mountOptions = [ "fmask=0077" "dmask=0077" ];
            };
          };
          root = {
            size = "100%";
            content = {
              type = "filesystem";
              format = "ext4";
              extraArgs = [ "-L" "nixos" ];
              mountpoint = "/";
            };
          };
        };
      };
    };
  };
}
