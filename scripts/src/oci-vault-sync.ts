#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import * as common from "oci-common";
import * as secrets from "oci-secrets";
import * as vault from "oci-vault";

interface SecretTarget {
  vaultSecretName: string;
  fileName: string;
  mode?: number;
  ensureTrailingNewline?: boolean;
  transform?: (raw: string) => string;
}

const APP_SECRET_NAME_REGEX = /^app-([a-z][a-z0-9-]{1,31})-env$/;
const OPENSSH_PUBKEY_PREFIXES = [
  "ssh-ed25519 ",
  "ecdsa-sha2-nistp256 ",
  "ecdsa-sha2-nistp384 ",
  "ecdsa-sha2-nistp521 ",
  "ssh-rsa ",
  "sk-ssh-ed25519@openssh.com ",
  "sk-ecdsa-sha2-nistp256@openssh.com ",
] as const;

export function parseAppSecretName(secretName: string): string | undefined {
  const match = APP_SECRET_NAME_REGEX.exec(secretName.trim());
  return match?.[1];
}

/**
 * Validates and normalizes OpenSSH public key lines for `app-deploy-authorized-keys`.
 * Rejects authorized_keys options prefixes (e.g. `command=...`, `permitopen=...`) so
 * the sshd Match block ForceCommand remains the sole command gate.
 */
export function sanitizeAuthorizedKeysContent(raw: string): string {
  const validLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!OPENSSH_PUBKEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
      throw new Error(
        `Invalid OpenSSH public key line in app-deploy-pubkey (must start with a key algorithm, no options prefix).`,
      );
    }
    validLines.push(trimmed);
  }
  if (validLines.length === 0) {
    throw new Error("app-deploy-pubkey secret contains no valid OpenSSH public keys.");
  }
  return `${validLines.join("\n")}\n`;
}

const SECRET_TARGETS: readonly SecretTarget[] = [
  {
    vaultSecretName: "github-deploy-key",
    fileName: "github-deploy-key",
    mode: 0o600,
    ensureTrailingNewline: true,
  },
  {
    vaultSecretName: "komodo-env",
    fileName: "komodo.env",
    mode: 0o600,
    ensureTrailingNewline: true,
  },
  {
    vaultSecretName: "restic-env",
    fileName: "restic.env",
    mode: 0o600,
    ensureTrailingNewline: true,
  },
  {
    vaultSecretName: "app-deploy-pubkey",
    fileName: "app-deploy-authorized-keys",
    // Readable by sshd for the restricted `appdeploy` user; parent /run/cloudtop-secrets is 0711 (non-listable)
    mode: 0o644,
    ensureTrailingNewline: true,
    transform: sanitizeAuthorizedKeysContent,
  },
];

const IMDS_INSTANCE_URL = "http://169.254.169.254/opc/v2/instance";
const IMDS_META_URL = `${IMDS_INSTANCE_URL}/metadata`;

async function readImds(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url, {
      headers: { Authorization: "Bearer Oracle" },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return undefined;
    const text = (await res.text()).trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

async function readImdsKey(key: string): Promise<string | undefined> {
  return readImds(`${IMDS_META_URL}/${key}`);
}

function writeSecretAtomically(
  targetPath: string,
  content: string,
  fileMode = 0o600,
  dirMode = 0o700,
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  fs.chmodSync(dir, dirMode);
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: fileMode });
  fs.chmodSync(tmpPath, fileMode);
  fs.renameSync(tmpPath, targetPath);
}

async function fetchSecretBundleText(
  secretsClient: secrets.SecretsClient,
  vaultId: string,
  secretName: string,
): Promise<{ found: boolean; text?: string }> {
  try {
    const res = await secretsClient.getSecretBundleByName({
      secretName,
      vaultId,
    });
    const bundle = res.secretBundle?.secretBundleContent;
    if (!bundle || !("content" in bundle) || !bundle.content) {
      return { found: false };
    }
    return {
      found: true,
      text: Buffer.from(bundle.content, "base64").toString("utf8"),
    };
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "statusCode" in err
        ? (err as { statusCode?: number }).statusCode
        : undefined;
    if (status === 404) {
      return { found: false };
    }
    throw err;
  }
}

async function main() {
  const secretsDir = process.env.OCI_VAULT_SECRETS_DIR || "/run/cloudtop-secrets";
  const vaultId = process.env.OCI_VAULT_ID || (await readImdsKey("cloudtop_vault_id"));
  const regionId = process.env.OCI_REGION || (await readImdsKey("cloudtop_region"));
  const compartmentId =
    process.env.OCI_COMPARTMENT_OCID ||
    (await readImdsKey("cloudtop_compartment_id")) ||
    (await readImds(`${IMDS_INSTANCE_URL}/compartmentId`));

  if (!vaultId) {
    console.log("No OCI Vault ID found in OCI_VAULT_ID or Instance Metadata; skipping secret sync.");
    return;
  }

  // Keep /run/cloudtop-secrets non-listable (0711) so sshd can open app-deploy-authorized-keys (0644)
  // while all root-only secret files remain 0600 and /run/cloudtop-secrets/apps stays 0700.
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o711 });
  fs.chmodSync(secretsDir, 0o711);

  const provider =
    await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
  const secretsClient = new secrets.SecretsClient({
    authenticationDetailsProvider: provider,
  });
  if (regionId) {
    secretsClient.regionId = regionId;
  }

  let synced = 0;
  let skipped = 0;

  try {
    // 1. Core host secrets + restricted app-deploy SSH public key
    for (const target of SECRET_TARGETS) {
      try {
        const res = await fetchSecretBundleText(secretsClient, vaultId, target.vaultSecretName);
        if (!res.found || res.text === undefined) {
          skipped++;
          console.log(`Optional OCI Vault secret "${target.vaultSecretName}" not created yet; skipping.`);
          continue;
        }

        let decoded = target.transform ? target.transform(res.text) : res.text;
        if (target.ensureTrailingNewline && !decoded.endsWith("\n")) {
          decoded += "\n";
        }

        const outPath = path.join(secretsDir, target.fileName);
        writeSecretAtomically(outPath, decoded, target.mode ?? 0o600, 0o711);
        synced++;
        console.log(`Synced OCI Vault secret "${target.vaultSecretName}" -> ${outPath}`);
      } catch (err) {
        console.error(
          `Warning: failed to fetch OCI Vault secret "${target.vaultSecretName}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // 2. Dynamic per-app runtime secrets (`app-<name>-env` -> /run/cloudtop-secrets/apps/<name>.env)
    if (compartmentId) {
      const vaultsClient = new vault.VaultsClient({
        authenticationDetailsProvider: provider,
      });
      if (regionId) {
        vaultsClient.regionId = regionId;
      }

      try {
        const appsSecretsDir = path.join(secretsDir, "apps");
        fs.mkdirSync(appsSecretsDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(appsSecretsDir, 0o700);

        const activeAppSecretFiles = new Set<string>();
        let page: string | undefined;
        do {
          const listRes = await vaultsClient.listSecrets({
            compartmentId,
            vaultId,
            lifecycleState: vault.models.SecretSummary.LifecycleState.Active,
            page,
          });
          for (const item of listRes.items) {
            if (!item.secretName) continue;
            const appName = parseAppSecretName(item.secretName);
            if (!appName) continue;
            try {
              const bundle = await fetchSecretBundleText(secretsClient, vaultId, item.secretName);
              if (!bundle.found || bundle.text === undefined) {
                skipped++;
                continue;
              }
              const decoded = bundle.text.endsWith("\n") ? bundle.text : `${bundle.text}\n`;
              const fileName = `${appName}.env`;
              const outPath = path.join(appsSecretsDir, fileName);
              writeSecretAtomically(outPath, decoded, 0o600, 0o700);
              activeAppSecretFiles.add(fileName);
              synced++;
              console.log(`Synced OCI Vault app secret "${item.secretName}" -> ${outPath}`);
            } catch (err) {
              console.error(
                `Warning: failed to fetch app secret "${item.secretName}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
          page = listRes.opcNextPage;
        } while (page);

        // Remove stale per-app env files if their Vault secret was deleted
        for (const existing of fs.readdirSync(appsSecretsDir)) {
          if (existing.endsWith(".env") && !activeAppSecretFiles.has(existing)) {
            fs.unlinkSync(path.join(appsSecretsDir, existing));
            console.log(`Removed stale app secret file ${path.join(appsSecretsDir, existing)}`);
          }
        }
      } catch (err) {
        console.error(
          `Warning: failed to list per-app OCI Vault secrets: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        vaultsClient.close();
      }
    }
  } finally {
    secretsClient.close();
  }

  console.log(`OCI Vault sync complete (synced=${synced}, skipped=${skipped}).`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("OCI Vault sync failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
