/**
 * P2-08 — MCP /mcp with API tokens.
 *
 * - a read_only Bearer gets a tools/list without mutating tools (and without
 *   exec_command), but list_backups / validate_backup / by-id probes stay
 * - tools/call of list_backups works; tools/call of a mutating tool is refused
 * - a normal token sees the mutating tools; remote_exec adds exec_command
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mcpRequest,
  mintApiToken,
  uniqueSuffix,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

type ToolListResult = {
  result?: { tools?: Array<{ name: string }> };
  error?: { code: number; message: string };
};

type ToolCallResult = {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  error?: { code: number; message: string };
};

let lb: LbClient;
let suffix: string;
let readOnlyToken: MintedToken;
let plainToken: MintedToken;
let remoteToken: MintedToken;
const createdTokenIds: string[] = [];

async function toolsList(token: string): Promise<Array<{ name: string }>> {
  const response = await mcpRequest<ToolListResult>(lb.baseUrl, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  expect(response.status).toBe(200);
  expect(response.json?.error).toBeUndefined();
  return response.json?.result?.tools ?? [];
}

function toolNames(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  readOnlyToken = await mintApiToken(lb, {
    name: `mcp-readonly-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
  plainToken = await mintApiToken(lb, {
    name: `mcp-plain-${suffix}`,
    permissions: [],
    currentPassword: LB_PASSWORD,
  });
  remoteToken = await mintApiToken(lb, {
    name: `mcp-remote-${suffix}`,
    permissions: ['remote_exec'],
    currentPassword: LB_PASSWORD,
  });
  createdTokenIds.push(readOnlyToken.id, plainToken.id, remoteToken.id);
}, 120_000);

afterAll(async () => {
  for (const id of createdTokenIds) {
    await lb.del(`/api/api-tokens/${id}`, { allowError: true });
  }
});

describe('74 MCP', () => {
  test('read_only tools/list omits mutating and exec tools', async () => {
    const names = toolNames(await toolsList(readOnlyToken.token));
    expect(names).toContain('list_backups');
    expect(names).toContain('get_backup');
    expect(names).toContain('list_history');
    expect(names).toContain('get_dashboard');
    expect(names).toContain('get_status');
    expect(names).toContain('validate_backup');
    expect(names).toContain('test_server');
    expect(names).toContain('list_git_repos');
    expect(names).toContain('list_ssh_keys');
    expect(names).toContain('get_backup_schema');

    for (const mutating of [
      // Takes caller-supplied hosts, so it was always refused for read_only.
      'test_database',
      'delete_ssh_key',
      'create_s3_profile',
      'create_backup',
      'update_backup',
      'delete_backup',
      'run_backup',
      'toggle_backup',
      'restore_history',
      'create_server',
      'update_server',
      'delete_server',
      'exec_command',
    ]) {
      expect(names, `read_only tools/list must omit ${mutating}`).not.toContain(mutating);
    }
  });

  test('normal token sees mutating tools but not exec_command', async () => {
    const names = toolNames(await toolsList(plainToken.token));
    expect(names).toContain('list_backups');
    expect(names).toContain('create_backup');
    expect(names).toContain('update_backup');
    expect(names).toContain('delete_backup');
    expect(names).toContain('run_backup');
    expect(names).toContain('restore_history');
    expect(names).toContain('create_server');
    expect(names).not.toContain('exec_command');
  });

  test('remote_exec token sees exec_command', async () => {
    const names = toolNames(await toolsList(remoteToken.token));
    expect(names).toContain('exec_command');
  });

  test('update_backup only changes the fields it is given', async () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcpRequest<ToolCallResult>(lb.baseUrl, plainToken.token, {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const text = response.json?.result?.content?.[0]?.text ?? '';
      expect(response.json?.result?.isError, text).toBeFalsy();
      return JSON.parse(text);
    };
    const { created } = await call('create_backup', {
      config: {
        name: `mcp-merge-${suffix}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: `/backups/mcp-merge-src-${suffix}`,
        destinationKind: 'local',
        destinationPath: `/backups/mcp-merge-dst-${suffix}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableVersioning: true,
        versionsToKeep: 9,
      },
    });
    try {
      const { updated } = await call('update_backup', {
        id: created.id,
        config: { name: `mcp-merged-${suffix}` },
      });
      expect(updated.name).toBe(`mcp-merged-${suffix}`);
      expect(updated.enabled).toBe(false);
      expect(updated.enableVersioning).toBe(true);
      expect(updated.versionsToKeep).toBe(9);
      expect(updated.schedule).toBe('0 3 * * *');
    } finally {
      await call('delete_backup', { id: created.id, confirm: true });
    }
  });

  test('openapi.json needs credentials and is readable by read_only', async () => {
    const url = `${lb.baseUrl}/api/openapi.json`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${readOnlyToken.token}` },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).paths['/api/backups/{id}'].put).toBeDefined();
  });

  test('read_only tools/call list_backups works', async () => {
    const response = await mcpRequest<ToolCallResult>(lb.baseUrl, readOnlyToken.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_backups', arguments: {} },
    });
    expect(response.status).toBe(200);
    expect(response.json?.error).toBeUndefined();
    expect(response.json?.result?.isError).toBeFalsy();
    const content = response.json?.result?.content ?? [];
    expect(content.length).toBeGreaterThan(0);
    const text = content[0]?.text ?? '[]';
    expect(Array.isArray(JSON.parse(text))).toBe(true);
  });

  test('read_only tools/call create_backup is refused', async () => {
    const response = await mcpRequest<ToolCallResult>(lb.baseUrl, readOnlyToken.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'create_backup',
        arguments: {
          config: {
            name: `mcp-should-not-exist-${suffix}`,
            sourceKind: 'local',
            destinationKind: 'local',
            sourceType: 'path',
            sourcePath: `/data/mcp-denied-${suffix}`,
            destinationPath: `/backups/mcp-denied-${suffix}`,
            schedule: '0 3 * * *',
          },
        },
      },
    });
    expect(response.status).toBe(200);
    const denied =
      Boolean(response.json?.error) || response.json?.result?.isError === true;
    expect(denied, `expected an MCP error, got ${response.raw.slice(0, 600)}`).toBe(true);
  });
});
