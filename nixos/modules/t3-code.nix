{ config, pkgs, pkgsUnstable, ... }:

{
  # Persist T3 Code (~/.t3) and Antigravity CLI (~/.gemini) state on the protected
  # 120 GB /data volume so OS rebuilds never wipe OAuth sessions, threads, or MCP config,
  # and ensure both `t3` and `agy` official Linux ARM64 CLIs are installed.
  systemd.services.cloudtop-t3-bootstrap = {
    description = "Install T3 Code (t3) and Google Antigravity CLI (agy) and persist state on /data";
    after = [ "network-online.target" "data.mount" ];
    wants = [ "network-online.target" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig.RequiresMountsFor = "/data";
    path = [ pkgs.curl pkgs.bash pkgs.coreutils pkgs.gnutar pkgs.gzip pkgs.unzip ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      User = "cloudtop";
      Group = "users";
      Environment = [
        "HOME=/home/cloudtop"
        "PATH=/home/cloudtop/.local/bin:/data/t3/bin:/data/antigravity/bin:/run/current-system/sw/bin"
      ];
    };
    script = ''
      mkdir -p \
        /data/t3/state \
        /data/t3/bin \
        /data/antigravity/gemini \
        /data/antigravity/bin \
        /home/cloudtop/.local/bin

      # 1. Persist ~/.t3 onto /data/t3/state (also stores T3's managed antigravity-acp runtime, ~1.25+ GiB)
      if [ -d /home/cloudtop/.t3 ] && [ ! -L /home/cloudtop/.t3 ]; then
        cp -a /home/cloudtop/.t3/. /data/t3/state/
        rm -rf /home/cloudtop/.t3
      fi
      ln -sfn /data/t3/state /home/cloudtop/.t3

      # 2. Persist ~/.gemini onto /data/antigravity/gemini (stores agy CLI settings & OAuth)
      if [ -d /home/cloudtop/.gemini ] && [ ! -L /home/cloudtop/.gemini ]; then
        cp -a /home/cloudtop/.gemini/. /data/antigravity/gemini/
        rm -rf /home/cloudtop/.gemini
      fi
      ln -sfn /data/antigravity/gemini /home/cloudtop/.gemini

      # 3. Install T3 Code CLI (`t3`) if missing (dereference symlinks when persisting to /data)
      if [ ! -x /home/cloudtop/.local/bin/t3 ] && [ ! -x /data/t3/bin/t3 ]; then
        curl -fsSL https://t3.codes/install.sh | sh
        if [ -x /home/cloudtop/.local/bin/t3 ]; then
          cp -fL /home/cloudtop/.local/bin/t3 /data/t3/bin/t3
          chmod 755 /data/t3/bin/t3
        fi
      elif [ -x /data/t3/bin/t3 ] && [ ! -e /home/cloudtop/.local/bin/t3 ]; then
        ln -sfn /data/t3/bin/t3 /home/cloudtop/.local/bin/t3
      fi

      # 4. Install Google Antigravity CLI (`agy`) if missing (dereference symlinks when persisting to /data)
      if [ ! -x /home/cloudtop/.local/bin/agy ] && [ ! -x /data/antigravity/bin/agy ]; then
        curl -fsSL https://antigravity.google/cli/install.sh | bash
        if [ -x /home/cloudtop/.local/bin/agy ]; then
          cp -fL /home/cloudtop/.local/bin/agy /data/antigravity/bin/agy
          chmod 755 /data/antigravity/bin/agy
        fi
      elif [ -x /data/antigravity/bin/agy ] && [ ! -e /home/cloudtop/.local/bin/agy ]; then
        ln -sfn /data/antigravity/bin/agy /home/cloudtop/.local/bin/agy
      fi
    '';
  };

  # Order lingered user managers (such as `t3code.service` installed by `t3 up`) after
  # /data mount and ~/.t3 symlink bootstrap. Ordering-only (After, not Requires) so SSH
  # logins still succeed even if the /data block volume is temporarily detached.
  systemd.services."user@".after = [ "data.mount" "cloudtop-t3-bootstrap.service" ];

  # Let `t3 up` own and manage its official user systemd unit (~/.config/systemd/user/t3code.service)
  # so T3 Connect tunnels, `t3 status`, and self-updates work without a competing `t3 serve` process.
  # Attach a drop-in override (/etc/systemd/user/t3code.service.d/overrides.conf) so `t3code.service`
  # inherits Cloudtop's PATH, OCI Instance Principal auth, and /data toolchain caches.
  systemd.user.units."t3code.service" = {
    overrideStrategy = "asDropin";
    text = ''
      [Service]
      Environment="OCI_AUTH_MODE=InstancePrincipal"
      Environment="PATH=/home/cloudtop/.local/bin:/data/t3/bin:/data/antigravity/bin:/data/cache/cargo/bin:/run/wrappers/bin:/home/cloudtop/.nix-profile/bin:/run/current-system/sw/bin"
      Environment="JAVA_HOME=${config.programs.java.package}"
      Environment="RUST_SRC_PATH=${pkgsUnstable.rustPlatform.rustLibSrc}"
      Environment="GRADLE_USER_HOME=/data/cache/gradle"
      Environment="MAVEN_OPTS=-Dmaven.repo.local=/data/cache/m2/repository"
      Environment="CARGO_HOME=/data/cache/cargo"
      Environment="BUN_INSTALL_CACHE_DIR=/data/cache/bun"
      Environment="UV_CACHE_DIR=/data/cache/uv"
      Environment="PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"
      Environment="PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=${pkgs.chromium}/bin/chromium"
      Environment="PUPPETEER_EXECUTABLE_PATH=${pkgs.chromium}/bin/chromium"
    '';
  };

  # Put ~/.local/bin FIRST on interactive shells so `kotlin` (JetBrains Kotlin Toolchain),
  # `t3`, `agy`, and `cargo install` binaries resolve cleanly.
  environment.extraInit = ''
    export PATH="$HOME/.local/bin:/data/t3/bin:/data/antigravity/bin:/data/cache/cargo/bin:$PATH"
  '';
}
