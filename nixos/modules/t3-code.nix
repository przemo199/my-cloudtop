{ config, pkgs, ... }:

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

  # Always-on T3 Code server (`t3 serve`) bound strictly to 127.0.0.1:3773.
  # Run `t3 up` once over SSH to activate the outbound remote tunnel for your phone,
  # or forward directly via `ssh -L 3773:127.0.0.1:3773 cloudtop@<IP>`.
  systemd.services.cloudtop-t3-serve = {
    description = "T3 Code agent control server (t3 serve)";
    after = [ "network-online.target" "data.mount" "cloudtop-t3-bootstrap.service" ];
    wants = [ "network-online.target" ];
    requires = [ "cloudtop-t3-bootstrap.service" ];
    wantedBy = [ "multi-user.target" ];
    unitConfig.RequiresMountsFor = "/data";
    serviceConfig = {
      Type = "simple";
      User = "cloudtop";
      Group = "users";
      WorkingDirectory = "/data/projects";
      Restart = "on-failure";
      RestartSec = "5s";
      EnvironmentFile = "-/data/t3/state/service.env";
      Environment = [
        "HOME=/home/cloudtop"
        "T3CODE_HOST=127.0.0.1"
        "T3CODE_PORT=3773"
        "OCI_AUTH_MODE=InstancePrincipal"
        "PATH=/home/cloudtop/.local/bin:/data/t3/bin:/data/antigravity/bin:/run/current-system/sw/bin"
      ];
      ExecStart = "/home/cloudtop/.local/bin/t3 serve";
    };
  };

  # Put ~/.local/bin FIRST on interactive shells so `kotlin` (JetBrains Kotlin Toolchain),
  # `t3`, `agy`, and `cargo install` binaries resolve cleanly.
  environment.extraInit = ''
    export PATH="$HOME/.local/bin:/data/t3/bin:/data/antigravity/bin:/data/cache/cargo/bin:$PATH"
  '';
}
