import fs from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerOciTools, type RegisterOciToolsOptions } from "./tools.js";

export {
  configureClientRegion,
  createOciRuntimeContext,
  parseDotEnv,
  resolveCompartmentId,
  type OciAuthMode,
  type OciAuthOptions,
  type OciRuntimeContext,
} from "./auth.js";
export {
  assertMutationAllowed,
  registerOciTools,
  SAFE_INSTANCE_ACTIONS,
  type RegisterOciToolsOptions,
  type SafeInstanceAction,
} from "./tools.js";

export interface CreateOciMcpServerOptions extends RegisterOciToolsOptions {
  /** Override the MCP server name advertised during initialize (defaults to "oci-mcp-server"). */
  name?: string;
  /** Override the MCP server version advertised during initialize (defaults to package.json version). */
  version?: string;
}

export function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback when bundled without an adjacent package.json
  }
  return "0.1.0";
}

export function createOciMcpServer(options: CreateOciMcpServerOptions = {}): McpServer {
  const server = new McpServer({
    name: options.name ?? "oci-mcp-server",
    version: options.version ?? readPackageVersion(),
  });

  registerOciTools(server, options);
  return server;
}

export async function startStdioServer(
  options: CreateOciMcpServerOptions = {},
): Promise<McpServer> {
  const server = createOciMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    void server.close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return server;
}
