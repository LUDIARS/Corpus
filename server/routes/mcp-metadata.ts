import type { Hono, MiddlewareHandler } from 'hono';
import type { McpAccessPolicy } from '../mcp-access-policy.ts';
import { contract } from '#augur-contract-runtime'; /* augur-inject:import:81ffeb33 */
import augurContract_d4c64692 from '../../contracts/mcp-metadata.contract.ts'; /* augur-inject:contract-predicate:88e2cb9d */

const METADATA_PATH = '/.well-known/oauth-protected-resource';

export interface McpResourceMetadata {
  resource: string;
  authorization_servers: [string];
  bearer_methods_supported: ['header'];
  scopes_supported: string[];
}

export function buildMcpResourceMetadata(publicOrigin: string, issuer: string, scopes: string[]): McpResourceMetadata {
  return {
    resource: publicOrigin + '/mcp',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: scopes,
  };
}
// @ts-expect-error augur-inject
buildMcpResourceMetadata = contract(buildMcpResourceMetadata, { ...augurContract_d4c64692, contractId: 'C-4', mode: 'observe', sample: 1, where: 'server/routes/mcp-metadata.ts:13', rule: 'contract-wrap', id: 'd4c64692' }); /* augur-inject:contract-wrap:d4c64692 */

function makeMcpChallenge(publicOrigin: string): MiddlewareHandler {
  return async (context, next) => {
    await next();
    if (context.res.status === 401) {
      context.header('WWW-Authenticate', `Bearer resource_metadata="${publicOrigin}${METADATA_PATH}"`, { append: true });
    }
  };
}

export function installMcpMetadata(app: Hono, publicOrigin: string, issuer: string, policy?: McpAccessPolicy): void {
  const metadata = buildMcpResourceMetadata(publicOrigin, issuer, policy?.scopesSupported?.() ?? []);
  app.get(METADATA_PATH, context => context.json(metadata));
  app.get(`${METADATA_PATH}/mcp`, context => context.json(metadata));
  app.use('/mcp/*', makeMcpChallenge(publicOrigin));
}
