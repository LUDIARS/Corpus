import type { McpAccessPolicy, McpAuthContext } from '../server/mcp-access-policy.ts';
import type { McpTool } from '../server/hub/mcp-adapter.ts';

export default {
  post: (result: McpTool[], tools: McpTool[], auth: McpAuthContext | null, policy: McpAccessPolicy | undefined, noAuth: boolean): true | string => {
    if (!noAuth && (!policy?.filterTools || !auth)) return result.length === 0 || 'unfiltered tools must not be exposed';
    return result.every(tool => tools.includes(tool)) || 'published tools must come from the registered tool list';
  },
};
