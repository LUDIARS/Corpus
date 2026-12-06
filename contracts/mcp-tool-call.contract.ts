import type { Context } from 'hono';
import type { McpAccessPolicy, McpAuthContext, McpToolAuthorizationResult } from '../server/mcp-access-policy.ts';

export default {
  post: (result: McpToolAuthorizationResult, _name: string, _args: Record<string, unknown>, auth: McpAuthContext | null,
    _context: Context, policy: McpAccessPolicy | undefined, noAuth: boolean): true | string => {
    if (!noAuth && !policy) {
      return (result.allowed === false && result.status === 403 && result.error === 'mcp_policy_required') ||
        'a host policy is required for tool calls';
    }
    return (noAuth || auth !== null || result.allowed === false) || 'tool calls must have an authenticated principal';
  },
};
