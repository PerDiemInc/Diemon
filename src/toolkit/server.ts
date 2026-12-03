import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { packageVersion } from '../paths.js';
import type { Toolkit, ToolResult } from './tools.js';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

function toCallToolResult(result: ToolResult): { content: Content[]; isError?: true } {
  const content: Content[] = [{ type: 'text', text: result.text }];
  if (result.image !== undefined) content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType });
  return { content, ...(result.isError === true ? { isError: true as const } : {}) };
}

/**
 * An MCP server over the toolkit. The low-level `Server` is used so that every call, including one
 * whose input does not validate, goes through `toolkit.call` and is audited and counted.
 */
export function createToolkitServer(toolkit: Toolkit): Server {
  const server = new Server({ name: 'diemon-toolkit', version: packageVersion() }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolkit.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.jsonSchema as { type: 'object'; properties?: Record<string, object>; required?: string[] },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => toCallToolResult(await toolkit.call(request.params.name, request.params.arguments)));
  return server;
}

/** Serves the toolkit on stdio until the client goes away. NOTHING else may write to stdout in this process. */
export async function serveStdio(toolkit: Toolkit): Promise<void> {
  const server = createToolkitServer(toolkit);
  const closed = new Promise<void>((resolve) => {
    server.onclose = resolve;
  });
  const onEnd = (): void => void server.close().catch(() => undefined);
  process.stdin.once('end', onEnd);
  process.stdin.once('close', onEnd);
  await server.connect(new StdioServerTransport());
  await closed;
}
