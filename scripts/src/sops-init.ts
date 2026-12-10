#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import {
  ensureAgeKeyAndSopsConfig,
  writeEncryptedDotEnv,
} from "./oci-bootstrap-helpers.ts";
import {
  ENCRYPTED_ENV_PATH,
  ENCRYPTED_ENV_REL,
  REPO_ROOT,
  SOPS_CONFIG_PATH,
  assertSafeSopsConfig,
  assertSopsEncryptedDotEnv,
} from "./sops-env.ts";

function checkBinary(name: string, installHint: string): string {
  const bin = Bun.which(name);
  if (!bin) {
    console.error(`Missing required tool "${name}". Install with:\n  ${installHint}`);
    process.exit(1);
  }
  return bin;
}

function runCheck(): void {
  if (fs.existsSync(SOPS_CONFIG_PATH)) {
    assertSafeSopsConfig(fs.readFileSync(SOPS_CONFIG_PATH, "utf8"));
  }
  if (fs.existsSync(ENCRYPTED_ENV_PATH)) {
    assertSopsEncryptedDotEnv(fs.readFileSync(ENCRYPTED_ENV_PATH, "utf8"), ENCRYPTED_ENV_REL);
    console.log(`[OK] ${ENCRYPTED_ENV_REL} is properly SOPS-encrypted.`);
  } else {
    console.log(`[INFO] ${ENCRYPTED_ENV_REL} not created yet (run \`bun run setup\` or \`bun run secrets:init\` to set up).`);
  }
}

function runInit(): void {
  checkBinary("age-keygen", "winget install FiloSottile.age");
  checkBinary("sops", "winget install Mozilla.SOPS");

  const { keyFile, publicKey, created } = ensureAgeKeyAndSopsConfig();
  if (created) {
    console.log(`Generated new age keypair at ${keyFile} (OUTSIDE this repository).`);
    console.log("IMPORTANT: Back up this key file in your password manager!");
    console.log("           Paste the `AGE-SECRET-KEY-1...` line as GitHub Secret `SOPS_AGE_KEY`.\n");
  } else {
    console.log(`Using existing age key file at ${keyFile}`);
  }
  console.log(`Updated .sops.yaml with public key ${publicKey}`);

  if (fs.existsSync(ENCRYPTED_ENV_PATH)) {
    console.log(`${ENCRYPTED_ENV_REL} already exists. Run \`bun run secrets:edit\` to update it.`);
    return;
  }

  const localEnvPath = path.join(REPO_ROOT, ".env");
  const templatePath = fs.existsSync(localEnvPath)
    ? localEnvPath
    : path.join(REPO_ROOT, ".env.example");

  const rawInput = fs.readFileSync(templatePath, "utf8");
  writeEncryptedDotEnv(rawInput, ENCRYPTED_ENV_PATH);
  console.log(`\nCreated encrypted ${ENCRYPTED_ENV_REL} from ${path.basename(templatePath)}.`);
  console.log("Next steps:");
  console.log("  1. Run `bun run secrets:edit` to fill in your OCI values (use base64 OCI_PRIVATE_KEY).");
  console.log("  2. Delete any local plaintext `.env` file once satisfied (no longer needed!).");
  console.log(`  3. Add your \`AGE-SECRET-KEY-1...\` from ${keyFile} as ONE GitHub Secret named \`SOPS_AGE_KEY\`.`);
}

function runEdit(): void {
  const sopsBin = checkBinary("sops", "winget install Mozilla.SOPS");
  if (!fs.existsSync(ENCRYPTED_ENV_PATH)) {
    console.error(`${ENCRYPTED_ENV_REL} does not exist yet. Run \`bun run setup\` or \`bun run secrets:init\` first.`);
    process.exit(1);
  }
  const proc = Bun.spawnSync(
    [sopsBin, "--input-type", "dotenv", "--output-type", "dotenv", ENCRYPTED_ENV_PATH],
    {
      cwd: REPO_ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (proc.exitCode !== 0) process.exit(proc.exitCode);
  runCheck();
}

const cmd = process.argv[2];
if (cmd === "init") {
  runInit();
} else if (cmd === "edit") {
  runEdit();
} else if (cmd === "check") {
  runCheck();
} else {
  console.error("Usage: bun run scripts/src/sops-init.ts <init|edit|check>");
  process.exit(1);
}
