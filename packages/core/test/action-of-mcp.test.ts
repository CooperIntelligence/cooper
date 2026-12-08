import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";
import type { McpResourceProvider } from "../src/mcp/resources.js";
import { createMcpResourceTools } from "../src/mcp/resources.js";
import { createMcpTool } from "../src/mcp/tool.js";

const client = {} as Client;

describe("MCP tool actionOf", () => {
  it("maps a server tool call to its server and tool name", () => {
    const tool = createMcpTool({
      serverName: "github",
      definition: { name: "create_issue", inputSchema: { type: "object" } },
      client,
    });
    expect(tool.actionOf?.({ title: "bug" })).toEqual({
      kind: "mcp",
      server: "github",
      tool: "create_issue",
    });
  });
});

const provider: McpResourceProvider = {
  serverName: "docs",
  supportsResources: true,
  list: async () => ({ resources: [] }),
  listTemplates: async () => ({ resourceTemplates: [] }),
  read: async () => ({ contents: [] }),
};

const tools = new Map(
  createMcpResourceTools({ servers: new Map([["docs", provider]]) })
    .map((tool) => [tool.name, tool]),
);

describe("MCP resource tool actionOf", () => {
  it("maps a resource listing to a server read", () => {
    expect(tools.get("mcp_list_resources")?.actionOf?.({ server: "docs" })).toEqual({
      kind: "mcp.read",
      server: "docs",
    });
  });

  it("maps a template listing to a server read and ignores the cursor", () => {
    expect(tools.get("mcp_list_resource_templates")?.actionOf?.({ server: "docs", cursor: "next" }))
      .toEqual({ kind: "mcp.read", server: "docs" });
  });

  it("maps a resource read to a server read with the uri", () => {
    expect(tools.get("mcp_read_resource")?.actionOf?.({ server: "docs", uri: "file:///guide.md" }))
      .toEqual({ kind: "mcp.read", server: "docs", uri: "file:///guide.md" });
  });
});
