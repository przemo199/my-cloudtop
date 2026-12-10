#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "oci-core";
import {
  configureClientRegion,
  createOciRuntimeContext,
  resolveCompartmentId,
} from "../../mcp/oci-server/src/auth.ts";
import { readPulumiStackOutputs } from "./pulumi-runner.ts";
import { loadMergedEnv } from "./sops-env.ts";

const BLOCK_START = "# >>> my-cloudtop managed block >>>";
const BLOCK_END = "# <<< my-cloudtop managed block <<<";

function assertSafeSshToken(value: string, label: string, allowSpaces = false): string {
  const trimmed = value.trim();
  const forbidden = allowSpaces ? /[\r\n\0]/ : /[\s\r\n\0]/;
  if (!trimmed || forbidden.test(trimmed)) {
    throw new Error(`Invalid ${label} for SSH config: contains forbidden whitespace or control characters.`);
  }
  return trimmed;
}

export function renderSshConfigBlock(
  hostIp: string,
  identityFile = "~/.ssh/id_ed25519",
  hostPrefix = "cloudtop",
): string {
  const safeHostIp = assertSafeSshToken(hostIp, "hostIp");
  const safePrefix = assertSafeSshToken(hostPrefix, "hostPrefix");
  if (!/^[a-zA-Z0-9._-]+$/.test(safePrefix)) {
    throw new Error(`Invalid hostPrefix "${hostPrefix}": only alphanumeric, dot, underscore, and hyphen allowed.`);
  }
  if (!/^[a-zA-Z0-9.:-]+$/.test(safeHostIp)) {
    throw new Error(`Invalid hostIp "${hostIp}": must be a valid IP address or hostname.`);
  }
  const safeIdentity = assertSafeSshToken(identityFile, "identityFile", true);
  const formattedIdentity = /\s/.test(safeIdentity) ? `"${safeIdentity.replace(/"/g, "")}"` : safeIdentity;

  return [
    BLOCK_START,
    `Host ${safePrefix}`,
    `    HostName ${safeHostIp}`,
    `    User cloudtop`,
    `    IdentityFile ${formattedIdentity}`,
    `    IdentitiesOnly yes`,
    `    ServerAliveInterval 60`,
    `    ServerAliveCountMax 3`,
    "",
    `Host ${safePrefix}-komodo`,
    `    HostName ${safeHostIp}`,
    `    User cloudtop`,
    `    IdentityFile ${formattedIdentity}`,
    `    IdentitiesOnly yes`,
    `    LocalForward 9120 127.0.0.1:9120`,
    "",
    `Host ${safePrefix}-rdp`,
    `    HostName ${safeHostIp}`,
    `    User cloudtop`,
    `    IdentityFile ${formattedIdentity}`,
    `    IdentitiesOnly yes`,
    `    LocalForward 3389 127.0.0.1:3389`,
    "",
    `Host ${safePrefix}-t3`,
    `    HostName ${safeHostIp}`,
    `    User cloudtop`,
    `    IdentityFile ${formattedIdentity}`,
    `    IdentitiesOnly yes`,
    `    LocalForward 3773 127.0.0.1:3773`,
    "",
    `Host ${safePrefix}-tunnels`,
    `    HostName ${safeHostIp}`,
    `    User cloudtop`,
    `    IdentityFile ${formattedIdentity}`,
    `    IdentitiesOnly yes`,
    `    LocalForward 3773 127.0.0.1:3773`,
    `    LocalForward 9120 127.0.0.1:9120`,
    `    LocalForward 3389 127.0.0.1:3389`,
    BLOCK_END,
  ].join("\n");
}

/**
 * Idempotently inserts or updates the managed my-cloudtop SSH block inside ~/.ssh/config
 * without disturbing any other SSH host definitions.
 */
export function upsertSshConfigBlock(
  existingContent: string,
  hostIp: string,
  identityFile = "~/.ssh/id_ed25519",
  hostPrefix = "cloudtop",
): string {
  const newBlock = renderSshConfigBlock(hostIp, identityFile, hostPrefix);
  const startIdx = existingContent.indexOf(BLOCK_START);
  const endIdx = existingContent.indexOf(BLOCK_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = existingContent.slice(endIdx + BLOCK_END.length).trimStart();
    const parts = [before, newBlock, after].filter((p) => p.length > 0);
    return `${parts.join("\n\n")}\n`;
  }

  const trimmed = existingContent.trimEnd();
  return trimmed.length > 0 ? `${trimmed}\n\n${newBlock}\n` : `${newBlock}\n`;
}

function tryReadPublicIpFromPulumi(env: Record<string, string | undefined>): string | undefined {
  const outputs = readPulumiStackOutputs(env);
  const ip = typeof outputs?.publicIp === "string" ? outputs.publicIp.trim() : "";
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : undefined;
}

async function tryReadPublicIpFromOci(
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  const ctx = await createOciRuntimeContext(env);
  const compartmentId = resolveCompartmentId(ctx, env.OCI_COMPARTMENT_OCID);
  const namePrefix = env.CLOUDTOP_NAME_PREFIX?.trim() || "my-cloudtop";

  const vnetClient = configureClientRegion(
    new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
    ctx,
  );
  try {
    const res = await vnetClient.listPublicIps({
      scope: core.requests.ListPublicIpsRequest.Scope.Region,
      compartmentId,
      lifetime: core.requests.ListPublicIpsRequest.Lifetime.Reserved,
    });
    const match =
      res.items.find((p) => p.displayName === `${namePrefix}-reserved-ip`) ?? res.items[0];
    return match?.ipAddress;
  } finally {
    vnetClient.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  let ip: string | undefined;
  let identityFile = "~/.ssh/id_ed25519";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ip" && args[i + 1]) ip = args[++i];
    else if (args[i] === "--identity" && args[i + 1]) identityFile = args[++i]!;
  }

  if (!ip) {
    const { env } = loadMergedEnv(process.env);
    ip = tryReadPublicIpFromPulumi(env) ?? (await tryReadPublicIpFromOci(env));
  }

  if (!ip) {
    throw new Error(
      "Could not determine Cloudtop Reserved Public IP. Deploy Phase 2 first, or pass --ip <PUBLIC_IP>.",
    );
  }

  const sshDir = path.join(os.homedir(), ".ssh");
  const configPath = path.join(sshDir, "config");
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });

  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const updated = upsertSshConfigBlock(existing, ip, identityFile);
  fs.writeFileSync(configPath, updated, { encoding: "utf8", mode: 0o600 });

  console.log(`[OK] Updated ${configPath} for Cloudtop IP ${ip}:`);
  console.log("  ssh cloudtop            # Interactive shell & Remote-SSH target");
  console.log("  ssh -N cloudtop-komodo  # Komodo UI  -> http://localhost:9120");
  console.log("  ssh -N cloudtop-rdp     # XFCE XRDP  -> mstsc localhost:3389");
  console.log("  ssh -N cloudtop-t3      # T3 Code UI -> http://localhost:3773");
  console.log("  ssh -N cloudtop-tunnels # Forward all three ports at once");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("SSH config update failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
