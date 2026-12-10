#!/usr/bin/env bun
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as kms from "oci-keymanagement";
import * as vault from "oci-vault";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "../../mcp/oci-server/src/auth.ts";
import { readPulumiStackOutputs } from "./pulumi-runner.ts";
import { loadMergedEnv } from "./sops-env.ts";

export interface VaultBootstrapOptions {
  vaultId?: string;
  masterKeyId?: string;
  rotate: boolean;
  skipDeployKey: boolean;
}

export function parseVaultBootstrapArgs(argv: string[]): VaultBootstrapOptions {
  const opts: VaultBootstrapOptions = {
    rotate: false,
    skipDeployKey: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--rotate") opts.rotate = true;
    else if (arg === "--skip-deploy-key") opts.skipDeployKey = true;
    else if (arg === "--vault-id" && argv[i + 1]) opts.vaultId = argv[++i];
    else if (arg === "--key-id" && argv[i + 1]) opts.masterKeyId = argv[++i];
  }
  return opts;
}

export function buildKomodoEnvContent(secrets: {
  dbPassword: string;
  passkey: string;
  adminPassword: string;
  adminUsername?: string;
}): string {
  return [
    `KOMODO_DB_PASSWORD=${secrets.dbPassword}`,
    `KOMODO_PASSKEY=${secrets.passkey}`,
    `KOMODO_INIT_ADMIN_USERNAME=${secrets.adminUsername ?? "admin"}`,
    `KOMODO_INIT_ADMIN_PASSWORD=${secrets.adminPassword}`,
    "",
  ].join("\n");
}

export function buildResticEnvContent(secrets: {
  accessKeyId: string;
  secretAccessKey: string;
  resticPassword: string;
}): string {
  return [
    `AWS_ACCESS_KEY_ID=${secrets.accessKeyId}`,
    `AWS_SECRET_ACCESS_KEY=${secrets.secretAccessKey}`,
    `RESTIC_PASSWORD=${secrets.resticPassword}`,
    "",
  ].join("\n");
}

function generateTempDeployKeyPair(): { privateKey: string; publicKey: string } {
  const sshKeygen = Bun.which("ssh-keygen");
  if (!sshKeygen) {
    throw new Error("ssh-keygen is required to generate the GitHub deploy key.");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-cloudtop-dk-"));
  const keyPath = path.join(tmpDir, "deploy_key");
  try {
    const res = Bun.spawnSync(
      [sshKeygen, "-t", "ed25519", "-C", "my-cloudtop-ro-deploy-key", "-N", "", "-f", keyPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (res.exitCode !== 0) {
      throw new Error(`ssh-keygen failed: ${res.stderr.toString("utf8").trim()}`);
    }
    return {
      privateKey: fs.readFileSync(keyPath, "utf8"),
      publicKey: fs.readFileSync(`${keyPath}.pub`, "utf8").trim(),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function tryAddGitHubDeployKey(githubRepo: string, publicKey: string): boolean {
  const gh = Bun.which("gh");
  if (!gh) return false;
  const auth = Bun.spawnSync([gh, "auth", "status"], { stdout: "ignore", stderr: "ignore" });
  if (auth.exitCode !== 0) return false;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-cloudtop-dk-pub-"));
  const tmpPub = path.join(tmpDir, "deploy_key.pub");
  try {
    fs.writeFileSync(tmpPub, `${publicKey}\n`, { encoding: "utf8", mode: 0o600 });
    const add = Bun.spawnSync(
      [
        gh,
        "repo",
        "deploy-key",
        "add",
        tmpPub,
        "--repo",
        githubRepo,
        "--title",
        `my-cloudtop-ro-${new Date().toISOString().slice(0, 10)}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    return add.exitCode === 0;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function upsertVaultSecret(
  client: vault.VaultsClient,
  existingByName: Map<string, string>,
  params: {
    compartmentId: string;
    vaultId: string;
    keyId: string;
    secretName: string;
    description: string;
    plaintext: string;
    rotate: boolean;
  },
): Promise<"created" | "updated" | "skipped"> {
  const existingId = existingByName.get(params.secretName);
  const contentBase64 = Buffer.from(params.plaintext, "utf8").toString("base64");

  if (existingId) {
    if (!params.rotate) {
      return "skipped";
    }
    await client.updateSecret({
      secretId: existingId,
      updateSecretDetails: {
        secretContent: {
          contentType: vault.models.Base64SecretContentDetails.contentType,
          content: contentBase64,
        },
      },
    });
    return "updated";
  }

  await client.createSecret({
    createSecretDetails: {
      compartmentId: params.compartmentId,
      vaultId: params.vaultId,
      keyId: params.keyId,
      secretName: params.secretName,
      description: params.description,
      secretContent: {
        contentType: vault.models.Base64SecretContentDetails.contentType,
        content: contentBase64,
      },
    },
  });
  return "created";
}

async function tryDiscoverVaultAndKeyFromOci(
  env: Record<string, string | undefined>,
): Promise<{ vaultId?: string; masterKeyId?: string }> {
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const namePrefix = env.CLOUDTOP_NAME_PREFIX?.trim() || "my-cloudtop";

  const kmsVaultClient = configureClientRegion(
    new kms.KmsVaultClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );
  try {
    const vaultsRes = await kmsVaultClient.listVaults({ compartmentId });
    const activeVaults = vaultsRes.items.filter(
      (v) => v.lifecycleState === kms.models.VaultSummary.LifecycleState.Active,
    );
    const chosenVault =
      activeVaults.find((v) => v.displayName === `${namePrefix}-vault`) ?? activeVaults[0];
    if (!chosenVault?.id || !chosenVault.managementEndpoint) {
      return {};
    }

    const kmsMgmtClient = new kms.KmsManagementClient({
      authenticationDetailsProvider: ctx.provider,
    });
    kmsMgmtClient.endpoint = chosenVault.managementEndpoint;
    try {
      const keysRes = await kmsMgmtClient.listKeys({ compartmentId });
      const activeKeys = keysRes.items.filter(
        (k) => k.lifecycleState === kms.models.KeySummary.LifecycleState.Enabled,
      );
      const chosenKey =
        activeKeys.find((k) => k.displayName === `${namePrefix}-software-key`) ?? activeKeys[0];
      return {
        vaultId: chosenVault.id,
        masterKeyId: chosenKey?.id,
      };
    } finally {
      kmsMgmtClient.close();
    }
  } finally {
    kmsVaultClient.close();
  }
}

async function main() {
  const opts = parseVaultBootstrapArgs(process.argv.slice(2));
  const { env, source } = loadMergedEnv(process.env);
  if (source === "sops") {
    console.log("Loaded OCI config in memory from config/oci.enc.env (sops + age).");
  }

  const outputs = !opts.vaultId || !opts.masterKeyId ? readPulumiStackOutputs(env) : null;
  let vaultId =
    opts.vaultId ||
    env.OCI_VAULT_ID?.trim() ||
    (typeof outputs?.vaultId === "string" ? outputs.vaultId : undefined);
  let masterKeyId =
    opts.masterKeyId ||
    env.OCI_MASTER_KEY_ID?.trim() ||
    (typeof outputs?.masterKeyId === "string" ? outputs.masterKeyId : undefined);

  if (!vaultId || !masterKeyId) {
    const discovered = await tryDiscoverVaultAndKeyFromOci(env);
    vaultId = vaultId || discovered.vaultId;
    masterKeyId = masterKeyId || discovered.masterKeyId;
  }

  if (!vaultId || !masterKeyId) {
    throw new Error(
      "Could not determine OCI Vault ID and Master Key ID.\n" +
        "Run Phase 1 (Pulumi) first, or pass --vault-id <OCID> --key-id <OCID>.",
    );
  }

  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const vaultsClient = configureClientRegion(
    new vault.VaultsClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    const existingRes = await vaultsClient.listSecrets({ compartmentId, vaultId });
    const existingByName = new Map<string, string>();
    for (const item of existingRes.items) {
      if (
        item.secretName &&
        item.id &&
        item.lifecycleState !== vault.models.SecretSummary.LifecycleState.Deleted &&
        item.lifecycleState !== vault.models.SecretSummary.LifecycleState.PendingDeletion
      ) {
        existingByName.set(item.secretName, item.id);
      }
    }

    // 1. github-deploy-key (read-only SSH key for private repo NixOS pull-sync)
    if (!opts.skipDeployKey) {
      if (existingByName.has("github-deploy-key") && !opts.rotate) {
        console.log('[SKIP] OCI Vault secret "github-deploy-key" already exists (pass --rotate to replace).');
      } else {
        const dk = generateTempDeployKeyPair();
        const status = await upsertVaultSecret(vaultsClient, existingByName, {
          compartmentId,
          vaultId,
          keyId: masterKeyId,
          secretName: "github-deploy-key",
          description: "Read-only GitHub deploy key for NixOS pull-based GitOps sync",
          plaintext: dk.privateKey,
          rotate: opts.rotate,
        });
        console.log(`[${status.toUpperCase()}] OCI Vault secret "github-deploy-key"`);

        const repo = env.CLOUDTOP_GITHUB_REPO?.trim();
        if (repo && tryAddGitHubDeployKey(repo, dk.publicKey)) {
          console.log(`[OK] Registered read-only Deploy Key on GitHub repo ${repo}.`);
        } else {
          console.log("\nAdd this public key as a read-only Deploy Key in GitHub -> Settings -> Deploy keys:");
          console.log(`  ${dk.publicKey}\n`);
        }
      }
    }

    // 2. komodo-env (Komodo DB, Passkey, and initial Admin credentials)
    if (existingByName.has("komodo-env") && !opts.rotate) {
      console.log('[SKIP] OCI Vault secret "komodo-env" already exists (pass --rotate to replace).');
    } else {
      const dbPassword = crypto.randomBytes(24).toString("base64url");
      const passkey = crypto.randomBytes(32).toString("base64url");
      const adminPassword = crypto.randomBytes(18).toString("base64url");
      const status = await upsertVaultSecret(vaultsClient, existingByName, {
        compartmentId,
        vaultId,
        keyId: masterKeyId,
        secretName: "komodo-env",
        description: "Komodo Core & Periphery runtime environment variables",
        plaintext: buildKomodoEnvContent({ dbPassword, passkey, adminPassword }),
        rotate: opts.rotate,
      });
      console.log(`[${status.toUpperCase()}] OCI Vault secret "komodo-env"`);
      console.log("  SAVE IN PASSWORD MANAGER -> Komodo login: admin / " + adminPassword);
    }

    // 3. restic-env (Daily encrypted /data backups to Always Free OCI Object Storage)
    if (existingByName.has("restic-env") && !opts.rotate) {
      console.log('[SKIP] OCI Vault secret "restic-env" already exists (pass --rotate to replace).');
    } else {
      const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
      const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
      if (!accessKeyId || !secretAccessKey) {
        console.warn('[WARN] Skipping "restic-env": AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY not found.');
      } else {
        const resticPassword = crypto.randomBytes(32).toString("base64url");
        const status = await upsertVaultSecret(vaultsClient, existingByName, {
          compartmentId,
          vaultId,
          keyId: masterKeyId,
          secretName: "restic-env",
          description: "Encrypted restic backup credentials for OCI Object Storage",
          plaintext: buildResticEnvContent({ accessKeyId, secretAccessKey, resticPassword }),
          rotate: opts.rotate,
        });
        console.log(`[${status.toUpperCase()}] OCI Vault secret "restic-env"`);
        console.log("  SAVE IN PASSWORD MANAGER -> RESTIC_PASSWORD: " + resticPassword);
      }
    }

    console.log("\nOCI Vault bootstrap complete! On a running VM, refresh secrets and start Komodo via:");
    console.log("  ssh cloudtop 'sudo systemctl start cloudtop-vault-sync && sudo systemctl start cloudtop-komodo'");
  } finally {
    vaultsClient.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Vault bootstrap failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
