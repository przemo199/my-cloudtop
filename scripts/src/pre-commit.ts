#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import {
  ENCRYPTED_ENV_REL,
  REPO_ROOT,
  assertSafeSopsConfig,
  assertSopsEncryptedDotEnv,
} from "./sops-env.ts";

const FORBIDDEN_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env($|\.(?!example$))/i,
  /\.(pem|key|p12|pfx|jks|age|secret)$/i,
  /(^|\/)(id_rsa|id_ed25519)(\.pub)?$/i,
  /(^|\/)oci_config/i,
  /(^|\/)Pulumi\.[^/]+\.yaml$/i,
];

// Official public GitHub SSH host key pinned in nixos/modules/vault-and-sync.nix (not a personal key)
const ALLOWED_KNOWN_PUBLIC_KEYS = new Set<string>([
  "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
]);

/**
 * Checks a single repository file (path + UTF-8 contents) for accidental plaintext
 * secrets, private keys, real OCI OCIDs, personal SSH keys, or unencrypted SOPS values.
 * Returns an array of human-readable violation messages (empty = clean).
 */
export function scanFileForPublicRepoLeaks(relPath: string, content: string): string[] {
  const normalized = relPath.replace(/\\/g, "/");
  const issues: string[] = [];

  for (const pat of FORBIDDEN_FILE_PATTERNS) {
    if (pat.test(normalized) && !normalized.endsWith("Pulumi.yaml")) {
      issues.push(`${normalized}: forbidden sensitive filename must never be committed`);
      break;
    }
  }

  if (normalized === ".sops.yaml") {
    try {
      assertSafeSopsConfig(content);
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
    }
    return issues;
  }

  if (normalized === ENCRYPTED_ENV_REL) {
    try {
      assertSopsEncryptedDotEnv(content, normalized);
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
    }
    return issues;
  }

  // Unit test fixtures intentionally contain synthetic strings to test secret detectors
  if (normalized.startsWith("scripts/test/")) {
    return issues;
  }

  // Skip binary-looking content
  if (content.includes("\0")) {
    return issues;
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const loc = `${normalized}:${i + 1}`;

    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) {
      issues.push(`${loc}: detected PEM/OpenSSH private key header`);
    }

    if (/AGE-SECRET-KEY-1[A-Z0-9]{10,}/.test(line)) {
      issues.push(`${loc}: detected age secret key (AGE-SECRET-KEY-1...)`);
    }

    // Real OCI OCIDs have a long unique identifier suffix (unlike short `..replace_me` placeholders)
    if (/\bocid1\.[a-z0-9_-]+\.oc[0-9]+\.[a-z0-9-]*\.[a-z0-9]{25,}\b/i.test(line)) {
      issues.push(`${loc}: detected real OCI OCID (store OCIDs only inside encrypted config/oci.enc.env or GitHub Secrets)`);
    }

    if (/\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/.test(line)) {
      issues.push(`${loc}: detected GitHub access token`);
    }

    const sshPubMatch = line.match(
      /\b(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256)\s+([A-Za-z0-9+/=]{32,})/,
    );
    if (sshPubMatch?.[1] && !ALLOWED_KNOWN_PUBLIC_KEYS.has(sshPubMatch[1])) {
      issues.push(
        `${loc}: detected hardcoded SSH public key (store personal SSH keys in config/oci.enc.env or GitHub Secrets)`,
      );
    }
  }

  return issues;
}

function getStagedFiles(): string[] {
  const proc = Bun.spawnSync(
    ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git diff --cached failed: ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout
    .toString("utf8")
    .split("\0")
    .filter((f) => f.length > 0);
}

function readStagedBlob(relPath: string): string | null {
  const proc = Bun.spawnSync(["git", "show", `:${relPath}`], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return null;
  return proc.stdout.toString("utf8");
}

function getRepoFilesForFullScan(): string[] {
  const tracked = Bun.spawnSync(["git", "ls-files", "-z"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const untracked = Bun.spawnSync(
    ["git", "ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const all = new Set<string>();
  for (const out of [tracked, untracked]) {
    if (out.exitCode !== 0) continue;
    for (const f of out.stdout.toString("utf8").split("\0")) {
      if (f.length > 0) all.add(f);
    }
  }
  return [...all];
}

export function runRepoLeakScan(mode: "staged" | "all"): { scanned: number; issues: string[] } {
  const files = mode === "staged" ? getStagedFiles() : getRepoFilesForFullScan();
  const issues: string[] = [];
  let scanned = 0;

  for (const relPath of files) {
    if (relPath === "bun.lock") continue;
    let content: string | null = null;
    if (mode === "staged") {
      content = readStagedBlob(relPath);
    } else {
      const fullPath = path.join(REPO_ROOT, relPath);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        content = fs.readFileSync(fullPath, "utf8");
      }
    }
    if (content === null) continue;
    scanned++;
    issues.push(...scanFileForPublicRepoLeaks(relPath, content));
  }

  return { scanned, issues };
}

function main() {
  const scanAll = process.argv.includes("--all");
  const mode = scanAll ? "all" : "staged";
  const { scanned, issues } = runRepoLeakScan(mode);

  if (issues.length > 0) {
    console.error(`\n[BLOCKED] Public-repo secret scan found ${issues.length} issue(s):`);
    for (const issue of issues) {
      console.error(`  - ${issue}`);
    }
    console.error("\nFix the issue(s) above before committing or pushing to a public repository.");
    process.exit(1);
  }

  console.log(`[OK] Public-repo secret scan passed (${scanned} ${mode} files checked, 0 leaks).`);
}

if (import.meta.main) {
  main();
}
