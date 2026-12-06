import type { McpResourceMetadata } from '../server/routes/mcp-metadata.ts';

export default {
  post: (result: McpResourceMetadata, publicOrigin: string, issuer: string, scopes: string[]): true | string =>
    (result.resource === publicOrigin + '/mcp' && result.authorization_servers.length === 1 &&
      result.authorization_servers[0] === issuer && result.bearer_methods_supported.join(' ') === 'header' &&
      JSON.stringify(result.scopes_supported) === JSON.stringify(scopes)) || 'metadata must describe the configured MCP resource',
};
