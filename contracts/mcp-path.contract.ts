export default {
  post: (result: boolean, path: string): true | string =>
    (result === /^\/mcp(?:\/|$)/.test(path)) || 'MCP authentication must be confined to the MCP path',
};
