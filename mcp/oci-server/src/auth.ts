import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as common from "oci-common";
import { ENCRYPTED_ENV_PATH, loadMergedEnv } from "../../../scripts/src/sops-env.ts";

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

export async function createOciRuntimeContext(
  rawEnv: Record<string, string | undefined> = process.env,
): Promise<OciRuntimeContext> {
  const requestedMode = rawEnv.OCI_AUTH_MODE?.trim().toLowerCase();

  // 1. Explicit InstancePrincipal (standard on the NixOS cloudtop VM — never touches SOPS)
  if (requestedMode === "instanceprincipal") {
    const allowMutations = parseBoolEnv(rawEnv.OCI_MCP_ALLOW_MUTATIONS);
    const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
    const imds = await tryReadOciImds();
    const regionId =
      rawEnv.OCI_REGION ?? imds?.canonicalRegionName ?? imds?.metadata?.cloudtop_region;
    return {
      provider,
      authMode: "InstancePrincipal",
      regionId,
      tenancyId: rawEnv.OCI_TENANCY_OCID,
      defaultCompartmentId:
        rawEnv.OCI_COMPARTMENT_OCID ?? imds?.compartmentId ?? imds?.metadata?.cloudtop_compartment_id,
      namespace: rawEnv.OCI_NAMESPACE ?? imds?.metadata?.cloudtop_namespace,
      allowMutations,
    };
  }

  // Merge in-memory SOPS config/oci.enc.env when present locally (zero plaintext .env needed on disk)
  let env = rawEnv;
  if (!rawEnv.OCI_TENANCY_OCID && fs.existsSync(ENCRYPTED_ENV_PATH) && Bun.which("sops")) {
    try {
      env = loadMergedEnv(rawEnv).env;
    } catch {
      // Fall through to ~/.oci/config or InstancePrincipal if age key isn't present on this machine
    }
  }
  const allowMutations = parseBoolEnv(env.OCI_MCP_ALLOW_MUTATIONS);

  // 2. Environment-based API Key (matches this repo's gitignored .env layout)
  const tenancy = env.OCI_TENANCY_OCID?.trim();
  const user = env.OCI_USER_OCID?.trim();
  const fingerprint = env.OCI_FINGERPRINT?.trim();
  const regionId = env.OCI_REGION?.trim();
  const keyPath = env.OCI_PRIVATE_KEY_PATH?.trim();
  const inlineKey = env.OCI_PRIVATE_KEY?.trim();

  if (tenancy && user && fingerprint && regionId && (inlineKey || keyPath)) {
    const privateKeyPem = inlineKey
      ? normalizePem(inlineKey)
      : fs.readFileSync(keyPath!, "utf8");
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
      namespace: env.OCI_NAMESPACE?.trim(),
      allowMutations,
    };
  }

  // 3. Standard ~/.oci/config file
  const configFilePath =
    env.OCI_CONFIG_FILE?.trim() || path.join(os.homedir(), ".oci", "config");
  const configProfile = env.OCI_CONFIG_PROFILE?.trim() || "DEFAULT";
  if (fs.existsSync(configFilePath)) {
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
      namespace: env.OCI_NAMESPACE?.trim(),
      allowMutations,
    };
  }

  // 4. Auto-fallback to InstancePrincipal when running inside an OCI VM
  const imds = await tryReadOciImds();
  if (imds) {
    const provider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
    return {
      provider,
      authMode: "InstancePrincipal",
      regionId: regionId ?? imds.canonicalRegionName ?? imds.metadata?.cloudtop_region,
      tenancyId: tenancy,
      defaultCompartmentId:
        env.OCI_COMPARTMENT_OCID?.trim() ??
        imds.compartmentId ??
        imds.metadata?.cloudtop_compartment_id,
      namespace: env.OCI_NAMESPACE?.trim() ?? imds.metadata?.cloudtop_namespace,
      allowMutations,
    };
  }

  throw new Error(
    "Unable to initialize OCI authentication. Set OCI_TENANCY_OCID/OCI_USER_OCID/OCI_FINGERPRINT/OCI_REGION/OCI_PRIVATE_KEY_PATH in .env, create ~/.oci/config, or run on an OCI instance with Instance Principal.",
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
