// Resolve the pinned SDK beside the trusted bridge, including when the fixture runs on stdin in Docker.
// `toolArguments` (the step's fixture.toolArguments) gives each tool its arguments by name; a tool not listed gets {}.
export async function callStudioTools(config, toolArguments = {}) {
  const { createRequire } = await import("node:module");
  const require = createRequire(config.args[0]);
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "devstudio-fixture", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({ ...config, stderr: "ignore" }));
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const args = Object.hasOwn(toolArguments, tool.name) ? toolArguments[tool.name] : {};
      const result = await client.callTool({ name: tool.name, arguments: args });
      if (result.isError) throw new Error("Studio tool call refused");
    }
    return tools.map(t => t.name);
  } finally {
    await client.close();
  }
}
