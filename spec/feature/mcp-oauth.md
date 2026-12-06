# MCP の Cernere OAuth 認証とツール認可

仕様 ID `SPEC-MCP-OAUTH` · Actio `actio:dce097f2-047d-4381-8f41-defc85fed3ad`

## リソース情報の公開

`GET /.well-known/oauth-protected-resource/mcp` と `GET /.well-known/oauth-protected-resource` は認証なしで同じ JSON を返す。公開 URL は `CORPUS_PUBLIC_URL`、発行者は `CORPUS_CERNERE_ISSUER`（既定は `CERNERE_BASE_URL`）を使う。受信リクエストの Host は参照しない。`scopes_supported` はホストの `mcpPolicy.scopesSupported()` の戻り値で、省略時は空配列。

```json
{
  "resource": "https://hub.example/mcp",
  "authorization_servers": ["https://accounts.example"],
  "bearer_methods_supported": ["header"],
  "scopes_supported": ["tools:list"]
}
```

`/mcp` とその配下の 401 応答には `WWW-Authenticate: Bearer resource_metadata="https://hub.example/.well-known/oauth-protected-resource"` を付与する。エッジ配置ではメタデータを公開し、MCP 本体には既存のエッジガードが適用される。[RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html)

## Cernere へのオンライン照会

`/mcp` とその配下で `Authorization: Bearer crma_…` を受けた場合、毎回 `CERNERE_BASE_URL` の `POST /oidc/introspect` にフォーム形式で照会する。送信する項目は `token`、`resource`（公開 URL に `/mcp` を付けた値）、`client_id`、`client_secret`。資格情報は既存の `CERNERE_PROJECT_CLIENT_ID` と `CERNERE_PROJECT_CLIENT_SECRET` を使う。照会は 5 秒で打ち切り、リダイレクトを拒否する。照会結果は各リクエストで破棄する。クライアント秘密は照会先に限って送信し、MCP 認証コンテキストは検証済みの属性だけを保持する。[RFC 7662](https://www.rfc-editor.org/rfc/rfc7662.html)

有効応答では `active: true`、`CERNERE_PROJECT_KEY` と完全一致する `project_key`、ユーザー主体の `sub` と OAuth クライアントの `client_id` を確認する。スペース区切りの `scope`、文字列配列の `permissions`、`connector_id` と `device_id` を検証して `McpAuthContext` に渡す。省略されたスコープと権限は空配列、コネクタと端末の識別子は `null`。既存の外部 ID マッピングで `AuthIdentity` を構成し、OAuth トークンに Corpus 管理者権限や Composite のサービスセッションを付与しない。

無効なトークン形式、`active: false`、プロジェクト不一致は 401。照会の非成功 HTTP 応答、タイムアウト、型や必須項目を満たさない応答は 503 `authority_unavailable`。`crma_` は MCP 専用の接頭辞として予約し、ローカルセッションと同じ長さでも `/api/*` の資格情報として受理しない。

## ホストポリシー

`startCorpus({ mcpPolicy })` のホストが、コネクタ権限、トークンスコープ、ツール名、入力と現在のドメイン権限を使ってアクセスを判定する。SDK は `McpAuthContext`、`McpAccessPolicy`、`McpToolAuthorizationResult`、`McpTool` を公開する。

- `tools/list` は `filterTools` が許可した登録済みツールを返す。認証モードでフィルタ未設定の場合は空配列を返す。
- `tools/call` は `authorizeToolCall` が `allowed: true` を返した場合に実行する。拒否時の既定は 403、ポリシー未設定時は 403 `mcp_policy_required`、ポリシーの失敗は 503 `mcp_policy_unavailable`。
- MCP OAuth 認証済みの呼び出しには、MCP ツールポリシーと構成済みのホストアクセスミドルウェアが適用される。既存サービスセッションは Composite の操作分類と認可を経てから MCP ポリシーへ進む。その場合の `authMethod` は `service_session` で、OAuth の権限・スコープとクライアント識別子は空、コネクタと端末は `null`。
- 開発用の `CORPUS_NO_AUTH=1` でホストポリシーが無い場合は、従来通りツール一覧を返し、呼び出しを許可する。

## 受け入れ契約

`C-4 buildMcpResourceMetadata(publicOrigin, issuer, scopes): 設定された MCP リソース・発行者・スコープとヘッダ方式を公開する`

`C-5 isMcpRequestPath(path): /mcp とその配下だけを MCP 認証の対象にする`

`C-6 readMcpIntrospection(payload, projectKey): 認証済みの有効な同一プロジェクトの応答だけを受理する`

`C-7 filterMcpTools(tools, auth, policy, noAuth): 認証モードで公開ツールをホストのフィルタ結果に絞る`

`C-8 authorizeMcpTool(name, args, auth, context, policy, noAuth): 認証モードでホストによる明示許可が無いツール呼び出しを拒否する`
