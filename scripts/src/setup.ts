#!/usr/bin/env bun
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadInfraConfig } from "../../infra/src/config.ts";
import { ensureStateBucket } from "./bootstrap-state-bucket.ts";
import {
  createOciCustomerSecretKey,
  ensureAgeKeyAndSopsConfig,
  ensureCompartment,
  extractAgeKeys,
  findRecommendedA1AdIndex,
  formatDotEnv,
  parseOciConfigSnippet,
  writeEncryptedDotEnv,
  type ParsedOciConfig,
} from "./oci-bootstrap-helpers.ts";
import {
  ENCRYPTED_ENV_PATH,
  ENCRYPTED_ENV_REL,
  REPO_ROOT,
} from "./sops-env.ts";

export { extractAgeKeys };

function expandHome(p: string): string {
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function parseGitHubOwnerRepo(remoteUrl: string): string | undefined {
  const cleaned = remoteUrl.trim().replace(/\.git$/, "");
  const sshMatch = cleaned.match(/github\.com[:/]([^/\s]+\/[^/\s]+)$/i);
  if (sshMatch?.[1]) return sshMatch[1];
  return undefined;
}

async function detectPublicIp(): Promise<string | undefined> {
  try {
    const res = await fetch("https://api.ipify.org", {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return undefined;
    const ip = (await res.text()).trim();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : undefined;
  } catch {
    return undefined;
  }
}

function detectGitHubRepoFromGit(): string | undefined {
  const proc = Bun.spawnSync(["git", "remote", "get-url", "origin"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return undefined;
  return parseGitHubOwnerRepo(proc.stdout.toString("utf8"));
}

function isGhAuthenticated(): boolean {
  const gh = Bun.which("gh");
  if (!gh) return false;
  const proc = Bun.spawnSync([gh, "auth", "status"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return proc.exitCode === 0;
}

async function main() {
  console.log("=== my-cloudtop Guided Setup Wizard ===\n");

  const missing: string[] = [];
  if (!Bun.which("sops")) missing.push("sops       -> winget install Mozilla.SOPS");
  if (!Bun.which("age-keygen")) missing.push("age-keygen -> winget install FiloSottile.age");
  if (!Bun.which("ssh-keygen")) missing.push("ssh-keygen -> Enable Windows OpenSSH Client");

  if (missing.length > 0) {
    console.error("Missing required local tools:\n  " + missing.join("\n  "));
    console.error("\nInstall them, restart your terminal, and re-run `bun run setup`.");
    process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (prompt: string, defaultVal?: string): Promise<string> => {
    const suffix = defaultVal ? ` [${defaultVal}]` : "";
    const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
    return answer || defaultVal || "";
  };
  const askYesNo = async (prompt: string, defaultYes = true): Promise<boolean> => {
    const hint = defaultYes ? "Y/n" : "y/N";
    const ans = (await rl.question(`${prompt} (${hint}): `)).trim().toLowerCase();
    if (!ans) return defaultYes;
    return ans === "y" || ans === "yes";
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Age keypair + .sops.yaml
    // -------------------------------------------------------------------------
    const {
      keyFile,
      publicKey: agePublicKey,
      secretKey: ageSecretKey,
      created: createdAgeKey,
    } = ensureAgeKeyAndSopsConfig();
    console.log(
      createdAgeKey
        ? `[CREATED] Local age keypair at ${keyFile} (outside repo)`
        : `[OK] Using existing age keypair at ${keyFile}`,
    );
    console.log(`[OK] Updated .sops.yaml with public key ${agePublicKey}\n`);

    // -------------------------------------------------------------------------
    // 2. OCI API Key credentials (from ~/.oci/config, pasted snippet, or prompts)
    // -------------------------------------------------------------------------
    let parsedOci: ParsedOciConfig = {};
    const defaultOciConfig = path.join(os.homedir(), ".oci", "config");

    if (fs.existsSync(defaultOciConfig)) {
      if (await askYesNo(`Found ${defaultOciConfig}. Load OCI credentials from it?`, true)) {
        const profile = await ask("OCI profile name", "DEFAULT");
        parsedOci = parseOciConfigSnippet(fs.readFileSync(defaultOciConfig, "utf8"), profile);
      }
    }

    if (!parsedOci.tenancy) {
      if (
        await askYesNo(
          "Do you want to paste the OCI Console API Key config snippet (tenancy/user/fingerprint/region)?",
          true,
        )
      ) {
        console.log("Paste the snippet below, then press Enter on an empty line:");
        const snippetLines: string[] = [];
        while (true) {
          const line = await rl.question("");
          if (line.trim() === "" && snippetLines.length > 0) break;
          if (line.trim() !== "") snippetLines.push(line);
        }
        parsedOci = parseOciConfigSnippet(snippetLines.join("\n"));
      }
    }

    const tenancyOcid = await ask("OCI_TENANCY_OCID", parsedOci.tenancy);
    const userOcid = await ask("OCI_USER_OCID", parsedOci.user);
    const fingerprint = await ask("OCI_FINGERPRINT", parsedOci.fingerprint);
    const region = await ask("OCI_REGION (e.g. eu-frankfurt-1)", parsedOci.region);

    const defaultPem =
      parsedOci.keyFile || path.join(os.homedir(), ".oci", "oci_api_key.pem");
    const pemPathInput = await ask("Path to downloaded OCI API private key (.pem)", defaultPem);
    const resolvedPemPath = expandHome(pemPathInput);
    if (!fs.existsSync(resolvedPemPath)) {
      throw new Error(`OCI private key file not found at: ${resolvedPemPath}`);
    }
    const pemBytes = fs.readFileSync(resolvedPemPath);
    const privateKeyBase64 = pemBytes.toString("base64");
    const pemPassphrase = await ask("OCI private key passphrase (leave blank if none)");

    const baseOciEnv: Record<string, string | undefined> = {
      OCI_TENANCY_OCID: tenancyOcid,
      OCI_USER_OCID: userOcid,
      OCI_FINGERPRINT: fingerprint,
      OCI_REGION: region,
      OCI_PRIVATE_KEY: privateKeyBase64,
      OCI_PRIVATE_KEY_PASS_PHRASE: pemPassphrase || undefined,
    };

    // -------------------------------------------------------------------------
    // 3. Dedicated OCI Compartment (auto-create or pick existing/root)
    // -------------------------------------------------------------------------
    const namePrefix = await ask("Project name prefix", "my-cloudtop");
    let compartmentOcid = tenancyOcid;
    if (
      await askYesNo(
        `Automatically find/create a dedicated "${namePrefix}" compartment in OCI?`,
        true,
      )
    ) {
      const compName = await ask("Compartment name", namePrefix);
      const comp = await ensureCompartment(baseOciEnv, compName);
      compartmentOcid = comp.compartmentId;
      console.log(
        comp.created
          ? `[CREATED] Compartment "${comp.name}" (${comp.compartmentId})`
          : `[OK] Reusing existing compartment "${comp.name}" (${comp.compartmentId})`,
      );
    } else {
      compartmentOcid = await ask("OCI_COMPARTMENT_OCID", tenancyOcid);
    }
    baseOciEnv.OCI_COMPARTMENT_OCID = compartmentOcid;

    // -------------------------------------------------------------------------
    // 4. OCI Customer Secret Key (S3 API key for Pulumi state, image upload, restic)
    // -------------------------------------------------------------------------
    let awsAccessKeyId = "";
    let awsSecretAccessKey = "";
    if (
      await askYesNo(
        "Automatically create an OCI Customer Secret Key (S3 credentials) via OCI API?",
        true,
      )
    ) {
      const createdKey = await createOciCustomerSecretKey(baseOciEnv, `${namePrefix}-s3`);
      awsAccessKeyId = createdKey.accessKeyId;
      awsSecretAccessKey = createdKey.secretAccessKey;
      console.log(`[CREATED] OCI Customer Secret Key "${createdKey.displayName}" (access key: ${awsAccessKeyId})`);
    } else {
      awsAccessKeyId = await ask("AWS_ACCESS_KEY_ID (OCI Customer Secret Key access key)");
      awsSecretAccessKey = await ask("AWS_SECRET_ACCESS_KEY (OCI Customer Secret Key secret)");
    }

    // -------------------------------------------------------------------------
    // 5. Auto-discover OCI_NAMESPACE & create private versioned Pulumi state bucket
    // -------------------------------------------------------------------------
    const stateBucketName = await ask("OCI Pulumi state bucket name", `${namePrefix}-state`);
    baseOciEnv.OCI_STATE_BUCKET = stateBucketName;
    baseOciEnv.CLOUDTOP_NAME_PREFIX = namePrefix;

    const bucketRes = await ensureStateBucket(baseOciEnv);
    const ociNamespace = bucketRes.namespace;
    console.log(
      bucketRes.created
        ? `[CREATED] Private versioned state bucket "${bucketRes.bucketName}" (namespace: ${ociNamespace})`
        : `[OK] State bucket "${bucketRes.bucketName}" exists (namespace: ${ociNamespace})`,
    );

    // -------------------------------------------------------------------------
    // 6. SSH Keypair & Allowed CIDR
    // -------------------------------------------------------------------------
    const defaultSshKey = path.join(os.homedir(), ".ssh", "id_ed25519");
    const defaultSshPub = `${defaultSshKey}.pub`;
    if (!fs.existsSync(defaultSshPub)) {
      if (await askYesNo(`No SSH key found at ${defaultSshPub}. Generate a new ed25519 key now?`, true)) {
        fs.mkdirSync(path.dirname(defaultSshKey), { recursive: true });
        const genSsh = Bun.spawnSync(
          [Bun.which("ssh-keygen")!, "-t", "ed25519", "-C", namePrefix, "-f", defaultSshKey],
          { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
        );
        if (genSsh.exitCode !== 0) process.exit(genSsh.exitCode);
      }
    }
    const sshPubPath = expandHome(await ask("Path to SSH public key (.pub)", defaultSshPub));
    if (!fs.existsSync(sshPubPath)) {
      throw new Error(`SSH public key not found at: ${sshPubPath}`);
    }
    const sshPublicKey = fs.readFileSync(sshPubPath, "utf8").trim();

    const detectedIp = await detectPublicIp();
    const suggestedCidr = detectedIp ? `${detectedIp}/32` : "0.0.0.0/0";
    const sshAllowedCidr = await ask(
      "CLOUDTOP_SSH_ALLOWED_CIDR (use <YOUR_IP>/32 for strict lock-down or 0.0.0.0/0 for roaming)",
      suggestedCidr,
    );

    // Auto-probe Ampere A1.Flex capacity across ADs so Phase 1/2 pick an AD with real capacity
    console.log("\nChecking VM.Standard.A1.Flex (2 OCPU / 12 GB) capacity across Availability Domains...");
    const cap = await findRecommendedA1AdIndex(baseOciEnv, 2, 12);
    if (cap.available) {
      console.log(`[OK] Available A1.Flex capacity found in AD index ${cap.adIndex} (${cap.adName}).`);
    } else {
      console.log(`[WARN] No immediate A1.Flex capacity reported in ${region}; defaulting to AD index ${cap.adIndex}.`);
    }

    // -------------------------------------------------------------------------
    // 7. GitHub Repo & Random Pulumi Encryption Passphrase
    // -------------------------------------------------------------------------
    const detectedRepo = detectGitHubRepoFromGit();
    const githubRepo = await ask("CLOUDTOP_GITHUB_REPO (owner/repo)", detectedRepo);
    const pulumiPassphrase = crypto.randomBytes(32).toString("base64url");

    const envMap: Record<string, string> = {
      OCI_TENANCY_OCID: tenancyOcid,
      OCI_USER_OCID: userOcid,
      OCI_FINGERPRINT: fingerprint,
      OCI_REGION: region,
      OCI_PRIVATE_KEY: privateKeyBase64,
      ...(pemPassphrase ? { OCI_PRIVATE_KEY_PASS_PHRASE: pemPassphrase } : {}),
      OCI_COMPARTMENT_OCID: compartmentOcid,
      OCI_NAMESPACE: ociNamespace,
      OCI_STATE_BUCKET: bucketRes.bucketName,
      AWS_ACCESS_KEY_ID: awsAccessKeyId,
      AWS_SECRET_ACCESS_KEY: awsSecretAccessKey,
      PULUMI_STACK: "prod",
      PULUMI_CONFIG_PASSPHRASE: pulumiPassphrase,
      CLOUDTOP_NAME_PREFIX: namePrefix,
      CLOUDTOP_ASSETS_BUCKET: `${namePrefix}-assets`,
      CLOUDTOP_GITHUB_REPO: githubRepo,
      CLOUDTOP_GITHUB_BRANCH: "main",
      CLOUDTOP_SSH_PUBLIC_KEY: sshPublicKey,
      CLOUDTOP_SSH_ALLOWED_CIDR: sshAllowedCidr,
      CLOUDTOP_EXPOSE_WEB: "false",
      CLOUDTOP_AD_INDEX: String(cap.adIndex),
      CLOUDTOP_OCPUS: "2",
      CLOUDTOP_MEMORY_GB: "12",
      CLOUDTOP_USE_CUSTOM_IMAGE: "false",
      CLOUDTOP_NIXOS_IMAGE_OBJECT: "images/nixos-cloudtop-aarch64.qcow2",
      CLOUDTOP_ENABLE_INSTANCE: "false",
      CLOUDTOP_PROTECT_CRITICAL: "true",
      OCI_MCP_ALLOW_MUTATIONS: "false",
    };

    // Strict Zod preflight check before encrypting
    loadInfraConfig(envMap);

    writeEncryptedDotEnv(formatDotEnv(envMap), ENCRYPTED_ENV_PATH);
    console.log(`\n[OK] Wrote verified SOPS-encrypted config to ${ENCRYPTED_ENV_REL}.`);
    console.log("     Zero plaintext secrets written inside the repository!");

    // Automatically activate the local pre-commit secret guard hook
    const hookInstall = Bun.spawnSync(["git", "config", "core.hooksPath", ".githooks"], {
      cwd: REPO_ROOT,
      stdout: "ignore",
      stderr: "ignore",
    });
    if (hookInstall.exitCode === 0) {
      console.log("[OK] Activated local git pre-commit secret guard (.githooks/pre-commit).");
    }

    // -------------------------------------------------------------------------
    // 8. Optional GitHub Repo (Private or Public) + SOPS_AGE_KEY upload via `gh` CLI
    // -------------------------------------------------------------------------
    let createdPublicRepo = false;
    if (isGhAuthenticated()) {
      const gh = Bun.which("gh")!;
      if (!detectedRepo) {
        if (
          await askYesNo(
            `Create GitHub repository "${githubRepo}" and add as git remote "origin"?`,
            true,
          )
        ) {
          const isPublic = await askYesNo(
            "Make the GitHub repository PUBLIC? (Say No for private; see SECURITY.md for public repo rulesets)",
            false,
          );
          createdPublicRepo = isPublic;
          const visibilityFlag = isPublic ? "--public" : "--private";
          const createRepo = Bun.spawnSync(
            [gh, "repo", "create", githubRepo, visibilityFlag, "--source", REPO_ROOT, "--remote", "origin"],
            { cwd: REPO_ROOT, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
          );
          if (createRepo.exitCode !== 0) {
            console.warn("Warning: `gh repo create` exited non-zero; create the repo manually if needed.");
          }
        }
      }

      if (
        await askYesNo(
          `Upload SOPS_AGE_KEY directly to GitHub Actions secrets for "${githubRepo}"?`,
          true,
        )
      ) {
        const setSec = Bun.spawnSync(
          [gh, "secret", "set", "SOPS_AGE_KEY", "--repo", githubRepo],
          {
            stdin: new Blob([ageSecretKey]),
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        if (setSec.exitCode === 0) {
          console.log(`[OK] Uploaded GitHub Secret SOPS_AGE_KEY to ${githubRepo}.`);
        }
      }
    } else {
      console.log("\n(Tip: Install & login to `gh` CLI or paste AGE-SECRET-KEY-1... from");
      console.log(` ${keyFile} as GitHub Secret SOPS_AGE_KEY in ${githubRepo}.)`);
    }

    console.log("\n=== Setup Complete! ===");
    console.log(`1. Back up ${keyFile} in your password manager.`);
    console.log("2. Commit and push `main` (`git add . && git commit -m 'Initial setup' && git push -u origin main`).");
    if (createdPublicRepo) {
      console.log("   [PUBLIC REPO] Before running CI, enable Branch Protection on `main` and Required Reviewers on the `production` environment (see SECURITY.md).");
    }
    console.log("3. Run GitHub Action: `Bootstrap & Deploy Cloudtop (All-in-One)` (Phase 1 -> NixOS image -> Phase 2 VM).");
    console.log("4. Run `bun run vault:bootstrap` (auto-discovers OCI Vault & Key; populates github-deploy-key, komodo-env, restic-env).");
    console.log("5. Run `bun run ssh:config` (auto-discovers Reserved Public IP and adds `ssh cloudtop` + tunnel aliases).");
  } finally {
    rl.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("\nSetup failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
