{
  description = "my-cloudtop — Declarative NixOS aarch64 Cloudtop on Oracle Cloud Infrastructure";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixos-unstable";
    disko = {
      url = "github:nix-community/disko";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, nixpkgs-unstable, disko }:
    let
      system = "aarch64-linux";
      pkgs = import nixpkgs {
        inherit system;
        config.allowUnfree = true;
      };
      pkgsUnstable = import nixpkgs-unstable {
        inherit system;
        config.allowUnfree = true;
      };
      qemuTools = pkgs.qemu-utils or pkgs.qemu;
    in
    {
      # Minimal UEFI ARM64 bootstrap system built with native nixpkgs image/repart.nix (zero KVM required)
      nixosConfigurations.oci-image = nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          ./modules/hardware-oci.nix
          ./modules/base-image.nix
        ];
      };

      # Sparse QCOW2 UEFI ARM64 image for OCI Custom Image import (built cleanly on ubuntu-24.04-arm without KVM).
      # On first boot, registers the Nix store DB, reads OCI Instance Metadata, and switches into cloudtop.
      packages.${system}.oci-image =
        let
          rawImage = self.nixosConfigurations.oci-image.config.system.build.image;
        in
        pkgs.runCommand "nixos-cloudtop-aarch64-qcow2" {
          nativeBuildInputs = [ qemuTools ];
        } ''
          mkdir -p "$out"
          RAW_FILE=$(find "${rawImage}" -maxdepth 2 -name '*.raw' | head -n 1)
          if [ -z "$RAW_FILE" ]; then
            echo "ERROR: No .raw disk image found in ${rawImage}" >&2
            ls -la "${rawImage}" >&2
            exit 1
          fi
          qemu-img convert -f raw -O qcow2 "$RAW_FILE" "$out/nixos-cloudtop-aarch64.qcow2"
        '';

      # Full Cloudtop NixOS configuration (installed directly via `nixos-anywhere` by default,
      # and kept up to date via pull-based `cloudtop-nixos-sync` on the VM)
      nixosConfigurations.cloudtop = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit pkgsUnstable; };
        modules = [
          disko.nixosModules.disko
          ./modules/disko-oci.nix
          ./modules/hardware-oci.nix
          ./modules/system-base.nix
          ./modules/dev-toolchains.nix
          ./modules/vault-and-sync.nix
          ./modules/docker-komodo.nix
          ./modules/ferron.nix
          ./modules/apps-deploy.nix
          ./modules/t3-code.nix
          ./modules/desktop-and-browser.nix
          ./modules/backups.nix
        ];
      };

      # Lightweight CI verification targets (evaluates cloudtop, diskoScript, and optional custom image)
      checks.${system}.eval = pkgs.runCommand "check-cloudtop-eval" { } ''
        echo "${self.nixosConfigurations.cloudtop.config.system.build.toplevel.drvPath}" > "$out"
        echo "${self.nixosConfigurations.cloudtop.config.system.build.diskoScript.drvPath}" >> "$out"
        echo "${self.packages.${system}.oci-image.drvPath}" >> "$out"
      '';
    };
}
