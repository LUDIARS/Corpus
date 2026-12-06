import { contract } from '#augur-contract-runtime'; /* augur-inject:import:9ecb83c0 */
import augurContract_5ee5cb9a from '../contracts/mcp-path.contract.ts'; /* augur-inject:contract-predicate:5f96bec5 */
import augurContract_f569200d from '../contracts/mcp-introspection.contract.ts'; /* augur-inject:contract-predicate:ade4c5da */
/** Live Cernere authorization for the Corpus MCP resource. @implements SPEC-MCP-OAUTH */
interface McpOAuthConfig {
  baseUrl: string;
  resource: string;
  projectKey: string;
  clientId: string;
  clientSecret: string;
}

interface McpOAuthClaims {
  userId: string;
  projectKey: string;
  role: string;
  displayName: string | null;
  scopes: string[];
  permissions: string[];
  clientId: string;
  connectorId: string | null;
  deviceId: string | null;
}

export type McpIntrospectionResult =
  | { status: 'ok'; claims: McpOAuthClaims }
  | { status: 'invalid' }
  | { status: 'unavailable' };

export type McpTokenIntrospector = (token: string, signal: AbortSignal) => Promise<McpIntrospectionResult>;
const INTROSPECTION_TIMEOUT_MS = 5_000;

export function isMcpRequestPath(path: string): boolean {
  return path === '/mcp' || path.startsWith('/mcp/');
}
// @ts-expect-error augur-inject
isMcpRequestPath = contract(isMcpRequestPath, { ...augurContract_5ee5cb9a, contractId: 'C-5', mode: 'observe', sample: 1, where: 'server/mcp-oauth.ts:30', rule: 'contract-wrap', id: '5ee5cb9a' }); /* augur-inject:contract-wrap:5ee5cb9a */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || isNonEmptyString(value);
}

export function readMcpIntrospection(payload: unknown, projectKey: string): McpIntrospectionResult {
  if (!isRecord(payload) || typeof payload.active !== 'boolean') return { status: 'unavailable' };
  if (!payload.active) return { status: 'invalid' };
  if (!isNonEmptyString(payload.project_key)) return { status: 'unavailable' };
  if (payload.project_key !== projectKey) return { status: 'invalid' };

  const { sub, client_id, scope, permissions, connector_id, device_id, role, display_name } = payload;
  if (!isNonEmptyString(sub) || !isNonEmptyString(client_id) ||
      (scope !== undefined && typeof scope !== 'string') ||
      (permissions !== undefined && !isStringList(permissions)) ||
      !isOptionalString(connector_id) || !isOptionalString(device_id) ||
      !isOptionalString(role) || !isOptionalString(display_name)) {
    return { status: 'unavailable' };
  }
  return {
    status: 'ok',
    claims: {
      userId: sub,
      projectKey,
      role: role ?? 'mcp',
      displayName: display_name ?? null,
      scopes: scope?.split(' ').filter(Boolean) ?? [],
      permissions: permissions ?? [],
      clientId: client_id,
      connectorId: connector_id ?? null,
      deviceId: device_id ?? null,
    },
  };
}
// @ts-expect-error augur-inject
readMcpIntrospection = contract(readMcpIntrospection, { ...augurContract_f569200d, contractId: 'C-6', mode: 'observe', sample: 1, where: 'server/mcp-oauth.ts:50', rule: 'contract-wrap', id: 'f569200d' }); /* augur-inject:contract-wrap:f569200d */

export function makeMcpTokenIntrospector(config: McpOAuthConfig, request: typeof fetch = fetch): McpTokenIntrospector {
  const endpoint = new URL('/oidc/introspect', config.baseUrl);
  return async (token, signal) => {
    try {
      const response = await request(endpoint, {
        method: 'POST',
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          token,
          resource: config.resource,
        }),
        redirect: 'error',
        headers: { 'Cache-Control': 'no-store' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS)]),
      });
      if (!response.ok) return { status: 'unavailable' };
      return readMcpIntrospection(await response.json(), config.projectKey);
    } catch {
      // Transport failures and malformed responses carry no authorization evidence.
      return { status: 'unavailable' };
    }
  };
}
