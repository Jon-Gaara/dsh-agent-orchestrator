# 发布流程

本文件记录 `dsh-agent-orchestrator` 的发布步骤，以及本机网络环境下的已知障碍。
命令都在仓库根目录执行。

---

## 0. 发布前检查

```bash
pnpm typecheck                 # tsc --noEmit
node node_modules/vitest/vitest.mjs run --pool=threads
pnpm build                     # 两半：lib/index.mjs + lib/client.js
```

三条都必须通过。**不要**用 `pnpm exec tsdown` 代替 `pnpm build`：

> `tsdown` 只构建 **Host 半边**。`lib/client.js`（浏览器半边）由
> `scripts/build.mjs` 的第二阶段产出。只用 tsdown 会让 `lib/client.js` 保持旧版或不存在，
> 而 `pnpm check` 全绿也发现不了。

`package.json` 的 `build` 已指向 `node scripts/build.mjs`，所以直接 `pnpm build` 就是完整的。

### 确认两半都在

```bash
ls -l lib/index.mjs lib/client.js
grep -c "__ModuleLoader__" lib/client.js    # 必须 ≥ 1
```

`lib/client.js` 必须是 **classic IIFE**，不能有顶层 `export`：

```bash
head -c 200 lib/client.js       # 不应出现 export
```

---

## 1. 版本号

遵循语义化版本：

| 改动 | 版本 |
|---|---|
| 破坏性（配置项改名、存储单元变更、预设 id 变更） | major |
| 新功能（新工具、新面板动作） | minor |
| 修复、文档 | patch |

**注意**：改预设 id、存储单元名、包名属于**破坏性** —— 已存在的会话和已保存的任务会读不到。

---

## 2. 检查包名是否可用

发布前确认 npm 上还没有同名包：

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://registry.npmjs.org/dsh-agent-orchestrator
```

- `404` = 可用
- `200` = **已被占用**，必须改名

> 本插件原名 `dsh-router-worker`，正是因为 npm 上已存在同名包（他人发布）才改名。
> 当时 `dsh-orchestrator`、`dsh-super-agent`、`dsh-conductor`、`dsh-orchestra`、`dsh-hive` 也都被占用。

改名时要同步修改的标识（漏一个就会出现"功能正常但面板空白""数据读不到"这类问题）：

| 位置 | 值 |
|---|---|
| `package.json` `name` | 包名 |
| `cordis.patch.yml` entry `id` | 插件 entry id |
| `cordis.patch.yml` 两个预设 `id` | `<名>-router` / `<名>-worker` |
| `src/config.ts` | `routerPreset` / `workerPreset` 默认值（必须与上一条一致） |
| `src/core/store-domain.ts` | 存储单元名（**改了会丢任务数据**） |
| `src/client.ts` | `window.__ModuleLoader__.load({ id })` |
| `src/client/locale.ts` | `LOCALE_NS` |
| `src/host/panel-route.ts` | `PANEL_ROUTE_PATH` |
| `src/core/debug.ts` | 日志文件名 + `DSH_*_DEBUG` 环境变量 |

不需要改：`dsrw-` CSS 前缀、面板 id `super-agent`（内部标识）。

---

## 3. 检查打包内容

```bash
npm pack --dry-run
```

**必须逐条看文件清单**，确认：

- ✅ 有 `lib/index.mjs`、`lib/client.js`、`cordis.patch.yml`、`prompts/*.md`、`locale/*.json`、`icon.svg`、`README.md`、`LICENSE`
- ❌ 没有 `tasks/`（Worker 的工作目录）、没有 `docs/superpowers/`（开发过程文档）、没有日志、没有 `node_modules`

> `files` 里写 `"docs"` 会把 `docs/superpowers` 的 116 KB 开发文档一起打进包。
> 现在只列 `docs/DETAIL.md` 和 `docs/preview.svg`。

包体积参考：约 120 KB（打包）/ 425 KB（解包）/ 14 个文件。

---

## 4. 发布到 npm

### 4.0 先确认 registry

本机 `~/.npmrc` 的 `registry` 指向 **淘宝镜像** `registry.npmmirror.com`，它**只读、不能发布**。
所有发布命令都必须显式指定官方 registry：

```bash
npm publish --registry=https://registry.npmjs.org/
```

不要为此改全局 registry —— 那会让日常安装变慢。

### 4.1 npm 12 走 staged publishing（关键）

npm ≥ 12 的 `npm publish` **不会直接上线**，而是：

```
npm stage publish .        → 上传，状态 validating（约 2-5 分钟自动审核）
npm stage list             → 等 status 变成 staged
npm stage approve <id>     → 批准（这一步才要求 2FA）
```

**第一步不需要 2FA**，所以可以把"发布"和"证明身份"分开做：

```bash
cd <repo>
npm stage publish . --registry=https://registry.npmjs.org/
npm stage list --registry=https://registry.npmjs.org/    # 记下 id
```

等 `status: staged`（不是 `validating`）后再批准：

```bash
npm stage approve <stage-id> --registry=https://registry.npmjs.org/
```

> 早批准会得到
> `409 ... can't be approved yet because automated review hasn't finished`。
> 这不是配置问题，等几分钟重试即可（实测约 4 分钟）。

### 4.2 没有 OTP 时怎么过 2FA

approve 要求 2FA。若手上没有验证器，npm 提供**浏览器认证**：

```
npm error code EOTP
npm error Open this URL in your browser to authenticate:
npm error   https://www.npmjs.com/auth/cli/…
```

在**自己的终端**运行 approve 会打印完整链接（在别人那里会被脱敏成 `***`）。
按回车打开，用已登录的 npm 会话确认，命令会自动继续 —— **不需要手输 6 位码**。

为什么不能把 OTP 转给别人代发：OTP 只有 30 秒，消息往返通常就过期了（`EOTP`）。

### 4.3 版本号被卡死时只能 bump

如果之前有一次发布在中途失败（例如卡在 2FA），npm 会**记住这个版本号**：

```
npm error 409 Conflict - Cannot stage previously published version "1.0.0"
```

但 registry 上又查不到该版本（`npm view pkg@1.0.0` → 404）。这种情况下**无法重发同一个版本号**，
只能升版本（本项目就是因此从 1.0.0 改为 1.0.1 发布的）。

判断依据：

```bash
npm view <pkg> versions --registry=https://registry.npmjs.org/
npm view <pkg>@<version> version --registry=https://registry.npmjs.org/   # 404 = 不存在
```

两者矛盾的组合（registry 没有、却拒绝 stage）就是"版本号已被提交过"。

### 4.4 token 与 2FA 的关系

| 做法 | 能否发布 |
|---|---|
| Classic token（Publish / Read-only） | ❌ `403 ... Two-factor authentication ... required` |
| Classic token（**Automation**） | ⚠️ 正在被 npm 限制 |
| Granular token + **Bypass 2FA** | ⚠️ 同上，但眼下通常可用 |
| 一次 OTP，或浏览器认证 approve | ✅ 推荐 |

npm 正在收紧 bypass-2FA token 对**直接发布**的授权（见 npm 的 *gat-bypass2fa-deprecation*），
所以首选路径是：**staged publish（无需 2FA）→ 浏览器认证 approve（实时 2FA）**。

### 4.5 发布后验证

```bash
npm view dsh-agent-orchestrator version   --registry=https://registry.npmjs.org/
npm view dsh-agent-orchestrator dist-tags --registry=https://registry.npmjs.org/
```

**不要只看 `npm view` 就放心** —— 从 registry 下载真实包并检查：

```bash
mkdir -p /tmp/v && cd /tmp/v
npm pack dsh-agent-orchestrator@<version> --registry=https://registry.npmjs.org/
tar -xzf *.tgz
node -e "
const p=require('./package/package.json');
const fs=require('fs');
console.log(p.name, p.version);
console.log('patch :', fs.existsSync('package/cordis.patch.yml'));
console.log('host  :', fs.existsSync('package/lib/index.mjs'));
console.log('client:', fs.existsSync('package/lib/client.js'));
"
```

第一次发布时 `dist-tags.latest` 可能是 `0.0.0-stage`（staged 流程的占位），
approve 之后才指向真实版本 —— 看到 `0.0.0-stage` 就说明还没批准完。

**注意**：`private: true` 会让 `npm publish` 直接失败，发布前确认它已被移除。

---

### 4.6 撤销一个已 stage 的版本

stage 之后又决定不发：

```bash
npm stage reject <stage-id> --registry=https://registry.npmjs.org/
```

**reject 同样要 2FA**（浏览器认证）。如果暂时不想处理，留着也没有副作用：
staged 版本**不进 registry**，`dist-tags.latest` 不动，npm 过期后自动清理。

但要注意：**被 stage 过的版本号将来可能无法重新 stage**（与 4.3 的
`Cannot stage previously published version` 同类）。想彻底避开，就跳过这个号、
直接发下一个（本项目 1.0.2 曾 stage 后撤回，若将来要发应使用 1.0.3）。

---

## 5. 推到 GitHub 并打 tag

```bash
git add -A
git commit -m "chore: release v1.0.0"
git push origin main
git tag -a v1.0.0 -m "dsh-agent-orchestrator 1.0.0"
git push origin v1.0.0
```

### 本机网络限制（重要）

这台机器访问 `github.com` 的 **HTTPS 时通时不通**（TLS 握手被干扰，表现为
`curl: (28) Operation timed out` 或 `Could not connect to github.com:443`）。
而 `api.github.com` 和 `ssh.github.com:443` 一直稳定。

三条应对：

**a) `gh auth login` 会失败** —— 它走 `github.com/login/device/code`。不要浪费时间重试。

**b) 用 SSH over 443 推送**（最稳）

`~/.ssh/config` 已配置：

```
Host github.com
  HostName ssh.github.com
  Port 443
  User git
```

把 `~/.ssh/id_ed25519_github.pub` 加到 https://github.com/settings/keys，
remote 设为 `git@github.com:Jon-Gaara/dsh-agent-orchestrator.git` 即可。

**c) 用 token 一次性推送**（git 连不上时的备选）

```bash
TOKEN=$(tr -d ' \r\n' < ~/.dsh/.gh-token)
git -c http.sslBackend=schannel push \
  "https://x-access-token:$TOKEN@github.com/Jon-Gaara/dsh-agent-orchestrator.git" main:main
```

**不要把 token 写进 `git remote`** —— 它会留在 `.git/config` 里。

**d) tag 推不上去时，用 API 创建**

```bash
SHA=$(git rev-parse HEAD)
TOKEN=$(tr -d ' \r\n' < ~/.dsh/.gh-token)

# 注释 tag 对象
OBJ=$(curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/Jon-Gaara/dsh-agent-orchestrator/git/tags \
  -d "{\"tag\":\"v1.0.0\",\"message\":\"release v1.0.0\",\"object\":\"$SHA\",\"type\":\"commit\"}" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).sha))")

# tag ref
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/Jon-Gaara/dsh-agent-orchestrator/git/refs \
  -d "{\"ref\":\"refs/tags/v1.0.0\",\"sha\":\"$OBJ\"}"
```

用 API 建完 tag 后，本地那个同名 tag 是**另一个对象**，`git fetch` 时会冲突。删掉本地那个：

```bash
git tag -d v1.0.0
```

### 创建仓库（首次发布）

```bash
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/user/repos \
  -d '{"name":"dsh-agent-orchestrator","description":"...","private":false}'
```

Token 需要 `repo` scope。**上传 SSH 公钥需要额外的 `admin:public_key`** —— 只给了 `repo`
时 `POST /user/keys` 返回 404（不是 403）。

---

## 6. 上架 DSH 插件市场

市场的索引是**人工精选**的，不会自动抓取 npm。发布后需要到市场提交。

市场卡片的内容来自包内 `locale/*.json` 的 `meta`：

```json
{
  "meta": {
    "title": "Agent Orchestrator",
    "description": "……"
  }
}
```

- `meta.description` 要说明：做什么、怎么用（写出精确的 UI 标签）、新增了什么、
  已知限制、关掉之后会怎样
- **不要**为了预览而声明 `meta.detail` 指向一份多段文字的文档 —— 规范要求详情文档
  只有一行图片，其余内容属于 `meta.description`。不声明时市场回退到 README

`meta` 不是面板字符串。`locale.ts` 会把字符串值筛进 `en` / `zh`，
`meta` 单独导出为 `marketMeta`；两者的一致性有测试守着。

---

## 7. 发布后

- [ ] 吊销本次使用的 GitHub / npm token
- [ ] 删除 `~/.dsh/.gh-token`、`~/.dsh/.npm-token`
- [ ] 确认 `npm view <name>` 与 GitHub 上的 tag 一致
- [ ] 如果改过预设 id 或存储单元名：在 README 的「已知限制」里说明旧数据/旧会话的影响

---

## 附：本机验证用命令

```bash
# 完整检查
pnpm typecheck && node node_modules/vitest/vitest.mjs run --pool=threads && pnpm build

# 打包并解包检查
npm pack --pack-destination /tmp/verify && cd /tmp/verify && tar -xzf *.tgz
node -e "const p=require('./package/package.json'); console.log(p.name, p.version, !!p.dsh.bundle)"

# 安装到当前 profile（改了 prompts/*.md 必须重装：file: 依赖是拷贝，不是软链）
dsh plugin install file:/path/to/dsh-agent-orchestrator
```