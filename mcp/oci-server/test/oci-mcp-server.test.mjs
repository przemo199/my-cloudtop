import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, "..");
const SRC_DIR = path.join(PKG_ROOT, "src");
const DIST_INDEX = path.join(PKG_ROOT, "dist", "index.js");
const DIST_CLI = path.join(PKG_ROOT, "dist", "cli.js");

function findTscBin() {
  const candidates = [
    path.join(PKG_ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc"),
    path.resolve(PKG_ROOT, "..", "..", "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function ensureBuilt() {
  if (fs.existsSync(DIST_INDEX) && fs.existsSync(DIST_CLI)) return;
  const tscBin = findTscBin();
  assert.ok(tscBin, "tsc binary not found; run `npm run build` in mcp/oci-server first");
  const res = spawnSync(tscBin, ["-p", path.join(PKG_ROOT, "tsconfig.json")], {
    cwd: PKG_ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  assert.equal(res.status, 0, `tsc build failed:\n${res.stdout}\n${res.stderr}`);
}

function runStdioHandshake(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: PKG_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "runtime-agnostic-test", version: "1.0.0" },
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

    child.stdin.write(`${initReq}\n${initializedNotif}\n${listToolsReq}\n`);
    child.stdin.end();
  });
}

describe("oci-mcp-server (runtime-agnostic)", () => {
  let mod;

  before(async () => {
    ensureBuilt();
    mod = await import(new URL("../dist/index.js", import.meta.url).href);
  });

  test("source has zero Bun/Deno runtime globals and zero parent-repo imports", () => {
    const srcFiles = fs
      .readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => ({ name: f, content: fs.readFileSync(path.join(SRC_DIR, f), "utf8") }));

    assert.ok(srcFiles.length >= 4, "expected auth.ts, tools.ts, index.ts, cli.ts");

    for (const file of srcFiles) {
      assert.doesNotMatch(file.content, /\bBun\.[A-Za-z_]/, `${file.name} must not call Bun.* globals`);
      assert.doesNotMatch(file.content, /\bDeno\.[A-Za-z_]/, `${file.name} must not call Deno.* globals`);
      assert.doesNotMatch(file.content, /import\.meta\.dir\b/, `${file.name} must not use Bun-only import.meta.dir`);
      assert.doesNotMatch(file.content, /from\s+["']\.\.\/\.\./, `${file.name} must not import outside package root`);
      assert.doesNotMatch(file.content, /^#!\/usr\/bin\/env bun/m, `${file.name} must not use a Bun-only shebang`);
    }

    const cliContent = fs.readFileSync(path.join(SRC_DIR, "cli.ts"), "utf8");
    assert.ok(cliContent.startsWith("#!/usr/bin/env node\n"), "cli.ts must start with #!/usr/bin/env node");
  });

  test("package.json omits oci-secrets and declares NodeNext dist entrypoints", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.dependencies["oci-secrets"], undefined, "oci-secrets must never be a dependency");
    assert.equal(pkg.main, "./dist/index.js");
    assert.equal(pkg.types, "./dist/index.d.ts");
    assert.equal(pkg.bin["oci-mcp-server"], "./dist/cli.js");
  });

  test("safety invariants: TERMINATE disallowed and mutations require opt-in + confirm", () => {
    assert.equal(mod.SAFE_INSTANCE_ACTIONS.includes("TERMINATE"), false);
    assert.throws(() => mod.assertMutationAllowed(false, true, "SOFTRESET"), /read-only mode/);
    assert.throws(() => mod.assertMutationAllowed(true, false, "SOFTRESET"), /confirm=true/);
    assert.doesNotThrow(() => mod.assertMutationAllowed(true, true, "SOFTRESET"));
  });

  test("parseDotEnv parses values and strips comments and SOPS metadata keys", () => {
    const parsed = mod.parseDotEnv(`
      # comment
      OCI_REGION="eu-frankfurt-1"
      OCI_NAMESPACE='ns123'
      sops_version=3.13.3
      sops_mac=ENC[AES256_GCM,data:abc]
    `);
    assert.deepEqual(parsed, {
      OCI_REGION: "eu-frankfurt-1",
      OCI_NAMESPACE: "ns123",
    });
  });

  test("createOciMcpServer creates a server programmatically without side effects", () => {
    const server = mod.createOciMcpServer({ name: "custom-oci-mcp", version: "9.9.9" });
    assert.ok(server);
  });

  test("CLI supports --version and --help flags", () => {
    const ver = spawnSync(process.execPath, [DIST_CLI, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), mod.readPackageVersion());

    const help = spawnSync(process.execPath, [DIST_CLI, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /oci-mcp-server/);
    assert.match(help.stdout, /OCI_MCP_ALLOW_MUTATIONS/);
  });

  test("compiled dist/cli.js completes MCP stdio initialize + tools/list under current runtime", async () => {
    const { code, stdout, stderr } = await runStdioHandshake(process.execPath, [DIST_CLI]);
    assert.equal(code, 0, `unexpected exit ${code}; stderr: ${stderr}`);
    assert.equal(stderr.trim(), "", `expected clean stderr, got: ${stderr}`);

    const messages = stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line));

    const initResp = messages.find((m) => m.id === 1);
    assert.equal(initResp?.result?.serverInfo?.name, "oci-mcp-server");

    const listResp = messages.find((m) => m.id === 2);
    const toolNames = (listResp?.result?.tools ?? []).map((t) => t.name);
    assert.equal(toolNames.length, 10);
    assert.ok(toolNames.includes("oci_whoami"));
    assert.ok(toolNames.includes("oci_list_instances"));
    assert.ok(toolNames.includes("oci_check_a1_capacity"));
    assert.ok(toolNames.includes("oci_list_volumes"));
    assert.ok(toolNames.includes("oci_list_vault_secrets"));
    assert.ok(toolNames.includes("oci_instance_action"));
  });
});
