import type { Context } from 'hono';
import type { AuthIdentity } from './auth.ts';
import type { McpTool } from './hub/mcp-adapter.ts';
import { contract } from '#augur-contract-runtime'; /* augur-inject:import:7e48da19 */
import augurContract_02d060a8 from '../contracts/mcp-tool-list.contract.ts'; /* augur-inject:contract-predicate:ddf9991c */
import augurContract_564aa669 from '../contracts/mcp-tool-call.contract.ts'; /* augur-inject:contract-predicate:76d5af76 */

export interface McpAuthContext {
  identity: AuthIdentity;
  scopes: string[];
  permissions: string[];
  clientId: string;
  connectorId: string | null;
  deviceId: string | null;
  authMethod: 'mcp_oauth' | 'service_session';
}

export type McpToolAuthorizationResult =
  | { allowed: true }
  | { allowed: false; status?: 401 | 403 | 503; error: string };

export interface McpAccessPolicy {
  scopesSupported?(): string[];
  filterTools?(tools: McpTool[], auth: McpAuthContext): Promise<McpTool[]> | McpTool[];
  authorizeToolCall(name: string, args: Record<string, unknown>, auth: McpAuthContext, context: Context):
    Promise<McpToolAuthorizationResult>;
}

export async function filterMcpTools(tools: McpTool[], auth: McpAuthContext | null, policy: McpAccessPolicy | undefined,
  noAuth: boolean): Promise<McpTool[]> {
  if (noAuth && !policy) return tools;
  if (!auth || !policy?.filterTools) return [];
  const allowed = new Set((await policy.filterTools([...tools], auth)).map(tool => tool.name));
  return tools.filter(tool => allowed.has(tool.name));
}
// @ts-expect-error augur-inject
filterMcpTools = contract(filterMcpTools, { ...augurContract_02d060a8, contractId: 'C-7', mode: 'observe', sample: 1, where: 'server/mcp-access-policy.ts:26', rule: 'contract-wrap', id: '02d060a8' }); /* augur-inject:contract-wrap:02d060a8 */

export async function authorizeMcpTool(name: string, args: Record<string, unknown>, auth: McpAuthContext | null,
  context: Context, policy: McpAccessPolicy | undefined, noAuth: boolean): Promise<McpToolAuthorizationResult> {
  if (!policy) return noAuth ? { allowed: true } : { allowed: false, status: 403, error: 'mcp_policy_required' };
  if (!auth) return { allowed: false, status: 401, error: 'mcp_auth_required' };
  try {
    const decision = await policy.authorizeToolCall(name, args, auth, context);
    if (decision.allowed === true) return { allowed: true };
    if (decision.allowed === false && typeof decision.error === 'string' &&
        (decision.status === undefined || [401, 403, 503].includes(decision.status))) {
      return decision;
    }
  } catch {
    // A failed policy lookup can never authorize a tool call.
  }
  return { allowed: false, status: 503, error: 'mcp_policy_unavailable' };
}
// @ts-expect-error augur-inject
authorizeMcpTool = contract(authorizeMcpTool, { ...augurContract_564aa669, contractId: 'C-8', mode: 'observe', sample: 1, where: 'server/mcp-access-policy.ts:34', rule: 'contract-wrap', id: '564aa669' }); /* augur-inject:contract-wrap:564aa669 */
