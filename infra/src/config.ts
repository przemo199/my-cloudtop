import { z } from "zod";

export function parseBoolEnv(val: string | undefined, defaultValue = false): boolean {
  if (val === undefined || val.trim() === "") return defaultValue;
  return ["1", "true", "yes", "on"].includes(val.trim().toLowerCase());
}

const boolFromEnv = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((val) => parseBoolEnv(val, defaultValue));

const intFromEnv = (defaultValue: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return defaultValue;
      const parsed = Number.parseInt(val.trim(), 10);
      if (Number.isNaN(parsed)) {
        throw new Error(`Expected integer, got "${val}"`);
      }
      return parsed;
    })
    .pipe(z.number().int().min(min).max(max));

export function isValidIpv4Cidr(cidr: string): boolean {
  const match = cidr.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!match) return false;
  const octets = [match[1], match[2], match[3], match[4]].map((n) => Number(n));
  const prefix = Number(match[5]);
  return octets.every((o) => o >= 0 && o <= 255) && prefix >= 0 && prefix <= 32;
}

const notPlaceholder = (fieldName: string) =>
  z
    .string()
    .min(1, `${fieldName} is required`)
    .refine(
      (val) => !val.toLowerCase().includes("replace_me"),
      `${fieldName} still contains a placeholder value ("replace_me")`,
    );

/**
 * Normalizes an inline PEM key supplied via CI secrets or SOPS (supports raw PEM, escaped \n, or base64).
 */
export function normalizePemKey(raw: string | undefined): string | undefined {
  if (!raw || raw.trim() === "") return undefined;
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

export function isValidPemPrivateKey(pem: string): boolean {
  return pem.includes("BEGIN") && pem.includes("PRIVATE KEY");
}

export const InfraEnvSchema = z
  .object({
    // OCI authentication (accepts "EnvApiKey" as an alias for "ApiKey" for parity with oci-mcp-server)
    OCI_AUTH_MODE: z.preprocess(
      (v) => {
        if (typeof v !== "string") return v;
        const trimmed = v.trim();
        const lower = trimmed.toLowerCase();
        if (lower === "" || lower === "apikey" || lower === "envapikey") return "ApiKey";
        if (lower === "instanceprincipal") return "InstancePrincipal";
        return trimmed;
      },
      z.enum(["ApiKey", "InstancePrincipal"]).default("ApiKey"),
    ),
    OCI_TENANCY_OCID: notPlaceholder("OCI_TENANCY_OCID").refine(
      (v) => v.startsWith("ocid1.tenancy."),
      "OCI_TENANCY_OCID must start with ocid1.tenancy.",
    ),
    OCI_USER_OCID: z.string().optional(),
    OCI_FINGERPRINT: z.string().optional(),
    OCI_REGION: notPlaceholder("OCI_REGION"),
    OCI_PRIVATE_KEY: z.string().optional(),
    OCI_PRIVATE_KEY_PATH: z.string().optional(),
    OCI_PRIVATE_KEY_PASS_PHRASE: z.string().optional(),
    OCI_COMPARTMENT_OCID: notPlaceholder("OCI_COMPARTMENT_OCID").refine(
      (v) => v.startsWith("ocid1.compartment.") || v.startsWith("ocid1.tenancy."),
      "OCI_COMPARTMENT_OCID must start with ocid1.compartment. or ocid1.tenancy.",
    ),
    OCI_NAMESPACE: notPlaceholder("OCI_NAMESPACE"),

    // Naming & buckets
    CLOUDTOP_NAME_PREFIX: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,24}$/, "CLOUDTOP_NAME_PREFIX must be lowercase alphanumeric with hyphens")
      .default("my-cloudtop"),
    CLOUDTOP_ASSETS_BUCKET: z.string().optional(),

    // GitHub repo wiring (passed into OCI Instance Metadata — never hardcoded in Git)
    CLOUDTOP_GITHUB_REPO: z
      .string()
      .regex(/^[^/\s]+\/[^/\s]+$/, "CLOUDTOP_GITHUB_REPO must be in owner/repo format"),
    CLOUDTOP_GITHUB_BRANCH: z.string().min(1).default("main"),

    // Networking & SSH
    CLOUDTOP_SSH_PUBLIC_KEY: z
      .string()
      .min(1, "CLOUDTOP_SSH_PUBLIC_KEY is required")
      .refine(
        (val) => {
          const t = val.trim();
          return (t.startsWith("ssh-") || t.startsWith("ecdsa-") || t.startsWith("sk-")) && !/[\r\n\0]/.test(t);
        },
        "CLOUDTOP_SSH_PUBLIC_KEY must be a single-line OpenSSH public key (not a private key!)",
      ),
    // Optional ephemeral SSH public key injected ONLY into throwaway Ubuntu cloud-init user_data
    // during automated CI nixos-anywhere installs (never added to NixOS ssh_authorized_keys).
    CLOUDTOP_BOOTSTRAP_SSH_PUBLIC_KEY: z
      .string()
      .optional()
      .refine(
        (val) => {
          if (!val || !val.trim()) return true;
          const t = val.trim();
          return (t.startsWith("ssh-") || t.startsWith("ecdsa-") || t.startsWith("sk-")) && !/[\r\n\0]/.test(t);
        },
        "CLOUDTOP_BOOTSTRAP_SSH_PUBLIC_KEY must be a single-line OpenSSH public key (not a private key!)",
      ),
    CLOUDTOP_SSH_ALLOWED_CIDR: z
      .string()
      .default("0.0.0.0/0")
      .refine(isValidIpv4Cidr, "CLOUDTOP_SSH_ALLOWED_CIDR must be a valid IPv4 CIDR (e.g. 203.0.113.10/32 or 0.0.0.0/0)"),
    CLOUDTOP_ENABLE_MOSH: boolFromEnv(true),
    CLOUDTOP_EXPOSE_WEB: boolFromEnv(false),
    CLOUDTOP_EXPOSE_APP_PORTS: boolFromEnv(false),

    // Always Free Ampere A1 sizing (defaults: 2 OCPU / 12 GB RAM; guardrails: <= 4 OCPU, <= 24 GB RAM, <= 200 GB total storage)
    CLOUDTOP_AD_INDEX: intFromEnv(0, 0, 2),
    CLOUDTOP_OCPUS: intFromEnv(2, 1, 4),
    CLOUDTOP_MEMORY_GB: intFromEnv(12, 1, 24),
    CLOUDTOP_BOOT_VOLUME_GB: intFromEnv(80, 50, 150),
    CLOUDTOP_DATA_VOLUME_GB: intFromEnv(120, 50, 150),

    // OS bootstrap mode: default "false" launches OCI Always Free platform Ubuntu ARM64 for `nixos-anywhere`
    // (zero custom-image quota / zero PAYG requirement). Set "true" to build & import the custom NixOS .qcow2 image.
    CLOUDTOP_USE_CUSTOM_IMAGE: boolFromEnv(false),
    CLOUDTOP_NIXOS_IMAGE_OBJECT: z.string().min(1).default("images/nixos-cloudtop-aarch64.qcow2"),
    CLOUDTOP_ENABLE_INSTANCE: boolFromEnv(false),
    // Only relevant when CLOUDTOP_USE_CUSTOM_IMAGE=true: set "false" post-launch to delete the 3 GB custom image
    CLOUDTOP_KEEP_CUSTOM_IMAGE: boolFromEnv(true),
    CLOUDTOP_PROTECT_CRITICAL: boolFromEnv(true),
  })
  .superRefine((data, ctx) => {
    if (data.OCI_AUTH_MODE === "ApiKey") {
      if (!data.OCI_USER_OCID || data.OCI_USER_OCID.toLowerCase().includes("replace_me")) {
        ctx.addIssue({
          code: "custom",
          path: ["OCI_USER_OCID"],
          message: "OCI_USER_OCID is required when OCI_AUTH_MODE=ApiKey",
        });
      }
      if (!data.OCI_FINGERPRINT || data.OCI_FINGERPRINT.toLowerCase().includes("replace_me")) {
        ctx.addIssue({
          code: "custom",
          path: ["OCI_FINGERPRINT"],
          message: "OCI_FINGERPRINT is required when OCI_AUTH_MODE=ApiKey",
        });
      }
      const normalizedKey = normalizePemKey(data.OCI_PRIVATE_KEY);
      const hasKeyPath = Boolean(data.OCI_PRIVATE_KEY_PATH?.trim());
      if (!normalizedKey && !hasKeyPath) {
        ctx.addIssue({
          code: "custom",
          path: ["OCI_PRIVATE_KEY_PATH"],
          message: "Provide either OCI_PRIVATE_KEY_PATH (local) or OCI_PRIVATE_KEY (base64/PEM)",
        });
      } else if (normalizedKey && !isValidPemPrivateKey(normalizedKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["OCI_PRIVATE_KEY"],
          message: "OCI_PRIVATE_KEY must be a valid PEM private key (raw or base64-encoded)",
        });
      }
    }

    const totalStorageGb = data.CLOUDTOP_BOOT_VOLUME_GB + data.CLOUDTOP_DATA_VOLUME_GB;
    if (totalStorageGb > 200) {
      ctx.addIssue({
        code: "custom",
        path: ["CLOUDTOP_DATA_VOLUME_GB"],
        message: `Total block storage (${totalStorageGb} GB) exceeds OCI Always Free limit of 200 GB`,
      });
    }
  });

export type InfraConfig = {
  authMode: "ApiKey" | "InstancePrincipal";
  tenancyOcid: string;
  userOcid?: string;
  fingerprint?: string;
  region: string;
  privateKey?: string;
  privateKeyPath?: string;
  privateKeyPassword?: string;
  compartmentOcid: string;
  namespace: string;
  namePrefix: string;
  assetsBucketName: string;
  githubRepo: string;
  githubBranch: string;
  sshPublicKey: string;
  bootstrapSshPublicKey?: string;
  sshAllowedCidr: string;
  enableMosh: boolean;
  exposeWeb: boolean;
  exposeAppPorts: boolean;
  adIndex: number;
  ocpus: number;
  memoryGb: number;
  bootVolumeGb: number;
  dataVolumeGb: number;
  useCustomImage: boolean;
  nixosImageObject: string;
  enableInstance: boolean;
  keepCustomImage: boolean;
  protectCritical: boolean;
};

export function loadInfraConfig(env: Record<string, string | undefined> = process.env): InfraConfig {
  const parsed = InfraEnvSchema.parse(env);
  const privateKey = normalizePemKey(parsed.OCI_PRIVATE_KEY);
  return {
    authMode: parsed.OCI_AUTH_MODE,
    tenancyOcid: parsed.OCI_TENANCY_OCID.trim(),
    userOcid: parsed.OCI_USER_OCID?.trim() || undefined,
    fingerprint: parsed.OCI_FINGERPRINT?.trim() || undefined,
    region: parsed.OCI_REGION.trim(),
    privateKey,
    privateKeyPath: parsed.OCI_PRIVATE_KEY_PATH?.trim() || undefined,
    // Normalize empty string (e.g. unset GitHub secret) to undefined
    privateKeyPassword: parsed.OCI_PRIVATE_KEY_PASS_PHRASE?.trim() || undefined,
    compartmentOcid: parsed.OCI_COMPARTMENT_OCID.trim(),
    namespace: parsed.OCI_NAMESPACE.trim(),
    namePrefix: parsed.CLOUDTOP_NAME_PREFIX,
    assetsBucketName: parsed.CLOUDTOP_ASSETS_BUCKET?.trim() || `${parsed.CLOUDTOP_NAME_PREFIX}-assets`,
    githubRepo: parsed.CLOUDTOP_GITHUB_REPO.trim(),
    githubBranch: parsed.CLOUDTOP_GITHUB_BRANCH.trim(),
    sshPublicKey: parsed.CLOUDTOP_SSH_PUBLIC_KEY.trim(),
    bootstrapSshPublicKey: parsed.CLOUDTOP_BOOTSTRAP_SSH_PUBLIC_KEY?.trim() || undefined,
    sshAllowedCidr: parsed.CLOUDTOP_SSH_ALLOWED_CIDR.trim(),
    enableMosh: parsed.CLOUDTOP_ENABLE_MOSH,
    exposeWeb: parsed.CLOUDTOP_EXPOSE_WEB,
    exposeAppPorts: parsed.CLOUDTOP_EXPOSE_APP_PORTS,
    adIndex: parsed.CLOUDTOP_AD_INDEX,
    ocpus: parsed.CLOUDTOP_OCPUS,
    memoryGb: parsed.CLOUDTOP_MEMORY_GB,
    bootVolumeGb: parsed.CLOUDTOP_BOOT_VOLUME_GB,
    dataVolumeGb: parsed.CLOUDTOP_DATA_VOLUME_GB,
    useCustomImage: parsed.CLOUDTOP_USE_CUSTOM_IMAGE,
    nixosImageObject: parsed.CLOUDTOP_NIXOS_IMAGE_OBJECT.trim(),
    enableInstance: parsed.CLOUDTOP_ENABLE_INSTANCE,
    keepCustomImage: parsed.CLOUDTOP_KEEP_CUSTOM_IMAGE,
    protectCritical: parsed.CLOUDTOP_PROTECT_CRITICAL,
  };
}
