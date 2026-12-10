{
  description = "my-cloudtop — Declarative NixOS aarch64 Cloudtop on Oracle Cloud Infrastructure";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixos-generators = {
      url = "github:nix-community/nixos-generators";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, nixpkgs-unstable, nixos-generators }:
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
    in
    {
      # Minimal UEFI ARM64 .qcow2 bootstrap image for OCI Custom Image import.
      # On first boot, reads OCI Instance Metadata and transitions into nixosConfigurations.cloudtop.
      packages.${system}.oci-image = nixos-generators.nixosGenerate {
        inherit system;
        format = "qcow-efi";
        modules = [
          ./modules/hardware-oci.nix
          ./modules/base-image.nix
        ];
      };

      # Full Cloudtop NixOS configuration (pulled & switched automatically on the VM)
      nixosConfigurations.cloudtop = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit pkgsUnstable; };
        modules = [
          ./modules/hardware-oci.nix
          ./modules/system-base.nix
          ./modules/dev-toolchains.nix
          ./modules/vault-and-sync.nix
          ./modules/docker-komodo.nix
          ./modules/t3-code.nix
          ./modules/desktop-and-browser.nix
          ./modules/backups.nix
        ];
      };

      # Lightweight CI verification target
      checks.${system}.eval = pkgs.runCommand "check-cloudtop-eval" { } ''
        echo "${self.nixosConfigurations.cloudtop.config.system.build.toplevel.drvPath}" > $out
      '';
    };
}
