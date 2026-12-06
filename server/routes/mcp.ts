import { Hono } from 'hono';

import { getIdentity } from '../auth.ts';
import { callMcpTool, listMcpTools, normalizeMcpArguments } from '../hub/mcp-adapter.ts';
import type { HubRegistry } from '../hub/registry.ts';
import { authorizeMcpTool, filterMcpTools, type McpAccessPolicy } from '../mcp-access-policy.ts';
import { OperationBodyError, readOperationBody } from '../service-operation-body.ts';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAXIMUM_MCP_BODY_BYTES = 1024 * 1024;

export function makeMcpRouter(registry: HubRegistry, policy?: McpAccessPolicy): Hono {
  const router = new Hono();

  router.post('/', async (context) => {
    const auth = context.get('mcpAuth') ?? null;
    const noAuth = process.env.CORPUS_NO_AUTH === '1';
    let request: JsonRpcRequest;
    try {
      // OAuth bearer requests skip the Composite operation body reader.
      if (auth?.authMethod === 'mcp_oauth') await readOperationBody(context, MAXIMUM_MCP_BODY_BYTES);
      request = await context.req.json<JsonRpcRequest>();
    } catch (error) {
      if (error instanceof OperationBodyError) return context.json({ error: 'invalid_operation_body' }, error.status);
      return context.json(jsonRpcError(null, -32700, 'Parse error'), 400);
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return context.json(jsonRpcError(request?.id ?? null, -32600, 'Invalid Request'), 400);
    }

    if (request.method === 'notifications/initialized') {
      return context.body(null, 202);
    }
    if (request.method === 'initialize') {
      const requestedVersion =
        typeof request.params?.protocolVersion === 'string'
          ? request.params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      return context.json(jsonRpcResult(request.id ?? null, {
        protocolVersion: requestedVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'corpus', version: '1.0.0' },
      }));
    }
    if (request.method === 'ping') {
      return context.json(jsonRpcResult(request.id ?? null, {}));
    }
    if (request.method === 'tools/list') {
      try {
        const tools = await filterMcpTools(listMcpTools(registry), auth, policy, noAuth);
        return context.json(jsonRpcResult(request.id ?? null, { tools }));
      } catch {
        return context.json({ error: 'mcp_policy_unavailable' }, 503);
      }
    }
    if (request.method === 'tools/call') {
      const name = request.params?.name;
      if (typeof name !== 'string') {
        return context.json(jsonRpcError(request.id ?? null, -32602, 'Tool name is required'), 400);
      }
      const args = normalizeMcpArguments(request.params?.arguments);
      const authorization = await authorizeMcpTool(name, args, auth, context, policy, noAuth);
      if (!authorization.allowed) {
        return context.json({ error: authorization.error }, authorization.status ?? 403);
      }
      try {
        const result = await callMcpTool(
          registry,
          name,
          args,
          getIdentity(context),
        );
        const structuredContent =
          result && typeof result === 'object' && !Array.isArray(result)
            ? result
            : { result };
        return context.json(jsonRpcResult(request.id ?? null, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent,
        }));
      } catch (error) {
        return context.json(jsonRpcResult(request.id ?? null, {
          content: [{
            type: 'text',
            text: error instanceof Error ? error.message : String(error),
          }],
          isError: true,
        }));
      }
    }

    return context.json(jsonRpcError(request.id ?? null, -32601, 'Method not found'), 404);
  });

  return router;
}

function jsonRpcResult(id: JsonRpcRequest['id'], result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(
  id: JsonRpcRequest['id'],
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
