#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerOciTools } from "./tools.ts";

const server = new McpServer({
  name: "my-cloudtop-oci",
  version: "0.1.0",
});

registerOciTools(server);

const transport = new StdioServerTransport();
await server.connect(transport);
