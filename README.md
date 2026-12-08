# SJTUFormer (`sjtu-form`)

面向 **AI Agent 与脚本自动化** 的上海交通大学「交我办」(`my.sjtu.edu.cn`) 与 **InfoPlus 表单引擎** (`form.sjtu.edu.cn`) TypeScript CLI 及核心 SDK。

基于对两套系统 OAuth2 会话隔离、InfoPlus 渲染树、`suggest` / `fieldChanging` / `save` / `doAction` 客户端协议的完整实测与逆向构建，具备**零运行期第三方依赖**、**上下文极简蒸馏**（把 ~550 KB 表单负载压成结构化 JSON）以及**默认只读 / 强制预演安全闸**特性。

---

## 核心特性

- **双域会话严格隔离**：门户 (`my.sjtu.edu.cn`) 与表单引擎 (`form.sjtu.edu.cn`) 独立管理 Cookie Jar 与 `csrfToken`；原样保留 `JSESSIONID` 的 `.tomcatXXXX` 粘性节点后缀与 `keepalive` 前导单引号，避免“掉节点/莫名其妙登录失败”。
- **三种凭证接入方式**：
  1. **CDP 一键登录 (`auth login`)**：自动拉起独立 `--user-data-dir` 的 Chrome/Edge，扫码完成一次 jaccount 登录即可自动捕获两个域的原始 Cookie 写入 `.sjtu-cookies.json`（已被 `.gitignore` 忽略）。
  2. **环境变量导入**：`SJTU_MY_COOKIE` / `SJTU_FORM_COOKIE` / `SJTU_API_COOKIE` 或分拆变量。
  3. **Cookie 文件导入**：支持 JSON、浏览器导出的 Netscape `cookies.txt` 与 `.env` 格式（通过 `--cookie-file` 或 `SJTU_COOKIE_FILE`）。
- **Branded ID 防混用**：在类型与运行期严格区分 `StepId`（来自门户 `task.uri`）、数字 `EntryId`（供 `/progress` 使用，传 UUID 会触发误导性 `10005 ACCESS_DENIED`）与 `InstanceId`（UUID）。
- **动态视图编译与条件求值**：内置无 `eval` 的递归下降 `$field` 表达式求值器，解析 `views` 中的 `visible` / `rowVisible` / `readOnly` / `validation` / `dataSource` 规则，过滤审批占位与隐藏分支，消灭 `fields.notNull` 满屏假阳性。
- **完整读写与安全闸**：
  - 全量只读链路：`todo` / `doing` / `completed` / `cc` / `process` / `show` / `fields` / `history` / `suggest` / `probe`。
  - 预演与联动：`fill --dry-run` 自动解析中文码表标签（内嵌码表 + `suggest`）、编码上海时区 Unix 秒级日期与重复组下标行，可选调用 `fieldChanging` 重算服务端联动并输出字段 `diffs`。
  - 受控写入（`save` / `submit` / `upload`）：绑定短命 `RenderSession`（防 `timestamp` 过期），经过 `PreflightGate`（核对 `progress` 当前激活节点、`permission.executable`、必填校验与 `--yes` 强制确认），并将脱敏变更记录写入本地 JSONL 审计日志。

---

## 环境要求与安装

- **Node.js >= 22.0.0**（推荐使用 Node 24，原生支持 `fetch`、`WebSocket` 与 `node:test`）

```bash
git clone https://github.com/HashBrowns-fries/SJTU_Former.git
cd SJTU_Former
npm install
npm run build
```

可选全局链接为 `sjtu-form` 命令：
```bash
npm link
```

---

## 快速开始

### 1. 登录并获取双域 Cookie

**方式 A：CDP 浏览器自动捕获（推荐）**
```bash
node dist/src/cli/index.js auth login
```
执行后会打开一个带独立配置目录（`~/.config/sjtu-form/cdp-profile`）的 Chrome/Edge 窗口，你正常扫码完成 jaccount 登录后，工具会自动完成 `my.sjtu.edu.cn` 与 `form.sjtu.edu.cn` 两次握手，将原始 Cookie 保存至当前目录的 `.sjtu-cookies.json`。

**方式 B：通过环境变量传入（PowerShell）**
```powershell
$env:SJTU_MY_COOKIE = "JSESSIONID=...; keepalive='..."
$env:SJTU_FORM_COOKIE = "JSESSIONID=....tomcat8m66; keepalive='..."
```

**方式 C：通过 JSON Cookie 文件传入（`--cookie-file` 或 `SJTU_COOKIE_FILE`）**
```json
{
  "my.sjtu.edu.cn": "JSESSIONID=...; keepalive='...",
  "form.sjtu.edu.cn": "JSESSIONID=....tomcat8m66; keepalive='..."
}
```

### 2. 验证会话与查看待办

```bash
# 离线检查 Cookie 配置健康度（绝不打印明文凭证）
node dist/src/cli/index.js auth check --json

# 线上验证两域登录态是否有效
node dist/src/cli/index.js auth check --verify --json

# 列出我的待办 / 在办 / 已办 / 抄送
node dist/src/cli/index.js todo --json
node dist/src/cli/index.js doing --json
node dist/src/cli/index.js completed --json
node dist/src/cli/index.js cc --json
```

### 3. 查看表单结构、退回意见与码表

```bash
# 查看表单概览、权限、可用动作、缺失必填项与全部审批退回意见
node dist/src/cli/index.js show 41090368 --json

# 精准筛选当前步骤字段（避免直接把 548 KB 原始 JSON 塞进 Agent 上下文）
node dist/src/cli/index.js fields 41090368 --editable --json
node dist/src/cli/index.js fields 41090368 --missing --json
node dist/src/cli/index.js fields 41090368 --search "出访" --json

# 单独查看流转历史（progress remarks[] + 表内审批意见字段）
node dist/src/cli/index.js history 41090368 --json

# 查询下拉框/建议器码表（传入 --field 自动反查字段 UUID 与 codeType）
node dist/src/cli/index.js suggest 41090368 --field fieldScheduleCity --prefix "萨" --json
node dist/src/cli/index.js suggest 41090368 --code icaeCountry --prefix "德" --json
```

### 4. 填写预演（Dry-Run）与受控写入

```bash
# 默认只读预演：自动解析码表、编码日期/重复行、校验可编辑性与必填项并输出 diff
node dist/src/cli/index.js fill 41090368 \
  --set "fieldCountry[0]=德国" \
  --set "fieldLeaveChinaDate=2027-02-26" \
  --set "fieldScheduleContent[0]=前往萨尔大学报到" \
  --dry-run --json

# 如需同时触发服务端联动（fieldChanging）
node dist/src/cli/index.js fill 41090368 --patch patch.json --linkage --dry-run --json

# 生成可视化表格 Viewer（还原原表布局、高亮预提交状态与 Diff、默认留存至 ~/.config/sjtu-form/snapshots/）
node dist/src/cli/index.js view 41090368 --patch patch.json --linkage --open
# 或基于已保存的原始 render.json 离线生成留存视图：
node dist/src/cli/index.js view --raw raw-41090368.json --patch patch.json --out preview.view.html

# 保存草稿（必须显式传 --yes；会先经过 RenderSession 新鲜度与 PreflightGate 校验）
node dist/src/cli/index.js save 41090368 --patch patch.json --yes --json

# 上传附件（FineUploader multipart 协议，返回可直接填入表单的 infoPlusFile JSON）
node dist/src/cli/index.js upload 41090368 --field fieldAttachmentFile --file ./doc.pdf --yes --json

# 正式提交动作（不可撤回操作，强制要求 --yes，缺省直接被拒绝并返回退出码 4）
node dist/src/cli/index.js submit 41090368 --action 145 --patch patch.json --yes --json
```

### 5. CDP 网络抓包探针（调试扩展用）

```bash
# 监听浏览器中真实的 suggest / fieldChanging / attachment 请求并自动脱敏 csrfToken 后落盘
node dist/src/cli/index.js probe 41090368 --endpoints suggest,fieldChanging --out captures.json
```

---

## AI Agent 集成规范

- **自描述能力清单**：运行 `sjtu-form capabilities --json` 可直接获取全部 17 个子命令、参数签名、是否只读及退出码枚举。
- **统一 JSON 信封**：任意命令追加 `--json`（或设置环境变量 `SJTU_FORM_OUTPUT=json`）：
  - 成功：`{ "ok": true, "command": "...", "data": ..., "warnings": [...] }`
  - 失败：`{ "ok": false, "command": "...", "error": { "code": "...", "message": "...", "exitCode": 3, "hint": "...", "retryable": false } }`
- **语义化退出码**：
  - `0`：成功（注意检查 `warnings[]`，门户 `errno: 9999` 部分聚合超时会以警告返回而不会中断主数据）
  - `1`：API 错误或网络故障
  - `2`：CLI 参数或输入校验错误
  - `3`：缺少 Cookie 或登录态已失效（拦截到 `302` 登录跳转或 `USER_LOGIN_REQUIRED`）
  - `4`：权限拒绝或安全闸拦截（`10005 ACCESS_DENIED`、`executable=false`、缺少 `--yes` 确认）

---

## 项目结构

```text
src/
├─ domain/       # Branded IDs、强类型错误体系与退出码、Portal/InfoPlus 数据模型
├─ auth/         # 分域 RawCookieJar（脱敏/健康检查）、Env/文件加载器、CDP 登录器
├─ client/       # OriginHttpClient（禁重定向/10091单飞重试/addFormParam）、PortalClient、InfoPlusClient、AttachmentClient
├─ core/         # 无 I/O 纯核心：表达式求值器、views 编译器、ValueCodec、CodeResolver、HistoryMerger、RenderSession
├─ workflows/    # read / plan (fill --dry-run) / write (PreflightGate + 脱敏审计日志)
├─ probe/        # CDP 网络抓包与脱敏夹具生成
└─ cli/          # AI-Agent CLI 入口与格式化输出
tests/           # 离线单测套件（node:test + mock fetch）
docs/            # 架构与演进路线文档
```

---

## 运行测试

```bash
npm run typecheck
npm test
```

所有单测完全离线运行（基于 `node:test` 与 mock `fetch`），不会对线上在办单产生任何写操作。详情架构说明参见 [docs/architecture.md](docs/architecture.md)。
