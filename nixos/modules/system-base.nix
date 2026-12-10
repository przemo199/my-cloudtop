{ config, lib, pkgs, ... }:

{
  nixpkgs.config.allowUnfree = true;

  # Primary cloudtop user (linger keeps user systemd services like `t3` alive after SSH logout)
  users.users.cloudtop = {
    isNormalUser = true;
    description = "Personal Cloudtop User";
    extraGroups = [ "wheel" "docker" ];
    linger = true;
    shell = pkgs.bashInteractive;
  };
  security.sudo.wheelNeedsPassword = false;

  # Hardened key-only SSH with TCP forwarding enabled for VS Code / Antigravity Remote-SSH
  # and local port tunnels (Komodo 9120, XRDP 3389)
  services.openssh = {
    enable = true;
    settings = {
      PermitRootLogin = "no";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      AllowTcpForwarding = "yes";
      GatewayPorts = "no";
      X11Forwarding = false;
      ClientAliveInterval = 60;
      ClientAliveCountMax = 3;
    };
  };

  # Anti-lockout stability & SSH brute-force protection
  services.fail2ban = {
    enable = true;
    maxretry = 5;
    bantime = "1h";
  };

  zramSwap = {
    enable = true;
    memoryPercent = 25;
  };

  systemd.oomd = {
    enable = true;
    enableRootSlice = true;
    enableUserSlices = true;
  };

  # Strict host firewall: only SSH (22) + Mosh UDP (60000-60010).
  # Komodo (9120) and XRDP (3389) stay bound strictly to 127.0.0.1.
  networking.firewall = {
    enable = true;
    allowedTCPPorts = [ 22 ];
    allowedUDPPortRanges = [
      { from = 60000; to = 60010; }
    ];
    # Prevent Docker containers from reaching OCI Instance Metadata / Instance Principal
    # credentials (169.254.169.254). Host processes use OUTPUT and remain unaffected.
    extraCommands = ''
      iptables -N DOCKER-USER 2>/dev/null || true
      iptables -D DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || true
      iptables -I DOCKER-USER 1 -d 169.254.169.254/32 -j DROP
      iptables -C DOCKER-USER -j RETURN 2>/dev/null || iptables -A DOCKER-USER -j RETURN
    '';
    extraStopCommands = ''
      iptables -D DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || true
    '';
  };

  # Allow unpatched prebuilt Linux binaries (t3, antigravity-acp, VS Code Server, Bun/npm binaries)
  programs.nix-ld = {
    enable = true;
    libraries = with pkgs; [
      stdenv.cc.cc.lib
      zlib
      openssl
      curl
      icu
      libuuid
      libsecret
      krb5
      # Playwright / Chromium shared library deps (also used by desktop-and-browser.nix)
      glib
      nss
      nspr
      atk
      at-spi2-atk
      at-spi2-core
      cups
      dbus
      expat
      libdrm
      libxkbcommon
      mesa
      pango
      cairo
      alsa-lib
      gtk3
      gdk-pixbuf
      xorg.libX11
      xorg.libXcomposite
      xorg.libXdamage
      xorg.libXext
      xorg.libXfixes
      xorg.libXrandr
      xorg.libxcb
      xorg.libxshmfence
    ];
  };

  # Compatibility /bin/bash and /usr/bin/env shims for scripts & AI coding agents
  services.envfs.enable = true;

  # Mobile-resilient shell & per-project Nix dev shells
  programs.mosh.enable = true;
  programs.tmux = {
    enable = true;
    clock24 = true;
    extraConfig = ''
      set -g mouse on
      set -g history-limit 50000
    '';
  };
  programs.direnv = {
    enable = true;
    nix-direnv.enable = true;
  };

  # Phone-friendly shell ergonomics (zoxide directory jumping + fzf fuzzy search)
  programs.bash.interactiveShellInit = ''
    eval "$(${pkgs.zoxide}/bin/zoxide init bash)"
    eval "$(${pkgs.fzf}/bin/fzf --bash)"
  '';

  # Sensible system-wide Git defaults (set personal user.name/user.email once in ~/.gitconfig)
  programs.git = {
    enable = true;
    config = {
      init.defaultBranch = "main";
      pull.rebase = true;
      rebase.autoStash = true;
      fetch.prune = true;
      push.autoSetupRemote = true;
      core.autocrlf = "input";
      safe.directory = [ "/var/lib/cloudtop/repo" ];
    };
  };

  # Core Cloudtop developer & ops packages (Java/Kotlin/Rust/Bun/Node/Python live in dev-toolchains.nix via nixpkgs-unstable)
  environment.systemPackages = with pkgs; [
    # IaC & Git
    pulumi-bin
    gh
    # Terminal, navigation & monitoring essentials
    btop
    htop
    lnav
    ripgrep
    fd
    fzf
    zoxide
    jq
    yq-go
    tree
    unzip
    zip
    curl
    wget
    cacert
    # Backups & networking utilities
    restic
    dig
    iproute2
    lsof
    # Build tools for native npm/bun addons if needed by agents
    gcc
    gnumake
    pkg-config
  ];
}
