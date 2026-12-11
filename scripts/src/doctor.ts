#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { loadInfraConfig } from "../../infra/src/config.ts";
import { buildOciS3BackendUrl } from "./pulumi-runner.ts";
import { runRepoLeakScan } from "./pre-commit.ts";
import {
  ENCRYPTED_ENV_PATH,
  ENCRYPTED_ENV_REL,
  REPO_ROOT,
  SOPS_CONFIG_PATH,
  assertSafeSopsConfig,
  assertSopsEncryptedDotEnv,
  getDefaultAgeKeyFile,
  loadMergedEnv,
} from "./sops-env.ts";

function checkBinary(name: string): string | null {
  return Bun.which(name) ?? null;
}

function checkTrackedSecrets(): string[] {
  const proc = Bun.spawnSync(["git", "ls-files"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return [];
  const files = proc.stdout.toString().split(/\r?\n/).filter(Boolean);
  const suspicious = /(^|\/)\.env($|\.(?!example$))|\.(pem|key|p12|pfx|age|secret)$|(^|\/)Pulumi\.[^/]+\.yaml$/i;
  return files.filter((f) => suspicious.test(f) && !f.endsWith("Pulumi.yaml"));
}

function main() {
  console.log("=== my-cloudtop Preflight Doctor ===\n");

  console.log(`bun        : ${checkBinary("bun") ?? "MISSING"}`);
  console.log(`sops       : ${checkBinary("sops") ?? "NOT INSTALLED (install via: winget install Mozilla.SOPS)"}`);
  console.log(`age-keygen : ${checkBinary("age-keygen") ?? "NOT INSTALLED (install via: winget install FiloSottile.age)"}`);
  console.log(`gh         : ${checkBinary("gh") ?? "NOT INSTALLED (optional; automates repo/secrets/deploy-key: winget install GitHub.cli)"}`);
  console.log(`pulumi     : ${checkBinary("pulumi") ?? "NOT INSTALLED (optional if deploying via CI; winget install Pulumi.Pulumi)"}`);
  console.log(`git        : ${checkBinary("git") ?? "MISSING"}`);
  console.log(`ssh        : ${checkBinary("ssh") ?? "MISSING"}`);

  const leaked = checkTrackedSecrets();
  if (leaked.length > 0) {
    console.error(`\n[FAIL] Sensitive files tracked by git:\n  - ${leaked.join("\n  - ")}`);
    process.exit(1);
  }
  const leakScan = runRepoLeakScan("all");
  if (leakScan.issues.length > 0) {
    console.error(`\n[FAIL] Public-repo secret scan failed:\n  - ${leakScan.issues.join("\n  - ")}`);
    process.exit(1);
  }
  console.log(`\n[OK] Public-repo secret scan passed (${leakScan.scanned} files, 0 plaintext leaks).`);

  const hooksPath = Bun.spawnSync(["git", "config", "--get", "core.hooksPath"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (hooksPath.exitCode === 0 && hooksPath.stdout.toString("utf8").trim() === ".githooks") {
    console.log("[OK] Git pre-commit secret guard hook (.githooks) is active.");
  } else {
    console.log("[WARN] Git pre-commit secret guard is not active yet — run `bun run hooks:install`.");
  }

  if (fs.existsSync(SOPS_CONFIG_PATH)) {
    assertSafeSopsConfig(fs.readFileSync(SOPS_CONFIG_PATH, "utf8"));
  }

  const hasEncryptedEnv = fs.existsSync(ENCRYPTED_ENV_PATH);
  const hasPlainEnv = fs.existsSync(path.join(REPO_ROOT, ".env"));

  if (hasEncryptedEnv) {
    assertSopsEncryptedDotEnv(fs.readFileSync(ENCRYPTED_ENV_PATH, "utf8"), ENCRYPTED_ENV_REL);
    console.log(`[OK] ${ENCRYPTED_ENV_REL} verified as SOPS-encrypted.`);
  }

  if (!hasEncryptedEnv && !hasPlainEnv) {
    console.log("\n[WARN] Neither config/oci.enc.env nor local .env found yet.");
    console.log("       Recommended: run `bun run setup` (guided Day-1 wizard) or `bun run secrets:init`.");
    console.log(`       Default age key path: ${getDefaultAgeKeyFile()}`);
    return;
  }

  try {
    const { env, source } = loadMergedEnv(process.env);
    const cfg = loadInfraConfig(env);
    const backendUrl = buildOciS3BackendUrl(env);
    console.log(`\n[OK] Config loaded from ${source === "sops" ? ENCRYPTED_ENV_REL : "environment/.env"} and passed Zod validation:`);
    console.log(`     Region          : ${cfg.region}`);
    console.log(`     Shape           : VM.Standard.A1.Flex (${cfg.ocpus} OCPU / ${cfg.memoryGb} GB RAM)`);
    console.log(`     Storage split   : ${cfg.bootVolumeGb} GB boot + ${cfg.dataVolumeGb} GB /data = ${cfg.bootVolumeGb + cfg.dataVolumeGb} GB / 200 GB free`);
    console.log(`     Bootstrap mode  : ${cfg.useCustomImage ? "custom-image (.qcow2 — requires PAYG/Trial quota)" : "nixos-anywhere (Always Free platform Ubuntu ARM64)"}`);
    console.log(`     Instance phase  : ${cfg.enableInstance ? "ENABLED (Phase 2)" : "FOUNDATION ONLY (Phase 1)"}`);
    console.log(`     Protect critical: ${cfg.protectCritical}`);
    console.log(`     Pulumi backend  : ${backendUrl.split("?")[0]}`);

    if (cfg.authMode === "ApiKey" && !cfg.privateKey && cfg.privateKeyPath) {
      if (fs.existsSync(cfg.privateKeyPath)) {
        console.log(`     OCI API key     : found at ${cfg.privateKeyPath}`);
      } else {
        console.error(`\n[FAIL] OCI_PRIVATE_KEY_PATH does not exist: ${cfg.privateKeyPath}`);
        process.exit(1);
      }
    }
  } catch (err) {
    console.error("\n[FAIL] Config validation error:");
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();
