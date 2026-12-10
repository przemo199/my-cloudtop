import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "oci-core";
import * as identity from "oci-identity";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "../../mcp/oci-server/src/auth.ts";
import {
  ENCRYPTED_ENV_PATH,
  ENCRYPTED_ENV_REL,
  REPO_ROOT,
  SOPS_CONFIG_PATH,
  assertSopsEncryptedDotEnv,
  getDefaultAgeKeyFile,
} from "./sops-env.ts";

export interface ParsedOciConfig {
  tenancy?: string;
  user?: string;
  fingerprint?: string;
  region?: string;
  keyFile?: string;
}

/**
 * Parses an OCI `~/.oci/config` file or the config snippet printed by the OCI Console.
 */
export function parseOciConfigSnippet(
  raw: string,
  profile = "DEFAULT",
): ParsedOciConfig {
  const result: ParsedOciConfig = {};
  let activeProfile: string | null = null;
  let sawAnySection = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch?.[1]) {
      sawAnySection = true;
      activeProfile = sectionMatch[1].trim();
      continue;
    }

    if (sawAnySection && activeProfile !== profile) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).trim();
    if (!val) continue;

    if (key === "tenancy") result.tenancy = val;
    else if (key === "user") result.user = val;
    else if (key === "fingerprint") result.fingerprint = val;
    else if (key === "region") result.region = val;
    else if (key === "key_file") result.keyFile = val;
  }

  return result;
}

export interface EnsureCompartmentResult {
  compartmentId: string;
  name: string;
  created: boolean;
}

/**
 * Idempotently finds or creates a dedicated OCI compartment under the root tenancy.
 */
export async function ensureCompartment(
  env: Record<string, string | undefined>,
  compartmentName: string,
): Promise<EnsureCompartmentResult> {
  const ctx = await createOciRuntimeContext(env);
  const tenancyId = env.OCI_TENANCY_OCID?.trim() || ctx.tenancyId;
  if (!tenancyId) {
    throw new Error("OCI_TENANCY_OCID is required to create or look up a compartment.");
  }

  const idClient = configureClientRegion(
    new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    const existing = await idClient.listCompartments({
      compartmentId: tenancyId,
      name: compartmentName,
      lifecycleState: identity.models.Compartment.LifecycleState.Active,
    });
    const active = existing.items[0];
    if (active?.id) {
      return { compartmentId: active.id, name: compartmentName, created: false };
    }

    const created = await idClient.createCompartment({
      createCompartmentDetails: {
        compartmentId: tenancyId,
        name: compartmentName,
        description: `Dedicated compartment for ${compartmentName} Always Free NixOS Cloudtop`,
        freeformTags: {
          "managed-by": "my-cloudtop-setup",
        },
      },
    });

    const newId = created.compartment.id;
    // Wait briefly for OCI IAM compartment propagation to reach ACTIVE
    // (newly created compartments can transiently return 404 NotAuthorizedOrNotFound for a few seconds)
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const check = await idClient.getCompartment({ compartmentId: newId });
        if (check.compartment.lifecycleState === identity.models.Compartment.LifecycleState.Active) {
          break;
        }
      } catch (err) {
        const status =
          typeof err === "object" && err !== null && "statusCode" in err
            ? (err as { statusCode?: number }).statusCode
            : undefined;
        if (status !== 404) throw err;
      }
      await Bun.sleep(2000);
    }

    return { compartmentId: newId, name: compartmentName, created: true };
  } finally {
    idClient.close();
  }
}

export interface CreatedCustomerSecretKey {
  accessKeyId: string;
  secretAccessKey: string;
  displayName: string;
}

/**
 * Creates an OCI Customer Secret Key (S3-compatible Access Key + Secret Key) for the user,
 * checking OCI's hard limit of 2 keys per user first.
 */
export async function createOciCustomerSecretKey(
  env: Record<string, string | undefined>,
  displayName = "my-cloudtop-s3",
): Promise<CreatedCustomerSecretKey> {
  const ctx = await createOciRuntimeContext(env);
  const userId = env.OCI_USER_OCID?.trim();
  if (!userId) {
    throw new Error("OCI_USER_OCID is required to create an OCI Customer Secret Key.");
  }

  const idClient = configureClientRegion(
    new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    const existing = await idClient.listCustomerSecretKeys({ userId });
    const activeKeys = existing.items.filter(
      (k) => k.lifecycleState !== identity.models.CustomerSecretKeySummary.LifecycleState.Deleted,
    );
    if (activeKeys.length >= 2) {
      const names = activeKeys.map((k) => `"${k.displayName}"`).join(", ");
      throw new Error(
        `OCI limits each user to 2 Customer Secret Keys (you already have: ${names}). Reuse an existing key or delete an unused one in OCI Console -> My Profile -> Customer Secret Keys.`,
      );
    }

    const res = await idClient.createCustomerSecretKey({
      userId,
      createCustomerSecretKeyDetails: {
        displayName,
      },
    });

    const accessKeyId = res.customerSecretKey.id;
    const secretAccessKey = res.customerSecretKey.key;
    if (!accessKeyId || !secretAccessKey) {
      throw new Error("OCI did not return both access key ID and secret key.");
    }

    return { accessKeyId, secretAccessKey, displayName };
  } finally {
    idClient.close();
  }
}

/**
 * Encrypts dotenv content into `config/oci.enc.env` using `sops` and verifies that
 * zero plaintext values exist before writing to disk.
 */
export function writeEncryptedDotEnv(
  plainDotEnv: string,
  targetPath = ENCRYPTED_ENV_PATH,
  env: Record<string, string | undefined> = process.env,
): void {
  const sopsBin = Bun.which("sops");
  if (!sopsBin) {
    throw new Error('Missing "sops". Install with: winget install Mozilla.SOPS');
  }

  const relTarget = path.relative(REPO_ROOT, targetPath).replace(/\\/g, "/");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  // Try stdin encryption first (Linux/macOS); on Windows use a short-lived temp file outside the repo
  let ciphertext: string | null = null;
  if (process.platform !== "win32") {
    const enc = Bun.spawnSync(
      [
        sopsBin,
        "--encrypt",
        "--filename-override",
        relTarget,
        "--input-type",
        "dotenv",
        "--output-type",
        "dotenv",
        "/dev/stdin",
      ],
      {
        cwd: REPO_ROOT,
        env,
        stdin: new Blob([plainDotEnv]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (enc.exitCode === 0) {
      ciphertext = enc.stdout.toString("utf8");
    }
  }

  if (ciphertext === null) {
    // Use an unpredictable private temp directory (0700) to avoid symlink/TOCTOU risks in shared temp dirs
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-cloudtop-sops-"));
    if (process.platform !== "win32") {
      fs.chmodSync(tmpDir, 0o700);
    }
    const tmpPlain = path.join(tmpDir, "oci.env");
    try {
      fs.writeFileSync(tmpPlain, plainDotEnv, { encoding: "utf8", mode: 0o600 });
      const encFile = Bun.spawnSync(
        [
          sopsBin,
          "--encrypt",
          "--filename-override",
          relTarget,
          "--input-type",
          "dotenv",
          "--output-type",
          "dotenv",
          tmpPlain,
        ],
        {
          cwd: REPO_ROOT,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (encFile.exitCode !== 0) {
        throw new Error(
          `sops encryption failed: ${encFile.stderr.toString("utf8").trim() || `exit ${encFile.exitCode}`}`,
        );
      }
      ciphertext = encFile.stdout.toString("utf8");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  assertSopsEncryptedDotEnv(ciphertext, ENCRYPTED_ENV_REL);
  fs.writeFileSync(targetPath, ciphertext, "utf8");
}

/**
 * Extracts public (`age1...`) and secret (`AGE-SECRET-KEY-1...`) keys from an age keys.txt file.
 */
export function extractAgeKeys(keyFileContent: string): {
  publicKey: string;
  secretKey: string;
} {
  const pubMatch = keyFileContent.match(/public key:\s*(age1[a-z0-9]+)/i);
  const secMatch = keyFileContent.match(/^(AGE-SECRET-KEY-1[A-Z0-9]+)\s*$/m);
  if (!pubMatch?.[1] || !secMatch?.[1]) {
    throw new Error("Could not extract public/secret age keys from keys.txt.");
  }
  return { publicKey: pubMatch[1], secretKey: secMatch[1] };
}

/**
 * Shared helper that ensures the local age keypair exists outside the repo and updates
 * `.sops.yaml` with ONLY the public key (`age1...`).
 */
export function ensureAgeKeyAndSopsConfig(): {
  keyFile: string;
  publicKey: string;
  secretKey: string;
  created: boolean;
} {
  const ageKeygen = Bun.which("age-keygen");
  if (!ageKeygen) {
    throw new Error('Missing "age-keygen". Install with: winget install FiloSottile.age');
  }

  const keyFile = getDefaultAgeKeyFile();
  let created = false;
  if (!fs.existsSync(keyFile)) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const gen = Bun.spawnSync([ageKeygen, "-o", keyFile], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (gen.exitCode !== 0) {
      throw new Error(`age-keygen exited with code ${gen.exitCode}`);
    }
    if (process.platform !== "win32") {
      fs.chmodSync(keyFile, 0o600);
    }
    created = true;
  }

  const { publicKey, secretKey } = extractAgeKeys(fs.readFileSync(keyFile, "utf8"));
  const sopsYaml = [
    "# SOPS encryption rules for my-cloudtop (public key only — safe to commit).",
    "creation_rules:",
    "  - path_regex: ^config/oci\\.enc\\.env$",
    "    age: >-",
    `      ${publicKey}`,
    "",
  ].join("\n");
  fs.writeFileSync(SOPS_CONFIG_PATH, sopsYaml, "utf8");

  return { keyFile, publicKey, secretKey, created };
}

/**
 * Checks OCI Compute Capacity Reports across Availability Domains for VM.Standard.A1.Flex
 * (4 OCPU / 24 GB) and returns the first AD index reporting AVAILABLE capacity, or 0.
 */
export async function findRecommendedA1AdIndex(
  env: Record<string, string | undefined>,
  ocpus = 4,
  memoryInGBs = 24,
): Promise<{ adIndex: number; adName?: string; available: boolean }> {
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const tenancyId = env.OCI_TENANCY_OCID?.trim() || ctx.tenancyId || compartmentId;

  const idClient = configureClientRegion(
    new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );
  const computeClient = configureClientRegion(
    new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    const ads = await idClient.listAvailabilityDomains({ compartmentId: tenancyId });
    for (let i = 0; i < ads.items.length; i++) {
      const adName = ads.items[i]?.name;
      if (!adName) continue;
      try {
        const report = await computeClient.createComputeCapacityReport({
          createComputeCapacityReportDetails: {
            compartmentId,
            availabilityDomain: adName,
            shapeAvailabilities: [
              {
                instanceShape: "VM.Standard.A1.Flex",
                instanceShapeConfig: { ocpus, memoryInGBs },
              },
            ],
          },
        });
        const status = report.computeCapacityReport.shapeAvailabilities[0]?.availabilityStatus;
        if (status === core.models.CapacityReportShapeAvailability.AvailabilityStatus.Available) {
          return { adIndex: i, adName, available: true };
        }
      } catch {
        // Continue checking remaining ADs
      }
    }
    return { adIndex: 0, adName: ads.items[0]?.name, available: false };
  } finally {
    idClient.close();
    computeClient.close();
  }
}

/**
 * Formats a key/value map into a clean dotenv string suitable for SOPS encryption.
 */
export function formatDotEnv(entries: Record<string, string>): string {
  const lines = [
    "# Managed by `bun run setup` / `bun run secrets:edit` (SOPS + age encrypted)",
  ];
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}
