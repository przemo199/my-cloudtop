#!/usr/bin/env bun
import path from "node:path";
import { ensureStateBucket } from "./bootstrap-state-bucket.ts";
import { loadMergedEnv } from "./sops-env.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const INFRA_DIR = path.join(REPO_ROOT, "infra");

function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const val = env[name]?.trim();
  if (!val) {
    throw new Error(
      `Missing required environment variable: ${name} (set in config/oci.enc.env via \`bun run secrets:edit\`, local .env, or GitHub Secrets)`,
    );
  }
  return val;
}

export function buildOciS3BackendUrl(env: Record<string, string | undefined>): string {
  const bucket = env.OCI_STATE_BUCKET?.trim();
  const namespace = env.OCI_NAMESPACE?.trim();
  const region = env.OCI_REGION?.trim();
  if (!bucket || !namespace || !region) {
    throw new Error("OCI_STATE_BUCKET, OCI_NAMESPACE, and OCI_REGION are required for OCI S3 backend URL");
  }
  const endpoint = `${namespace}.compat.objectstorage.${region}.oraclecloud.com`;
  return `s3://${bucket}?endpoint=${endpoint}&region=${region}&s3ForcePathStyle=true`;
}

/**
 * Shared helper that reads Pulumi stack outputs JSON from the OCI Object Storage backend
 * when `pulumi` CLI is available locally. Returns null gracefully if Pulumi is not installed
 * or the stack has not been deployed yet.
 */
export function readPulumiStackOutputs(
  env: Record<string, string | undefined>,
): Record<string, unknown> | null {
  if (!Bun.which("pulumi")) return null;
  if (!env.OCI_STATE_BUCKET?.trim() || !env.OCI_NAMESPACE?.trim() || !env.OCI_REGION?.trim()) {
    return null;
  }

  const backendUrl = buildOciS3BackendUrl(env);
  const stack = env.PULUMI_STACK?.trim() || "prod";
  const pulumiEnv: Record<string, string | undefined> = {
    ...env,
    AWS_REGION: env.AWS_REGION?.trim() || env.OCI_REGION?.trim(),
    AWS_REQUEST_CHECKSUM_CALCULATION: env.AWS_REQUEST_CHECKSUM_CALCULATION || "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: env.AWS_RESPONSE_CHECKSUM_VALIDATION || "when_required",
  };

  if (
    Bun.spawnSync(["pulumi", "login", backendUrl], {
      cwd: INFRA_DIR,
      env: pulumiEnv,
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode !== 0
  ) {
    return null;
  }

  if (
    Bun.spawnSync(["pulumi", "stack", "select", stack], {
      cwd: INFRA_DIR,
      env: pulumiEnv,
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode !== 0
  ) {
    return null;
  }

  const out = Bun.spawnSync(["pulumi", "stack", "output", "--json", "--show-secrets"], {
    cwd: INFRA_DIR,
    env: pulumiEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (out.exitCode !== 0) return null;

  try {
    return JSON.parse(out.stdout.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function runPulumi(
  args: string[],
  env: Record<string, string | undefined>,
  quietStdout = false,
): number {
  const proc = Bun.spawnSync(["pulumi", ...args], {
    cwd: INFRA_DIR,
    env,
    stdin: "inherit",
    stdout: quietStdout ? "pipe" : "inherit",
    stderr: "inherit",
  });
  return proc.exitCode;
}

async function main() {
  const action = process.argv[2];
  const extraArgs = process.argv.slice(3);

  if (!action || !["login", "preview", "up", "refresh", "outputs", "destroy"].includes(action)) {
    console.error("Usage: bun run scripts/src/pulumi-runner.ts <login|preview|up|refresh|outputs|destroy> [extra pulumi args]");
    process.exit(1);
  }

  const quietSetup = action === "outputs";
  const log = quietSetup ? console.error : console.log;

  // Decrypt config/oci.enc.env purely in memory (if present) and merge with process.env
  const { env, source } = loadMergedEnv(process.env);
  if (source === "sops") {
    log("Loaded OCI/Pulumi config in memory from config/oci.enc.env (sops + age).");
  }

  // Idempotently ensure the private OCI state bucket exists & auto-discover OCI_NAMESPACE if unset
  const skipBootstrap = ["1", "true", "yes"].includes(
    (env.CLOUDTOP_SKIP_BUCKET_BOOTSTRAP ?? "").trim().toLowerCase(),
  );
  if (!skipBootstrap) {
    const ensured = await ensureStateBucket(env);
    env.OCI_STATE_BUCKET = ensured.bucketName;
    env.OCI_NAMESPACE = ensured.namespace;
    if (ensured.created) {
      log(
        process.env.GITHUB_ACTIONS
          ? "Created private OCI state bucket."
          : `Created private OCI state bucket "${ensured.bucketName}" (namespace: ${ensured.namespace}).`,
      );
    }
  }

  // Validate required backend & encryption env vars before invoking Pulumi
  requireEnv(env, "OCI_STATE_BUCKET");
  requireEnv(env, "OCI_NAMESPACE");
  requireEnv(env, "OCI_REGION");
  requireEnv(env, "AWS_ACCESS_KEY_ID");
  requireEnv(env, "AWS_SECRET_ACCESS_KEY");
  requireEnv(env, "PULUMI_CONFIG_PASSPHRASE");

  const stack = env.PULUMI_STACK?.trim() || "prod";
  const backendUrl = buildOciS3BackendUrl(env);

  // Required for OCI Object Storage S3 Compatibility API with modern AWS SDK v2 (used by Pulumi)
  env.AWS_REGION = env.AWS_REGION?.trim() || env.OCI_REGION?.trim();
  env.AWS_REQUEST_CHECKSUM_CALCULATION = env.AWS_REQUEST_CHECKSUM_CALCULATION || "when_required";
  env.AWS_RESPONSE_CHECKSUM_VALIDATION = env.AWS_RESPONSE_CHECKSUM_VALIDATION || "when_required";

  log(
    process.env.GITHUB_ACTIONS
      ? "Logging Pulumi into private OCI Object Storage backend..."
      : `Logging Pulumi into OCI Object Storage backend (${env.OCI_STATE_BUCKET})...`,
  );
  const loginCode = runPulumi(["login", backendUrl], env, quietSetup);
  if (loginCode !== 0) process.exit(loginCode);

  if (action === "login") return;

  // Ensure stack exists and is selected
  const selectCode = runPulumi(["stack", "select", stack, "--create"], env, quietSetup);
  if (selectCode !== 0) process.exit(selectCode);

  if (action === "outputs") {
    process.exit(runPulumi(["stack", "output", ...extraArgs], env));
  }

  process.exit(runPulumi([action, ...extraArgs], env));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
