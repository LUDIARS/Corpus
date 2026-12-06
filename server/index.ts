// Corpus server entry — Hono + better-sqlite3 + Cernere PASETO V4 + hub 機構。
//
// 起動シーケンス:
//   1. env / dirs を解決
//   2. SQLite 開いて schema 適用
//   3. scoped Cr grant に bind したサービスセッションと共通 gate を構成
//   4. HubRegistry を組み立て、 組み込みコネクタ + プラグインパックをロード
//   5. router を mount → listen → health ループ start

import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { openDb } from './db.ts';
import { requireAuth, startAuth } from './auth.ts';
import { CernereComposite } from '../lib/cernere/packages/composite/src/composite.js';
import { ServiceSessionStore } from './service-session-store.ts';
import { makeServiceSessionRoutes } from './service-session-routes.ts';
import { makeServiceIdentityProvider } from './service-identity-provider.ts';
import { writeDiagnostic } from './lib/logging.ts';
import { resolveRequestOrigin } from './request-origin.ts';
import { checkEdgeDevIdentity, makeEdgeHeaderGuard, parseAuthMode } from './edge-guard.ts';
import { readExternalServiceAuthConfig } from './external-service-auth.ts';
import { CernereServiceTokenVerifier } from './service-token.ts';
import { HubRegistry } from './hub/registry.ts';
import { startHealthLoop } from './hub/aggregate.ts';
import { readDiscoveryConfig, startDiscoveryLoop } from './hub/discovery.ts';
import { makeTokenProvider, type TokenProvider } from './hub/tokens.ts';
import { DelegationAudiences } from './hub/delegation-audiences.ts';
import { getCorpusDisplayName, SelfConnector } from './connectors/builtin.ts';
import { makeHubRouter } from './routes/hub.ts';
import { expandPanelRefs, isPanelDescriptor } from './hub/shared-ui-expand.ts';
import { makeSharedUiResolver } from './hub/shared-ui-resolver.ts';
import { makeMeRouter } from './routes/me.ts';
import { makeCapabilitiesRouter } from './routes/capabilities.ts';
import { makeMcpRouter } from './routes/mcp.ts';
import { installMcpMetadata } from './routes/mcp-metadata.ts';
import { makeMcpTokenIntrospector } from './mcp-oauth.ts';
import { CleanupScope, type CorpusRuntime } from './lifecycle.ts';
import { ownHttpServer } from './http-lifetime.ts';
import { installHostAccessPolicy, type CorpusStartOptions } from './host-access-policy.ts';
import { installPublicReadRoutes } from './public-read-routes.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 必須 env を取り出す。 未設定なら落とす (= 暗黙 fallback は禁止)。 */
function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(
      `[corpus] ${name} が未設定です。 Infisical / .env.secrets / .env / host env のいずれかで指定してください。`,
    );
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v.trim();
}

const PORT = Number(process.env.CORPUS_PORT ?? 5185);
const DATA_DIR = resolve(
  process.env.CORPUS_DATA && process.env.CORPUS_DATA.trim()
    ? process.env.CORPUS_DATA
    : join(__dirname, '..', 'data'),
);
const DB_PATH = join(DATA_DIR, 'corpus.db');

// frontend (public/) の所在。 用途特化 hub は Corpus を submodule で取り込み
// 別 cwd から起動するため、 cwd 相対ではなく明示パスで解決する。
const PUBLIC_DIR = resolve(
  process.env.CORPUS_PUBLIC_DIR && process.env.CORPUS_PUBLIC_DIR.trim()
    ? process.env.CORPUS_PUBLIC_DIR
    : join(__dirname, '..', 'public'),
);

const NO_AUTH = process.env.CORPUS_NO_AUTH === '1';
const CERNERE_BASE_URL = NO_AUTH
  ? (process.env.CERNERE_BASE_URL?.trim() || 'http://noauth.invalid')
  : requireEnv('CERNERE_BASE_URL');
const CERNERE_FRONTEND_URL = NO_AUTH ? '' : requireEnv('CERNERE_FRONTEND_URL');
const CERNERE_CLIENT_ID = NO_AUTH ? '' : requireEnv('CERNERE_PROJECT_CLIENT_ID');
const AUDIENCE = NO_AUTH
  ? (process.env.CORPUS_PUBLIC_URL?.trim() || `http://localhost:${PORT}`)
  : requireEnv('CORPUS_PUBLIC_URL');
// エッジ配置 (Cloudflare Access) の設定不備ガード。 認証ではない — DESIGN §16.6。
const AUTH_MODE = (() => {
  const value = parseAuthMode(process.env.CORPUS_AUTH_MODE);
  if (value === null) {
    console.error('[corpus] CORPUS_AUTH_MODE は composite または edge を指定してください。');
    throw new Error('Invalid CORPUS_AUTH_MODE');
  }
  return value;
})();
const EDGE_DEV_BYPASS = (() => {
  const check = checkEdgeDevIdentity({
    value: process.env.CORPUS_EDGE_DEV_IDENTITY,
    nodeEnv: process.env.NODE_ENV,
    publicUrl: AUDIENCE,
  });
  // 開発用バイパスが本番設定に残っていたら、 起動を拒否する。 動いてから気づく形に
  // すると、 このガードが防ごうとしている事故そのものになる。
  if (check.reason) {
    console.error(`[corpus] CORPUS_EDGE_DEV_IDENTITY は使用できません: ${check.reason}`);
    throw new Error('Invalid CORPUS_EDGE_DEV_IDENTITY');
  }
  return check.allowed;
})();
// external-id マッピングの issuer。 単一 Cernere 運用では CERNERE_BASE_URL を使う。
const CERNERE_ISSUER =
  process.env.CORPUS_CERNERE_ISSUER?.trim() || CERNERE_BASE_URL;
// プラグイン外部経路の Cernere service token 受理 (既定無効、 server/external-service-auth.ts)。
const EXTERNAL_SERVICE_AUTH = (() => {
  try {
    return readExternalServiceAuthConfig(process.env);
  } catch (e) {
    console.error(`[corpus] ${(e as Error).message}`);
    throw e;
  }
})();
const ADMIN_IDS = new Set(
  (process.env.CORPUS_ADMIN_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export async function startCorpus(options: CorpusStartOptions = {}): Promise<CorpusRuntime> {
  const operationPolicy = options.operationPolicy;
  if (!NO_AUTH && !operationPolicy) throw new Error('A host-owned operation policy is required in authenticated mode');
  // Configuration errors must fail before opening DB/session/socket owners.
  const delegationAudiences = NO_AUTH ? undefined : new DelegationAudiences(process.env.CORPUS_DELEGATION_AUDIENCES);
  const scope = new CleanupScope();
  try {
  const db = openDb(DB_PATH);
  scope.defer(() => { db.close(); });
  let serviceSessions: ServiceSessionStore | null = null;
  if (NO_AUTH) {
    console.log('[corpus] CORPUS_NO_AUTH=1 — Cernere 認証 bypass、 dev identity で起動');
  } else {
    if (!operationPolicy) throw new Error('A host-owned operation policy is required');
    const projectKey = requireEnv('CERNERE_PROJECT_KEY');
    const clientSecret = requireEnv('CERNERE_PROJECT_CLIENT_SECRET');
    const composite = new CernereComposite({ cernereUrl: CERNERE_BASE_URL, projectKey,
      clientId: CERNERE_CLIENT_ID, clientSecret });
    scope.defer(() => composite.dispose());
    const ownSessions = new ServiceSessionStore(composite, projectKey);
    serviceSessions = ownSessions;
    scope.defer(() => ownSessions.close());
    const stopAuth = startAuth({
      sessions: ownSessions,
      delegations: composite.delegations,
      uploads: composite.uploads,
      operationPolicy,
      adminIds: ADMIN_IDS,
      db,
      issuer: CERNERE_ISSUER,
      publicOrigin: AUDIENCE,
      introspectMcpToken: makeMcpTokenIntrospector({
        baseUrl: CERNERE_BASE_URL, resource: AUDIENCE + '/mcp', projectKey,
        clientId: CERNERE_CLIENT_ID, clientSecret,
      }),
      externalService: EXTERNAL_SERVICE_AUTH && {
        modules: EXTERNAL_SERVICE_AUTH.modules,
        headerNames: EXTERNAL_SERVICE_AUTH.headerNames,
        verifier: new CernereServiceTokenVerifier({
          cernereBaseUrl: CERNERE_BASE_URL,
          audience: EXTERNAL_SERVICE_AUTH.audience,
        }),
      },
    });
    if (EXTERNAL_SERVICE_AUTH) {
      console.log(
        `[corpus] external service auth: modules=${[...EXTERNAL_SERVICE_AUTH.modules].join(',')} aud=${EXTERNAL_SERVICE_AUTH.audience}`,
      );
    }
    scope.defer(stopAuth);
  }

  // 認証トークン伝播 (D5) — プラグインの setup に渡す CorpusContext.tokenProvider
  // になるため、 プラグインロードより前に組み立てる。 plugin proxy 経路と
  // `/api/hub/data` 集約経路で同一インスタンスを共有する (経路依存の auth を作らない)。
  // CORPUS_TOKEN_MODE は明示必須 (無言フォールバック禁止 RULE §7.1)。 未設定で
  // 起動できるのは dev 無認証経路 (CORPUS_NO_AUTH=1) のときだけ。その場合も
  // protected downstream の匿名呼出しには切り替えない。
  let tokenProvider: TokenProvider;
  try {
    tokenProvider = makeTokenProvider(
      process.env.CORPUS_TOKEN_MODE,
      serviceSessions,
      { noAuth: NO_AUTH, delegationAudiences },
    );
  } catch (e) {
    console.error(`[corpus] ${(e as Error).message}`);
    throw e;
  }

  // hub 機構: 組み込みコネクタ + プラグインパック
  const registry = new HubRegistry(db, serviceSessions ? makeServiceIdentityProvider(serviceSessions) : undefined);
  registry.addConnector(new SelfConnector());
  await registry.loadPluginPacks(process.env.CORPUS_PLUGIN_DIR, tokenProvider);

  // discovery (D1)
  const discoveryCfg = readDiscoveryConfig();

  const app = new Hono();
  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );
  installMcpMetadata(app, AUDIENCE, CERNERE_ISSUER, options.mcpPolicy);

  // エッジ配置の設定不備ガード。 Cloudflare Access が前段に居ない状態で origin が
  // 晒されていることを、 誰かが踏んだ瞬間に検知する (DESIGN §16.6)。 認証ではない
  // ため署名は見ず、 信頼判断は従来どおり Cernere が行う。
  if (AUTH_MODE === 'edge') {
    if (EDGE_DEV_BYPASS) {
      console.log('[corpus] CORPUS_AUTH_MODE=edge — dev バイパス有効 (ヘッダ検査を省略)');
    } else {
      console.log('[corpus] CORPUS_AUTH_MODE=edge — Cf-Access-Jwt-Assertion 欠落を 401 で拒否');
    }
    app.use('*', makeEdgeHeaderGuard({ devBypass: EDGE_DEV_BYPASS }));
  }

  // health は認証不要 — auth middleware より前に登録する
  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      service: process.env.CORPUS_SERVICE_ID ?? 'corpus',
      version: process.env.CORPUS_SERVICE_VERSION ?? process.env.npm_package_version ?? 'unknown',
      port: PORT,
      modules: registry.listModules().map((m) => m.id),
    }),
  );

  // frontend が Cernere ログインへ飛ぶための公開設定 (認証不要)
  app.get('/api/public-config', (c) => {
    const requestOrigin = resolveRequestOrigin(c);
    console.log(`[corpus-public-config] ${JSON.stringify({
      requestOrigin,
      forwardedProto: c.req.header('x-forwarded-proto') ?? null,
    })}`);
    c.header('Cache-Control', 'no-store');
    return c.json({
      service: 'corpus',
      // 旧 bundle も、実際にページを配信した同一 origin の proxy へ接続させる。
      cernereBaseUrl: requestOrigin,
      // composite モードでも Cernere frontend の所在を公開する。 埋め込みの
      // CompositeLogin に併設するパスキーは WebAuthn の RP ID を保つため
      // Cernere origin のポップアップで行う必要があり、 hub 側の UI がその
      // 起点 URL を知らないと導線を出せない。 未設定なら従来どおり省略する
      // (受け手はキー不在をパスキー無効として扱う)。
      cernereFrontendUrl: CERNERE_FRONTEND_URL || undefined,
      cernereClientId: CERNERE_CLIENT_ID || undefined,
      publicUrl: AUDIENCE,
    });
  });

  if (serviceSessions) app.route('/', makeServiceSessionRoutes(serviceSessions, AUDIENCE));

  // ── §12.3 HMR: UI キー version を polling して shell に push ──────────
  // サービスの UI キー (descriptor/html) の version (file mtime) が上がったら、
  // 接続中の shell に SSE で通知 → shell は該当パネルだけ再描画 (Vite HMR 相当)。
  type SSEWriter = { writeSSE: (m: { data: string; event?: string }) => Promise<void> };
  const hmrClients = new Set<SSEWriter>();
  const lastUiVersions = new Map<string, number>();

  // SSE チャネル (認証不要 — key 変更の signal のみ、 データは流さない)。
  app.get('/ui-hmr', (c) =>
    streamSSE(c, async (stream) => {
      hmrClients.add(stream);
      stream.onAbort(() => {
        hmrClients.delete(stream);
      });
      await stream.writeSSE({ data: 'connected', event: 'hello' });
      while (!stream.aborted) {
        await stream.sleep(25_000);
        await stream.writeSSE({ data: 'ping', event: 'ping' });
      }
    }),
  );

  async function pollUiVersions(): Promise<void> {
    for (const conn of registry.listConnectors()) {
      const base = (conn as { baseUrl?: string }).baseUrl;
      if (!base) continue;
      let versions: Record<string, number>;
      try {
        const r = await fetch(`${base}/api/corpus/ui-versions`, {
          signal: AbortSignal.any([hmrLifetime.signal, AbortSignal.timeout(5000)]),
        });
        if (!r.ok) continue;
        versions = (await r.json()) as Record<string, number>;
      } catch {
        continue;
      }
      for (const [key, version] of Object.entries(versions)) {
        const mapKey = `${conn.id}:${key}`;
        const prev = lastUiVersions.get(mapKey);
        lastUiVersions.set(mapKey, version);
        if (prev !== undefined && prev !== version) {
          const data = JSON.stringify({ service: conn.id, key, version });
          await Promise.allSettled([...hmrClients].map((s) => s.writeSSE({ data, event: 'ui-changed' })));
          console.log(`[corpus] HMR: ${conn.id}/${key} → v${version}`);
        }
      }
    }
  }
  const hmrLifetime = new AbortController();
  let hmrPending: Promise<void> | undefined;
  const hmrTimer = setInterval(() => {
    if (hmrPending) return;
    hmrPending = pollUiVersions().catch(() => {
      writeDiagnostic('lifecycle.hmr', { event: 'poll_failed' });
    }).finally(() => { hmrPending = undefined; });
  }, 1500);
  hmrTimer.unref?.();
  scope.defer(async () => {
    clearInterval(hmrTimer);
    hmrLifetime.abort();
    await hmrPending;
    hmrClients.clear();
  });

  // 自身のサービスマニフェスト (D6) — 別の Corpus から参照される時に使う。
  // data[] はプラグインが registerData で宣言した分、 panels[] はプラグインの
  // パネル (entry は /plugins/<id>/<file> の絶対パス)。
  app.get('/.well-known/corpus-service.json', (c) => {
    const own = registry.ownManifest();
    return c.json({
      service: process.env.CORPUS_SERVICE_ID ?? 'corpus',
      displayName: getCorpusDisplayName(),
      version: '1.0.0',
      corpusApi: 1,
      health: '/api/health',
      data: own.data,
      panels: own.panels,
      auth: 'cernere-delegated-operation',
      cernereProjectKey: NO_AUTH ? undefined : requireEnv('CERNERE_PROJECT_KEY'),
    });
  });

  // /api/* は health を除き Cernere 認証必須
  installPublicReadRoutes(app, options.publicReadRoutes?.(db));
  app.use('/api/*', requireAuth);
  app.use('/mcp/*', requireAuth);
  installHostAccessPolicy(app, options.accessPolicy);
  app.route('/api/me', makeMeRouter(db));
  app.route('/api/capabilities', makeCapabilitiesRouter(registry));
  app.route('/mcp', makeMcpRouter(registry, options.mcpPolicy));
  // discovery loop は wiring の中で動的に差し替え可 — controller を hub router
  // に渡して runtime mutation API を有効化する (spec/feature/runtime-discovery.md)。
  // boot 時 `CORPUS_DISCOVERY_LOCKED=1` (継承先 VantanHub 等が固定したい場合) で
  // 設定変更を 423 にロックできる。
  const discoveryLocked =
    String(process.env.CORPUS_DISCOVERY_LOCKED ?? '').trim() === '1';
  const discoveryController = startDiscoveryLoop(registry, discoveryCfg, {
    locked: discoveryLocked,
  });
  scope.defer(() => discoveryController.stop());
  app.route(
    '/api/hub',
    makeHubRouter({ registry, db, tokenProvider, discoveryController }),
  );
  // プラグインモジュールの API を /api/x/<moduleId> に mount
  registry.mountRoutes(app);

  // プラグインモジュールの panel スクリプトを静的配信 (UI コードなので認証不要)
  app.get('/plugins/:moduleId/:file', (c) => {
    const { moduleId, file } = c.req.param();
    if (!/^[a-zA-Z0-9._-]+$/.test(file) || file.includes('..')) {
      return c.json({ error: 'bad_path' }, 400);
    }
    const dir = registry.getModuleDir(moduleId);
    if (!dir) return c.json({ error: 'module_not_found' }, 404);
    const full = join(dir, file);
    if (!existsSync(full)) return c.json({ error: 'file_not_found' }, 404);
    const body = readFileSync(full);
    const type = CONTENT_TYPES[extname(file)] ?? 'application/octet-stream';
    return c.body(body, 200, { 'content-type': type });
  });

  // 参照サービスが公開する Corpus 用 UI コンポーネント (D4) をプロキシ配信。
  // /api/* の外なので未認証 — UI コードなので動的 import 可能にする。
  // パス規約統一: マニフェスト panels[].entry は参照先での絶対パス
  // (例 /corpus-ui/loans.js, /plugins/presence/panel.js)。 ここはその
  // 全パスをそのまま参照先へ中継する。
  app.get('/hub-ui/:service/*', async (c) => {
    const service = c.req.param('service');
    const prefix = `/hub-ui/${service}/`;
    // /hub-ui/<service> より後ろ (先頭スラッシュ込み) を参照先パスとする
    const rest = c.req.path.startsWith(prefix)
      ? c.req.path.slice(prefix.length - 1)
      : '';
    if (!rest || rest.includes('..')) {
      return c.json({ error: 'bad_path' }, 400);
    }
    const conn = registry.getConnector(service);
    if (!conn) return c.json({ error: 'service_not_found' }, 404);
    let res: Response;
    try {
      res = await conn.fetch(rest);
    } catch {
      return c.json({ error: 'connector_error' }, 502);
    }
    if (!res.ok) return c.json({ error: 'ui_unavailable' }, 404);
    let body = Buffer.from(await res.arrayBuffer());
    const upstreamType = res.headers.get('content-type') ?? '';
    let type = CONTENT_TYPES[extname(rest)] ?? 'application/octet-stream';
    // declarative descriptor は共通 UI 参照 (§13.4-11) を実体へ展開してから返す。
    // JS バンドル等はそのまま中継する。 ETag は展開後の内容から算出するので、
    // 参照先が変われば ETag も変わり、 クライアントのキャッシュが再検証で追随する。
    if (upstreamType.includes('json')) {
      type = 'application/json';
      try {
        const parsed: unknown = JSON.parse(body.toString('utf-8'));
        if (isPanelDescriptor(parsed)) {
          const expanded = await expandPanelRefs(parsed, makeSharedUiResolver(registry));
          body = Buffer.from(JSON.stringify(expanded), 'utf-8');
        }
      } catch {
        // 壊れた JSON は展開せずそのまま流す。 判断はクライアントに委ねる。
      }
    }
    // §15.4 Vite-P1: content hash を ETag にして条件付き取得を許す。
    // クライアントは ETag を WebStorage に保持し、 If-None-Match で再検証 → 304 で再利用。
    // 上流サービスが ETag を返さなくても Corpus 側で内容から算出する。
    const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
    if (c.req.header('if-none-match') === etag) {
      return c.body(null, 304, { etag });
    }
    return c.body(body, 200, { 'content-type': type, etag });
  });

  // frontend shell — PUBLIC_DIR から直接配信 (cwd 非依存)
  const serveFromPublic = (c: Context, file: string): Response => {
    if (file.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(file)) {
      return c.json({ error: 'bad_path' }, 400);
    }
    const full = join(PUBLIC_DIR, file);
    if (!existsSync(full)) return c.json({ error: 'not_found' }, 404);
    const type = CONTENT_TYPES[extname(file)] ?? 'application/octet-stream';
    const cacheControl = file === 'index.html' || file === 'app.js'
      ? 'no-cache'
      : undefined;
    return c.body(readFileSync(full), 200, {
      'content-type': type,
      ...(cacheControl ? { 'cache-control': cacheControl } : {}),
    });
  };
  app.get('/', (c) => serveFromPublic(c, 'index.html'));
  app.get('/index.html', (c) => serveFromPublic(c, 'index.html'));
  app.get('/app.js', (c) => serveFromPublic(c, 'app.js'));
  app.get('/app.js.map', (c) => serveFromPublic(c, 'app.js.map'));
  app.get('/style.css', (c) => serveFromPublic(c, 'style.css'));
  // vendor/ — 3rd-party assets (dockview.css 等)。 1 階層のみ許可.
  app.get('/vendor/:file', (c) => {
    const file = c.req.param('file');
    if (!file || file.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(file)) {
      return c.json({ error: 'bad_path' }, 400);
    }
    const full = join(PUBLIC_DIR, 'vendor', file);
    if (!existsSync(full)) return c.json({ error: 'not_found' }, 404);
    const type = CONTENT_TYPES[extname(file)] ?? 'application/octet-stream';
    return c.body(readFileSync(full), 200, { 'content-type': type });
  });
  app.notFound((c) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return c.json({ error: 'not_found' }, 404);
    return c.redirect('/');
  });

  const server = serve({
    fetch: app.fetch,
    port: PORT,
    // A dev identity skips the edge header check, so it must never listen beyond
    // the local machine even if an advertised URL is misconfigured.
    hostname: AUTH_MODE === 'edge' && EDGE_DEV_BYPASS ? '127.0.0.1' : undefined,
  }, (info) => {
    console.log(`[corpus] listening on http://localhost:${info.port}`);
    console.log(`[corpus] data dir: ${DATA_DIR}`);
    console.log(`[corpus] cernere: ${NO_AUTH ? '(bypassed)' : CERNERE_BASE_URL}`);
    console.log(
      `[corpus] mode: ${discoveryCfg.mode} / token: ${tokenProvider.mode}` +
        (discoveryCfg.remoteUrl ? ` / remote: ${discoveryCfg.remoteUrl}` : ''),
    );
    console.log(`[corpus] modules: ${registry.listModules().map((m) => m.id).join(', ') || '(none)'}`);
    console.log(`[corpus] connectors: ${registry.listConnectors().map((c) => c.id).join(', ') || '(none)'}`);
  });
  await ownHttpServer(server as Server, scope);
  scope.defer(startHealthLoop(registry, db));
  // discovery loop は上で controller 経由で start 済 — ここでは何もしない。
  return { close: () => scope.close() };
  } catch (error) {
    try { await scope.close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Corpus startup and cleanup failed'); }
    throw error;
  }
}
