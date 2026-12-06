import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { getIdentity, getUserSession, requireAuth, startAuth } from '../auth.ts';
import { openDb } from '../db.ts';
import { makeEdgeHeaderGuard } from '../edge-guard.ts';
import type { HubRegistry } from '../hub/registry.ts';
import type { McpAccessPolicy, McpToolAuthorizationResult } from '../mcp-access-policy.ts';
import { makeMcpTokenIntrospector } from '../mcp-oauth.ts';
import type { ServiceOperationPolicy } from '../service-operation-gate.ts';
import { installMcpMetadata } from './mcp-metadata.ts';
import { makeMcpRouter } from './mcp.ts';

const publicOrigin = 'https://hub.example';
const issuer = 'https://accounts.example';
const baseUrl = 'https://cernere.internal.example';
const token = 'crma_' + 'm'.repeat(38);
const sessionToken = 's'.repeat(43);
const toolName = 'announcements__list';
const challenge = `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource"`;
const active = {
  active: true, project_key: 'hub', sub: 'user-1', client_id: 'mcp-client', connector_id: 'connector-1',
  device_id: 'device-1', scope: 'tools:list announcements:read', permissions: ['announcements:view'],
};
const callParams = { name: toolName, arguments: { limit: 2 } };

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllEnvs();
});

function fixture(policy?: McpAccessPolicy, edge = false) {
  vi.stubEnv('CORPUS_NO_AUTH', '');
  const db = openDb(':memory:');
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(active));
  const resolve = vi.fn(async () => ({
    projectKey: 'hub', projectToken: 'fixture', sessionBinding: 'b'.repeat(43), expiresAt: '2099-01-01T00:00:00.000Z',
    user: { id: 'user-1', role: 'member', displayName: 'User', email: null },
  }));
  const operationPolicy = vi.fn<ServiceOperationPolicy>(context => context.req.path === '/api/me' ? {
    action: 'profile.read', risk: 'read', maximumBodyBytes: 0, authorizeResource: () => true,
  } : null);
  const stopAuth = startAuth({
    db, issuer, publicOrigin, operationPolicy, adminIds: new Set(['user-1']),
    sessions: {
      resolve,
      run: async (_token, _operation, resource) => {
        if (!await resource.authorizeResource({ risk: resource.risk, requestId: 'fixture' })) throw new Error('denied');
        return resource.execute();
      },
    },
    delegations: { run: async () => { throw new Error('Delegation should not run in this fixture'); } },
    introspectMcpToken: makeMcpTokenIntrospector({
      baseUrl, resource: publicOrigin + '/mcp', projectKey: 'hub', clientId: 'hub-project', clientSecret: 'test-secret',
    }, fetch),
  });
  dispose = () => { stopAuth(); db.close(); };

  const capability = {
    moduleId: 'announcements', capabilityId: 'list', title: 'List announcements', description: 'Read announcements',
    inputSchema: { type: 'object' as const, additionalProperties: false }, readOnly: true,
  };
  const invokeCapability = vi.fn().mockResolvedValue({ items: [{ id: 1 }] });
  const registry = {
    listCapabilities: () => [capability, { ...capability, capabilityId: 'edit', readOnly: false }],
    invokeCapability,
  } as unknown as HubRegistry;
  const app = new Hono();
  installMcpMetadata(app, publicOrigin, issuer, policy);
  if (edge) app.use('*', makeEdgeHeaderGuard({ devBypass: false }));
  app.use('/api/*', requireAuth);
  app.use('/mcp/*', requireAuth);
  app.route('/mcp', makeMcpRouter(registry, policy));
  app.get('/mcp/probe', context => context.json({ auth: context.get('mcpAuth'), session: getUserSession(context) }));
  app.get('/api/me', context => context.json(getIdentity(context)));
  return { app, fetch, resolve, operationPolicy, invokeCapability };
}

function rpc(app: Hono, method: string, bearer?: string, params?: object): Promise<Response> {
  return Promise.resolve(app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer && { authorization: 'Bearer ' + bearer }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
}

it('publishes both metadata documents without auth and challenges a 401 from the edge guard', async () => {
  const { app, fetch } = fixture({
    scopesSupported: () => ['announcements:read'],
    authorizeToolCall: async () => ({ allowed: false, error: 'denied' }),
  }, true);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const response = await app.request(path, { headers: { host: 'untrusted.example' } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: publicOrigin + '/mcp', authorization_servers: [issuer],
      bearer_methods_supported: ['header'], scopes_supported: ['announcements:read'],
    });
  }
  const response = await rpc(app, 'tools/list');
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(challenge);
  expect(fetch).not.toHaveBeenCalled();
});

it('introspects on each MCP request and preserves the API and Composite session boundaries', async () => {
  const { app, fetch, resolve, operationPolicy } = fixture();
  const response = await app.request('/mcp/probe', { headers: { authorization: 'Bearer ' + token } });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    auth: {
      identity: { userId: 'user-1', projectKey: 'hub', isAdmin: false, externalId: expect.any(String) },
      authMethod: 'mcp_oauth', clientId: 'mcp-client', connectorId: 'connector-1', deviceId: 'device-1',
      scopes: ['tools:list', 'announcements:read'], permissions: ['announcements:view'],
    },
    session: null,
  });
  expect(await rpc(app, 'ping', token)).toHaveProperty('status', 200);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(new URL('/oidc/introspect', baseUrl), expect.objectContaining({
    method: 'POST', redirect: 'error',
    body: new URLSearchParams({ client_id: 'hub-project', client_secret: 'test-secret', token, resource: publicOrigin + '/mcp' }),
  }));
  expect(operationPolicy).not.toHaveBeenCalled();
  const api = await app.request('/api/me', { headers: { authorization: 'Bearer ' + token } });
  expect(api.status).toBe(401);
  expect(api.headers.has('www-authenticate')).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(resolve).not.toHaveBeenCalled();

  const browser = await app.request('/api/me', { headers: { authorization: 'Bearer ' + sessionToken } });
  expect(browser.status).toBe(200);
  await expect(browser.json()).resolves.toMatchObject({ userId: 'user-1', isAdmin: true });
  expect(await rpc(app, 'ping', sessionToken)).toHaveProperty('status', 403);
  expect(operationPolicy).toHaveBeenCalledTimes(2);
});

it.each([undefined, 'v4.public.fixture', 'crma_'])('challenges unavailable credentials (%s)', async bearer => {
  const { app, fetch, resolve } = fixture();
  const response = await rpc(app, 'tools/list', bearer);
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(challenge);
  expect(fetch).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it.each([
  { payload: { active: false }, status: 401 },
  { payload: { ...active, project_key: 'another-project' }, status: 401 },
  { payload: { ...active, active: 'true' }, status: 503 },
  { payload: { ...active, sub: null }, status: 503 },
  { payload: { ...active, permissions: ['read', 1] }, status: 503 },
])('fails closed with $status on rejected introspection', async ({ payload, status }) => {
  const { app, fetch, invokeCapability } = fixture();
  fetch.mockResolvedValueOnce(Response.json(payload));
  const response = await rpc(app, 'tools/call', token, callParams);
  expect(response.status).toBe(status);
  expect(response.headers.get('www-authenticate')).toBe(status === 401 ? challenge : null);
  if (status === 503) await expect(response.json()).resolves.toEqual({ error: 'authority_unavailable' });
  expect(invokeCapability).not.toHaveBeenCalled();
});

it('returns authority_unavailable for HTTP errors, invalid JSON and timeout rejection', async () => {
  const { app, fetch } = fixture();
  fetch.mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response('invalid JSON'))
    .mockRejectedValueOnce(new DOMException('Fixture timeout', 'TimeoutError'));
  for (let i = 0; i < 3; i++) {
    const response = await rpc(app, 'tools/call', token, callParams);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'authority_unavailable' });
  }
});

it('gives the host verified claims and executes only on explicit tool authorization', async () => {
  const authorizeToolCall = vi.fn<McpAccessPolicy['authorizeToolCall']>().mockResolvedValue({ allowed: true });
  const filterTools = vi.fn<NonNullable<McpAccessPolicy['filterTools']>>(async (tools, auth) =>
    auth.scopes.includes('announcements:read') && auth.connectorId === 'connector-1'
      ? tools.filter(tool => tool.name === toolName) : []);
  const { app, invokeCapability } = fixture({ filterTools, authorizeToolCall });
  const list = await rpc(app, 'tools/list', token);
  await expect(list.json()).resolves.toMatchObject({ result: { tools: [{ name: toolName }] } });
  expect(filterTools).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ clientId: 'mcp-client' }));

  const denied: McpToolAuthorizationResult = { allowed: false, status: 401, error: 'connector_denied' };
  authorizeToolCall.mockResolvedValueOnce(denied).mockRejectedValueOnce(new Error('policy backend'));
  const rejected = await rpc(app, 'tools/call', token, callParams);
  expect(rejected.status).toBe(401);
  expect(rejected.headers.get('www-authenticate')).toBe(challenge);
  await expect(rejected.json()).resolves.toEqual({ error: 'connector_denied' });
  expect(await rpc(app, 'tools/call', token, callParams)).toHaveProperty('status', 503);
  expect(invokeCapability).not.toHaveBeenCalled();
  const accepted = await rpc(app, 'tools/call', token, callParams);
  await expect(accepted.json()).resolves.toMatchObject({ result: { structuredContent: { items: [{ id: 1 }] } } });
  expect(invokeCapability).toHaveBeenCalledTimes(1);
  expect(invokeCapability).toHaveBeenCalledWith('announcements', 'list', { limit: 2 }, expect.objectContaining({ userId: 'user-1' }));
  expect(authorizeToolCall).toHaveBeenLastCalledWith(toolName, { limit: 2 },
    expect.objectContaining({ authMethod: 'mcp_oauth', permissions: ['announcements:view'] }), expect.any(Object));
});

it('fails closed without a host policy and retains explicitly configured dev behavior', async () => {
  const { app, invokeCapability } = fixture();
  const list = await rpc(app, 'tools/list', token);
  await expect(list.json()).resolves.toMatchObject({ result: { tools: [] } });
  const denied = await rpc(app, 'tools/call', token, callParams);
  expect(denied.status).toBe(403);
  await expect(denied.json()).resolves.toEqual({ error: 'mcp_policy_required' });
  expect(invokeCapability).not.toHaveBeenCalled();

  vi.stubEnv('CORPUS_NO_AUTH', '1');
  expect(await rpc(app, 'tools/call', undefined, callParams)).toHaveProperty('status', 200);
  expect(invokeCapability).toHaveBeenCalledTimes(1);
});

it('keeps the Composite operation gate before the MCP policy for service sessions', async () => {
  const authorizeToolCall = vi.fn<McpAccessPolicy['authorizeToolCall']>().mockResolvedValue({ allowed: true });
  const { app, fetch, operationPolicy, invokeCapability } = fixture({ authorizeToolCall });
  operationPolicy.mockReturnValueOnce({
    action: 'mcp.tools.call', risk: 'read', maximumBodyBytes: 4096, authorizeResource: () => true,
  });
  const response = await rpc(app, 'tools/call', sessionToken, callParams);
  expect(response.status).toBe(200);
  expect(authorizeToolCall).toHaveBeenCalledWith(toolName, { limit: 2 },
    expect.objectContaining({ authMethod: 'service_session', scopes: [], permissions: [], clientId: '', connectorId: null }), expect.any(Object));
  expect(invokeCapability).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});
