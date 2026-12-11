#!/usr/bin/env node
import process from "node:process";
import { readPackageVersion, startStdioServer } from "./index.js";

const HELP_TEXT = `oci-mcp-server v${readPackageVersion()}

Runtime-agnostic Model Context Protocol (MCP) server for Oracle Cloud Infrastructure (OCI).
Runs over stdio for MCP clients (Claude Desktop, Cursor, VS Code, T3 Code, etc.).

Usage:
  oci-mcp-server [options]

Options:
  -h, --help      Show this help message and exit
  -v, --version   Show version and exit

Authentication (auto-detected in order):
  1. Explicit Instance Principal: OCI_AUTH_MODE=InstancePrincipal
  2. Environment API Key: OCI_TENANCY_OCID, OCI_USER_OCID, OCI_FINGERPRINT,
     OCI_REGION, and OCI_PRIVATE_KEY_PATH (or OCI_PRIVATE_KEY)
     (optional in-memory SOPS dotenv via OCI_SOPS_ENV_FILE)
  3. OCI config file: ~/.oci/config (or OCI_CONFIG_FILE / OCI_CONFIG_PROFILE)
  4. Auto-detected OCI Instance Principal (when running on an OCI instance)

Safety:
  Read-only by default. Set OCI_MCP_ALLOW_MUTATIONS=true to allow guarded
  non-destructive instance power actions (START, SOFTSTOP, SOFTRESET, RESET).
  Instance termination and plaintext Vault secret retrieval are always disabled.
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (args.includes("-v") || args.includes("--version")) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }

  await startStdioServer();
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`oci-mcp-server fatal error: ${message}\n`);
  process.exit(1);
});
