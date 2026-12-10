#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import * as common from "oci-common";
import * as secrets from "oci-secrets";

interface SecretTarget {
  vaultSecretName: string;
  fileName: string;
  ensureTrailingNewline?: boolean;
}

const SECRET_TARGETS: readonly SecretTarget[] = [
  {
    vaultSecretName: "github-deploy-key",
    fileName: "github-deploy-key",
    ensureTrailingNewline: true,
  },
  {
    vaultSecretName: "komodo-env",
    fileName: "komodo.env",
    ensureTrailingNewline: true,
  },
  {
    vaultSecretName: "restic-env",
    fileName: "restic.env",
    ensureTrailingNewline: true,
  },
];

const IMDS_META_URL = "http://169.254.169.254/opc/v2/instance/metadata";

async function readImdsKey(key: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${IMDS_META_URL}/${key}`, {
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

function writeSecretAtomically(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, targetPath);
}

async function main() {
  const secretsDir = process.env.OCI_VAULT_SECRETS_DIR || "/run/cloudtop-secrets";
  const vaultId = process.env.OCI_VAULT_ID || (await readImdsKey("cloudtop_vault_id"));
  const regionId = process.env.OCI_REGION || (await readImdsKey("cloudtop_region"));

  if (!vaultId) {
    console.log("No OCI Vault ID found in OCI_VAULT_ID or Instance Metadata; skipping secret sync.");
    return;
  }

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

  for (const target of SECRET_TARGETS) {
    try {
      const res = await secretsClient.getSecretBundleByName({
        secretName: target.vaultSecretName,
        vaultId,
      });
      const bundle = res.secretBundle?.secretBundleContent;
      if (!bundle || !("content" in bundle) || !bundle.content) {
        skipped++;
        continue;
      }

      let decoded = Buffer.from(bundle.content, "base64").toString("utf8");
      if (target.ensureTrailingNewline && !decoded.endsWith("\n")) {
        decoded += "\n";
      }

      const outPath = path.join(secretsDir, target.fileName);
      writeSecretAtomically(outPath, decoded);
      synced++;
      console.log(`Synced OCI Vault secret "${target.vaultSecretName}" -> ${outPath}`);
    } catch (err) {
      const status =
        typeof err === "object" && err !== null && "statusCode" in err
          ? (err as { statusCode?: number }).statusCode
          : undefined;
      if (status === 404) {
        skipped++;
        console.log(`Optional OCI Vault secret "${target.vaultSecretName}" not created yet; skipping.`);
      } else {
        console.error(
          `Warning: failed to fetch OCI Vault secret "${target.vaultSecretName}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  secretsClient.close();
  console.log(`OCI Vault sync complete (synced=${synced}, skipped=${skipped}).`);
}

main().catch((err) => {
  console.error("OCI Vault sync failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
