import type { McpIntrospectionResult } from '../server/mcp-oauth.ts';

export default {
  post: (result: McpIntrospectionResult, payload: unknown, projectKey: string): true | string => {
    if (!payload || typeof payload !== 'object' || !('active' in payload) || typeof payload.active !== 'boolean') {
      return result.status === 'unavailable' || 'malformed introspection must be unavailable';
    }
    if (payload.active === false) return result.status === 'invalid' || 'inactive credentials must be rejected';
    if (result.status !== 'ok') return true;
    return ('project_key' in payload && payload.project_key === projectKey &&
      'sub' in payload && payload.sub === result.claims.userId &&
      'client_id' in payload && payload.client_id === result.claims.clientId) || 'active credentials must bind project, user and client';
  },
};
