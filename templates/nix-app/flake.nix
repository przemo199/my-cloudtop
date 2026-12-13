{
  description = "Example Cloudtop ARM64 Nix app";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      system = "aarch64-linux";
      pkgs = import nixpkgs { inherit system; };
    in
    {
      packages.${system}.default = pkgs.writeShellApplication {
        name = "my-app";
        runtimeInputs = [ pkgs.bun ];
        text = ''
          exec bun run ${./src/index.ts} "$@"
        '';
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [ pkgs.bun pkgs.nodejs_24 ];
      };
    };
}
