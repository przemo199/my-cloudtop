#!/usr/bin/env bun
import crypto from "node:crypto";
import fs from "node:fs";
import {
  ENCRYPTED_ENV_PATH,
  ENCRYPTED_ENV_REL,
  assertSopsEncryptedDotEnv,
  decryptSopsDotEnv,
} from "./sops-env.ts";

/**
 * Determines whether a decrypted env key should be masked via GitHub Actions `::add-mask::`.
 * Masks credentials, OCIDs, personal SSH key/CIDR values, region, and bucket names while
 * avoiding short booleans/digits/branch names ("0", "true", "false", "main", "prod")
 * which would otherwise corrupt every matching substring across the entire CI log.
 */
export function shouldMaskEnvKey(key: string): boolean {
  return /(PRIVATE_KEY|SECRET|PASS|TOKEN|ACCESS_KEY|FINGERPRINT|OCID|NAMESPACE|SOPS_AGE_KEY|SSH_ALLOWED_CIDR|SSH_PUBLIC_KEY|STATE_BUCKET|ASSETS_BUCKET|OCI_REGION)/i.test(
    key,
  );
}

export function shouldMaskEnvValue(key: string, value: string): boolean {
  if (!shouldMaskEnvKey(key)) return false;
  const trimmed = value.trim();
  if (trimmed.length < 4) return false;
  // Don't mask universal wildcards that would redact unrelated CIDR strings in CI output
  if (key === "CLOUDTOP_SSH_ALLOWED_CIDR" && trimmed === "0.0.0.0/0") return false;
  return true;
}

/**
 * GitHub Actions helper:
 * Decrypts config/oci.enc.env in memory via SOPS_AGE_KEY, masks sensitive values with
 * GitHub Actions `::add-mask::`, and exports missing keys into $GITHUB_ENV without
 * overwriting explicit workflow env vars / Repository Variables.
 */
function main() {
  const githubEnvFile = process.env.GITHUB_ENV;
  if (!githubEnvFile) {
    throw new Error("GITHUB_ENV is not set — this script is intended for GitHub Actions.");
  }

  if (!fs.existsSync(ENCRYPTED_ENV_PATH)) {
    console.log(`No ${ENCRYPTED_ENV_REL} found; using repository secrets/variables directly.`);
    return;
  }

  if (!process.env.SOPS_AGE_KEY?.trim() && !process.env.SOPS_AGE_KEY_FILE?.trim()) {
    throw new Error(
      `${ENCRYPTED_ENV_REL} exists in the repository, but GitHub Secret SOPS_AGE_KEY is not set!`,
    );
  }

  const raw = fs.readFileSync(ENCRYPTED_ENV_PATH, "utf8");
  assertSopsEncryptedDotEnv(raw, ENCRYPTED_ENV_REL);

  const decrypted = decryptSopsDotEnv(ENCRYPTED_ENV_PATH, process.env);
  const envChunks: string[] = [];
  let exported = 0;

  for (const [key, value] of Object.entries(decrypted)) {
    if (!value) continue;

    if (shouldMaskEnvValue(key, value)) {
      for (const line of value.split(/\r?\n/)) {
        if (line.trim().length >= 4) {
          console.log(`::add-mask::${line}`);
        }
      }
    }

    // Never overwrite explicit workflow vars (e.g. GitHub Repository Variables like CLOUDTOP_ENABLE_INSTANCE)
    if (process.env[key] && process.env[key]!.trim().length > 0) {
      continue;
    }

    // Use a random heredoc delimiter so multiline PEM keys export safely into $GITHUB_ENV
    const delimiter = `SOPS_EOF_${crypto.randomBytes(8).toString("hex")}`;
    envChunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
    exported++;
  }

  if (envChunks.length > 0) {
    fs.appendFileSync(githubEnvFile, envChunks.join(""), "utf8");
  }

  console.log(`Decrypted ${ENCRYPTED_ENV_REL} in memory and exported ${exported} variables to GITHUB_ENV.`);
}

if (import.meta.main) {
  main();
}
