{ config, lib, pkgs, ... }:

let
  xfce4Session = pkgs.xfce4-session or pkgs.xfce.xfce4-session;
  xfce4Terminal = pkgs.xfce4-terminal or pkgs.xfce.xfce4-terminal;
in
{
  # Lightweight remote GUI Cloudtop desktop (XFCE + xrdp).
  # Bound strictly to 127.0.0.1:3389 (no RDP port exposed on the internet).
  # Note: set a Linux password once over SSH (`sudo passwd cloudtop`) for XRDP PAM login.
  # Connect from Windows Remote Desktop or mobile RDP via SSH tunnel:
  #   ssh -N cloudtop-rdp  (or ssh -L 3389:127.0.0.1:3389 cloudtop@<PUBLIC_IP>)
  services.xserver = {
    enable = true;
    desktopManager.xfce.enable = true;
  };

  services.xrdp = {
    enable = true;
    port = 3389;
    defaultWindowManager = "${xfce4Session}/bin/xfce4-session";
    openFirewall = false; # Stay local-only (use SSH tunnel or future Tailscale)
    extraConfDirCommands = ''
      sed -i -E 's/^port=.*3389$/port=tcp:\/\/127.0.0.1:3389/' $out/xrdp.ini || true
    '';
  };

  # NixOS services.xrdp passes `--port 3389` which overrides xrdp.ini's localhost bind;
  # omit `--port` so xrdp strictly honors `port=tcp://127.0.0.1:3389` from xrdp.ini.
  systemd.services.xrdp.serviceConfig.ExecStart = lib.mkForce
    "${config.services.xrdp.package}/bin/xrdp --nodaemon --config ${config.services.xrdp.confDir}/xrdp.ini";

  # Register fonts via fonts.packages so fontconfig & Chromium/XFCE pick them up properly
  fonts = {
    enableDefaultPackages = true;
    packages = with pkgs; [
      noto-fonts
      noto-fonts-color-emoji
      dejavu_fonts
      liberation_ttf
    ];
  };

  # Native ARM64 Chromium for GUI browsing, OAuth logins (e.g. Antigravity),
  # and headless Playwright testing/screenshots by coding agents.
  environment.systemPackages = with pkgs; [
    chromium
    xfce4Terminal
    xclip
    xdotool
  ];

  # Point Playwright & Puppeteer directly to NixOS's native ARM64 Chromium binary
  # so agents don't fail trying to download Ubuntu-linked browser binaries.
  environment.variables = {
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "${pkgs.chromium}/bin/chromium";
    PUPPETEER_EXECUTABLE_PATH = "${pkgs.chromium}/bin/chromium";
  };
}
