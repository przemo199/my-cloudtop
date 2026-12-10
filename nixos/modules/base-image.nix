{ config, pkgs, ... }:

{
  imports = [
    ./vault-and-sync.nix
  ];

  # Minimal bootstrap configuration baked into the initial OCI .qcow2 custom image.
  # Keeps the uploaded image small (~1 GB); on first boot, cloudtop-vault-sync +
  # cloudtop-nixos-sync read OCI Instance Metadata and switch into nixosConfigurations.cloudtop.
  virtualisation.diskSize = 4096; # 4 GB sparse qcow2 (auto-grows to 80 GB boot volume on OCI)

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
