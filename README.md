# feishu-direct（v1.3.0 · TypeScript + Bun · 零外部运行时依赖）

免 AppID 直连本机浏览器飞书会话的轻量级命令行工具（纯 HTTP 云文档块级读写 + 多维表格 CRUD + 评论读写/点赞 + 全 JSON 契约 + 离线自省），安装后命令为 `feishu`，**零开放平台 AppID / 审核配置，零第三方运行时依赖**。

## 定位与使用边界（请先读）

- **这是「个人会话复用」工具，不是开放平台 SDK**：所有请求都使用你本机浏览器里**已登录的本人账号会话**（Cookie + CSRF），因此能读写的范围 **完全等于** 该账号在飞书里本身的可见/可编辑权限——它不绕过任何权限校验，也不会提权。
- **仅用于操作你本人有权访问的内容**：请勿用于读取、导出、修改他人未授权的内容，或任何违反你所在组织飞书使用规范的行为；因使用方式或账号权限导致的合规责任由使用者自行承担。
- **依赖非公开内部接口**：`/space/api/...`、`rce/messages` 等均为飞书 Web 端内部接口，并非官方对外承诺的 API，**随时可能变更或失效**；升级报错时请对照 [docs/api-notes.md](docs/api-notes.md) 重新抓包核对字段。
- **Cookie 仅存本机**：登录态 Cookie 由本机 CDP 从浏览器 `Storage.getCookies` 读取，按 `0o600` 写入 `~/.feishu-cli/cookies.json`，不上传任何服务器、不内置任何远端服务。
- **已知限制**：正文实时协同走 WebSocket（protobuf）不在支持范围；云文档内嵌 `sheet` / `bitable` 卡片等需二次生成服务的特殊块类型尚未支持（独立多维表格已通过 `feishu base` 完整支持）；接口变更或飞书前端版本升级可能造成短时不可用。

## 架构职责

- **纯 HTTP 业务层（[src/api_client.ts](src/api_client.ts)、[src/bitable.ts](src/bitable.ts)、[src/doc_import.ts](src/doc_import.ts)、[src/rich_text.ts](src/rich_text.ts)）**：全部云空间查询、云文档块级读写、原生 Markdown 导入/替换、评论读写/回复/点赞、多维表格读写/CSV 与 JSON 批量导入导出、文档体检、媒体无损下载与上传均走飞书内部 HTTP 接口，不渲染浏览器 UI。
- **极简 CDP 底座（[src/daemon.ts](src/daemon.ts)、[src/cdp_client.ts](src/cdp_client.ts)、[src/shot.ts](src/shot.ts)）**：仅负责从 Chrome 静默读取/刷新 `httpOnly` 登录态 Cookie（`Storage.getCookies`）与 `feishu doc shot` 页面渲染视觉截图验收。

## 30 秒上手（新用户 3 步跑通）

- **前置要求**：本机已登录飞书的 Chromium 系浏览器（支持 **Chrome / Chrome Canary / Edge / Brave / Arc**，跨 macOS / Linux / Windows 自动探测）；首次编译安装需 [Bun](https://bun.sh/) >= 1.2（编译成单文件后运行不再依赖仓库路径）。

### 第 1 步：一键安装

```bash
# 方式 A：单行远程一键安装（自动编译单文件独立可执行程序到 ~/.local/bin/feishu，推荐普通用户）
curl -fsSL https://raw.githubusercontent.com/SNKK2/feishu-direct/main/install.sh | bash

# 方式 B：克隆源码后本地安装（--mode link 为开发态软链接，改源码即时生效）
git clone https://github.com/SNKK2/feishu-direct.git
cd feishu-direct
./install.sh                # 编译安装独立单文件二进制
# ./install.sh --mode link  # 或开发态软链接安装
```

### 第 2 步：在浏览器开启远程调试（仅需一次）

1. 在 Chrome / Edge / Brave 地址栏打开：`chrome://inspect/#remote-debugging`，勾选启用远程调试。
2. 在同一浏览器登录飞书（打开任意一篇飞书云文档或多维表）。

### 第 3 步：一键初始化并开始使用

```bash
# 自动探测浏览器 → 拉起单连接保活 daemon（浏览器弹框点一次「允许」）→ 验证身份与租户域名
feishu init

# 验证就绪后，即可畅通使用全部纯 HTTP 命令
feishu base list --raw
feishu api whoami
feishu help
```

> 遇到环境问题可随时运行 `feishu status` 体检；若使用非默认浏览器 Profile，可通过环境变量 `FEISHU_CHROME_PORT_FILE` 显式指定 `DevToolsActivePort` 路径。

## 常用命令速查

```bash
# 1. 初始化、环境体检与离线自省（查看 4 大域 daemon / api / doc / base 与精确参数 Schema）
feishu init                         # 一键初始化与登录态验证（别名 feishu login / setup）
feishu status                       # 体检浏览器远程调试、daemon 与 Cookie 缓存
feishu daemon start | status | stop | restart
feishu help
feishu help doc
feishu help base
feishu describe base records
feishu describe doc import

# 2. 纯 HTTP 云空间查询
feishu api whoami
feishu api tree --out ./inventory.json
feishu api share
feishu api trash

# 3. 纯 HTTP 文档读写、评论读写/点赞、体检、导图与原生 Markdown 导入/替换
feishu doc new      --title "新文档"
feishu doc import   --title "接口文档" --file ./api.md                    # 新建并原生块级导入
feishu doc import   "https://xxx.feishu.cn/docx/TOKEN" --file ./api.md --replace  # 保留原 URL 原地重写
feishu doc audit    "https://xxx.feishu.cn/docx/TOKEN"                    # 排版与结构健康度体检
feishu doc comments        "https://xxx.feishu.cn/docx/TOKEN" [--scope open] [--raw]                 # 读取划词/全文/已解决评论、回复与点赞统计
feishu doc comment-add     "https://xxx.feishu.cn/docx/TOKEN" --text "评论内容" [--quote "引用原文"] # 添加全文/局部引文评论
feishu doc comment-reply   "https://xxx.feishu.cn/docx/TOKEN" --comment CID --text "回复内容"        # 回复指定评论（别名 doc reply）
feishu doc comment-react   "https://xxx.feishu.cn/docx/TOKEN" --comment CID [--emoji like] [--remove] # 评论点赞/取消点赞（别名 doc like，也可传 --reply RID）
feishu doc comment-resolve "https://xxx.feishu.cn/docx/TOKEN" --comment CID [--reopen]               # 标记评论已解决/重新打开
feishu doc media    "https://xxx.feishu.cn/docx/TOKEN" --out-dir ./assets # 无损下载原图与附件
feishu doc blocks   "https://xxx.feishu.cn/docx/TOKEN"
feishu doc text     "https://xxx.feishu.cn/docx/TOKEN" --raw --out ./doc.txt
feishu doc write    "https://xxx.feishu.cn/docx/TOKEN" --block BID --mode rich --text "**字段**：`data.uid`"
feishu doc write    "https://xxx.feishu.cn/docx/TOKEN" --block BID --mode insert --pos 3 --text "插入"
feishu doc rename   "https://xxx.feishu.cn/docx/TOKEN" --title "改名"
feishu doc rm       "https://xxx.feishu.cn/docx/TOKEN"

# 4. 纯 HTTP 细粒度块级编辑（失败自动回滚占位块）
feishu doc heading  <url> --text "标题" --level 2 [--folded]
feishu doc list     <url> --kind ordered --seq 1 --text "**配置**：填写 `hookUrl`"
feishu doc divider  <url>
feishu doc quote    <url> --container --text "引用容器内容"
feishu doc callout  <url> --text "注意" --theme blue --emoji 📘
feishu doc addblock <url> --text "**正文**含 `inlineCode`"
feishu doc rmblock  <url> --block BID
feishu doc table    <url> --data "表头1,表头2;值1,值2" --widths 150,550
feishu doc code     <url> --text 'console.log("hi")' --lang TypeScript
feishu doc image    <url> --file ./diagram.png --width 740
feishu doc file     <url> --file ./spec.yaml
feishu doc style    <url> --block BID --styles bold,italic,underline
feishu doc color    <url> --block BID --color "rgb(245,74,69)" --bg "rgb(255,245,184)"
feishu doc align    <url> --block BID --to center
feishu doc prop     <url> --block BID --key folded --to true
feishu doc type     <url> --block BID --to bullet|ordered|todo|quote|code|heading1..9|text
feishu doc done     <url> --block BID --to true

# 5. 纯 HTTP 飞书多维表格（base / bitable）读写、结构管理与 CSV/JSON 导入导出
feishu base list [--scope all|mine|shared] [--raw]                         # 列出名下与共享可见多维表
feishu base new  --title "项目台账"                                         # 新建多维表
feishu base tables "https://xxx.feishu.cn/base/TOKEN" [--raw]              # 列出所有数据表与仪表盘
feishu base schema "https://xxx.feishu.cn/base/TOKEN" [--table 任务清单]    # 查看字段定义、选项与视图
feishu base records "https://xxx.feishu.cn/base/TOKEN" [--table 任务清单] [--filter "状态=进行中"] [--format json|csv|md] [--out ./out.csv]
feishu base record-add    <base_url> --table 任务清单 --data '{"任务名称":"评审","优先级":"P0"}'
feishu base record-add    <base_url> --table 任务清单 --file ./tasks.csv   # 支持 JSON/CSV 批量导入
feishu base record-update <base_url> --record recXXXX --data '{"状态":"已完成"}'
feishu base record-rm     <base_url> --record recAAA,recBBB
feishu base table-add     <base_url> --name "里程碑" --primary "阶段名称"
feishu base table-rm      <base_url> --table 里程碑
feishu base field-add     <base_url> --name "状态" --type single_select --options "待处理,进行中,已完成"
feishu base field-rm      <base_url> --field 临时备注
feishu base rename        <base_url> --title "新名称"
feishu base rm            <base_url>

# 6. 视觉渲染验收截图（CDP）
feishu doc shot "https://xxx.feishu.cn/docx/TOKEN" --out ./preview.png [--scroll -1]
```

## 租户域名与 Cookie 机制

- **租户域名优先级**：`--host <tenant.feishu.cn>` > 环境变量 `FEISHU_HOST` > 本地缓存中的 `host` > 从 Chrome 已打开标签页自动探测。
- **Cookie 缓存**：默认复用本机 `feishu daemon` 从 CDP `Storage.getCookies` 获取，按 `0o600` 权限原子写入 `~/.feishu-cli/cookies.json`（30 分钟 TTL；遇 401/403/CSRF 失效自动刷新并重试一次）。

## 开发、构建与测试

```bash
bun run typecheck      # TypeScript 严格类型检查
bun test               # 运行全部离线单元测试与 Mock 集成测试
bun run check          # 组合执行 typecheck + test
bun run build          # 编译单文件独立可执行二进制到 ./dist/feishu
bun run install:local  # 开发态软链接安装到 ~/.local/bin/feishu
bun run install:bin    # 编译并安装独立二进制到 ~/.local/bin/feishu
```

协议细节与 easysync changeset 编码规范见 [docs/api-notes.md](docs/api-notes.md)。

## 免责声明与许可

本项目采用 [MIT License](LICENSE) 开源，为个人效率工具，与飞书 / Lark 官方无关，未获官方背书。它复用**你本人**浏览器中已登录的飞书会话，仅能做该账号本身已有权限做的事，不绕过任何鉴权、不提供任何越权能力。请遵守你所在组织的飞书使用规范与相关法律法规；因使用不当、账号共享或违规操作造成的后果由使用者自行承担。接口随时可能变更，本项目不保证长期可用性。
