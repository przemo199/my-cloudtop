import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import * as common from "oci-common";

export type OciAuthMode = "EnvApiKey" | "ConfigFile" | "InstancePrincipal";

export interface OciRuntimeContext {
  provider: common.AuthenticationDetailsProvider;
  authMode: OciAuthMode;
  regionId?: string;
  tenancyId?: string;
  defaultCompartmentId?: string;
  namespace?: string;
  allowMutations: boolean;
}

export interface OciAuthOptions {
  /**
   * Optional path to a SOPS-encrypted dotenv file decrypted strictly in memory via `sops -d`.
   * Defaults to `OCI_SOPS_ENV_FILE` (or `./config/oci.enc.env` if present).
   */
  sopsEnvFile?: string;
}

interface OciInstanceMetadata {
  compartmentId?: string;
  region?: string;
  canonicalRegionName?: string;
  metadata?: Record<string, string>;
}

const IMDS_URL = "http://169.254.169.254/opc/v2/instance/";

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("BEGIN") && trimmed.includes("PRIVATE KEY")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes("BEGIN") && decoded.includes("PRIVATE KEY")) {
    return decoded;
  }
  return trimmed;
}

function parseBoolEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function expandHomePath(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function safeFileExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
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
 * Optionally decrypts a SOPS-encrypted dotenv file purely in memory via `sops --decrypt`.
 * Uses `node:child_process` (`execFileSync`) so it works identically on Node.js, Bun, and Deno.
 */
function tryMergeSopsDotEnv(
  rawEnv: Record<string, string | undefined>,
  explicitPath?: string,
): Record<string, string | undefined> {
  if (
    rawEnv.OCI_TENANCY_OCID?.trim() ||
    parseBoolEnv(rawEnv.OCI_SKIP_SOPS) ||
    parseBoolEnv(rawEnv.CLOUDTOP_SKIP_SOPS)
  ) {
    return rawEnv;
  }

  const candidatePath =
    explicitPath?.trim() ||
    rawEnv.OCI_SOPS_ENV_FILE?.trim() ||
    path.resolve(process.cwd(), "config", "oci.enc.env");

  const resolvedPath = expandHomePath(candidatePath);
  if (!safeFileExists(resolvedPath)) {
    return rawEnv;
  }

  try {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined) {
        cleanEnv[k] = v;
      }
    }

    const plaintext = execFileSync(
      "sops",
      ["--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", resolvedPath],
      {
        encoding: "utf8",
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    const decrypted = parseDotEnv(plaintext);
    const merged: Record<string, string | undefined> = { ...decrypted };
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined && v !== "") {
        merged[k] = v;
      }
    }
    return merged;
  } catch {
    // Fall through to ~/.oci/config or InstancePrincipal if `sops` or age key is unavailable
    return rawEnv;
  }
}

/**
 * Fetches non-secret OCI Instance Metadata when running inside an OCI VM.
 * Fails fast (800ms) on laptops/desktops so local startup stays instantaneous.
 */
async function tryReadOciImds(): Promise<OciInstanceMetadata | null> {
  try {
    const res = await fetch(IMDS_URL, {
      headers: { Authorization: "Bearer Oracle" },
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return null;
    return (await res.json()) as OciInstanceMetadata;
  } catch {
    return null;
  }
}

function resolveImdsMetadata(
  env: Record<string, string | undefined>,
  imds: OciInstanceMetadata | null,
) {
  return {
    regionId:
      env.OCI_REGION?.trim() ||
      imds?.canonicalRegionName ||
      imds?.metadata?.oci_region ||
      imds?.metadata?.cloudtop_region,
    defaultCompartmentId:
      env.OCI_COMPARTMENT_OCID?.trim() ||
      imds?.compartmentId ||
      imds?.metadata?.oci_compartment_id ||
      imds?.metadata?.cloudtop_compartment_id,
    namespace:
      env.OCI_NAMESPACE?.trim() ||
      imds?.metadata?.oci_namespace ||
      imds?.metadata?.cloudtop_namespace,
  };
}

export async function createOciRuntimeContext(
  rawEnv: Record<string, string | undefined> = process.env,
  options: OciAuthOptions = {},
): Promise<OciRuntimeContext> {
  const requestedMode = rawEnv.OCI_AUTH_MODE?.trim().toLowerCase();

  // 1. Explicit InstancePrincipal (standard inside OCI VMs — never touches SOPS or local config)
  if (requestedMode === "instanceprincipal") {
    const allowMutations = parseBoolEnv(rawEnv.OCI_MCP_ALLOW_MUTATIONS);
    const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
    const imds = await tryReadOciImds();
    const resolved = resolveImdsMetadata(rawEnv, imds);
    return {
      provider,
      authMode: "InstancePrincipal",
      regionId: resolved.regionId,
      tenancyId: rawEnv.OCI_TENANCY_OCID?.trim() || undefined,
      defaultCompartmentId: resolved.defaultCompartmentId,
      namespace: resolved.namespace,
      allowMutations,
    };
  }

  // Merge optional in-memory SOPS dotenv when configured/present locally
  const env = tryMergeSopsDotEnv(rawEnv, options.sopsEnvFile);
  const allowMutations = parseBoolEnv(env.OCI_MCP_ALLOW_MUTATIONS);

  // 2. Environment-based API Key
  const tenancy = env.OCI_TENANCY_OCID?.trim();
  const user = env.OCI_USER_OCID?.trim();
  const fingerprint = env.OCI_FINGERPRINT?.trim();
  const regionId = env.OCI_REGION?.trim();
  const keyPath = env.OCI_PRIVATE_KEY_PATH?.trim();
  const inlineKey = env.OCI_PRIVATE_KEY?.trim();

  if (tenancy && user && fingerprint && regionId && (inlineKey || keyPath)) {
    const privateKeyPem = inlineKey
      ? normalizePem(inlineKey)
      : fs.readFileSync(expandHomePath(keyPath!), "utf8");
    const region = common.Region.fromRegionId(regionId);
    const provider = new common.SimpleAuthenticationDetailsProvider(
      tenancy,
      user,
      fingerprint,
      privateKeyPem,
      env.OCI_PRIVATE_KEY_PASS_PHRASE?.trim() || null,
      region,
    );
    return {
      provider,
      authMode: "EnvApiKey",
      regionId,
      tenancyId: tenancy,
      defaultCompartmentId: env.OCI_COMPARTMENT_OCID?.trim() || tenancy,
      namespace: env.OCI_NAMESPACE?.trim() || undefined,
      allowMutations,
    };
  }

  // 3. Standard ~/.oci/config file
  const configFilePath = env.OCI_CONFIG_FILE?.trim()
    ? expandHomePath(env.OCI_CONFIG_FILE.trim())
    : path.join(os.homedir(), ".oci", "config");
  const configProfile = env.OCI_CONFIG_PROFILE?.trim() || "DEFAULT";
  if (safeFileExists(configFilePath)) {
    const provider = new common.ConfigFileAuthenticationDetailsProvider(
      configFilePath,
      configProfile,
    );
    const resolvedRegion = regionId || provider.getRegion()?.regionId;
    return {
      provider,
      authMode: "ConfigFile",
      regionId: resolvedRegion,
      tenancyId: tenancy || provider.getTenantId(),
      defaultCompartmentId: env.OCI_COMPARTMENT_OCID?.trim() || provider.getTenantId(),
      namespace: env.OCI_NAMESPACE?.trim() || undefined,
      allowMutations,
    };
  }

  // 4. Auto-fallback to InstancePrincipal when running inside an OCI VM
  const imds = await tryReadOciImds();
  if (imds) {
    const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
    const resolved = resolveImdsMetadata(env, imds);
    return {
      provider,
      authMode: "InstancePrincipal",
      regionId: resolved.regionId,
      tenancyId: tenancy || undefined,
      defaultCompartmentId: resolved.defaultCompartmentId,
      namespace: resolved.namespace,
      allowMutations,
    };
  }

  throw new Error(
    "Unable to initialize OCI authentication. Set OCI_TENANCY_OCID/OCI_USER_OCID/OCI_FINGERPRINT/OCI_REGION/OCI_PRIVATE_KEY_PATH (or OCI_PRIVATE_KEY), create ~/.oci/config, or run on an OCI instance with Instance Principal.",
  );
}

export function configureClientRegion<T extends { regionId: string }>(
  client: T,
  ctx: OciRuntimeContext,
  overrideRegion?: string,
): T {
  const targetRegion = overrideRegion?.trim() || ctx.regionId;
  if (targetRegion) {
    client.regionId = targetRegion;
  }
  return client;
}

export function resolveCompartmentId(
  ctx: OciRuntimeContext,
  inputCompartmentId?: string,
): string {
  const resolved = inputCompartmentId?.trim() || ctx.defaultCompartmentId;
  if (!resolved) {
    throw new Error(
      "compartmentId is required (pass it as an argument or set OCI_COMPARTMENT_OCID).",
    );
  }
  return resolved;
}
