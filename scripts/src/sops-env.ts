import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
export const SOPS_CONFIG_PATH = path.join(REPO_ROOT, ".sops.yaml");
export const ENCRYPTED_ENV_REL = "config/oci.enc.env";
export const ENCRYPTED_ENV_PATH = path.join(REPO_ROOT, ENCRYPTED_ENV_REL);

/**
 * Returns the platform default path where SOPS automatically looks for age private keys.
 */
export function getDefaultAgeKeyFile(): string {
  if (process.env.SOPS_AGE_KEY_FILE?.trim()) {
    return process.env.SOPS_AGE_KEY_FILE.trim();
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "sops", "age", "keys.txt");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "sops", "age", "keys.txt");
}

/**
 * Parses dotenv KEY=VALUE content (ignoring comments and SOPS metadata keys).
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!key || key.startsWith("sops_")) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Strictly verifies that a dotenv file is SOPS-encrypted so plaintext secrets can never
 * accidentally be committed into config/oci.enc.env.
 */
export function assertSopsEncryptedDotEnv(content: string, label = ENCRYPTED_ENV_REL): void {
  const lines = content.split(/\r?\n/);
  let hasSopsVersion = false;
  let hasSopsMac = false;
  let encryptedValueCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("#")) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim();

    if (key === "sops_version") {
      hasSopsVersion = value.length > 0;
      continue;
    }
    if (key === "sops_mac") {
      hasSopsMac = value.startsWith("ENC[");
      continue;
    }
    if (key.startsWith("sops_")) {
      continue;
    }

    // Empty values are safe; any non-empty value MUST be SOPS-encrypted
    if (value === "" || value === '""' || value === "''") {
      continue;
    }

    const unquoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
        ? value.slice(1, -1)
        : value;

    if (!unquoted.startsWith("ENC[AES256_GCM,")) {
      throw new Error(
        `${label}:${i + 1}: key "${key}" appears to be UNENCRYPTED plaintext! Encrypt with \`sops\` before committing.`,
      );
    }
    encryptedValueCount++;
  }

  if (!hasSopsVersion || !hasSopsMac || encryptedValueCount === 0) {
    throw new Error(
      `${label} is missing required SOPS encryption metadata (sops_version / sops_mac / encrypted keys).`,
    );
  }
}

/**
 * Verifies .sops.yaml never contains an accidental AGE-SECRET-KEY private key.
 */
export function assertSafeSopsConfig(content: string): void {
  if (content.includes("AGE-SECRET-KEY-")) {
    throw new Error(
      ".sops.yaml contains an AGE-SECRET-KEY private key! Only public keys (age1...) may be stored in .sops.yaml.",
    );
  }
}

/**
 * Decrypts config/oci.enc.env purely in memory via `sops -d` (never writes plaintext to disk).
 */
export function decryptSopsDotEnv(
  filePath = ENCRYPTED_ENV_PATH,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const sopsBin = Bun.which("sops");
  if (!sopsBin) {
    throw new Error(
      `Found ${path.relative(REPO_ROOT, filePath)} but "sops" is not installed. Install via: winget install Mozilla.SOPS`,
    );
  }

  const proc = Bun.spawnSync(
    [sopsBin, "--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", filePath],
    {
      cwd: REPO_ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  if (proc.exitCode !== 0) {
    const stderr = proc.stderr.toString("utf8").trim();
    throw new Error(
      `Failed to decrypt ${path.relative(REPO_ROOT, filePath)} via sops: ${stderr || `exit ${proc.exitCode}`}`,
    );
  }

  return parseDotEnv(proc.stdout.toString("utf8"));
}

/**
 * Loads environment variables by decrypting config/oci.enc.env in memory (if present)
 * and merging with process.env so explicit env vars / GitHub Variables always win.
 */
export function loadMergedEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  filePath = ENCRYPTED_ENV_PATH,
): { env: Record<string, string | undefined>; source: "sops" | "env" } {
  const skipSops = ["1", "true", "yes"].includes(
    (baseEnv.CLOUDTOP_SKIP_SOPS ?? "").trim().toLowerCase(),
  );

  if (!skipSops && fs.existsSync(filePath)) {
    const decrypted = decryptSopsDotEnv(filePath, baseEnv);
    const merged: Record<string, string | undefined> = { ...decrypted };
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v !== undefined && v !== "") {
        merged[k] = v;
      }
    }
    return { env: merged, source: "sops" };
  }

  return { env: { ...baseEnv }, source: "env" };
}
