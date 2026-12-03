#!/usr/bin/env node
// A stand-in for `claude -p --output-format stream-json`: prints the events a real session prints.
// FAKE_CLAUDE_MODE: finish (default) | auth | extra-server | text-only
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? 'finish';
const prompt = readFileSync(0, 'utf8');
const mcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
const tools = args[args.indexOf('--allowedTools') + 1].split(',');
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

if (mode === 'auth') {
  out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: 'Failed to authenticate. API Error: 401' });
  process.exit(1);
}
const servers = Object.keys(mcp.mcpServers).map((name) => ({ name, status: 'connected' }));
if (mode === 'extra-server') servers.push({ name: 'other', status: 'connected' });
out({ type: 'system', subtype: 'init', tools, mcp_servers: servers, permissionMode: args[args.indexOf('--permission-mode') + 1], apiKeySource: 'none', env_seen: { secret: process.env.SOME_SECRET ?? null, md: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, alwaysLoad: mcp.mcpServers["diemon-toolkit"].alwaysLoad, promptBytes: prompt.length } });
if (mode === 'text-only') {
  out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'I cannot.' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'I cannot.' });
  process.exit(0);
}
out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'mcp__diemon-toolkit__finish', input: { summary: 'all done' } }] } });
out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Journey finished.' }] }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
