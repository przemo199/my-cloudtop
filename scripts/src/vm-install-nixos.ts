#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "oci-core";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "./oci-auth.ts";
import { readPulumiStackOutputs } from "./pulumi-runner.ts";
import { REPO_ROOT, loadMergedEnv } from "./sops-env.ts";

export type InstallRunnerMode = "auto" | "nix" | "wsl" | "docker";
export type ResolvedRunnerMode = "nix" | "wsl" | "docker";
export type BuildOnMode = "auto" | "remote" | "local";

export interface InstallNixosOptions {
  ip?: string;
  user: string;
  identityFile: string;
  flake: string;
  runner: InstallRunnerMode;
  buildOn: BuildOnMode;
  ci: boolean;
  dryRun: boolean;
  waitSeconds: number;
}

export interface RunnerAvailability {
  isWindows: boolean;
  hasNix: boolean;
  hasWsl: boolean;
  wslHasNix: boolean;
  hasDocker: boolean;
}

export interface BootDiskCheckResult {
  action: "install" | "skip";
  reason: string;
  bootDisk?: string;
}

const DEFAULT_FLAKE = "./nixos#cloudtop";
const NIXOS_ANYWHERE_REF = "github:nix-community/nixos-anywhere";

function expandHome(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function assertSafeTargetHost(ip: string, user: string): { ip: string; user: string } {
  const cleanIp = ip.trim();
  const cleanUser = user.trim();
  if (!cleanIp || !/^[A-Za-z0-9._:-]+$/.test(cleanIp)) {
    throw new Error(`Invalid target IP/host: "${ip}"`);
  }
  if (!cleanUser || !/^[a-z_][a-z0-9_-]{0,31}$/.test(cleanUser)) {
    throw new Error(`Invalid SSH user: "${user}"`);
  }
  return { ip: cleanIp, user: cleanUser };
}

export function toWslPath(winPath: string): string {
  const resolved = path.win32.resolve(winPath);
  const driveMatch = resolved.match(/^([A-Za-z]):\\(.*)$/);
  if (!driveMatch) {
    return winPath.replace(/\\/g, "/");
  }
  const drive = driveMatch[1]!.toLowerCase();
  const rest = driveMatch[2]!.replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

export function parseInstallArgs(argv: readonly string[]): InstallNixosOptions {
  const opts: InstallNixosOptions = {
    user: "ubuntu",
    identityFile: "~/.ssh/id_ed25519",
    flake: DEFAULT_FLAKE,
    runner: "auto",
    buildOn: "remote",
    ci: false,
    dryRun: false,
    waitSeconds: 120,
  };

  const requireValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1];
    if (!val || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--ip") {
      opts.ip = requireValue(i, "--ip");
      i++;
    } else if (arg === "--user") {
      opts.user = requireValue(i, "--user");
      i++;
    } else if (arg === "--identity-file" || arg === "-i") {
      opts.identityFile = requireValue(i, arg);
      i++;
    } else if (arg === "--flake") {
      opts.flake = requireValue(i, "--flake");
      i++;
    } else if (arg === "--runner") {
      const val = requireValue(i, "--runner").toLowerCase();
      if (val !== "auto" && val !== "nix" && val !== "wsl" && val !== "docker") {
        throw new Error(`Invalid --runner "${val}". Expected auto, nix, wsl, or docker.`);
      }
      opts.runner = val;
      i++;
    } else if (arg === "--build-on") {
      const val = requireValue(i, "--build-on").toLowerCase();
      if (val !== "auto" && val !== "remote" && val !== "local") {
        throw new Error(`Invalid --build-on "${val}". Expected auto, remote, or local.`);
      }
      opts.buildOn = val;
      i++;
    } else if (arg === "--wait-seconds") {
      const parsed = Number.parseInt(requireValue(i, "--wait-seconds"), 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 900) {
        throw new Error(`Invalid --wait-seconds value. Expected integer between 0 and 900.`);
      }
      opts.waitSeconds = parsed;
      i++;
    } else if (arg === "--ci") {
      opts.ci = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: bun run vm:install-nixos [options]

Converts a freshly launched OCI Ubuntu ARM64 VM into NixOS (#cloudtop) via nixos-anywhere.
Idempotent (skips if /etc/NIXOS already exists) and verifies /dev/sda before partitioning so /data is never touched.

Options:
  --ip <ip>                  Target VM IP (auto-discovered from Pulumi outputs or OCI Reserved IP if omitted)
  --user <user>              Bootstrap SSH user (default: ubuntu)
  -i, --identity-file <path> SSH private key path (default: ~/.ssh/id_ed25519)
  --flake <ref>              Flake target (default: ./nixos#cloudtop)
  --runner <mode>            auto | nix | wsl | docker (default: auto)
  --build-on <mode>          remote | auto | local (default: remote)
  --wait-seconds <n>         Max seconds to wait for Ubuntu SSH readiness (default: 120)
  --ci                       CI mode (masks IP via ::add-mask::, skips cleanly if restricted CIDR blocks runner)
  --dry-run                  Print the planned nixos-anywhere command without executing
`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg} (pass --help for usage)`);
    }
  }

  return opts;
}

export function detectRunnerMode(
  requested: InstallRunnerMode,
  avail: RunnerAvailability,
): ResolvedRunnerMode {
  if (requested === "nix") {
    if (!avail.hasNix) throw new Error("Requested --runner nix, but `nix` was not found on PATH.");
    return "nix";
  }
  if (requested === "wsl") {
    if (!avail.isWindows || !avail.hasWsl) {
      throw new Error("Requested --runner wsl, but `wsl` is unavailable on this host.");
    }
    if (!avail.wslHasNix) {
      throw new Error("Requested --runner wsl, but `nix` was not found inside the default WSL2 distro.");
    }
    return "wsl";
  }
  if (requested === "docker") {
    if (!avail.hasDocker) {
      throw new Error("Requested --runner docker, but `docker` was not found on PATH.");
    }
    return "docker";
  }

  if (avail.hasNix) return "nix";
  if (avail.isWindows && avail.hasWsl && avail.wslHasNix) return "wsl";
  if (avail.hasDocker) return "docker";

  throw new Error(
    "No supported nixos-anywhere runner found. Install Nix (https://determinate.systems), install Nix inside WSL2, or start Docker Desktop (uses nixos/nix container).",
  );
}

/**
 * Validates read-only SSH preflight output from the target VM before running `nixos-anywhere`.
 * - Skips cleanly if `/etc/NIXOS` already exists (prevents wiping an existing NixOS Cloudtop).
 * - Refuses to proceed unless Ubuntu's root filesystem is on `/dev/sda` and `/dev/sda` does not carry `cloudtop-data`.
 */
export function validateUbuntuBootDiskOutput(stdout: string): BootDiskCheckResult {
  const kv = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf("=");
    if (eq > 0) {
      kv.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
  }

  const status = kv.get("STATUS");
  if (status === "ALREADY_NIXOS") {
    return {
      action: "skip",
      reason: "Target VM is already running NixOS (/etc/NIXOS present) — skipping nixos-anywhere.",
    };
  }

  if (status !== "READY") {
    throw new Error(
      `Unexpected preflight response from target VM (missing STATUS=READY/ALREADY_NIXOS). Output:\n${stdout.trim()}`,
    );
  }

  const bootDisk = kv.get("BOOT_DISK") ?? "";
  const sdaHasDataLabel = kv.get("SDA_HAS_DATA_LABEL") ?? "";
  if (bootDisk !== "sda") {
    throw new Error(
      `Refusing to run nixos-anywhere: expected Ubuntu root disk to be "sda", found "${bootDisk || "unknown"}". Verify disk layout before formatting.`,
    );
  }
  if (sdaHasDataLabel !== "no") {
    throw new Error(
      `Refusing to run nixos-anywhere: /dev/sda appears to contain the protected "cloudtop-data" volume!`,
    );
  }

  return {
    action: "install",
    reason: "Confirmed Ubuntu bootstrap OS with root disk /dev/sda (protected /data untouched).",
    bootDisk: "/dev/sda",
  };
}

export interface CommandSpec {
  command: string;
  args: string[];
}

export function buildNixosAnywhereCommand(params: {
  runner: ResolvedRunnerMode;
  repoRoot: string;
  flake: string;
  buildOn: BuildOnMode;
  identityFile: string;
  user: string;
  ip: string;
}): CommandSpec {
  const target = assertSafeTargetHost(params.ip, params.user);
  const sshTarget = `${target.user}@${target.ip}`;

  // Note: Do NOT override StrictHostKeyChecking=accept-new or UserKnownHostsFile here.
  // `nixos-anywhere` transitions the same IP from Ubuntu's SSH host key to the kexec NixOS
  // installer's ephemeral host key mid-run, and already uses kexec-safe SSH defaults internally.
  if (params.runner === "nix") {
    return {
      command: "nix",
      args: [
        "--extra-experimental-features",
        "nix-command flakes",
        "run",
        NIXOS_ANYWHERE_REF,
        "--",
        "--flake",
        params.flake,
        "--build-on",
        params.buildOn,
        "--ssh-option",
        "IdentitiesOnly=yes",
        "-i",
        params.identityFile,
        sshTarget,
      ],
    };
  }

  if (params.runner === "wsl") {
    const wslRepo = toWslPath(params.repoRoot);
    const wslKey = toWslPath(params.identityFile);
    const script = [
      'set -euo pipefail',
      'KEY_TMP=$(mktemp)',
      'trap \'rm -f "$KEY_TMP"\' EXIT',
      'cp "$1" "$KEY_TMP"',
      'chmod 600 "$KEY_TMP"',
      'cd "$2"',
      'nix --extra-experimental-features "nix-command flakes" run "$3" -- --flake "$4" --build-on "$5" --ssh-option IdentitiesOnly=yes -i "$KEY_TMP" "$6"',
    ].join("; ");

    return {
      command: "wsl",
      args: [
        "bash",
        "-lc",
        script,
        "--",
        wslKey,
        wslRepo,
        NIXOS_ANYWHERE_REF,
        params.flake,
        params.buildOn,
        sshTarget,
      ],
    };
  }

  // Docker runner (`nixos/nix`) — works cleanly on Windows/macOS/Linux without local Nix or WSL2.
  // Copies nixos/ into writable /tmp/work so the host mount stays read-only while Nix writes flake.lock.
  const script = [
    'set -eu',
    'mkdir -p /tmp/work',
    'cp -a /work_src/nixos /tmp/work/nixos',
    'cd /tmp/work',
    'cp /tmp/ssh_key_src /tmp/bootstrap_key',
    'chmod 600 /tmp/bootstrap_key',
    'nix --extra-experimental-features "nix-command flakes" run "$1" -- --flake "$2" --build-on "$3" --ssh-option IdentitiesOnly=yes -i /tmp/bootstrap_key "$4"',
  ].join("; ");

  return {
    command: "docker",
    args: [
      "run",
      "--rm",
      "-v",
      `${path.resolve(params.repoRoot)}:/work_src:ro`,
      "-v",
      `${path.resolve(params.identityFile)}:/tmp/ssh_key_src:ro`,
      "nixos/nix:latest",
      "sh",
      "-c",
      script,
      "--",
      NIXOS_ANYWHERE_REF,
      params.flake,
      params.buildOn,
      sshTarget,
    ],
  };
}

async function tryReadPublicIpFromOci(
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const namePrefix = env.CLOUDTOP_NAME_PREFIX?.trim() || "my-cloudtop";
  const client = configureClientRegion(
    new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );
  const res = await client.listPublicIps({
    scope: core.requests.ListPublicIpsRequest.Scope.Region,
    compartmentId,
  });
  const matching = (res.items ?? []).find(
    (ip) => ip.displayName === `${namePrefix}-reserved-ip` && ip.ipAddress,
  );
  return matching?.ipAddress ?? (res.items ?? []).find((ip) => ip.ipAddress)?.ipAddress;
}

function probeLocalRunners(): RunnerAvailability {
  const isWindows = process.platform === "win32";
  const hasNix = Boolean(Bun.which("nix"));
  const hasDocker = Boolean(Bun.which("docker"));
  const hasWsl = isWindows && Boolean(Bun.which("wsl"));
  let wslHasNix = false;
  if (hasWsl) {
    const check = Bun.spawnSync(["wsl", "bash", "-lc", "command -v nix >/dev/null 2>&1"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    wslHasNix = check.exitCode === 0;
  }
  return { isWindows, hasNix, hasWsl, wslHasNix, hasDocker };
}

function runSshCommand(params: {
  ip: string;
  user: string;
  identityFile: string;
  knownHostsPath: string;
  remoteCommand: string;
  connectTimeoutSec?: number;
}) {
  return Bun.spawnSync(
    [
      "ssh",
      "-i",
      params.identityFile,
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      `ConnectTimeout=${params.connectTimeoutSec ?? 10}`,
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${params.knownHostsPath}`,
      `${params.user}@${params.ip}`,
      params.remoteCommand,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

const PREFLIGHT_REMOTE_SCRIPT = [
  'if [ -f /etc/NIXOS ]; then echo "STATUS=ALREADY_NIXOS"; exit 0; fi',
  'ROOT_SRC=$(findmnt -no SOURCE / 2>/dev/null || true)',
  'BOOT_DISK=$(lsblk -no PKNAME "$ROOT_SRC" 2>/dev/null | head -n 1 || true)',
  'if lsblk -no LABEL /dev/sda 2>/dev/null | grep -qx "cloudtop-data"; then HAS_DATA="yes"; else HAS_DATA="no"; fi',
  'echo "STATUS=READY"',
  'echo "BOOT_DISK=$BOOT_DISK"',
  'echo "SDA_HAS_DATA_LABEL=$HAS_DATA"',
].join("; ");

async function waitForSshPreflight(params: {
  ip: string;
  user: string;
  identityFile: string;
  knownHostsPath: string;
  waitSeconds: number;
}): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  const deadline = Date.now() + params.waitSeconds * 1000;
  let lastErr = "";

  do {
    const res = runSshCommand({
      ip: params.ip,
      user: params.user,
      identityFile: params.identityFile,
      knownHostsPath: params.knownHostsPath,
      remoteCommand: PREFLIGHT_REMOTE_SCRIPT,
      connectTimeoutSec: 8,
    });
    if (res.exitCode === 0) {
      return { ok: true, stdout: res.stdout.toString("utf8") };
    }
    lastErr = res.stderr.toString("utf8").trim();
    if (Date.now() < deadline) {
      await Bun.sleep(5000);
    }
  } while (Date.now() < deadline);

  return { ok: false, stderr: lastErr };
}

function probeTcpPort(ip: string, port: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    Bun.connect({
      hostname: ip,
      port,
      socket: {
        data() {},
        open(s) {
          s.end();
          finish(true);
        },
        error() {
          finish(false);
        },
        connectError() {
          finish(false);
        },
      },
    }).catch(() => finish(false));
  });
}

async function waitForRebootSshPort(ip: string, waitSeconds = 90): Promise<boolean> {
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline) {
    const remainingMs = Math.max(1000, Math.min(5000, deadline - Date.now()));
    if (await probeTcpPort(ip, 22, remainingMs)) {
      return true;
    }
    if (Date.now() < deadline) {
      await Bun.sleep(4000);
    }
  }
  return false;
}

async function main() {
  const opts = parseInstallArgs(process.argv.slice(2));
  const { env } = loadMergedEnv(process.env);
  const inGithubActions = opts.ci || process.env.GITHUB_ACTIONS === "true";

  if (
    opts.ci &&
    ["1", "true", "yes", "on"].includes((env.CLOUDTOP_USE_CUSTOM_IMAGE ?? "").trim().toLowerCase())
  ) {
    console.log("[INFO] CLOUDTOP_USE_CUSTOM_IMAGE=true — skipping nixos-anywhere install.");
    return;
  }

  let publicIp = opts.ip?.trim();
  if (!publicIp) {
    try {
      const outputs = readPulumiStackOutputs(env);
      if (typeof outputs?.publicIp === "string" && outputs.publicIp.trim()) {
        publicIp = outputs.publicIp.trim();
      }
    } catch {
      // Fall back to direct OCI Reserved Public IP discovery
    }
  }
  if (!publicIp) {
    publicIp = await tryReadPublicIpFromOci(env);
  }
  if (!publicIp) {
    throw new Error(
      "Could not determine Cloudtop Reserved Public IP automatically. Pass --ip <PUBLIC_IP> or ensure Phase 2 VM launch has completed.",
    );
  }

  if (inGithubActions) {
    // Never leak the VM's public IP into public GitHub Actions logs
    console.log(`::add-mask::${publicIp}`);
  }

  const target = assertSafeTargetHost(publicIp, opts.user);
  const resolvedIdentity = path.resolve(expandHome(opts.identityFile));
  if (!fs.existsSync(resolvedIdentity)) {
    throw new Error(
      `SSH private key not found at "${resolvedIdentity}". Pass -i /path/to/key or generate ~/.ssh/id_ed25519 via \`bun run setup\`.`,
    );
  }

  const runner = detectRunnerMode(opts.runner, probeLocalRunners());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudtop-nixos-anywhere-"));
  const knownHostsPath = path.join(tmpDir, "known_hosts");

  try {
    const cmd = buildNixosAnywhereCommand({
      runner,
      repoRoot: REPO_ROOT,
      flake: opts.flake,
      buildOn: opts.buildOn,
      identityFile: resolvedIdentity,
      user: target.user,
      ip: target.ip,
    });

    if (opts.dryRun) {
      console.log(`[DRY-RUN] Runner  : ${runner}`);
      console.log(`[DRY-RUN] Flake   : ${opts.flake} (--build-on ${opts.buildOn})`);
      console.log(`[DRY-RUN] Command : ${cmd.command} ${cmd.args.join(" ")}`);
      return;
    }

    const displayTarget = inGithubActions ? `${target.user}@***` : `${target.user}@${target.ip}`;
    console.log(`[INFO] Waiting for SSH readiness on ${displayTarget} (up to ${opts.waitSeconds}s)...`);

    const preflight = await waitForSshPreflight({
      ip: target.ip,
      user: target.user,
      identityFile: resolvedIdentity,
      knownHostsPath,
      waitSeconds: opts.waitSeconds,
    });

    if (!preflight.ok) {
      const allowedCidr = env.CLOUDTOP_SSH_ALLOWED_CIDR?.trim() || "0.0.0.0/0";
      if (opts.ci && allowedCidr !== "0.0.0.0/0") {
        console.log(
          "[INFO] Skipping CI nixos-anywhere step: CLOUDTOP_SSH_ALLOWED_CIDR is restricted to your workstation IP, so the GitHub runner cannot reach TCP 22.",
        );
        console.log(
          "[INFO] Run `bun run vm:install-nixos` locally from your workstation to convert the Ubuntu VM into NixOS.",
        );
        return;
      }
      if (opts.ci && /Permission denied|publickey/i.test(preflight.stderr)) {
        console.log(
          "[INFO] Bootstrap Ubuntu SSH key was not accepted (VM is likely already converted to NixOS or was launched earlier without an ephemeral bootstrap key).",
        );
        console.log(
          "[INFO] If this VM is still on Ubuntu, run `bun run vm:install-nixos` locally with your ~/.ssh/id_ed25519 key.",
        );
        return;
      }
      throw new Error(
        `Unable to reach ${displayTarget} over SSH after ${opts.waitSeconds}s.\nLast SSH error: ${preflight.stderr}`,
      );
    }

    const check = validateUbuntuBootDiskOutput(preflight.stdout);
    console.log(`[OK] ${check.reason}`);
    if (check.action === "skip") {
      return;
    }

    console.log(`[INFO] Running nixos-anywhere (${runner} runner, --build-on ${opts.buildOn}) -> ${opts.flake}...`);
    const installProc = Bun.spawnSync([cmd.command, ...cmd.args], {
      cwd: REPO_ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });

    if (installProc.exitCode !== 0) {
      throw new Error(`nixos-anywhere exited with code ${installProc.exitCode}.`);
    }

    console.log("[OK] nixos-anywhere finished! Waiting for NixOS Cloudtop to reboot onto SSH port 22...");
    await Bun.sleep(10_000);
    const up = await waitForRebootSshPort(target.ip, 90);
    if (up) {
      console.log("[OK] Cloudtop is back online on NixOS! Connect via `bun run ssh:config && ssh cloudtop`.");
    } else {
      console.log("[WARN] VM is still rebooting (first boot builds/mounts /data). Try `ssh cloudtop` in ~30 seconds.");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
