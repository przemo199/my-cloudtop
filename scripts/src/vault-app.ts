#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as kms from "oci-keymanagement";
import * as vault from "oci-vault";
import { validateAppName } from "../../nixos/scripts/cloudtop-app-deploy.ts";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "./oci-auth.ts";
import { readPulumiStackOutputs } from "./pulumi-runner.ts";
import { loadMergedEnv, parseDotEnv } from "./sops-env.ts";

export type VaultAppCommand =
  | {
      kind: "deploy-key";
      rotate: boolean;
      ghRepo?: string;
      vaultId?: string;
      masterKeyId?: string;
    }
  | {
      kind: "app-secret";
      appName: string;
      fromFile?: string;
      pairs: Record<string, string>;
      vaultId?: string;
      masterKeyId?: string;
    };

export function parseVaultAppArgs(argv: string[]): VaultAppCommand {
  const mode = argv[0];
  if (mode === "deploy-key") {
    const cmd: Extract<VaultAppCommand, { kind: "deploy-key" }> = {
      kind: "deploy-key",
      rotate: false,
    };
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--rotate") cmd.rotate = true;
      else if (arg === "--gh-repo" && argv[i + 1]) cmd.ghRepo = argv[++i];
      else if (arg === "--vault-id" && argv[i + 1]) cmd.vaultId = argv[++i];
      else if (arg === "--key-id" && argv[i + 1]) cmd.masterKeyId = argv[++i];
      else throw new Error(`Unknown deploy-key flag "${arg}".`);
    }
    return cmd;
  }

  if (mode === "app-secret") {
    const rawName = argv[1];
    if (!rawName || rawName.startsWith("-")) {
      throw new Error(
        "Usage: bun run vault:app-secret <app-name> (--from-file <path> | --set KEY=VALUE ...)",
      );
    }
    const appName = validateAppName(rawName);
    const cmd: Extract<VaultAppCommand, { kind: "app-secret" }> = {
      kind: "app-secret",
      appName,
      pairs: {},
    };
    for (let i = 2; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--from-file" && argv[i + 1]) {
        cmd.fromFile = argv[++i];
      } else if (arg === "--set" && argv[i + 1]) {
        const entry = argv[++i]!;
        const eqIdx = entry.indexOf("=");
        if (eqIdx <= 0) {
          throw new Error(`Invalid --set value "${entry}". Expected KEY=VALUE.`);
        }
        const key = entry.slice(0, eqIdx).trim();
        const value = entry.slice(eqIdx + 1);
        cmd.pairs[key] = value;
      } else if (arg === "--vault-id" && argv[i + 1]) {
        cmd.vaultId = argv[++i];
      } else if (arg === "--key-id" && argv[i + 1]) {
        cmd.masterKeyId = argv[++i];
      } else {
        throw new Error(`Unknown app-secret flag "${arg}".`);
      }
    }
    if (!cmd.fromFile && Object.keys(cmd.pairs).length === 0) {
      throw new Error(
        `Provide --from-file <dotenv-file> or at least one --set KEY=VALUE for app "${appName}".`,
      );
    }
    return cmd;
  }

  throw new Error(
    "Usage:\n" +
      "  bun run vault:app-deploy-key [--rotate] [--gh-repo owner/repo]\n" +
      "  bun run vault:app-secret <app-name> (--from-file <path> | --set KEY=VALUE ...)",
  );
}

const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

export function buildAppSecretEnvContent(
  entries: Record<string, string>,
): string {
  const keys = Object.keys(entries).sort();
  if (keys.length === 0) {
    throw new Error("App secret env payload cannot be empty.");
  }
  const lines: string[] = [];
  for (const key of keys) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid env key "${key}". Must match ${ENV_KEY_PATTERN.source}.`);
    }
    const value = entries[key] ?? "";
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Env value for "${key}" must be single-line without NUL bytes.`);
    }
    const needsQuotes = /[\s#"'\\]/.test(value);
    const formatted = needsQuotes
      ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      : value;
    lines.push(`${key}=${formatted}`);
  }
  return `${lines.join("\n")}\n`;
}

function generateTempAppDeployKeyPair(): { privateKey: string; publicKey: string } {
  const sshKeygen = Bun.which("ssh-keygen");
  if (!sshKeygen) {
    throw new Error("ssh-keygen is required to generate the appdeploy SSH keypair.");
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-cloudtop-appdeploy-"));
  const keyPath = path.join(tmpDir, "appdeploy_ed25519");
  try {
    const res = Bun.spawnSync(
      [sshKeygen, "-t", "ed25519", "-C", "my-cloudtop-appdeploy", "-N", "", "-f", keyPath],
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

async function discoverVaultAndKey(
  env: Record<string, string | undefined>,
  overrideVaultId?: string,
  overrideKeyId?: string,
): Promise<{ vaultId: string; masterKeyId: string }> {
  const outputs = !overrideVaultId || !overrideKeyId ? readPulumiStackOutputs(env) : null;
  let vaultId =
    overrideVaultId ||
    env.OCI_VAULT_ID?.trim() ||
    (typeof outputs?.vaultId === "string" ? outputs.vaultId : undefined);
  let masterKeyId =
    overrideKeyId ||
    env.OCI_MASTER_KEY_ID?.trim() ||
    (typeof outputs?.masterKeyId === "string" ? outputs.masterKeyId : undefined);

  if (!vaultId || !masterKeyId) {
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
      if (chosenVault?.id && chosenVault.managementEndpoint) {
        vaultId = vaultId || chosenVault.id;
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
          masterKeyId = masterKeyId || chosenKey?.id;
        } finally {
          kmsMgmtClient.close();
        }
      }
    } finally {
      kmsVaultClient.close();
    }
  }

  if (!vaultId || !masterKeyId) {
    throw new Error(
      "Could not resolve OCI Vault ID and Master Key ID. Run Pulumi first or pass --vault-id and --key-id.",
    );
  }
  return { vaultId, masterKeyId };
}

async function upsertVaultSecret(
  client: vault.VaultsClient,
  params: {
    compartmentId: string;
    vaultId: string;
    keyId: string;
    secretName: string;
    description: string;
    plaintext: string;
    overwrite: boolean;
  },
): Promise<"created" | "updated" | "skipped"> {
  const existingRes = await client.listSecrets({
    compartmentId: params.compartmentId,
    vaultId: params.vaultId,
    name: params.secretName,
  });
  const active = existingRes.items.find(
    (item) =>
      item.secretName === params.secretName &&
      item.id &&
      item.lifecycleState !== vault.models.SecretSummary.LifecycleState.Deleted &&
      item.lifecycleState !== vault.models.SecretSummary.LifecycleState.PendingDeletion,
  );

  const contentBase64 = Buffer.from(params.plaintext, "utf8").toString("base64");
  if (active?.id) {
    if (!params.overwrite) return "skipped";
    await client.updateSecret({
      secretId: active.id,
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

function trySetGitHubSecret(repo: string, secretName: string, value: string): boolean {
  const gh = Bun.which("gh");
  if (!gh) return false;
  const auth = Bun.spawnSync([gh, "auth", "status"], { stdout: "ignore", stderr: "ignore" });
  if (auth.exitCode !== 0) return false;
  const res = Bun.spawnSync([gh, "secret", "set", secretName, "--repo", repo], {
    stdin: new TextEncoder().encode(value),
    stdout: "pipe",
    stderr: "pipe",
  });
  return res.exitCode === 0;
}

async function main() {
  const cmd = parseVaultAppArgs(process.argv.slice(2));
  const { env, source } = loadMergedEnv(process.env);
  if (source === "sops") {
    console.log("Loaded OCI config in memory from config/oci.enc.env (sops + age).");
  }

  const { vaultId, masterKeyId } = await discoverVaultAndKey(env, cmd.vaultId, cmd.masterKeyId);
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const vaultsClient = configureClientRegion(
    new vault.VaultsClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );

  try {
    if (cmd.kind === "deploy-key") {
      const pair = generateTempAppDeployKeyPair();
      const status = await upsertVaultSecret(vaultsClient, {
        compartmentId,
        vaultId,
        keyId: masterKeyId,
        secretName: "app-deploy-pubkey",
        description: "Restricted SSH public key(s) for CI push deployments to user appdeploy",
        plaintext: `${pair.publicKey}\n`,
        overwrite: cmd.rotate,
      });

      if (status === "skipped") {
        console.log(
          '[SKIP] OCI Vault secret "app-deploy-pubkey" already exists (pass --rotate to generate a new keypair).',
        );
        return;
      }

      console.log(`[${status.toUpperCase()}] OCI Vault secret "app-deploy-pubkey"`);
      if (cmd.ghRepo && trySetGitHubSecret(cmd.ghRepo, "CLOUDTOP_APP_DEPLOY_KEY", pair.privateKey)) {
        console.log(`[OK] Uploaded private key to GitHub Actions secret CLOUDTOP_APP_DEPLOY_KEY on ${cmd.ghRepo}.`);
      } else {
        console.log("\nStore this private key as GitHub Actions secret CLOUDTOP_APP_DEPLOY_KEY in your app repo(s):");
        console.log("------------------------------------------------------------------------");
        process.stdout.write(pair.privateKey);
        console.log("------------------------------------------------------------------------");
      }
      console.log("\nRefresh the VM authorized keys with:");
      console.log("  ssh cloudtop 'sudo systemctl start cloudtop-vault-sync'");
      return;
    }

    const merged: Record<string, string> = {};
    if (cmd.fromFile) {
      const fileContent = fs.readFileSync(path.resolve(cmd.fromFile), "utf8");
      Object.assign(merged, parseDotEnv(fileContent));
    }
    Object.assign(merged, cmd.pairs);

    const envPayload = buildAppSecretEnvContent(merged);
    const secretName = `app-${cmd.appName}-env`;
    const status = await upsertVaultSecret(vaultsClient, {
      compartmentId,
      vaultId,
      keyId: masterKeyId,
      secretName,
      description: `Runtime environment secrets for Cloudtop app "${cmd.appName}"`,
      plaintext: envPayload,
      overwrite: true,
    });
    console.log(
      `[${status.toUpperCase()}] OCI Vault secret "${secretName}" (${Object.keys(merged).length} key(s))`,
    );
    console.log("Refresh secrets on your Cloudtop VM (or deploy to pull automatically):");
    console.log("  ssh cloudtop 'sudo systemctl start cloudtop-vault-sync'");
  } finally {
    vaultsClient.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("vault-app failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
