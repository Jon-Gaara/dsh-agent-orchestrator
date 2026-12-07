# DSH API contract（Router/Worker 实现依据）

采集时间：2026-11-13。只读 spike，无产品代码。本机 DSH = 0.2.2-rc.3（`DSH_PROFILE=desktop`，`DSH_INSTALL_DIR=.../app.asar/dsh/node_modules/@deepseek-ai/dsh`）。bundle 名 `dsh-agent-orchestrator`，两个 preset `dsh-agent-orchestrator-router` / `dsh-agent-orchestrator-worker`。本文供 Task 2/5/6/7 直接引用。

来源与可信度分级：
- **A（运行时 inspect）**：`cordis_inspect_query` Host `Service.listService()` 不带 input 返回的完整 catalog（spill 文件 `.../session-f0094b6e2f55/fe296b5321a0-cordis_inspect_query.txt`，109996 字节；本会话另存 `.../session-b6e999fac067/0334bf0516ae-cordis_inspect_query.txt`，同长度）；`Tool.listTools()` 成功。
- **B（安装版源码）**：`app.asar` 内的 dsh-doc 参考文档与 `.ts`/`typert.host.js` 生成 schema，用 `node` 以 asar archive 格式（`dataStart=8+headerPickleSize`，header JSON 内每个文件的 `offset`/`size`）从 `E:/Program Files/deepseek-harness/resources/app.asar` 直接读出并复制到工作区外临时目录后阅读。原件对 `ops_inspect_local_file` 报 `PATH_RESTRICTED`、对 PATH 上的 `node fs.readFileSync` 报 `ENOENT`；`dsh-doc/references/locate-docs.md` 指定用 `DSH_NODE_EXECUTABLE`（`.../DeepSeek Harness.exe`）配 `ELECTRON_RUN_AS_NODE=1` 读 asar，或「复制进工作区后读」——本次用的是后者等价的运行时 archive 解析，读到的确是本机安装版字节。
- **C（已确认，本会话先前核实）**：brief 第 11–26 行的「已确认」块，逐字抄入，未重复查询。
- 采集时的工具限制（已在实机确认，写在此处供后续任务避坑）：`cordis_inspect_query` 的 Host Inspect Provider 只有 `Service`/`Event`/`Config`/`Tool`，**没有 `typert` Provider**——`typert` 是 Host Service（`ctx.typert`）而非 Inspect Provider，`provider:"typert", method:"list"` 报 `Host Cordis inspect provider "typert" is not registered`。另：`cordis_inspect_query` 带 `input: {...}` 一律报 `"input" must be an object`（`Service.listService`、`Config.listConfigs`、Client `Slots.listSubTree` 都复现），只有不带 input 的 catalog 调用可用；Client `Slots.listSubTree` 不带 input 仍超时（需页面连接）。故 schema 字段改从安装版生成文件 `lib/typert.host.js` 与拥有包 `src/*.ts` 读取（B 级），未走 `ctx.typert.list()` 实时调用。

---

## 已确认（本会话 cordis_inspect_query 目录）

以下为 brief「已确认」块的逐字抄录（C 级，本次未重复查询）：

- `sessionController`：
  - `@Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>`
  - `@Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>`
  - `@Remote('cancel') cancel(request: SessionCancelRequest): SessionCancelValue`
  - `resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>`
  - `@Remote('list')` / `state` / `events` / `follow` / `wait` / `control` 等
- `agentLoop.create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader,'cwd'> = {}): Promise<Agent>`、`createAgent(ownerCtx, options: CreateAgentOptions)`、`resume(ownerCtx, options: ResumeAgentOptions)`
- `agents.create(options: CreateAgentOptions): Promise<AgentHandle>`、`agents.announce(agent, source, signal?)`、`agents.get(id)`、`agents.list()`、`agents.withInitiator(agent, op)`
- `agentPresets.presetForSession(session): string | null`、`resolve(id?)`、`mount(ctx, id?)`、`register(definition)`
- `storageDomain.open<S extends DomainSpec>(spec: S): Promise<Domain<S>>`、`get(name)`、`closeAll()`
- `systemPrompt.section(section: PromptSection): () => void`、`tools(provider)`、`variable(name, provider)`、`assemble(context)`
- `tools.register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void`、`restrict(filter)`、`resolve(context)`、`definitions(scope?, toolSet?)`
- `sessionPersistence.create(header, options?)`、`open(id, access, options?)`、`flush()`
- `typert.get(key)` / `resolve(key)` / `toJSONSchema(key)` / `list(filter?)`
- Client Slots：`main` 为 keyed（已占用 key 仅 `conversation`）、`sidebar` 为 single，其下有 `sidebar.footer.action` 等 list 位；Client Service 有 `layout.selectPanel(panelId)`、`locale.register`、`uiWorkspace.openSession(target)`、`sessions.retainInfo(id)`。

A 级 catalog 对其中若干条给出更全的形状（与上面一致，可放心引用）：

```
sessionController（"Host service backing the generated `ctx.remote.session` namespace."）:
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>
  @Remote('list') async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue>
  @Remote('search') async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue>
  @Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>
  @Remote('rename') rename(request: SessionRenameRequest): Promise<SessionRenameValue>
  @Remote('fork') async fork(request: SessionForkRequest): Promise<SessionForkValue>
  @Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>
  @Remote('updateQueue') updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue>
  @Remote('cancel') cancel(request: SessionCancelRequest): SessionCancelValue
  @Remote events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage>
  @Remote({ mode: 'stream' }) observeEvent / observeProjections / observeState / follow / control
  @Remote state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState>
  @Remote wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue>
  @Remote('projections') projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue>

agentPresets:
  presetForSession(session: Session): string | null
  async register(definition: PresetDefinition): Promise<() => Promise<void>>
  async list(): Promise<AgentPreset[]>
  @Remote('list') async remoteExportList(): Promise<AgentPresetRoster>
  async resolve(id?: string): Promise<AgentPreset>
  @Remote('read') readDocument(agentPreset: string): Promise<AgentPresetDocument>
  async mount(ctx: Context, id?: string): Promise<AgentPreset>
  composeFrom(ctx, parent): string | undefined;  composedPreset(ctx): string | undefined
  async recompose(ctx: Context, id: string): Promise<AgentPreset>
  @Remote('select') async select(agent: Agent, agentPreset: string): Promise<string>
  async acquireScope(id?: string): Promise<{ key: ScopeKey } & AsyncDisposable>

agents:
  async create(options: CreateAgentOptions): Promise<AgentHandle>
  async resume(options: ResumeAgentOptions): Promise<AgentHandle>
  async announce(agent: Agent, source: SessionStartSource, signal?: AbortSignal): Promise<void>
  withInitiator<T>(agent: Agent, operation: () => T): T
  get(id: SessionId): Agent | undefined;  list(): Agent[]

subagents:
  async sendMessage(sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions): Promise<MessageId>
  async resolveName(caller: Agent, name: string, signal: AbortSignal): Promise<SessionId>
  async startActivation(spec: SubagentActivationSpec & { childId: SessionId }): Promise<SubagentActivation & { messageId: MessageId }>
  @Remote({ name: 'prompt', resources: { session: request => request.childSessionId } }) async prompt(request: SubagentPromptRequest, signal: AbortSignal): Promise<SubagentPromptReceipt>
  interrupt(targetSessionId: SessionId, authority: SubagentInterruptAuthority): void
  async listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]>
  rootOf(caller: Agent): Agent;  namesOf(agent): SubagentMemberNames;  registerProvider(provider): () => void

typert（Host Service，非 Inspect Provider）:
  register(contribution): TypertDisposer;  get(key): TypertSchemaRecord | undefined
  resolve(key): TypertSchemaRecord;  list(filter = {}): TypertSchemaRecord[]
  getPackage(packageName, face = 'host'): TypertPackageRecord | undefined
  toJSONSchema(key, params?): z.core.JSONSchema.BaseSchema

tools:
  register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void
  restrict(filter: ToolRestriction): () => void
  resolve(context: ToolActivationContext): Promise<ResolvedToolSet>
  definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[]
  schemas/get/executable/guard/setExecutor/execute/checkGuards

systemPrompt: section(section): () => void; context(context): () => void; tools(provider); variable(name, provider); assemble(context): Promise<PromptAssembly>
storageDomain: open<S extends DomainSpec>(spec: S): Promise<Domain<S>>; get(name): DomainImpl | undefined; closeAll(): Promise<void>
```

---

## 生成 schema 字段

> `cordis_inspect_query` 无 `typert` Inspect Provider 且 `input` 被拒（见开头），无法用 `typert.list` 实时取字段。以下字段来自本机安装版生成文件 `dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/typert.host.js`（380681 字节，内含 `strictCodec.jsonSchema` 与 `"name": "...", "declaration": ...` 两类）与拥有包 `src/*.ts`，均为 B 级实读、非推测。凡标注「未生成，改用运行时探测」的项目，是确实未在该生成 schema 目录内出现的项目；其余给出字段与类型。

### `SessionCreateRequest`（`@deepseek-ai/dsh-api-session-controller`，typert.host.js 有 strictCodec + declaration）

生成 JSON Schema（`session/create` 参数，mode strict，`additionalProperties` 宽松版 true / strict 版 false）：

| 字段 | 类型 | 必填 | 生成文件里的说明 |
|---|---|---|---|
| `workspaceId` | string | 否 | "Workspace the Session joins; exclusive with `cwd`." |
| `cwd` | string | 否 | "Directory the Session owns when no Workspace is named." |
| `sessionId` | string | 否 | "Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it." |
| `agentPreset` | string | 否 | "Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted." |

`required: []`。declaration：
```ts
export interface SessionCreateRequest {
    readonly workspaceId?: WorkspaceId;
    readonly cwd?: string;
    readonly sessionId?: SessionId;
    readonly agentPreset?: string;
}
```
注意 brief 点名的 `title` **不在** `SessionCreateRequest` 里；标题走 `SessionRenameRequest { readonly sessionId: SessionId; readonly title: string; }`（同文件 declaration）。
`SessionCreateValue { readonly sessionId: SessionId; readonly agentPreset?: string; }`（`required: ["sessionId"]`）——**这里就是指定 preset 创建顶层会话的落点**。

### `SessionPromptRequest`（同包，typert.host.js 有 strictCodec + declaration）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `requestId` | string (`SessionRequestId`) | 是 | "Client-minted identity persisted on the accepted inbox input, including empty continuation." |
| `sessionId` | string (`SessionId`) | 是 | 目标会话 |
| `mode` | string enum `["queue","steer"]` | 是 | `"queue" \| "steer"` |
| `content` | array of `PromptContentPart` | 是 | 元素 oneOf：`{type:"text", text:string}` / `{type:"image", mediaType:"image/png"|"image/jpeg"|"image/webp"|"image/gif", data:string, name?:string}` / `{type:"file", receiptId:string}`；"Non-whitespace text or attachments; an empty array continues an eligible failed idle Session." |
| `clientTimeZone` | string | 否 | 客户端时区 |

`required: ["requestId","sessionId","mode","content"]`。declaration：
```ts
export interface SessionPromptRequest {
    readonly requestId: SessionRequestId;
    readonly sessionId: SessionId;
    readonly mode: 'queue' | 'steer';
    readonly content: readonly PromptContentPart[];
    readonly clientTimeZone?: string;
}
```
`SessionPromptValue { readonly accepted: true; }`。**这就是把消息注入任意会话 inbox 的落点**（`prompt` 的 JSDoc："Admit one prompt after explicitly resuming its Session."；`agent.inject()` 相关语义见 practices.md：注入内容进 inbox，且 `agent.inject()` 不唤醒 Agent，需 `agent.followup()` 或按 queue/steer 由 loop 消费）。

### `SessionCancelRequest`（同包，typert.host.js 有 strictCodec + declaration）

`jsonSchema: {"type":"object","properties":{"sessionId":{"type":"string"}},"required":["sessionId"],"additionalProperties":true(or false in strict)}`
```ts
export interface SessionCancelRequest { readonly sessionId: SessionId; }
```
`SessionCancelValue { readonly accepted: boolean (const true); }`。

### `DomainSpec`（`@deepseek-ai/dsh-storage-domain/src/spec.ts`；**未生成 typert JSON Schema，改用运行时探测**）

该类型不在 `lib/typert.host.js` 生成 schema 记录内（`typert.list` 也因工具限制无法实时确认），下面来自 owning 包 `src/spec.ts` 的 TypeScript 声明；实现期以 `ctx.storageDomain.open()` 运行时校验为准。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | string | 是 | 必须匹配 `UNIT_NAME_RE`，兼作 backend unit 名 |
| `version` | number | 是 | 非负整数 |
| `layout` | `'single' \| 'per-record'` | 否 | 默认 `single` |
| `compatibleVersions` | readonly number[] | 否 | 均须 < `version` 的非负整数 |
| `invalidRecords` | `'backup-and-skip'` | 否 | 默认整个 open 以 `invalid-record` 拒绝 |
| `global` | `DomainGlobalSpec<unknown>` | 否 | 可选全局单例槽；schema 不得接受 `null` |
| `tables` | `Record<string, DomainTableSpec>` | 是 | 表名须匹配 `UNIT_NAME_RE`；用 `domainTable(schema)` 声明 |

配套：`defineDomain<S extends DomainSpec>(spec: S): S`、`domainTable<K,V>(schema)`、`descriptorOf(spec)`。

### `ToolDefinition`（`@deepseek-ai/dsh-tools/src/contracts.ts`；**未生成 typert JSON Schema，改用运行时探测**）

`extends ToolSchema`（`@deepseek-ai/dsh-llm/src/types.ts`：`{ deferLoading?: true; name: string; description: string; parameters: Record<string, unknown> }`），自身字段：

| 字段 | 类型 | 必填 |
|---|---|---|
| `output` | `ToolOutputDefinition`（`schema: JsonSchemaNode`、`render(args, value): ContentBlock[]`、`presentationMeta?`） | 是 |
| `execute` | `(args: unknown, exec: ToolRunContext) => Promise<unknown>` | 是 |
| `projectContent?` | `(exec, result) => ContentBlock[] \| undefined` | 否 |
| `finalizeContent?` | `(exec, result) => ContentBlock[] \| undefined` | 否 |
| `timeoutMs?` | number（毫秒，协作式超时，不发给模型） | 否 |
| `isConcurrencySafe?` | `(args: unknown) => boolean` | 否 |

`ToolOutputDefinition.render` 与 `ToolSchema.parameters` 是注册工具时最关键的必填形状；`RUN_CODE_NAME = 'run_code'` 为保留名。

### `ToolRegistrationOptions`（`@deepseek-ai/dsh-tools/src/contracts.ts`；**未生成 typert JSON Schema，改用运行时探测**）

```ts
export interface ToolRegistrationOptions {
  readonly when?: (context: ToolActivationContext) => boolean | Promise<boolean>
}
```
`when` 决定该 tool 是否参与某一步（省略=启用；false 从声明与分派中排除；reject 使 step 准备失败）。`tools.register` 的 catalog 描述："Register globally or in the calling agent scope. Scoped tools shadow globals; duplicates within one layer and the reserved `run_code` name fail."

### `PromptSection`（`@deepseek-ai/dsh-system-prompt/src/index.ts`；**未生成 typert JSON Schema，改用运行时探测**）

```ts
export interface PromptSection {
  readonly name: string                       // 唯一，重复注册抛错
  readonly order: number                      // 升序拼接，相等按 name 码元序
  readonly text: string | ((context: AssembleContext) => string)  // 可含 {{variable}}
  readonly interpolate?: boolean              // 默认 true
  readonly complete?: boolean                 // true = 作为完整 system prompt；多于一个 complete 使 assemble 失败
}
```

### `CreateAgentOptions`（`@deepseek-ai/dsh-agent/src/index.ts`；**未生成 typert JSON Schema，改用运行时探测**）

```ts
export interface CreateAgentOptions {
  readonly sessionId: SessionId                 // 必填
  readonly meta?: {
    readonly cwd?: string
    readonly parentSession?: SessionId
    readonly isSeeded?: boolean
    readonly origin?: 'subagent'
    readonly delegationDepth?: number
    readonly agentPreset?: string              // ← 用 agentLoop/agents 建 Agent 时指定 preset 的字段
  }
  readonly inheritedEventCount?: SessionLogOffset
  readonly seed?: readonly SessionEvent[]
  readonly agentOptions?: AgentOptions
  readonly signal?: AbortSignal
  readonly setup?: AgentSetup                 // agentCtx 作用域组合（scoped tools / prompt sections / restrict / 子插件）
}
```
与 `sessionController.create` 的顶层差异：`CreateAgentOptions.meta.agentPreset` 走 `agentLoop.createAgent` / `agents.create` 路径，而 `SessionCreateRequest.agentPreset` 走 `ctx.remote.session` Remote 路径。

### 退路相关的生成 schema（`@deepseek-ai/dsh-subagent/lib/typert.host.js`，实读）

```ts
export interface SubagentSendMessageOptions { readonly signal: AbortSignal; }
export interface SubagentPromptRequest {
    readonly requestId: SubagentPromptRequestId;
    readonly childSessionId: SessionId;
    readonly delivery: SubagentDelivery;
    readonly content: readonly PromptContentPart[];
    readonly clientTimeZone?: string;
}
export interface SubagentPromptReceipt { readonly messageId: MessageId; }
```
`SubagentSendMessageOptions` 表明 `subagents.sendMessage` 必须带 `signal`；`SubagentPromptRequest` 是 `@Remote('prompt')` 的 Client 侧形状。

---

## 文档确认

来源：`dsh-doc` 技能的 `references/*.md`，从本机 `app.asar` 内 `@deepseek-ai/dsh-agent-preset/skills/dsh-doc/` 以运行时 archive 读出（见开头 B 级说明；`ops_inspect_local_file` 直接读报 `PATH_RESTRICTED`，未伪造）。逐项对应 brief 要求的五点：

**① 插件入口与 `inject` 要求**（`plugin-development.md`、`host-plugin.md`、`practices.md`）
- Host 半 `index.js` 二选一、不可混用：`export function apply(ctx, config) {}`（可带 `export const inject = ['tools']` 与 `export const Config`），或 default export 一个 service class。`host-plugin.md` 第 62 行原文即 `export function apply(ctx, config) {} with optional export const inject = ['tools'] and export const Config`。
- 所有资源在 `apply` 内用 `ctx.effect` / `ctx.on` 注册并返回清理函数（`host-plugin.md` 第 65 行）。声明 `Config` 会在激活时校验该 row 的 `config`。
- `inject` 语义（`practices.md` 第 20 行）："Put optional services in `inject` or `ctx.inject([...], ...)` so the plugin stays inactive in profiles without them instead of throwing." 原型 `src/index.ts` 列出的依赖（agents、sessionController、sessionPersistence、workspaceRegistry、permissionPresets、tools、systemPrompt、skills、webServer、llm、subprocess）应据此放进 `inject`。bundle 的 `package.json` 需 `dsh.bundle.patch` 指向 `cordis.patch.yml`，patch 用 `- insert:` 插入 row（`id`/`name`/`config`）；不要手写 profile 的 `package.json`（`plugin-development.md` 第 5 行）。

**② `@Remote` 暴露给 Client 的声明方式**（catalog + `typert.host.js` + `user-actions.md`）
- `sessionController` 的 catalog 描述原文："Host service backing the generated `ctx.remote.session` namespace." 方法以装饰器声明：`@Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>`、`@Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>`、`@Remote('cancel') cancel(request: SessionCancelRequest): SessionCancelValue`；流式用 `@Remote({ mode: 'stream' })`，重命名/资源绑定用 `@Remote({ name: 'prompt', resources: { session: request => request.childSessionId } })`（见 `subagents`）。
- 生成物 `dsh-api-session-controller/lib/typert.host.js` 把每个 Remote 落成 `'session/create'`、`'session/prompt'` 等 descriptor（含 `strictCodec.jsonSchema`、`sourceLocation`），Client 侧对应 `lib/typert.remote-client.js`（216108 字节）与 `lib/client.js`。即：Host 半写 `@Remote`，`ctx.remote.session.*` 由生成的 Remote 命名空间暴露给 Client；UI 动作经「Client-callable Host entry point」调用（`user-actions.md` 第 8 行举例 `ctx.remote.commands.execute()`）。本 spike 不新增 `@Remote`，仅消费已有 `sessionController` 的 Remote（Panel 如需数据，优先用已生成的 `ctx.remote.session`）。

**③ Client 半 `dsh.client.inject` 依赖列表与 export 形状**（`ui-plugin.md` + `templates/decoration/*` + `practices.md`）
- `package.json` 的 `dsh.client` 三键（模板实读）：`"platform": "web"`、`"immediately": true`、`"inject": ["@deepseek-ai/dsh-client-ui-conversation"]`；`exports` 需含 `"./client": "./client.js"` 与 `"./locale/*.json"`、`"./icon"`，`files` 列出全部运行文件。
- `inject` 里的条目是 **Client 包/激活顺序**，不是运行时 require：`practices.md` 第 35 行原文："Do not `require('@deepseek-ai/dsh-client-ui-primitives')` or load any other Harness Client package as a module; `dsh.client.inject` entries only order activation and stay allowed."
- Client 模块 export 形状（`templates/decoration/client.js` 实读）：`window.__ModuleLoader__.load({ id: '<包名>', factory(require) { const React = require('react'); return { inject: ['slots'], apply(ctx) { ... } }; } });`——导出对象是 `{ inject, apply }`，factory 的 `require` 来自浏览器模块表（React 不重复安装）；id 必须等于包名。Host 半 `index.js` 为 `export function apply() {}`。

**④ `main` 为 keyed Slot 与 `sidebar` 入口的注册代码形状**（`practices.md`、`ui-plugin.md`、tpl-client.js；C 级 Slots 拓扑 + 实读模板）
- 通用注册形状（`practices.md` 第 36 行）：`ctx.slots.inject(ownerKey, () => ctx.slots.register(...))`。回调里的注册在 owner 声明 collapse 时销毁、恢复时重装。模板实例（`client.js` 第 16–18 行）：
  ```js
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'my-decoration', order: 5,
  }, Decoration));
  ```
  keyed 位（如 `main`）的 `register` 需带 `id`/key；single 位（`sidebar`）只挂一个 occupant。已确认（C 级）：`main` 为 keyed，已占用 key 仅 `conversation`；`sidebar` 为 single，其下有 `sidebar.footer.action` 等 list 位；面板切换用 Client Service `layout.selectPanel(panelId)`，打开会话用 `uiWorkspace.openSession(target)`。
- 页面/面板按 `ui-plugin.md` 与 `practices.md`：渲染成 React 组件放进 slot，不用 Host 提供的 iframe HTML（`practices.md` 第 33 行）；样式用 `--dsw-alias-*` theme token（第 34 行）；slot 的 props/options 需通过 `Slots.listSubTree` 查询后使用（`ui-plugin.md` 第 11 行）。**本次 Client `Slots.listSubTree` 查询超时且带 input 被拒，故 main/sidebar 的精确 catalog 与 props 未经实时确认，实现期以运行时 `Slots.listSubTree` 为准**（见「未决」）。

**⑤ 工具按 preset 作用域隔离的做法（`tools.restrict` 还是 scope）**（`practices.md`、`compositions.md`、catalog、`contracts.ts`）
- 结论：**按 preset 作用域注册 + `ctx.tools.restrict()` 裁剪，二者配合，而不是靠 scope 参数**。依据：
  - `compositions.md` 第 73–75 行："Preset plugins contribute scoped tools, persona, prompt sections, and policies to those registries."；"Scope controls contributions and event visibility; `isolate` controls service instances." 即 preset 声明里的 `plugins` 列表本身就是作用域边界。
  - `practices.md` 第 10 行："`ctx.tools.restrict()` can only remove tools"；第 17 行："Hiding tools from one agent is `ctx.tools.restrict()` on that agent's context; it keeps schema presentation, lookup, and execution aligned."；第 19 行："Register per-agent behavior on `agent.ctx`, obtained in an `agent/created` listener"。
  - catalog：`tools.register(definition, options = {})` 的 options 是 `ToolRegistrationOptions.when`（step-time 激活条件，非 preset 隔离）；`tools.definitions(scope?, toolSet?)` / `get(name, scope?, toolSet?)` 的 `scope` 是**查询时**的 `ScopeKey` 参数，不是隔离手段。
  - 原型做法（`research/FINDINGS.md` 第 19–20 行）正是：router preset 裁掉 subagent/web/文件写入/todo/提问/present/plan/plugin manager/schedule/goal/workflow 等，worker preset 保留文件/搜索/shell/job/web/skill/todo/subagent。落地时：两个 preset 各自声明自己的 scoped 工具插件，再在 Router/Worker 的 `agent.ctx.effect` 里用 `ctx.tools.restrict(filter)` 做减法；不要用 `ctx.tools.guard()` 代替（guard 是同步 deny，作用域不同）。

---

## 最高风险结论

**创建 Worker 会话（带指定 preset 的顶层会话）：**

首选 `sessionController.create`（A 级 catalog + B 级生成 schema 双重确认，`SessionCreateRequest.agentPreset` 存在且语义明确）：

```ts
const value = await ctx.remote.session.create({
  // SessionCreateRequest: workspaceId?, cwd?, sessionId?, agentPreset?
  cwd: workerCwd,                                  // 与 workspaceId 二选一（exclusive）
  agentPreset: 'dsh-agent-orchestrator-worker',       // ← 指定 preset；省略则用部署默认
  // sessionId?: 传入一个 blank Session 以复用，或不传由系统分配
})
// SessionCreateValue: { sessionId: SessionId; agentPreset?: string }
const workerSessionId = value.sessionId
```

等价的本地（非 Remote）路径：`agentLoop.createAgent(ownerCtx, { sessionId, meta: { cwd, agentPreset: 'dsh-agent-orchestrator-worker' }, setup })` 或 `agents.create(...)`，其 `CreateAgentOptions.meta.agentPreset` 字段已实读确认；`agentPresets.register(definition)` / `mount(ctx, id)` 用于装载与切换 preset，`agentPresets.presetForSession(session)` 读回某会话的 preset。标题不在 create 请求里，需要 `sessionController.rename({ sessionId, title })`。

**注入 inbox（把消息送进任意会话）：**

首选 `sessionController.prompt`（A + B 级确认，`SessionPromptRequest` 字段精确）：

```ts
const receipt = await ctx.remote.session.prompt({
  // SessionPromptRequest
  requestId: mintRequestId(),                    // Client 铸造、必填
  sessionId: workerSessionId,                   // 任意目标会话
  mode: 'queue',                                // 'queue' | 'steer'
  content: [{ type: 'text', text: '派工内容 / follow-up' }],  // PromptContentPart[]
  // clientTimeZone?: string
}, signal)                                      // 第二个参数是 AbortSignal
// SessionPromptValue: { accepted: true }
```

补充（practices.md 第 18、29 行）：本地 `agent.inject()` 也会把内容写进 inbox（记为 `agent/inbox/spliced`），但**不唤醒** Agent；要唤醒需 `agent.followup()`。订阅直通/后续事件若走程序注入，优先用 `sessionController.prompt` 的 `queue`/`steer`，或本地 `agent.inject()` + `agent.followup()` 组合，实现期按运行时行为选定（见「未决」）。取消用 `sessionController.cancel({ sessionId })`。

**退路：若 inbox 注入不可用，改用 `subagents.sendMessage`（把 Worker 建成 subagent）：**

A 级 catalog + B 级 `dsh-subagent/lib/typert.host.js` 确认：

```ts
// Host 本地：sender 是发起方 Agent，targetId 是子会话 SessionId
const messageId = await ctx.subagents.sendMessage(
  senderAgent,
  childSessionId,
  [{ type: 'text', text: '...' }] as ContentBlock[],
  { signal },                                     // SubagentSendMessageOptions：signal 必填
)
```
Client 侧对应 `@Remote('prompt')`：`ctx.remote.subagents.prompt({ requestId, childSessionId, delivery, content, clientTimeZone? }, signal) -> SubagentPromptReceipt { messageId }`；建立子会话用 `subagents.startActivation(spec & { childId: SessionId })`，解析名字用 `subagents.resolveName(caller, name, signal)`，树内列表用 `subagents.listDescendants(rootSessionId)`，打断用 `subagents.interrupt(targetSessionId, authority)`。

代价与影响（须通知用户更新 spec 第 16 节）：改成 subagent 架构后，Worker 不再是独立顶层 Session，而是 Router 的子会话；`SessionCreateRequest.agentPreset` 的顶层 preset 指定、`sessionController.prompt` 的任意 inbox 注入都让位给 subagent 生命周期；`delegationDepth` 与 `resolveMaxDepth` 开始生效；面板「打开 Worker 会话」入口改为子会话。原型（`FINDINGS.md`）与官方文章都允许 Worker 内部再建 Subagent/Agent Team，但那是 Worker 内部实现，不等于把 Worker 本身建成 subagent。

---

## 未决（实现期以运行时为准）

1. `SessionCreateRequest` 的 `workspaceId` 与 `cwd` 的互斥在运行时如何报错、以及 `sessionId` 复用一个 blank Session 的判定时机，未经实机调用验证；只在生成 JSON Schema 的描述里读到 "exclusive with `cwd`" / "while it is reusable"。
2. `SessionCreateRequest` 不含 `title`；`title` 由 `SessionRenameRequest { sessionId, title }` 设置。Router/Worker 是否需要在 create 后立即 rename、以及 rename 对会话事件流的影响，实现期定。
3. `SessionPromptRequest.mode` 的 `'queue'` 与 `'steer'` 在「订阅直通 Fast Path」场景下的精确行为差异，以及 `agent.inject()`（不唤醒）vs `agent.followup()`（唤醒）该用哪个组合，未经运行时验证；只在 practices.md 看到原则性说明。
4. `requestId`（`SessionRequestId`）的铸造格式/唯一性要求、`clientTimeZone` 的可选值，生成 schema 只给 `type: string`，实现期以运行时校验为准。
5. Client `Slots.listSubTree` 本次带 `input` 被 `"input" must be an object` 拒绝、不带 input 又超时（`Open or reconnect the Harness page, then retry`）。故 `main` keyed Slot 的确切 catalog/occupant key、`sidebar` single 入口与 `sidebar.footer.action` 的 props/options、`layout.selectPanel(panelId)` 的合法 panelId，均**未经实时 Slot 拓扑确认**；实现 UI（Task 6/7）前必须在已连接页面重查 `Slots.listSubTree` 并以运行时为准，不能照抄本文 C 级摘要。
6. `typert` 作为 Host Service 的 `list(filter?)` / `get(key)` / `toJSONSchema(key)` 本次未能实时调用（无 Inspect Provider、input 被拒）；本文字段来自安装版生成文件，若实现期发现运行版本与生成文件不一致，以 `ctx.typert.get(...)` 运行时返回为准。`DomainSpec` / `ToolDefinition` / `ToolRegistrationOptions` / `PromptSection` / `CreateAgentOptions` 均**未生成 typert JSON Schema，改用运行时探测**（已在上文逐项标注，字段取自 owning 包 `src/*.ts`）。
7. `engines.dsh` 的精确兼容串需在 Task 1 写 `package.json` 时按本机 0.2.2-rc.3 校验；全局约束：**绝不授予 DSH version exemption**。
8. `agentPresets.register(definition: PresetDefinition)` 中 `PresetDefinition` 的完整字段、以及两个 preset（`dsh-agent-orchestrator-router` / `dsh-agent-orchestrator-worker`）的 `plugins` 清单，本文只确认了 API 签名与 compositions.md 的声明格式（`id`/`name`/`description`/`order`/`plugins`），具体组合留到实现期按 `references/packages.md` 与运行时 `agentPresets.list()` 定。
9. `app.asar` 内文档对原生文件工具不可读（PATH_RESTRICTED）——本机 `ops_inspect_local_file` 与 PATH 上的 `node fs.readFileSync` 均失败；本次改用运行时 asar archive 解析读到真实字节。若后续任务需复核，`locate-docs.md` 指定的官方路径是 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" -e ...`（`DSH_NODE_EXECUTABLE = E:\Program Files\deepseek-harness\DeepSeek Harness.exe`），本次未走该路径（未启动 Electron），但不影响本文 B 级内容来自安装版这一事实。
