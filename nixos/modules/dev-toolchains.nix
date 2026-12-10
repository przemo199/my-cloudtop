{ config, lib, pkgs, pkgsUnstable, ... }:

let
  # Always select the newest available JDK & Python in nixpkgs-unstable while staying
  # resilient across nixpkgs version bumps when running `nix flake update`.
  latestJdk =
    pkgsUnstable.jdk27
      or pkgsUnstable.jdk26
      or pkgsUnstable.jdk25
      or pkgsUnstable.jdk;

  latestPython =
    pkgsUnstable.python315
      or pkgsUnstable.python314
      or pkgsUnstable.python3Full;

  latestNode =
    pkgsUnstable.nodejs_24
      or pkgsUnstable.nodejs_22
      or pkgsUnstable.nodejs;
in
{
  # Java (sets JAVA_HOME automatically across login shells & services)
  programs.java = {
    enable = true;
    package = latestJdk;
  };

  environment.systemPackages = with pkgsUnstable; [
    # Java & Kotlin ecosystem (kotlinc + LSP + Gradle/Maven; JetBrains kotlin-toolchain
    # CLI is bootstrapped into ~/.local/bin/kotlin below and takes PATH precedence)
    kotlin
    kotlin-language-server
    (gradle.override { java = latestJdk; })
    maven

    # Newest stable Rust toolchain + analyzer
    rustc
    cargo
    clippy
    rustfmt
    rust-analyzer

    # Newest Bun & Node.js (Node >= 24.10 also satisfies T3 Code server requirements)
    bun
    latestNode

    # Newest Python + uv for fast per-project virtualenvs & version pinning
    latestPython
    uv
  ];

  # Keep heavy language build/package caches on the 120 GB /data volume (excluded from restic backups)
  # so the 80 GB boot disk stays spacious for /nix/store generations.
  environment.variables = {
    RUST_SRC_PATH = "${pkgsUnstable.rustPlatform.rustLibSrc}";
    GRADLE_USER_HOME = "/data/cache/gradle";
    MAVEN_OPTS = "-Dmaven.repo.local=/data/cache/m2/repository";
    CARGO_HOME = "/data/cache/cargo";
    BUN_INSTALL_CACHE_DIR = "/data/cache/bun";
    UV_CACHE_DIR = "/data/cache/uv";
  };

  # Bootstrap JetBrains Kotlin Toolchain CLI (`kotlin` from https://kotl.in/install.sh)
  # into ~/.local/bin and persist its cache onto the 120 GB /data volume.
  systemd.services.cloudtop-kotlin-toolchain-bootstrap = {
    description = "Ensure JetBrains Kotlin Toolchain CLI is installed for user cloudtop";
    after = [ "network-online.target" "data.mount" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig.RequiresMountsFor = "/data";
    path = [ pkgs.curl pkgs.bash pkgs.coreutils pkgs.gnutar pkgs.gzip pkgs.unzip latestJdk ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "cloudtop";
      Group = "users";
      Environment = [
        "HOME=/home/cloudtop"
        "JAVA_HOME=${latestJdk}"
        "PATH=/home/cloudtop/.local/bin:/run/current-system/sw/bin"
      ];
    };
    script = ''
      mkdir -p /home/cloudtop/.local/bin /home/cloudtop/.cache/JetBrains /data/cache/kotlin

      # Persist Kotlin Toolchain CLI cache on /data so OS rebuilds don't redownload artifacts
      if [ -d /home/cloudtop/.cache/JetBrains/Kotlin ] && [ ! -L /home/cloudtop/.cache/JetBrains/Kotlin ]; then
        cp -a /home/cloudtop/.cache/JetBrains/Kotlin/. /data/cache/kotlin/
        rm -rf /home/cloudtop/.cache/JetBrains/Kotlin
      fi
      ln -sfn /data/cache/kotlin /home/cloudtop/.cache/JetBrains/Kotlin

      if [ ! -x /home/cloudtop/.local/bin/kotlin ]; then
        curl -fsSL https://kotl.in/install.sh | sh
      fi
    '';
  };
}
