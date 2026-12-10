{ config, lib, pkgs, modulesPath, ... }:

let
  efiArch = pkgs.stdenv.hostPlatform.efiArch; # "aa64" on aarch64-linux
  closureInfo = pkgs.closureInfo {
    rootPaths = [ config.system.build.toplevel ];
  };
in
{
  imports = [
    "${toString modulesPath}/image/repart.nix"
    ./vault-and-sync.nix
  ];

  # Pure-userspace UEFI ARM64 GPT disk image built with systemd-repart (zero KVM needed on CI).
  # On first boot, grows / to fill the 80 GB OCI boot volume, registers the Nix store DB,
  # reads OCI Instance Metadata, and switches into nixosConfigurations.cloudtop.
  image.repart = {
    enable = true;
    name = "nixos-cloudtop-aarch64";
    compression.enable = false;
    partitions = {
      "10-esp" = {
        contents = {
          "/EFI/BOOT/BOOT${lib.toUpper efiArch}.EFI".source =
            "${config.systemd.package}/lib/systemd/boot/efi/systemd-boot${efiArch}.efi";
          "/loader/loader.conf".source = pkgs.writeText "loader.conf" ''
            default nixos-bootstrap.conf
            timeout 1
          '';
          "/loader/entries/nixos-bootstrap.conf".source = pkgs.writeText "nixos-bootstrap.conf" ''
            title NixOS Cloudtop Bootstrap
            linux /EFI/nixos/bootstrap-kernel
            initrd /EFI/nixos/bootstrap-initrd
            options init=${config.system.build.toplevel}/init ${toString config.boot.kernelParams}
          '';
          "/EFI/nixos/bootstrap-kernel".source =
            "${config.boot.kernelPackages.kernel}/${config.system.boot.loader.kernelFile}";
          "/EFI/nixos/bootstrap-initrd".source =
            "${config.system.build.initialRamdisk}/${config.system.boot.loader.initrdFile}";
        };
        repartConfig = {
          Type = "esp";
          Format = "vfat";
          Label = "ESP";
          SizeMinBytes = "512M";
        };
      };

      "20-root" = {
        storePaths = [ config.system.build.toplevel ];
        contents = {
          "/etc/NIXOS".source = pkgs.writeText "NIXOS" "";
          "/nix-path-registration".source = "${closureInfo}/registration";
        };
        repartConfig = {
          Type = "root";
          Format = "ext4";
          Label = "nixos";
          Minimize = "guess";
          PaddingMinBytes = "512M";
          MakeDirectories = "/boot /dev /etc /home /proc /root /run /sys /tmp /var";
        };
      };
    };
  };

  users.users.cloudtop = {
    isNormalUser = true;
    extraGroups = [ "wheel" ];
    shell = pkgs.bashInteractive;
  };
  security.sudo.wheelNeedsPassword = false;

  services.openssh = {
    enable = true;
    settings = {
      PermitRootLogin = "no";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
    };
  };

  environment.systemPackages = with pkgs; [
    bun
    curl
    git
    jq
    openssh
  ];
}
