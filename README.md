# feishu-direct（v1.4.0 · TypeScript + Bun · 零外部运行时依赖）

免 AppID 直连飞书的轻量级命令行工具（纯 HTTP 云文档块级读写 + 多维表格 CRUD + 评论读写/点赞 + 全 JSON 契约 + 离线自省），安装后命令为 `feishu`，**零开放平台 AppID / 审核配置，零第三方运行时依赖，扫码一次永久零调试弹窗**。

## 定位与使用边界（请先读）

- **这是「个人会话复用」工具，不是开放平台 SDK**：所有请求都使用你本机浏览器里**已登录的本人账号会话**（Cookie + CSRF），因此能读写的范围 **完全等于** 该账号在飞书里本身的可见/可编辑权限——它不绕过任何权限校验，也不会提权。
- **仅用于操作你本人有权访问的内容**：请勿用于读取、导出、修改他人未授权的内容，或任何违反你所在组织飞书使用规范的行为；因使用方式或账号权限导致的合规责任由使用者自行承担。
- **依赖非公开内部接口**：`/space/api/...`、`rce/messages` 等均为飞书 Web 端内部接口，并非官方对外承诺的 API，**随时可能变更或失效**；升级报错时请对照 [docs/api-notes.md](docs/api-notes.md) 重新抓包核对字段。
- **Cookie 仅存本机**：登录态 Cookie 由本机 CDP 从浏览器 `Storage.getCookies` 读取，按 `0o600` 写入 `~/.feishu-cli/cookies.json`，不上传任何服务器、不内置任何远端服务。
- **已知限制**：正文实时协同走 WebSocket（protobuf）不在支持范围；云文档内嵌 `sheet` / `bitable` 卡片等需二次生成服务的特殊块类型尚未支持（独立多维表格已通过 `feishu base` 完整支持）；接口变更或飞书前端版本升级可能造成短时不可用。

## 架构职责

- **纯 HTTP 业务层（[src/api_client.ts](src/api_client.ts)、[src/bitable.ts](src/bitable.ts)、[src/doc_import.ts](src/doc_import.ts)、[src/rich_text.ts](src/rich_text.ts)）**：全部云空间查询、云文档块级读写、原生 Markdown 导入/替换、评论读写/回复/点赞、多维表格读写/CSV 与 JSON 批量导入导出、文档体检、媒体无损下载与上传均走飞书内部 HTTP 接口；遇 CSRF 轮转优先纯 HTTP 自动续签（`POST /accounts/csrf`），不启动任何浏览器。
- **零弹窗隔离浏览器层（[src/chrome_profile.ts](src/chrome_profile.ts)、[src/shot.ts](src/shot.ts)）**：通过独立 `--user-data-dir=~/.feishu-cli/chrome-profile` 彻底避开 Chrome 136+「允许远程调试」确认弹窗；仅首次扫码登录与无头静默续签/截图时短暂调用，不触碰主浏览器任何 Cookie。
- **可选主浏览器附着底座（[src/daemon.ts](src/daemon.ts)、[src/cdp_client.ts](src/cdp_client.ts)）**：兼容需要附着主浏览器 `chrome://inspect/#remote-debugging` 的传统用法（`feishu init --attach`）。

## 30 秒上手（仅需 2 步，彻底免调试弹窗）

- **前置要求**：本机已安装任意 Chromium 系浏览器（**Chrome / Edge / Brave / Chromium**，跨 macOS / Linux / Windows 自动查找）；首次构建需 [Bun](https://bun.sh/) >= 1.2（编译成单文件二进制后不再依赖仓库路径）。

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

### 第 2 步：独立扫码登录一次（此后永久免弹窗）

```bash
# 弹出干净隔离的浏览器窗口，用飞书扫码登录一次即自动保存登录态并关闭窗口
feishu login

# 登录完成后，日常所有命令均走纯 HTTP（无需开浏览器、无需开 chrome://inspect、无需常驻 daemon）
feishu api whoami
feishu base list --raw
feishu help
```

> - **彻底零弹窗**：不需要在主 Chrome 开启 `chrome://inspect/#remote-debugging`，也不用反复点击「允许远程调试」。
> - **静默无头续签与截图**：数周后若会话需要刷新，执行 `feishu login --refresh` 或直接运行命令都会以无头模式静默续签；`feishu doc shot` 同样无头零弹窗截图；切换账号运行 `feishu login --logout` 再 `feishu login`。
> - **附着主浏览器模式（可选）**：如不想单独扫码、希望继续复用主 Chrome 已登录标签页，开启 `chrome://inspect/#remote-debugging` 后执行 `feishu init --attach` 即可。

## 常用命令速查

```bash
# 1. 登录、初始化、环境体检与离线自省（查看 4 大域 daemon / api / doc / base 与精确参数 Schema）
feishu login                        # 隔离 Profile 扫码登录一次，此后永久零弹窗（支持 --refresh / --logout）
feishu init [--attach]              # 智能一键初始化（默认走免弹窗路线；--attach 附着主浏览器）
feishu status                       # 体检隔离 Profile、Cookie 缓存、主浏览器调试与 daemon 状态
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

## 租户域名与 Cookie 续期机制

- **租户域名优先级**：`--host <tenant.feishu.cn>` > 环境变量 `FEISHU_HOST` > 本地缓存中的 `host` > 浏览器标签页 / Cookie 自动探测。
- **三级免弹窗续期链路**：
  1. **本地持久化直连**：按 `0o600` 缓存在 `~/.feishu-cli/cookies.json`，有缓存即直接纯 HTTP 发请求（不再满 30 分钟强连 Chrome）。
  2. **纯 HTTP CSRF 续签**：遇 `403 / csrf token error` 先纯 HTTP 调用 `POST /accounts/csrf` 吸收新 `Set-Cookie` 并重试，不启动浏览器。
  3. **隔离 Profile 无头续签**：数周后若 `session` 真正过期，自动以 `--headless=new` 静默调起 `~/.feishu-cli/chrome-profile` 刷新 Cookie（零窗口、零弹窗）；未建隔离 Profile 时才回退主浏览器 CDP。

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
