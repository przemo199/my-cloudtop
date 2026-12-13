import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildBootstrapCloudInitUserData,
  selectBootstrapUbuntuImage,
} from "../../infra/src/compute.ts";
import {
  isValidIpv4Cidr,
  loadInfraConfig,
  normalizePemKey,
} from "../../infra/src/config.ts";
import {
  DEFAULT_SERVER_INSTRUCTIONS,
  SAFE_INSTANCE_ACTIONS,
  assertMutationAllowed,
} from "oci-mcp-server";
import {
  isOciNotFoundError,
  resolveStateBucketTarget,
} from "../src/bootstrap-state-bucket.ts";
import { selectAvailableAdIndex } from "../src/check-a1-ready.ts";
import { shouldMaskEnvKey, shouldMaskEnvValue } from "../src/ci-export-sops.ts";
import {
  assertNoEscapingSymlinks,
  checkAppCollisions,
  formatSystemdEnv,
  formatSystemdExecArg,
  parseAllowedAppsEnv,
  renderCronUnits,
  renderFerronSiteKdl,
  renderSystemdServiceUnit,
  resolveAppManifestForEnvironment,
  validateAppManifest,
  validateSshGateCommand,
  validateStorePath,
} from "../../nixos/scripts/cloudtop-app-deploy.ts";
import { createOciRuntimeContext, normalizeOciAuthEnv } from "../src/oci-auth.ts";
import {
  parseAppSecretName,
  sanitizeAuthorizedKeysContent,
} from "../src/oci-vault-sync.ts";
import {
  formatDotEnv,
  parseOciConfigSnippet,
} from "../src/oci-bootstrap-helpers.ts";
import { scanFileForPublicRepoLeaks } from "../src/pre-commit.ts";
import { buildOciS3BackendUrl } from "../src/pulumi-runner.ts";
import { extractAgeKeys, parseGitHubOwnerRepo } from "../src/setup.ts";
import {
  assertSafeSopsConfig,
  assertSopsEncryptedDotEnv,
  parseDotEnv,
} from "../src/sops-env.ts";
import { renderSshConfigBlock, upsertSshConfigBlock } from "../src/ssh-config.ts";
import {
  buildAppSecretEnvContent,
  parseVaultAppArgs,
} from "../src/vault-app.ts";
import {
  buildKomodoEnvContent,
  buildResticEnvContent,
  parseVaultBootstrapArgs,
} from "../src/vault-bootstrap.ts";
import {
  assertSafeTargetHost,
  buildNixosAnywhereCommand,
  detectRunnerMode,
  parseInstallArgs,
  toWslPath,
  validateUbuntuBootDiskOutput,
} from "../src/vm-install-nixos.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

const BASE_ENV: Record<string, string> = {
  OCI_TENANCY_OCID: "ocid1.tenancy.oc1..example",
  OCI_USER_OCID: "ocid1.user.oc1..example",
  OCI_FINGERPRINT: "aa:bb:cc:dd:ee:ff",
  OCI_REGION: "eu-frankfurt-1",
  OCI_PRIVATE_KEY_PATH: "/tmp/fake.pem",
  OCI_COMPARTMENT_OCID: "ocid1.compartment.oc1..example",
  OCI_NAMESPACE: "examplens",
  CLOUDTOP_GITHUB_REPO: "octocat/my-cloudtop",
  CLOUDTOP_SSH_PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey user@host",
};

describe("infra config guardrails", () => {
  test("accepts Always Free A1.Flex defaults (2 OCPU, 12 GB RAM, 80+120 GB)", () => {
    const cfg = loadInfraConfig(BASE_ENV);
    expect(cfg.ocpus).toBe(2);
    expect(cfg.memoryGb).toBe(12);
    expect(cfg.bootVolumeGb).toBe(80);
    expect(cfg.dataVolumeGb).toBe(120);
    expect(cfg.useCustomImage).toBe(false);
    expect(cfg.enableInstance).toBe(false);
    expect(cfg.keepCustomImage).toBe(true);
    expect(cfg.protectCritical).toBe(true);
    expect(cfg.exposeWeb).toBe(false);
    expect(cfg.exposeAppPorts).toBe(false);
    expect(cfg.assetsBucketName).toBe("my-cloudtop-assets");

    const postLaunch = loadInfraConfig({
      ...BASE_ENV,
      CLOUDTOP_USE_CUSTOM_IMAGE: "true",
      CLOUDTOP_ENABLE_INSTANCE: "true",
      CLOUDTOP_KEEP_CUSTOM_IMAGE: "false",
      CLOUDTOP_EXPOSE_WEB: "true",
      CLOUDTOP_EXPOSE_APP_PORTS: "true",
    });
    expect(postLaunch.useCustomImage).toBe(true);
    expect(postLaunch.enableInstance).toBe(true);
    expect(postLaunch.keepCustomImage).toBe(false);
    expect(postLaunch.exposeWeb).toBe(true);
    expect(postLaunch.exposeAppPorts).toBe(true);
  });

  test("selects Always Free Ubuntu 24.04 Minimal ARM64 image and validates bootstrap SSH key", () => {
    const selected = selectBootstrapUbuntuImage([
      { id: "ocid1.image..gpu", displayName: "Canonical-Ubuntu-24.04-GPU-aarch64-2026.01" },
      { id: "ocid1.image..std", displayName: "Canonical-Ubuntu-24.04-aarch64-2026.02" },
      { id: "ocid1.image..min", displayName: "Canonical-Ubuntu-24.04-Minimal-aarch64-2026.02" },
    ]);
    expect(selected.id).toBe("ocid1.image..min");

    const fallback = selectBootstrapUbuntuImage([
      { id: "ocid1.image..oke", displayName: "Canonical-Ubuntu-24.04-OKE-aarch64" },
      { id: "ocid1.image..std22", displayName: "Canonical-Ubuntu-22.04-aarch64-2026.01" },
    ]);
    expect(fallback.id).toBe("ocid1.image..std22");

    expect(() => selectBootstrapUbuntuImage([])).toThrow(/No official Canonical Ubuntu ARM64/);

    const userDataB64 = buildBootstrapCloudInitUserData("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest ephemeral");
    const decoded = Buffer.from(userDataB64, "base64").toString("utf8");
    expect(decoded).toContain("#cloud-config");
    expect(decoded).toContain('"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest ephemeral"');

    expect(() =>
      loadInfraConfig({
        ...BASE_ENV,
        CLOUDTOP_BOOTSTRAP_SSH_PUBLIC_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----",
      }),
    ).toThrow(/OpenSSH public key/);
  });

  test("rejects combined block storage over 200 GB Always Free limit", () => {
    expect(() =>
      loadInfraConfig({
        ...BASE_ENV,
        CLOUDTOP_BOOT_VOLUME_GB: "100",
        CLOUDTOP_DATA_VOLUME_GB: "120",
      }),
    ).toThrow(/exceeds OCI Always Free limit of 200 GB/);
  });

  test("rejects OCPUs > 4 or RAM > 24 GB", () => {
    expect(() => loadInfraConfig({ ...BASE_ENV, CLOUDTOP_OCPUS: "6" })).toThrow();
    expect(() => loadInfraConfig({ ...BASE_ENV, CLOUDTOP_MEMORY_GB: "32" })).toThrow();
  });

  test("rejects accidentally passing a private key into CLOUDTOP_SSH_PUBLIC_KEY", () => {
    expect(() =>
      loadInfraConfig({
        ...BASE_ENV,
        CLOUDTOP_SSH_PUBLIC_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----",
      }),
    ).toThrow(/OpenSSH public key/);
  });

  test("normalizes escaped-newline and base64-encoded PEM keys and trims empty passphrases", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----";
    expect(normalizePemKey(pem.replace(/\n/g, "\\n"))).toBe(pem);
    expect(normalizePemKey(Buffer.from(pem, "utf8").toString("base64"))).toBe(pem);

    const cfg = loadInfraConfig({
      ...BASE_ENV,
      OCI_PRIVATE_KEY: Buffer.from(pem, "utf8").toString("base64"),
      OCI_PRIVATE_KEY_PASS_PHRASE: "   ",
    });
    expect(cfg.privateKey).toBe(pem);
    expect(cfg.privateKeyPassword).toBeUndefined();
  });

  test("rejects invalid IPv4 CIDRs, placeholder OCIDs, and non-PEM OCI_PRIVATE_KEY", () => {
    expect(isValidIpv4Cidr("203.0.113.10/32")).toBe(true);
    expect(isValidIpv4Cidr("0.0.0.0/0")).toBe(true);
    expect(isValidIpv4Cidr("300.0.0.1/24")).toBe(false);
    expect(isValidIpv4Cidr("10.0.0.1/40")).toBe(false);

    expect(() =>
      loadInfraConfig({ ...BASE_ENV, CLOUDTOP_SSH_ALLOWED_CIDR: "999.1.1.1/32" }),
    ).toThrow(/valid IPv4 CIDR/);

    expect(() =>
      loadInfraConfig({ ...BASE_ENV, OCI_TENANCY_OCID: "ocid1.tenancy.oc1..replace_me" }),
    ).toThrow(/placeholder/);

    expect(() =>
      loadInfraConfig({ ...BASE_ENV, OCI_PRIVATE_KEY: "replace_me_base64_encoded_pem" }),
    ).toThrow(/valid PEM private key/);
  });

  test("allows InstancePrincipal and EnvApiKey aliases in OCI_AUTH_MODE", () => {
    const ipCfg = loadInfraConfig({
      OCI_AUTH_MODE: "InstancePrincipal",
      OCI_TENANCY_OCID: BASE_ENV.OCI_TENANCY_OCID,
      OCI_REGION: BASE_ENV.OCI_REGION,
      OCI_COMPARTMENT_OCID: BASE_ENV.OCI_COMPARTMENT_OCID,
      OCI_NAMESPACE: BASE_ENV.OCI_NAMESPACE,
      CLOUDTOP_GITHUB_REPO: BASE_ENV.CLOUDTOP_GITHUB_REPO,
      CLOUDTOP_SSH_PUBLIC_KEY: BASE_ENV.CLOUDTOP_SSH_PUBLIC_KEY,
    });
    expect(ipCfg.authMode).toBe("InstancePrincipal");

    const envApiKeyCfg = loadInfraConfig({
      ...BASE_ENV,
      OCI_AUTH_MODE: "EnvApiKey",
    });
    expect(envApiKeyCfg.authMode).toBe("ApiKey");

    expect(() =>
      loadInfraConfig({ ...BASE_ENV, OCI_AUTH_MODE: "InvalidMode" }),
    ).toThrow();
  });
});

describe("Pulumi OCI S3 backend URL & state bucket bootstrap", () => {
  test("constructs path-style OCI S3 compatibility URL", () => {
    const url = buildOciS3BackendUrl({
      OCI_STATE_BUCKET: "my-cloudtop-state",
      OCI_NAMESPACE: "myns123",
      OCI_REGION: "eu-frankfurt-1",
    });
    expect(url).toBe(
      "s3://my-cloudtop-state?endpoint=myns123.compat.objectstorage.eu-frankfurt-1.oraclecloud.com&region=eu-frankfurt-1&s3ForcePathStyle=true",
    );
  });

  test("resolves default state bucket target & detects OCI 404 errors", () => {
    const target = resolveStateBucketTarget({
      OCI_TENANCY_OCID: "ocid1.tenancy.oc1..example",
    });
    expect(target.bucketName).toBe("my-cloudtop-state");
    expect(target.compartmentId).toBe("ocid1.tenancy.oc1..example");
    expect(target.namespace).toBeUndefined();

    expect(isOciNotFoundError({ statusCode: 404 })).toBe(true);
    expect(isOciNotFoundError({ serviceCode: "BucketNotFound" })).toBe(true);
    expect(isOciNotFoundError({ statusCode: 403 })).toBe(false);
    expect(isOciNotFoundError(new Error("boom"))).toBe(false);
  });
});

describe("OCI MCP server safety & stdio protocol", () => {
  test("never exposes TERMINATE as a safe power action", () => {
    expect((SAFE_INSTANCE_ACTIONS as readonly string[]).includes("TERMINATE")).toBe(false);
  });

  test("blocks mutations unless both OCI_MCP_ALLOW_MUTATIONS=true and confirm=true", () => {
    expect(() => assertMutationAllowed(false, true, "SOFTRESET")).toThrow(/read-only mode/);
    expect(() => assertMutationAllowed(true, false, "SOFTRESET")).toThrow(/confirm=true/);
    expect(() => assertMutationAllowed(true, true, "SOFTRESET")).not.toThrow();
  });

  test("normalizes OCI_AUTH_MODE=ApiKey to EnvApiKey for oci-mcp-server compatibility", async () => {
    expect(normalizeOciAuthEnv({ OCI_AUTH_MODE: "ApiKey" })).toEqual({
      OCI_AUTH_MODE: "EnvApiKey",
    });
    expect(normalizeOciAuthEnv({ OCI_AUTH_MODE: "InstancePrincipal" })).toEqual({
      OCI_AUTH_MODE: "InstancePrincipal",
    });
    expect(normalizeOciAuthEnv({})).toEqual({});

    const pem = "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----";
    const ctx = await createOciRuntimeContext({
      OCI_AUTH_MODE: "ApiKey",
      OCI_TENANCY_OCID: "ocid1.tenancy.oc1..example",
      OCI_USER_OCID: "ocid1.user.oc1..example",
      OCI_FINGERPRINT: "aa:bb:cc:dd:ee:ff",
      OCI_REGION: "eu-frankfurt-1",
      OCI_PRIVATE_KEY: pem,
      OCI_SKIP_SOPS: "true",
    });
    expect(ctx.authMode).toBe("EnvApiKey");
    expect(ctx.regionId).toBe("eu-frankfurt-1");
  });

  test("boots installed oci-mcp-server via package.json mcp:oci script with clean stderr and all 31 tools", async () => {
    const installedPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "node_modules", "oci-mcp-server", "package.json"), "utf8"),
    ) as { version: string };

    const versionProc = Bun.spawnSync(["bun", "run", "--silent", "mcp:oci", "--", "--version"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(versionProc.exitCode).toBe(0);
    expect(versionProc.stderr.toString("utf8").trim()).toBe("");
    expect(versionProc.stdout.toString("utf8").trim()).toBe(installedPkg.version);

    const proc = Bun.spawn(["bun", "run", "--silent", "mcp:oci"], {
      cwd: REPO_ROOT,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    const initializedNotif = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const listToolsReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });

    proc.stdin.write(`${initReq}\n${initializedNotif}\n${listToolsReq}\n`);
    proc.stdin.end();

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;

    expect(stderr.trim()).toBe("");
    const messages = stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map(
        (line) =>
          JSON.parse(line) as {
            id?: number;
            result?: {
              serverInfo?: { name?: string };
              instructions?: string;
              tools?: Array<{ name: string }>;
            };
          },
      );

    const initResp = messages.find((m) => m.id === 1);
    expect(initResp?.result?.serverInfo?.name).toBe("oci-mcp-server");
    expect(initResp?.result?.instructions).toBe(DEFAULT_SERVER_INSTRUCTIONS);

    const listResp = messages.find((m) => m.id === 2);
    expect(listResp).toBeDefined();
    const toolNames = (listResp?.result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain("oci_whoami");
    expect(toolNames).toContain("oci_list_instances");
    expect(toolNames).toContain("oci_check_a1_capacity");
    expect(toolNames).toContain("oci_list_volumes");
    expect(toolNames).toContain("oci_list_vault_secrets");
    expect(toolNames).toContain("oci_always_free_audit");
    expect(toolNames).toContain("oci_instance_action");
    expect(toolNames.length).toBe(31);
  });
});

describe("sops + age encryption guards", () => {
  test("parses dotenv values while skipping comments and sops metadata keys", () => {
    const parsed = parseDotEnv(`
      # comment
      OCI_REGION=eu-frankfurt-1
      CLOUDTOP_SSH_PUBLIC_KEY="ssh-ed25519 AAAA test"
      sops_version=3.9.4
      sops_mac=ENC[AES256_GCM,data:abc]
    `);
    expect(parsed).toEqual({
      OCI_REGION: "eu-frankfurt-1",
      CLOUDTOP_SSH_PUBLIC_KEY: "ssh-ed25519 AAAA test",
    });
  });

  test("accepts valid SOPS-encrypted dotenv files", () => {
    const valid = [
      "OCI_REGION=ENC[AES256_GCM,data:abc==,iv:123==,tag:456==,type:str]",
      "OCI_PRIVATE_KEY=ENC[AES256_GCM,data:def==,iv:789==,tag:012==,type:str]",
      "sops_mac=ENC[AES256_GCM,data:mac==,iv:111==,tag:222==,type:str]",
      "sops_version=3.9.4",
    ].join("\n");
    expect(() => assertSopsEncryptedDotEnv(valid)).not.toThrow();
  });

  test("rejects plaintext values or missing SOPS metadata in config/oci.enc.env", () => {
    const plaintextLeak = [
      "OCI_REGION=eu-frankfurt-1",
      "sops_mac=ENC[AES256_GCM,data:mac==,iv:111==,tag:222==,type:str]",
      "sops_version=3.9.4",
    ].join("\n");
    expect(() => assertSopsEncryptedDotEnv(plaintextLeak)).toThrow(/UNENCRYPTED plaintext/);

    expect(() => assertSopsEncryptedDotEnv("OCI_REGION=eu-frankfurt-1")).toThrow();
  });

  test("rejects AGE-SECRET-KEY private keys inside .sops.yaml", () => {
    expect(() =>
      assertSafeSopsConfig("creation_rules:\n  - age: age1publickeyonly\n"),
    ).not.toThrow();
    expect(() =>
      assertSafeSopsConfig("creation_rules:\n  - age: AGE-SECRET-KEY-1LEAKED\n"),
    ).toThrow(/AGE-SECRET-KEY/);
  });

  test("masks sensitive CI keys without corrupting logs on short booleans/digits/branches", () => {
    expect(shouldMaskEnvKey("OCI_PRIVATE_KEY")).toBe(true);
    expect(shouldMaskEnvKey("AWS_SECRET_ACCESS_KEY")).toBe(true);
    expect(shouldMaskEnvKey("PULUMI_CONFIG_PASSPHRASE")).toBe(true);
    expect(shouldMaskEnvKey("OCI_TENANCY_OCID")).toBe(true);
    expect(shouldMaskEnvKey("OCI_NAMESPACE")).toBe(true);
    expect(shouldMaskEnvKey("CLOUDTOP_SSH_ALLOWED_CIDR")).toBe(true);
    expect(shouldMaskEnvKey("CLOUDTOP_SSH_PUBLIC_KEY")).toBe(true);
    expect(shouldMaskEnvKey("OCI_REGION")).toBe(true);
    expect(shouldMaskEnvKey("OCI_STATE_BUCKET")).toBe(true);

    expect(shouldMaskEnvValue("CLOUDTOP_SSH_ALLOWED_CIDR", "203.0.113.10/32")).toBe(true);
    expect(shouldMaskEnvValue("CLOUDTOP_SSH_ALLOWED_CIDR", "0.0.0.0/0")).toBe(false);
    expect(shouldMaskEnvValue("OCI_REGION", "eu-frankfurt-1")).toBe(true);

    expect(shouldMaskEnvKey("CLOUDTOP_AD_INDEX")).toBe(false);
    expect(shouldMaskEnvKey("CLOUDTOP_ENABLE_INSTANCE")).toBe(false);
    expect(shouldMaskEnvKey("CLOUDTOP_GITHUB_BRANCH")).toBe(false);
    expect(shouldMaskEnvKey("PULUMI_STACK")).toBe(false);
  });
});

describe("setup, vault bootstrap & ssh config automation helpers", () => {
  test("parses OCI Console snippet and multi-profile ~/.oci/config files", () => {
    const snippet = `
      [DEFAULT]
      user=ocid1.user.oc1..aaa
      fingerprint=aa:bb:cc
      tenancy=ocid1.tenancy.oc1..bbb
      region=eu-frankfurt-1
      key_file=~/.oci/oci_api_key.pem

      [OTHER]
      region=us-ashburn-1
    `;
    expect(parseOciConfigSnippet(snippet, "DEFAULT")).toEqual({
      user: "ocid1.user.oc1..aaa",
      fingerprint: "aa:bb:cc",
      tenancy: "ocid1.tenancy.oc1..bbb",
      region: "eu-frankfurt-1",
      keyFile: "~/.oci/oci_api_key.pem",
    });
    expect(parseOciConfigSnippet(snippet, "OTHER")).toEqual({
      region: "us-ashburn-1",
    });
  });

  test("extracts age keys and GitHub owner/repo from SSH and HTTPS remotes", () => {
    const keys = extractAgeKeys(
      "# created: 2026-12-10\n# public key: age1abc123xyz\nAGE-SECRET-KEY-1XYZ987ABC\n",
    );
    expect(keys.publicKey).toBe("age1abc123xyz");
    expect(keys.secretKey).toBe("AGE-SECRET-KEY-1XYZ987ABC");

    expect(parseGitHubOwnerRepo("https://github.com/alice/my-cloudtop.git")).toBe("alice/my-cloudtop");
    expect(parseGitHubOwnerRepo("git@github.com:alice/my-cloudtop.git")).toBe("alice/my-cloudtop");
    expect(parseGitHubOwnerRepo("https://gitlab.com/alice/foo.git")).toBeUndefined();
  });

  test("formats dotenv, Komodo env, restic env, and parses vault bootstrap flags", () => {
    const envText = formatDotEnv({ A: "1", B: "two" });
    expect(envText).toContain("A=1\nB=two\n");

    const komodo = buildKomodoEnvContent({
      dbPassword: "dbp",
      passkey: "pk",
      adminPassword: "ap",
    });
    expect(komodo).toContain("KOMODO_DB_PASSWORD=dbp");
    expect(komodo).toContain("KOMODO_PASSKEY=pk");
    expect(komodo).toContain("KOMODO_INIT_ADMIN_USERNAME=admin");
    expect(komodo).toContain("KOMODO_INIT_ADMIN_PASSWORD=ap");

    const restic = buildResticEnvContent({
      accessKeyId: "ak",
      secretAccessKey: "sk",
      resticPassword: "rp",
    });
    expect(restic).toContain("AWS_ACCESS_KEY_ID=ak");
    expect(restic).toContain("AWS_SECRET_ACCESS_KEY=sk");
    expect(restic).toContain("RESTIC_PASSWORD=rp");

    expect(
      parseVaultBootstrapArgs(["--vault-id", "ocid1.vault", "--key-id", "ocid1.key", "--rotate", "--skip-deploy-key"]),
    ).toEqual({
      vaultId: "ocid1.vault",
      masterKeyId: "ocid1.key",
      rotate: true,
      skipDeployKey: true,
    });
  });

  test("idempotently inserts and updates managed ~/.ssh/config block without touching existing hosts", () => {
    const existing = "Host work-server\n    HostName 10.1.2.3\n    User alice\n";
    const inserted = upsertSshConfigBlock(existing, "129.159.10.20");
    expect(inserted).toContain("Host work-server");
    expect(inserted).toContain("HostName 129.159.10.20");
    expect(inserted).toContain("Host cloudtop-komodo");
    expect(inserted).toContain("LocalForward 9120 127.0.0.1:9120");
    expect(inserted).toContain("LocalForward 3389 127.0.0.1:3389");
    expect(inserted).toContain("LocalForward 3773 127.0.0.1:3773");

    const updated = upsertSshConfigBlock(inserted, "130.61.99.88");
    expect(updated).toContain("Host work-server");
    expect(updated).toContain("HostName 130.61.99.88");
    expect(updated).not.toContain("129.159.10.20");
    expect(updated.match(/^Host cloudtop$/gm)?.length).toBe(1);
    expect(updated.match(/>>> my-cloudtop managed block >>>/g)?.length).toBe(1);
  });

  test("vm:install-nixos parses flags, picks runners, formats commands safely, and guards /data", () => {
    expect(parseInstallArgs(["--ip", "129.159.1.2", "--runner", "docker", "--ci", "--dry-run"])).toEqual({
      ip: "129.159.1.2",
      user: "ubuntu",
      identityFile: "~/.ssh/id_ed25519",
      flake: "./nixos#cloudtop",
      runner: "docker",
      buildOn: "remote",
      ci: true,
      dryRun: true,
      waitSeconds: 120,
    });
    expect(() => parseInstallArgs(["--runner", "ansible"])).toThrow(/Invalid --runner/);
    expect(() => assertSafeTargetHost("129.159.1.2; rm -rf /", "ubuntu")).toThrow(/Invalid target IP/);
    expect(() => assertSafeTargetHost("129.159.1.2", "ubuntu;id")).toThrow(/Invalid SSH user/);

    expect(toWslPath("D:\\repositories\\my-cloudtop")).toBe("/mnt/d/repositories/my-cloudtop");

    expect(
      detectRunnerMode("auto", { isWindows: true, hasNix: false, hasWsl: true, wslHasNix: true, hasDocker: true }),
    ).toBe("wsl");
    expect(
      detectRunnerMode("auto", { isWindows: true, hasNix: false, hasWsl: true, wslHasNix: false, hasDocker: true }),
    ).toBe("docker");
    expect(() =>
      detectRunnerMode("auto", { isWindows: true, hasNix: false, hasWsl: false, wslHasNix: false, hasDocker: false }),
    ).toThrow(/No supported nixos-anywhere runner/);

    const nixCmd = buildNixosAnywhereCommand({
      runner: "nix",
      repoRoot: "/repo",
      flake: "./nixos#cloudtop",
      buildOn: "remote",
      identityFile: "/tmp/id_ed25519",
      user: "ubuntu",
      ip: "129.159.1.2",
    });
    expect(nixCmd.command).toBe("nix");
    expect(nixCmd.args).toContain("./nixos#cloudtop");
    expect(nixCmd.args).toContain("--build-on");
    expect(nixCmd.args).toContain("remote");
    expect(nixCmd.args).toContain("IdentitiesOnly=yes");
    expect(nixCmd.args).toContain("ubuntu@129.159.1.2");
    expect(nixCmd.args.join(" ")).not.toContain("StrictHostKeyChecking=accept-new");
    expect(nixCmd.args.join(" ")).not.toContain("UserKnownHostsFile=");

    const wslCmd = buildNixosAnywhereCommand({
      runner: "wsl",
      repoRoot: "D:\\repositories\\my-cloudtop",
      flake: "./nixos#cloudtop",
      buildOn: "remote",
      identityFile: "C:\\Users\\test\\.ssh\\id_ed25519",
      user: "ubuntu",
      ip: "129.159.1.2",
    });
    expect(wslCmd.command).toBe("wsl");
    expect(wslCmd.args.join(" ")).toContain("IdentitiesOnly=yes");
    expect(wslCmd.args.join(" ")).not.toContain("StrictHostKeyChecking=accept-new");

    const dockerCmd = buildNixosAnywhereCommand({
      runner: "docker",
      repoRoot: "/repo",
      flake: "./nixos#cloudtop",
      buildOn: "remote",
      identityFile: "/tmp/id_ed25519",
      user: "ubuntu",
      ip: "129.159.1.2",
    });
    expect(dockerCmd.command).toBe("docker");
    expect(dockerCmd.args).toContain("nixos/nix:latest");
    expect(dockerCmd.args).toContain("ubuntu@129.159.1.2");
    expect(dockerCmd.args.join(" ")).toContain("IdentitiesOnly=yes");
    expect(dockerCmd.args.join(" ")).not.toContain("StrictHostKeyChecking=accept-new");

    expect(validateUbuntuBootDiskOutput("STATUS=ALREADY_NIXOS\n").action).toBe("skip");
    expect(
      validateUbuntuBootDiskOutput("STATUS=READY\nBOOT_DISK=sda\nSDA_HAS_DATA_LABEL=no\n").action,
    ).toBe("install");
    expect(() =>
      validateUbuntuBootDiskOutput("STATUS=READY\nBOOT_DISK=sdb\nSDA_HAS_DATA_LABEL=no\n"),
    ).toThrow(/expected Ubuntu root disk to be "sda"/);
    expect(() =>
      validateUbuntuBootDiskOutput("STATUS=READY\nBOOT_DISK=sda\nSDA_HAS_DATA_LABEL=yes\n"),
    ).toThrow(/cloudtop-data/);
  });
});

describe("allowlist-first .gitignore safety", () => {
  function isIgnored(relPath: string): boolean {
    const proc = Bun.spawnSync(["git", "check-ignore", "--no-index", "-q", relPath], {
      cwd: REPO_ROOT,
    });
    return proc.exitCode === 0;
  }

  test("ignores unrelated files and all secret/key/state patterns", () => {
    const mustIgnore = [
      "random-notes.txt",
      "scratch/experiment.ts",
      ".env",
      ".env.local",
      "config/.env",
      "config/plain.env",
      "config/notes.txt",
      "config/keys.age",
      "infra/.env",
      "infra/oci_api_key.pem",
      "infra/private.key",
      "infra/Pulumi.prod.yaml",
      "scripts/id_ed25519",
      "nixos/result",
      "nixos/cloudtop.qcow2",
      "mcp/oci-server/src/index.ts",
      "node_modules/foo/index.js",
    ];
    for (const p of mustIgnore) {
      expect(isIgnored(p), `expected "${p}" to be ignored`).toBe(true);
    }
  });

  test("allows tracked setup files", () => {
    const mustTrack = [
      ".gitignore",
      ".env.example",
      ".sops.yaml",
      "config/oci.enc.env",
      "package.json",
      "bun.lock",
      "tsconfig.json",
      "README.md",
      "AGENTS.md",
      "SECURITY.md",
      ".githooks/pre-commit",
      ".github/dependabot.yml",
      "infra/index.ts",
      "infra/Pulumi.yaml",
      "nixos/flake.nix",
      "nixos/modules/disko-oci.nix",
      "nixos/modules/ferron.nix",
      "nixos/modules/apps-deploy.nix",
      "nixos/modules/hardware-oci.nix",
      "nixos/modules/dev-toolchains.nix",
      "nixos/scripts/cloudtop-app-deploy.ts",
      "scripts/src/doctor.ts",
      "scripts/src/oci-auth.ts",
      "scripts/src/setup.ts",
      "scripts/src/sops-env.ts",
      "scripts/src/vault-app.ts",
      "scripts/src/vault-bootstrap.ts",
      "scripts/src/ssh-config.ts",
      "scripts/src/vm-install-nixos.ts",
      ".github/workflows/infra.yml",
      ".github/workflows/bootstrap-deploy.yml",
      ".github/workflows/retry-launch-vm.yml",
      ".github/workflows/reusable-deploy-app.yml",
      ".github/actions/setup-pulumi-sops/action.yml",
      ".github/actions/build-upload-nixos-image/action.yml",
      "templates/nix-app/flake.nix",
      "templates/nix-app/cloudtop-app.json",
      "templates/nix-app/deploy-cloudtop.yml",
    ];
    for (const p of mustTrack) {
      expect(isIgnored(p), `expected "${p}" NOT to be ignored`).toBe(false);
    }
  });
});

describe("security hardening & supply-chain guardrails", () => {
  function readRepoFile(relPath: string): string {
    return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  }

  test("rejects newline/config-directive injection in ~/.ssh/config generator", () => {
    expect(() => renderSshConfigBlock("129.159.1.2\nProxyCommand calc")).toThrow();
    expect(() => renderSshConfigBlock("129.159.1.2", "~/.ssh/id_ed25519\nProxyCommand sh")).toThrow();
    expect(() => renderSshConfigBlock("129.159.1.2", "~/.ssh/id_ed25519", "cloudtop *")).toThrow();
  });

  test("blocks Docker containers from reaching OCI IMDS (169.254.169.254)", () => {
    const sysBase = readRepoFile("nixos/modules/system-base.nix");
    expect(sysBase).toContain("DOCKER-USER");
    expect(sysBase).toContain("169.254.169.254/32 -j DROP");
    expect(sysBase).toContain('PermitRootLogin = "no"');
  });

  test("forbids hardcoded Komodo fallback passwords and gates startup on OCI Vault secret", () => {
    const komodo = readRepoFile("nixos/modules/docker-komodo.nix");
    expect(komodo).not.toContain("changeme_via_oci_vault");
    expect(komodo).toContain('ConditionPathExists = "/run/cloudtop-secrets/komodo.env"');
    expect(komodo).toContain("required: true");
  });

  test("enforces pinned GitHub SSH host key, --ignore-scripts, and no root SSH on bootstrap image", () => {
    const vaultSync = readRepoFile("nixos/modules/vault-and-sync.nix");
    expect(vaultSync).toContain("StrictHostKeyChecking=yes");
    expect(vaultSync).not.toContain("StrictHostKeyChecking=accept-new");
    expect(vaultSync).toContain("AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl");
    expect(vaultSync).toContain("bun add --ignore-scripts oci-common oci-secrets");

    const baseImage = readRepoFile("nixos/modules/base-image.nix");
    expect(baseImage).toContain('PermitRootLogin = "no"');
  });

  test("enforces Pulumi Always Free guardrails, least-privilege IAM, and secret provider inputs", () => {
    const securityTs = readRepoFile("infra/src/security.ts");
    expect(securityTs).toContain('vaultType: "DEFAULT"');
    expect(securityTs).toContain('protectionMode: "SOFTWARE"');
    expect(securityTs).toContain("manage compute-capacity-reports");

    const providerTs = readRepoFile("infra/src/provider.ts");
    expect(providerTs).toContain("pulumi.secret(config.privateKey)");
    expect(providerTs).toContain("pulumi.secret(config.privateKeyPassword)");

    const indexTs = readRepoFile("infra/index.ts");
    expect(indexTs).toContain("pulumi.secret(compute.reservedPublicIp.ipAddress)");
    expect(indexTs).toContain("pulumi.secret(security.vault.id)");
    expect(indexTs).toContain("pulumi.secret(security.masterKey.id)");

    const networkTs = readRepoFile("infra/src/network.ts");
    expect(networkTs).toContain("pulumi.secret(config.sshAllowedCidr)");

    const computeTs = readRepoFile("infra/src/compute.ts");
    expect(computeTs).toContain("pulumi.secret(config.sshPublicKey)");
    expect(computeTs).toContain('ignoreChanges: ["sourceDetails.sourceId", "metadata.user_data"]');

    const diskoNix = readRepoFile("nixos/modules/disko-oci.nix");
    expect(diskoNix).toContain("disko.enableConfig = false;");
    expect(diskoNix).toContain('device = lib.mkDefault "/dev/sda";');
    expect(diskoNix).toContain('"-n" "ESP"');
    expect(diskoNix).toContain('"-L" "nixos"');
    expect(diskoNix).not.toContain("/dev/sdb");
    expect(diskoNix).not.toContain("cloudtop-data");

    const buildImageWf = readRepoFile(".github/workflows/build-nixos-image.yml");
    expect(buildImageWf).toContain("workflow_dispatch:");
    expect(buildImageWf).not.toMatch(/^\s*push:\s*$/m);
  });

  test("enforces SHA-pinned GitHub Actions, fork-PR isolation, production environment, and zero unsafe interpolations", () => {
    const setupAction = readRepoFile(".github/actions/setup-pulumi-sops/action.yml");
    expect(setupAction).toContain("sha256sum -c -");
    expect(setupAction).toContain("e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b");

    const bootstrapWf = readRepoFile(".github/workflows/bootstrap-deploy.yml");
    expect(bootstrapWf).toContain("github.event.repository.private");
    expect(bootstrapWf).toContain("environment: production");
    expect(bootstrapWf).toContain("inputs.use_custom_image && !inputs.skip_image_build");
    expect(bootstrapWf).toContain("Wipe ephemeral bootstrap SSH keypair");

    const infraWf = readRepoFile(".github/workflows/infra.yml");
    expect(infraWf).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(infraWf).toContain("environment: production");

    const workflowFiles = [
      ".github/workflows/ci.yml",
      ".github/workflows/infra.yml",
      ".github/workflows/build-nixos-image.yml",
      ".github/workflows/bootstrap-deploy.yml",
      ".github/workflows/retry-launch-vm.yml",
      ".github/workflows/reusable-deploy-app.yml",
      ".github/actions/setup-pulumi-sops/action.yml",
      ".github/actions/build-upload-nixos-image/action.yml",
    ];
    for (const wfPath of workflowFiles) {
      const content = readRepoFile(wfPath);
      expect(content, `${wfPath} must never use pull_request_target`).not.toContain(
        "pull_request_target",
      );
      // Every third-party `uses:` must be pinned to a full 40-char commit SHA (not mutable @vN or @main)
      const externalUses = content.match(/uses:\s+(?!\.\/)([^\s#]+)/g) ?? [];
      for (const u of externalUses) {
        expect(u, `${wfPath}: external action "${u}" must be pinned to a 40-char commit SHA`).toMatch(
          /@[0-9a-f]{40}$/,
        );
      }
      // Every checkout step must disable git credential persistence
      if (content.includes("actions/checkout@")) {
        expect(content, `${wfPath} must set persist-credentials: false on actions/checkout`).toContain(
          "persist-credentials: false",
        );
      }
      // Verify no `${{ ... }}` expression is embedded inside a `run:` shell script block
      const runBlocks = content.match(/run:\s*\|[\s\S]*?(?=\n\s*- name:|\n\s*- uses:|\n\s*[a-z_-]+:|$)/g) ?? [];
      for (const block of runBlocks) {
        expect(block, `${wfPath} must pass GitHub expressions via env: instead of inline in run:`).not.toContain(
          "${{",
        );
      }
    }
  });

  test("pre-commit scanner blocks leaked private keys, real OCIDs, GitHub PATs, and personal SSH keys", () => {
    expect(
      scanFileForPublicRepoLeaks("infra/foo.ts", "const k = '-----BEGIN RSA PRIVATE KEY-----';"),
    ).not.toEqual([]);
    expect(
      scanFileForPublicRepoLeaks(
        "infra/foo.ts",
        "const id = 'ocid1.tenancy.oc1..aaaaaaaa1234567890abcdefghijklmnopqrstuvwxyz1234567890';",
      ),
    ).not.toEqual([]);
    expect(
      scanFileForPublicRepoLeaks("README.md", "token: ghp_1234567890abcdefghijklmnopqrstuvwxyz1234"),
    ).not.toEqual([]);
    expect(
      scanFileForPublicRepoLeaks(
        "nixos/modules/system-base.nix",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPersonalKeyMaterialThatShouldNeverBeCommitted12 user@laptop",
      ),
    ).not.toEqual([]);
    // Official GitHub SSH host key pinned in vault-and-sync.nix is explicitly allowed
    expect(
      scanFileForPublicRepoLeaks(
        "nixos/modules/vault-and-sync.nix",
        "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      ),
    ).toEqual([]);
    // .env.example placeholders are clean
    expect(
      scanFileForPublicRepoLeaks(".env.example", readRepoFile(".env.example")),
    ).toEqual([]);
  });

  test("capacity retry AD selector prefers current AD and falls back cleanly", () => {
    expect(
      selectAvailableAdIndex(
        [
          { adIndex: 0, available: true },
          { adIndex: 1, available: true },
        ],
        0,
      ),
    ).toBe(0);
    expect(
      selectAvailableAdIndex(
        [
          { adIndex: 0, available: false },
          { adIndex: 1, available: true },
          { adIndex: 2, available: true },
        ],
        0,
      ),
    ).toBe(1);
    expect(
      selectAvailableAdIndex(
        [
          { adIndex: 0, available: false },
          { adIndex: 1, available: false },
        ],
        0,
      ),
    ).toBeNull();
  });
});

describe("decoupled NixOS app deployment, Ferron proxy & Vault app secrets", () => {
  const VALID_STORE = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-tourist-app-0.1.0";

  test("validates service and static manifests while blocking reserved ports, KDL injection, and cross-app secrets", () => {
    const svc = validateAppManifest({
      name: "tourist-app",
      exec: "bin/tourist-app",
      port: 4100,
      domains: ["Tourist.Example.COM"],
      healthcheckPath: "/en",
      vaultSecret: "app-tourist-app-env",
      setCfConnectingIp: true,
      cron: [
        {
          name: "daily-jobs",
          onCalendar: "*-*-* 02:00:00 UTC",
          path: "/cdn-cgi/handler/scheduled?cron=0+2+*+*+*",
        },
      ],
    });
    expect(svc.type).toBe("service");
    expect(svc.domains).toEqual(["tourist.example.com"]);

    const stat = validateAppManifest({
      name: "docs-site",
      type: "static",
      root: "dist",
      domains: ["docs.example.com"],
    });
    expect(stat.type).toBe("static");

    // Reserved Cloudtop ports must be blocked
    expect(() =>
      validateAppManifest({
        name: "bad-port",
        exec: "bin/app",
        port: 9120,
        domains: ["a.example.com"],
      }),
    ).toThrow(/reserved Cloudtop host port/);

    // Cross-app or host secret theft must be blocked
    expect(() =>
      validateAppManifest({
        name: "app-a",
        exec: "bin/app",
        port: 4101,
        domains: ["a.example.com"],
        vaultSecret: "app-app-b-env",
      }),
    ).toThrow(/cross-app secret access/);

    expect(() =>
      validateAppManifest({
        name: "app-a",
        exec: "bin/app",
        port: 4101,
        domains: ["a.example.com"],
        vaultSecret: "komodo-env",
      }),
    ).toThrow();

    // Domain KDL injection & path traversal must be blocked
    expect(() =>
      validateAppManifest({
        name: "app-a",
        exec: "bin/app",
        port: 4101,
        domains: ['evil.example.com" { root "/" }'],
      }),
    ).toThrow();

    expect(() =>
      validateAppManifest({
        name: "app-a",
        exec: "../bin/sh",
        port: 4101,
        domains: ["a.example.com"],
      }),
    ).toThrow();
  });

  test("detects port and domain collisions across distinct apps while allowing same-app redeploys", () => {
    const appA = validateAppManifest({
      name: "app-a",
      exec: "bin/a",
      port: 4100,
      domains: ["a.example.com"],
    });
    const appBPortConflict = validateAppManifest({
      name: "app-b",
      exec: "bin/b",
      port: 4100,
      domains: ["b.example.com"],
    });
    const appBDomainConflict = validateAppManifest({
      name: "app-b",
      exec: "bin/b",
      port: 4101,
      domains: ["a.example.com"],
    });

    expect(() => checkAppCollisions(appA, [appA])).not.toThrow();
    expect(() => checkAppCollisions(appBPortConflict, [appA])).toThrow(/Port collision/);
    expect(() => checkAppCollisions(appBDomainConflict, [appA])).toThrow(/Domain collision/);
  });

  test("enforces strict SSH ForceCommand gate for appdeploy user", () => {
    expect(validateSshGateCommand("nix-store --serve --write")).toEqual({
      kind: "nix-store-serve",
    });
    expect(
      validateSshGateCommand(
        `cloudtop-app-deploy deploy tourist-app ${VALID_STORE} --manifest-stdin --refresh-secrets`,
      ),
    ).toEqual({
      kind: "app-deploy",
      args: ["deploy", "tourist-app", VALID_STORE, "--manifest-stdin", "--refresh-secrets"],
    });
    expect(validateSshGateCommand("cloudtop-app-deploy rollback tourist-app")).toEqual({
      kind: "app-deploy",
      args: ["rollback", "tourist-app"],
    });
    expect(validateSshGateCommand("cloudtop-app-deploy list")).toEqual({
      kind: "app-deploy",
      args: ["list"],
    });
    expect(validateSshGateCommand(`cloudtop-app-deploy has-path ${VALID_STORE}`)).toEqual({
      kind: "app-deploy",
      args: ["has-path", VALID_STORE],
    });
    expect(validateSshGateCommand("cloudtop-app-deploy current-path tourist-app-preview")).toEqual({
      kind: "app-deploy",
      args: ["current-path", "tourist-app-preview"],
    });

    // Reject shell injection, interactive shells, arbitrary binaries, and invalid store paths
    expect(() => validateSshGateCommand("")).toThrow();
    expect(() => validateSshGateCommand("bash")).toThrow();
    expect(() => validateSshGateCommand("nix-store --serve --write; id")).toThrow();
    expect(() =>
      validateSshGateCommand(`cloudtop-app-deploy deploy tourist-app /tmp/evil --manifest-stdin`),
    ).toThrow(/Invalid Nix store path/);
    expect(() => validateSshGateCommand("cloudtop-app-deploy remove tourist-app --purge-state")).toThrow();
    expect(() => validateStorePath("/nix/store/not-valid")).toThrow();
  });

  test("renders hardened /run/systemd/system units, cron timers, and verified Ferron 2.8 KDL configs", () => {
    const manifest = validateAppManifest({
      name: "tourist-app",
      exec: "bin/tourist-app",
      port: 4100,
      domains: ["tourist.example.com", "www.tourist.example.com"],
      acmeEmail: "ops@example.com",
      healthcheckPath: "/en",
      vaultSecret: "app-tourist-app-env",
      setCfConnectingIp: true,
      env: { NODE_ENV: "production" },
      memoryMax: "1024M",
      cron: [
        {
          name: "daily-jobs",
          onCalendar: "*-*-* 02:00:00 UTC",
          path: "/cdn-cgi/handler/scheduled?cron=0+2+*+*+*",
        },
      ],
    });
    if (manifest.type !== "service") throw new Error("expected service manifest");

    const unit = renderSystemdServiceUnit(manifest, VALID_STORE);
    expect(unit).toContain("in /run/systemd/system");
    expect(unit).toContain("User=cloudtop-apps");
    expect(unit).toContain("EnvironmentFile=-/run/cloudtop-secrets/apps/tourist-app.env");
    expect(unit).toContain('Environment="PORT=4100"');
    expect(unit).toContain('Environment="HOST=127.0.0.1"');
    expect(unit).toContain('Environment="HOME=/data/apps/tourist-app/state"');
    expect(unit).toContain('Environment="CLOUDTOP_APP_STATE_DIR=/data/apps/tourist-app/state"');
    expect(unit).toContain("TemporaryFileSystem=/data/apps:size=1M");
    expect(unit).toContain("BindPaths=/data/apps/tourist-app/state");
    expect(unit).toContain("InaccessiblePaths=/data/ferron /data/komodo");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("PrivatePIDs=yes");
    expect(unit).toContain("PrivateIPC=yes");
    expect(unit).toContain("ProtectProc=invisible");
    expect(unit).toContain("ProcSubset=pid");
    expect(unit).toContain("LockPersonality=yes");
    expect(unit).toContain("RestrictNamespaces=yes");
    expect(unit).toContain("CapabilityBoundingSet=");
    expect(unit).toContain("SystemCallArchitectures=native");
    expect(unit).toContain("MemoryMax=1024M");
    expect(unit).toContain(`ExecStart=${VALID_STORE}/bin/tourist-app`);

    // Systemd % specifier escaping in env and args
    expect(formatSystemdEnv("CALLBACK", "https://example.com/%20%u")).toBe(
      'Environment="CALLBACK=https://example.com/%%20%%u"',
    );
    expect(formatSystemdExecArg("http://127.0.0.1:4100/test?q=%20")).toBe(
      '"http://127.0.0.1:4100/test?q=%%20"',
    );

    const cron = renderCronUnits(manifest, manifest.cron[0]!);
    expect(cron.serviceName).toBe("cloudtop-app-tourist-app-cron-daily-jobs.service");
    expect(cron.timerName).toBe("cloudtop-app-tourist-app-cron-daily-jobs.timer");
    expect(cron.timerUnit).toContain("OnCalendar=*-*-* 02:00:00 UTC");
    expect(cron.serviceUnit).toContain("DynamicUser=yes");
    expect(cron.serviceUnit).toContain("IPAddressDeny=any");
    expect(cron.serviceUnit).toContain("IPAddressAllow=127.0.0.1/32");
    expect(cron.serviceUnit).toContain(
      "http://127.0.0.1:4100/cdn-cgi/handler/scheduled?cron=0+2+*+*+*",
    );

    const kdl = renderFerronSiteKdl(manifest, "/data/apps/tourist-app/current");
    expect(kdl).toContain('"tourist.example.com,www.tourist.example.com" {');
    expect(kdl).toContain("auto_tls #true");
    expect(kdl).toContain('auto_tls_cache "/data/ferron/acme"');
    expect(kdl).toContain('auto_tls_challenge "http-01"');
    expect(kdl).toContain('auto_tls_contact "ops@example.com"');
    expect(kdl).toContain('status 404 regex="^/__scheduled([/?]|$)"');
    expect(kdl).toContain('status 404 regex="^/cdn-cgi/handler/scheduled([/?]|$)"');
    expect(kdl).toContain('proxy "http://127.0.0.1:4100"');
    expect(kdl).toContain('proxy_request_header_replace "cf-connecting-ip" "{client_ip_canonical}"');
  });

  test("parses dynamic OCI Vault app secrets, rejects SSH authorized_keys option smuggling, and validates CLI helpers", () => {
    expect(parseAppSecretName("app-tourist-app-env")).toBe("tourist-app");
    expect(parseAppSecretName("komodo-env")).toBeUndefined();
    expect(parseAppSecretName("github-deploy-key")).toBeUndefined();
    expect(parseAppSecretName("app-../evil-env")).toBeUndefined();

    const cleanKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestAppDeployKey ci@example";
    expect(sanitizeAuthorizedKeysContent(`# comment\n\n${cleanKey}\n`)).toBe(`${cleanKey}\n`);
    expect(() =>
      sanitizeAuthorizedKeysContent(`command="/bin/sh" ${cleanKey}`),
    ).toThrow(/Invalid OpenSSH public key line/);

    expect(parseVaultAppArgs(["deploy-key", "--rotate", "--gh-repo", "octocat/app"])).toEqual({
      kind: "deploy-key",
      rotate: true,
      ghRepo: "octocat/app",
    });
    expect(
      parseVaultAppArgs(["app-secret", "tourist-app", "--set", "LOG_LEVEL=info"]),
    ).toEqual({
      kind: "app-secret",
      appName: "tourist-app",
      pairs: { LOG_LEVEL: "info" },
    });
    expect(buildAppSecretEnvContent({ B: "hello world", A: "123" })).toBe(
      'A=123\nB="hello world"\n',
    );
  });

  test("verifies NixOS Ferron, app-deploy isolation, and zero-downtime architecture guardrails", () => {
    const ferronNix = fs.readFileSync(path.join(REPO_ROOT, "nixos/modules/ferron.nix"), "utf8");
    expect(ferronNix).toContain("pkgsUnstable.ferron or pkgs.ferron");
    expect(ferronNix).toContain('include "/data/apps/.ferron/sites/*.kdl"');
    expect(ferronNix).toContain('ConditionPathExistsGlob = "/data/apps/.ferron/sites/*.kdl"');
    expect(ferronNix).toContain("kill -HUP $MAINPID");
    expect(ferronNix).toContain("CAP_NET_BIND_SERVICE");
    expect(ferronNix).toContain('ProtectProc = "invisible"');
    expect(ferronNix).toContain("LockPersonality = true");
    expect(ferronNix).toContain("RestrictNamespaces = true");

    const appsDeployNix = fs.readFileSync(
      path.join(REPO_ROOT, "nixos/modules/apps-deploy.nix"),
      "utf8",
    );
    expect(appsDeployNix).toContain("appDeployScript = ../scripts/cloudtop-app-deploy.ts;");
    expect(appsDeployNix).not.toContain("/var/lib/cloudtop/repo");
    expect(appsDeployNix).toContain("Match User appdeploy");
    expect(appsDeployNix).toContain("ForceCommand /run/current-system/sw/bin/cloudtop-app-ssh-gate");
    expect(appsDeployNix).toContain("AllowTcpForwarding no");
    expect(appsDeployNix).toContain('command = "/run/current-system/sw/bin/cloudtop-app-deploy"');
    expect(appsDeployNix).toContain("/nix/var/nix/gcroots/cloudtop-apps");
    expect(appsDeployNix).toContain("CLOUDTOP-APP-OUTPUT");
    expect(appsDeployNix).toContain("-d 169.254.169.254/32 -p udp --dport 53 -j RETURN");
    expect(appsDeployNix).toContain("-d 169.254.0.0/16 -j REJECT");
    expect(appsDeployNix).toContain("-o lo -m owner --uid-owner");
    expect(appsDeployNix).toContain("ip6tables -A CLOUDTOP-APP-OUTPUT");

    // Deployer script must stay strictly zero-dependency (only node:* builtins) so Nix store execution never touches node_modules
    const deployerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "nixos/scripts/cloudtop-app-deploy.ts"),
      "utf8",
    );
    const imports = [...deployerSrc.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map(
      (m) => m[1]!,
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec, `cloudtop-app-deploy.ts must only import node:* builtins (got "${spec}")`).toMatch(
        /^node:/,
      );
    }

    // Reusable deploy workflow must never stage SSH deploy keys before untrusted pre_build_command runs
    const reusableWf = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/reusable-deploy-app.yml"),
      "utf8",
    );
    expect(reusableWf).not.toContain("Prepare ephemeral SSH credentials");
    expect(reusableWf).toContain("trap 'rm -f \"$KEY_FILE\" \"$KNOWN_HOSTS\"' EXIT");

    const hardwareNix = fs.readFileSync(
      path.join(REPO_ROOT, "nixos/modules/hardware-oci.nix"),
      "utf8",
    );
    expect(hardwareNix).toContain("d /run/cloudtop-secrets 0711 root root -");
  });

  test("enforces optional per-app SSH key scoping and blocks escaping symlinks in static apps", () => {
    const allowed = parseAllowedAppsEnv("tourist-app-preview");
    expect(allowed).toBeDefined();
    expect(
      validateSshGateCommand(
        `cloudtop-app-deploy deploy tourist-app-preview ${VALID_STORE} --manifest-stdin`,
        allowed,
      ),
    ).toEqual({
      kind: "app-deploy",
      args: ["deploy", "tourist-app-preview", VALID_STORE, "--manifest-stdin"],
    });
    expect(() =>
      validateSshGateCommand(
        `cloudtop-app-deploy deploy tourist-app ${VALID_STORE} --manifest-stdin`,
        allowed,
      ),
    ).toThrow(/not authorized for app/);
    expect(() => validateSshGateCommand("cloudtop-app-deploy list", allowed)).toThrow(
      /cannot list all apps/,
    );

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "cloudtop-symlink-test-"));
    try {
      const storeDir = path.join(tmpBase, "closure");
      const webRoot = path.join(storeDir, "dist");
      const outsideFile = path.join(tmpBase, "secret.txt");
      fs.mkdirSync(webRoot, { recursive: true });
      fs.writeFileSync(path.join(webRoot, "index.html"), "<h1>ok</h1>");
      fs.writeFileSync(outsideFile, "TOP_SECRET");

      expect(() => assertNoEscapingSymlinks(storeDir, webRoot)).not.toThrow();

      const insideLink = path.join(webRoot, "alias.html");
      try {
        fs.symlinkSync(path.join(webRoot, "index.html"), insideLink);
      } catch {
        // Windows environments without Developer Mode may disallow symlink creation; skip symlink-creation sub-checks
        return;
      }
      expect(() => assertNoEscapingSymlinks(storeDir, webRoot)).not.toThrow();

      const escapeLink = path.join(webRoot, "leak.txt");
      fs.symlinkSync(outsideFile, escapeLink);
      expect(() => assertNoEscapingSymlinks(storeDir, webRoot)).toThrow(
        /resolves outside Nix store closure/,
      );
      fs.unlinkSync(escapeLink);

      const danglingLink = path.join(webRoot, "broken.txt");
      fs.symlinkSync(path.join(tmpBase, "does-not-exist"), danglingLink);
      expect(() => assertNoEscapingSymlinks(storeDir, webRoot)).toThrow(/Dangling or unreadable/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("resolves multi-environment preview/production manifests with isolated ports, secrets, and blocked paths", () => {
    const multiEnvRaw = {
      name: "tourist-app",
      type: "service",
      exec: "bin/tourist-app",
      port: 4100,
      domains: ["tourist.example.com"],
      healthcheckPath: "/en",
      vaultSecret: "app-tourist-app-env",
      setCfConnectingIp: true,
      blockExternalPaths: ["/__scheduled", "/cdn-cgi/handler/scheduled"],
      env: { NODE_ENV: "production", LOG_LEVEL: "info" },
      cron: [
        {
          name: "daily-jobs",
          onCalendar: "*-*-* 02:00:00 UTC",
          path: "/cdn-cgi/handler/scheduled?cron=0+2+*+*+*",
        },
      ],
      environments: {
        preview: {
          name: "tourist-app-preview",
          port: 4101,
          domains: ["preview.tourist.example.com"],
          vaultSecret: "app-tourist-app-preview-env",
          memoryMax: "768M",
          env: { LOG_LEVEL: "debug" },
          cron: [],
        },
        production: {
          name: "tourist-app",
          port: 4100,
          domains: ["tourist.example.com"],
          vaultSecret: "app-tourist-app-env",
          memoryMax: "1024M",
        },
      },
    };

    const preview = resolveAppManifestForEnvironment(multiEnvRaw, "preview");
    const prod = resolveAppManifestForEnvironment(multiEnvRaw, "production");
    if (preview.type !== "service" || prod.type !== "service") {
      throw new Error("expected service manifests");
    }

    expect(preview.name).toBe("tourist-app-preview");
    expect(preview.port).toBe(4101);
    expect(preview.domains).toEqual(["preview.tourist.example.com"]);
    expect(preview.vaultSecret).toBe("app-tourist-app-preview-env");
    expect(preview.env).toEqual({ NODE_ENV: "production", LOG_LEVEL: "debug" });
    expect(preview.cron).toEqual([]);
    expect(preview.blockExternalPaths).toEqual(["/__scheduled", "/cdn-cgi/handler/scheduled"]);

    expect(prod.name).toBe("tourist-app");
    expect(prod.port).toBe(4100);
    expect(prod.domains).toEqual(["tourist.example.com"]);
    expect(prod.vaultSecret).toBe("app-tourist-app-env");
    expect(prod.cron.length).toBe(1);

    // Preview and production can coexist on the same Cloudtop without port/domain collision
    expect(() => checkAppCollisions(preview, [prod])).not.toThrow();

    // Preview Ferron KDL still blocks /__scheduled and /cdn-cgi/handler/scheduled even with cron: []
    const previewKdl = renderFerronSiteKdl(preview, "/data/apps/tourist-app-preview/current");
    expect(previewKdl).toContain('status 404 regex="^/__scheduled([/?]|$)"');
    expect(previewKdl).toContain('status 404 regex="^/cdn-cgi/handler/scheduled([/?]|$)"');

    // Unknown environment fails loudly
    expect(() => resolveAppManifestForEnvironment(multiEnvRaw, "staging")).toThrow(
      /not defined in manifest "environments"/,
    );
  });

  test("supports IP+port HTTP apps (publicPort 80 or 8080-8099) with collision checks and Ferron :port KDL", () => {
    const preview = validateAppManifest({
      name: "tourist-app-preview",
      exec: "bin/tourist-app",
      port: 4101,
      publicPort: 8081,
      domains: [],
      tls: false,
      blockExternalPaths: ["/_internal"],
      vaultSecret: "app-tourist-app-preview-env",
    });
    const prod = validateAppManifest({
      name: "tourist-app",
      exec: "bin/tourist-app",
      port: 4100,
      publicPort: 8080,
      domains: [],
      tls: false,
      blockExternalPaths: ["/_internal"],
      vaultSecret: "app-tourist-app-env",
    });

    expect(() => checkAppCollisions(preview, [prod])).not.toThrow();

    const duplicatePublicPort = validateAppManifest({
      name: "other-app",
      exec: "bin/other",
      port: 4102,
      publicPort: 8081,
      domains: [],
      tls: false,
    });
    expect(() => checkAppCollisions(duplicatePublicPort, [preview])).toThrow(/Public port collision/);

    // Must specify either domains or publicPort, never neither or both, and never tls=true on publicPort
    expect(() =>
      validateAppManifest({ name: "empty", exec: "bin/a", port: 4103, domains: [] }),
    ).toThrow(/at least one public domain or a publicPort/);
    expect(() =>
      validateAppManifest({
        name: "both",
        exec: "bin/a",
        port: 4103,
        publicPort: 8082,
        domains: ["a.example.com"],
      }),
    ).toThrow(/not both/);
    expect(() =>
      validateAppManifest({
        name: "bad-tls",
        exec: "bin/a",
        port: 4103,
        publicPort: 8082,
        domains: [],
        tls: true,
      }),
    ).toThrow(/automatic TLS requires a public domain/);
    expect(() =>
      validateAppManifest({
        name: "out-of-range",
        exec: "bin/a",
        port: 4103,
        publicPort: 9999,
        domains: [],
        tls: false,
      }),
    ).toThrow(/8080-8099/);

    const kdl = renderFerronSiteKdl(preview, "/data/apps/tourist-app-preview/current");
    expect(kdl).toContain('":8081" {');
    expect(kdl).toContain("auto_tls #false");
    expect(kdl).not.toContain("auto_tls #true");
    expect(kdl).toContain('status 404 regex="^/_internal([/?]|$)"');
    expect(kdl).toContain('proxy "http://127.0.0.1:4101"');
  });
});
