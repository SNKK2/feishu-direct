/** 全量命令元数据与参数 Schema 注册表，同时驱动离线 help / describe 自省与强类型 CLI 参数解析。 */

import { VERSION } from "./index.ts";

export type FlagType = "boolean" | "string" | "number";

export interface FlagSchema {
  /** 规范 flag 名（不含前导 `--`） */
  name: string;
  /** 短参或兼容别名（不含前导 `-` / `--`） */
  aliases?: string[];
  type: FlagType;
  required?: boolean;
  default?: string | number | boolean;
  desc: string;
}

export interface ArgSchema {
  name: string;
  required?: boolean;
  variadic?: boolean;
  desc: string;
}

export interface CommandSpec {
  usage: string;
  about: string;
  args: ArgSchema[];
  flags: FlagSchema[];
  examples: string[];
  aliases?: string[];
}

export interface DomainSpec {
  domain: string;
  about: string;
  commands: string;
}

/** 全局可用标志 */
export const GLOBAL_FLAGS: FlagSchema[] = [
  { name: "compact", type: "boolean", default: false, desc: "输出单行紧凑 JSON" },
  { name: "raw", type: "boolean", default: false, desc: "以纯文本输出正文/列表（非 JSON 包装）" },
  { name: "direct", type: "boolean", default: false, desc: "跳过本地 daemon，直接连接 Chrome CDP" },
  { name: "host", type: "string", desc: "显式指定飞书租户域名（优先级高于 FEISHU_HOST 与自动探测）" },
  { name: "help", aliases: ["h"], type: "boolean", default: false, desc: "查看帮助信息" },
  { name: "version", aliases: ["v"], type: "boolean", default: false, desc: "查看版本号" },
];

export const DOMAINS: DomainSpec[] = [
  {
    domain: "daemon",
    about: "Chrome CDP 单连接保活代理（授权一次「允许远程调试」，全天静默复用登录态与截图）",
    commands: "daemon start | daemon status | daemon stop | daemon restart",
  },
  {
    domain: "api",
    about: "飞书云空间纯 HTTP 查询接口（身份、目录树、共享文件夹、回收站，零浏览器 UI）",
    commands: "api whoami | api tree | api share | api trash",
  },
  {
    domain: "doc",
    about: "飞书云文档纯 HTTP 块级读写、原生 Markdown 导入/替换、评论读取、结构体检与视觉截图",
    commands:
      "doc new | doc import | doc audit | doc media | doc comments | doc comment-add | doc comment-reply | doc comment-react | doc comment-resolve | doc blocks | doc text | doc write | doc addblock | doc list | doc rmblock | doc heading | doc divider | doc quote | doc callout | doc code | doc table | doc image | doc file | doc style | doc color | doc align | doc prop | doc type | doc done | doc rename | doc rm | doc shot",
  },
  {
    domain: "base",
    about: "飞书多维表格（Bitable，别名 bitable）纯 HTTP 发现、结构查询、记录读写/CSV与JSON批量导入导出及表/字段管理",
    commands:
      "base list | base new | base rename | base rm | base tables | base schema | base records | base record-add | base record-update | base record-rm | base table-add | base table-rm | base field-add | base field-rm",
  },
];

export const COMMANDS: Record<string, CommandSpec> = {
  login: {
    usage: "feishu login [--timeout 180] [--host <tenant.feishu.cn>] [--refresh] [--logout]",
    about:
      "一劳永逸免弹窗登录（推荐）：使用独立隔离 Chrome Profile 扫码登录一次，此后全走纯 HTTP 自动续期，无头续签/截图永久零弹窗",
    args: [],
    flags: [
      { name: "timeout", type: "number", default: 180, desc: "等待扫码登录超时秒数（默认 180）" },
      { name: "refresh", type: "boolean", default: false, desc: "以无头模式静默刷新隔离 Profile 的最新 Cookie（不弹窗口）" },
      { name: "logout", type: "boolean", default: false, desc: "退出登录并清理本地 Cookie 缓存与隔离 Chrome Profile" },
    ],
    examples: [
      "feishu login",
      "feishu login --refresh",
      "feishu login --logout",
    ],
  },
  init: {
    usage: "feishu init [--attach] [--timeout 45] [--host <tenant.feishu.cn>] [--skip-daemon]",
    about:
      "一键初始化：默认复用本地会话或打开零弹窗隔离登录（推荐）；传 --attach 可切换为附着主 Chrome 远程调试 + daemon 模式",
    aliases: ["setup"],
    args: [],
    flags: [
      { name: "attach", type: "boolean", default: false, desc: "附着主 Chrome 的 chrome://inspect/#remote-debugging 模式（兼容旧用法）" },
      { name: "timeout", type: "number", default: 45, desc: "等待浏览器确认或扫码超时秒数" },
      { name: "skip-daemon", type: "boolean", default: false, desc: "在 --attach 模式下跳过重启/拉起 daemon，仅验证登录态" },
    ],
    examples: [
      "feishu init",
      "feishu init --attach",
      "feishu init --host your-tenant.feishu.cn",
    ],
  },
  status: {
    usage: "feishu status",
    about: "体检独立隔离 Profile、Cookie 缓存、主浏览器远程调试、保活 daemon 与运行环境",
    args: [],
    flags: [],
    examples: ["feishu status"],
  },

  // ---------------- daemon ----------------
  "daemon start": {
    usage: "feishu daemon start [--timeout 35]",
    about: "启动后台 CDP 保活代理；在 Chrome 弹出远程调试确认框时点一次「允许」，后续全天零弹窗复用",
    args: [],
    flags: [{ name: "timeout", type: "number", default: 35, desc: "等待 Chrome 握手确认超时秒数" }],
    examples: ["feishu daemon start"],
  },
  "daemon status": {
    usage: "feishu daemon status",
    about: "查看当前 CDP 保活代理运行状态",
    args: [],
    flags: [],
    examples: ["feishu daemon status"],
  },
  "daemon stop": {
    usage: "feishu daemon stop",
    about: "停止后台 CDP 保活代理并清理 socket/pid",
    args: [],
    flags: [],
    examples: ["feishu daemon stop"],
  },
  "daemon restart": {
    usage: "feishu daemon restart [--timeout 35]",
    about: "重启后台 CDP 保活代理（Chrome 重启后执行）",
    args: [],
    flags: [{ name: "timeout", type: "number", default: 35, desc: "握手超时秒数" }],
    examples: ["feishu daemon restart"],
  },

  // ---------------- api (纯 HTTP) ----------------
  "api whoami": {
    usage: "feishu api whoami",
    about: "纯 HTTP 查询当前登录用户信息与租户 ID",
    args: [],
    flags: [],
    examples: ["feishu api whoami"],
  },
  "api tree": {
    usage: "feishu api tree [--max-depth 8] [--out <json_path>]",
    about: "纯 HTTP 递归遍历「我的空间」与「共享文件夹」全量文档树",
    args: [],
    flags: [
      { name: "max-depth", type: "number", default: 8, desc: "最大文件夹递归深度" },
      { name: "out", type: "string", desc: "将完整 JSON 结果同步保存到本地文件" },
    ],
    examples: ["feishu api tree", "feishu api tree --out ./inventory.json"],
  },
  "api share": {
    usage: "feishu api share",
    about: "纯 HTTP 获取共享文件夹列表",
    args: [],
    flags: [],
    examples: ["feishu api share"],
  },
  "api trash": {
    usage: "feishu api trash",
    about: "纯 HTTP 获取回收站列表",
    args: [],
    flags: [],
    examples: ["feishu api trash"],
  },

  // ---------------- doc (纯 HTTP) ----------------
  "doc new": {
    usage: "feishu doc new [--title <标题>] [--parent <folder_url_or_token>] [--template <doc_url_or_token>]",
    about: "纯 HTTP 新建空白云文档或按模板文档复制一份",
    aliases: ["doc create-http"],
    args: [],
    flags: [
      { name: "title", type: "string", desc: "文档标题" },
      { name: "parent", type: "string", desc: "父文件夹 URL 或 token（默认我的空间根目录）" },
      { name: "template", type: "string", desc: "源模板文档 URL 或 token（传入时走复制接口）" },
    ],
    examples: [
      "feishu doc new --title '周报'",
      "feishu doc new --template https://xxx.feishu.cn/docx/TOKEN --title '副本'",
    ],
  },
  "doc blocks": {
    usage: "feishu doc blocks <url_or_token> [--raw]",
    about: "纯 HTTP 读取文档完整块树（id / type / version / text / children）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [],
    examples: ["feishu doc blocks https://xxx.feishu.cn/docx/TOKEN"],
  },
  "doc text": {
    usage: "feishu doc text <url_or_token> [--raw] [--out <path>]",
    about: "纯 HTTP 按块顺序还原文档全文纯文本",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [{ name: "out", type: "string", desc: "同步保存全文到本地文件" }],
    examples: ["feishu doc text https://xxx.feishu.cn/docx/TOKEN --raw --out ./doc.txt"],
  },
  "doc audit": {
    usage: "feishu doc audit <url_or_token>",
    about: "纯 HTTP 体检文档结构与排版健康度（检出空块、坏媒体、1x1 假代码块表、缺表头、色彩泛滥与标题叠号）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [],
    examples: ["feishu doc audit https://xxx.feishu.cn/docx/TOKEN"],
  },
  "doc media": {
    usage: "feishu doc media <url_or_token> --out-dir <dir>",
    about: "纯 HTTP 无损批量下载云文档中的全部图片与附件原文件",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [{ name: "out-dir", type: "string", required: true, desc: "本地输出目录" }],
    examples: ["feishu doc media https://xxx.feishu.cn/docx/TOKEN --out-dir ./assets"],
  },
  "doc comments": {
    usage: "feishu doc comments <url_or_token> [--scope all|open|resolved|whole|part] [--raw]",
    about: "纯 HTTP 读取云文档全部评论与嵌套回复（含划词评论引用原文、全文评论与已解决状态）",
    aliases: ["doc comment"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      {
        name: "scope",
        type: "string",
        default: "all",
        desc: "筛选范围：all（全部）| open（未解决）| resolved（已解决）| whole（全文）| part（划词局部）",
      },
    ],
    examples: [
      "feishu doc comments https://xxx.feishu.cn/docx/TOKEN",
      "feishu doc comments https://xxx.feishu.cn/docx/TOKEN --scope open --raw",
    ],
  },
  "doc comment-add": {
    usage: "feishu doc comment-add <url_or_token> (--text <评论内容> | --file <path>) [--quote <引用原文>] [--notify true|false]",
    about: "纯 HTTP 添加文档评论（默认全文评论；传 --quote 时添加带引用原文的局部评论）",
    aliases: ["doc add-comment"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "评论正文内容" },
      { name: "file", type: "string", desc: "从本地文件读取评论正文" },
      { name: "quote", type: "string", desc: "可选引用原文（传入时创建局部引文评论）" },
      { name: "notify", type: "boolean", default: true, desc: "是否通知文档协作者（支持 --no-notify）" },
    ],
    examples: [
      "feishu doc comment-add https://xxx.feishu.cn/docx/TOKEN --text '整体结构清晰，建议补充超时说明'",
      "feishu doc comment-add https://xxx.feishu.cn/docx/TOKEN --quote 'RT < 200ms' --text '这里指 P99 还是平均耗时？'",
    ],
  },
  "doc comment-reply": {
    usage: "feishu doc comment-reply <url_or_token> --comment <comment_id> (--text <回复内容> | --file <path>) [--notify true|false]",
    about: "纯 HTTP 回复文档中的指定评论（comment_id 可先用 feishu doc comments 获取）",
    aliases: ["doc reply", "doc reply-comment"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "comment", type: "string", required: true, desc: "目标评论 ID（comment_id）" },
      { name: "text", type: "string", desc: "回复正文内容" },
      { name: "file", type: "string", desc: "从本地文件读取回复正文" },
      { name: "notify", type: "boolean", default: true, desc: "是否通知相关人（支持 --no-notify）" },
    ],
    examples: [
      "feishu doc comment-reply https://xxx.feishu.cn/docx/TOKEN --comment 7000000000000000001 --text '已按建议修改'",
    ],
  },
  "doc comment-react": {
    usage: "feishu doc comment-react <url_or_token> (--comment <comment_id> | --reply <reply_id>) [--emoji THUMBSUP] [--remove]",
    about: "纯 HTTP 给评论发言点赞或添加/取消表情回应（默认 👍 THUMBSUP；支持传 --comment 自动定位主发言）",
    aliases: ["doc like", "doc comment-like"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "comment", type: "string", desc: "目标评论 ID（自动给该评论首条主发言点赞）" },
      { name: "reply", type: "string", desc: "目标回复 ID（精确定位某一条发言）" },
      {
        name: "emoji",
        type: "string",
        default: "THUMBSUP",
        desc: "表情键或别名：THUMBSUP(👍/like) | OK(👌) | HEART(❤️) | APPLAUSE(👏) | JIAYI(+1) | DONE(✅) | THANKS(🙏)",
      },
      { name: "remove", type: "boolean", default: false, desc: "取消该表情回应/点赞" },
    ],
    examples: [
      "feishu doc like https://xxx.feishu.cn/docx/TOKEN --comment 7000000000000000001",
      "feishu doc comment-react https://xxx.feishu.cn/docx/TOKEN --reply 7000000000000000002 --emoji OK",
      "feishu doc like https://xxx.feishu.cn/docx/TOKEN --comment 7000000000000000001 --remove",
    ],
  },
  "doc comment-resolve": {
    usage: "feishu doc comment-resolve <url_or_token> --comment <comment_id> [--reopen]",
    about: "纯 HTTP 将指定评论标记为已解决（传 --reopen 可重新打开）",
    aliases: ["doc resolve-comment"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "comment", type: "string", required: true, desc: "目标评论 ID（comment_id）" },
      { name: "reopen", type: "boolean", default: false, desc: "重新打开已解决的评论" },
    ],
    examples: [
      "feishu doc comment-resolve https://xxx.feishu.cn/docx/TOKEN --comment 7000000000000000001",
      "feishu doc comment-resolve https://xxx.feishu.cn/docx/TOKEN --comment 7000000000000000001 --reopen",
    ],
  },
  "doc import": {
    usage: "feishu doc import [<url_or_token>] --file <md_path> [--replace] [--title <标题>] [--parent <folder>]",
    about: "纯 HTTP 将 Markdown 一键转为原生飞书云文档块（支持行内富文本、折叠标题、高亮块、列宽表格、代码块、图片与附件；加 --replace 可保留原文档 URL 原地重写）",
    args: [{ name: "url", required: false, desc: "目标文档 URL 或 token（省略时自动新建文档）" }],
    flags: [
      { name: "file", type: "string", required: true, desc: "本地 Markdown 文件路径" },
      { name: "replace", type: "boolean", default: false, desc: "先清空目标文档现有顶层块再原地重写（需传入目标文档 URL）" },
      { name: "title", type: "string", desc: "新建文档标题（不传 URL 时生效）" },
      { name: "parent", type: "string", desc: "父文件夹 URL 或 token（不传 URL 时生效）" },
    ],
    examples: [
      "feishu doc import --title '接口规范 v1.0' --file ./api.md",
      "feishu doc import https://xxx.feishu.cn/docx/TOKEN --file ./api.md --replace",
    ],
  },
  "doc list": {
    usage: "feishu doc list <url_or_token> --text <内容> [--kind bullet|ordered|todo] [--seq 1] [--done] [--plain] [--index -1]",
    about: "纯 HTTP 一步插入原生无序/有序/待办列表块（默认解析行内 Markdown 富文本）",
    aliases: ["doc bullet", "doc ordered", "doc todo"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", required: true, desc: "列表项内容（支持 **粗体** 与 `行内代码`）" },
      { name: "kind", type: "string", default: "bullet", desc: "列表类型：bullet | ordered | todo" },
      { name: "seq", type: "string", desc: "有序列表起始序号（如 1 或 auto）" },
      { name: "done", type: "boolean", default: false, desc: "待办列表勾选状态" },
      { name: "plain", type: "boolean", default: false, desc: "禁用行内 Markdown 富文本解析，按纯文本写入" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: [
      "feishu doc ordered https://xxx.feishu.cn/docx/TOKEN --seq 1 --text '**配置项**：填写 `hookUrl`'",
      "feishu doc bullet https://xxx.feishu.cn/docx/TOKEN --text '支持 `inlineCode` 混排'",
    ],
  },
  "doc write": {
    usage: "feishu doc write <url_or_token> --block <block_id> (--text <str> | --file <path>) [--mode replace|append|prepend|insert|rich] [--pos <n>]",
    about: "纯 HTTP 改写/追加/插入指定块文本（easysync changeset；mode=rich 支持行内 Markdown 富文本替换）",
    aliases: ["doc set"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID（可通过 feishu doc blocks 查看）" },
      { name: "text", type: "string", desc: "写入的文本内容" },
      { name: "file", type: "string", desc: "从本地文件读取文本内容" },
      { name: "mode", type: "string", default: "replace", desc: "写入模式：replace | append | prepend | insert | rich" },
      { name: "pos", type: "number", default: 0, desc: "mode=insert 时的 UTF-16 插入偏移位置" },
    ],
    examples: [
      "feishu doc write https://xxx.feishu.cn/docx/TOKEN --block BID --mode append --text '追加内容'",
      "feishu doc write https://xxx.feishu.cn/docx/TOKEN --block BID --mode rich --text '**字段**：`data.uid`'",
    ],
  },
  "doc addblock": {
    usage: "feishu doc addblock <url_or_token> [--text <str> | --file <path>] [--parent <block_id>] [--align left|center|right] [--color rgb(...)] [--bold] [--italic] [--plain] [--index -1]",
    about: "纯 HTTP 新增文本段落块（默认支持行内 Markdown 富文本）",
    aliases: ["doc add"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "段落文本" },
      { name: "file", type: "string", desc: "从本地文件读取段落文本" },
      { name: "parent", type: "string", desc: "父块 ID（默认文档根块）" },
      { name: "align", type: "string", desc: "对齐方式：left | center | right" },
      { name: "color", type: "string", desc: "整段基础文字颜色（如 rgb(143,149,158)）" },
      { name: "bold", type: "boolean", default: false, desc: "整段基础加粗" },
      { name: "italic", type: "boolean", default: false, desc: "整段基础斜体" },
      { name: "plain", type: "boolean", default: false, desc: "按纯文本写入，不解析行内 Markdown" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: ["feishu doc addblock https://xxx.feishu.cn/docx/TOKEN --text '**提示**：使用 `inlineCode`'"],
  },
  "doc rmblock": {
    usage: "feishu doc rmblock <url_or_token> --block <block_id>",
    about: "纯 HTTP 删除指定块（自动定位其父块 children，支持根块与容器子块）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [{ name: "block", type: "string", required: true, desc: "待删除块 ID" }],
    examples: ["feishu doc rmblock https://xxx.feishu.cn/docx/TOKEN --block BID"],
  },
  "doc heading": {
    usage: "feishu doc heading <url_or_token> --text <标题> [--level 2] [--folded] [--plain] [--index -1]",
    about: "纯 HTTP 插入标题块（heading1~heading9，支持折叠标题与行内富文本）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "标题内容" },
      { name: "level", type: "number", default: 2, desc: "标题级别（1~9）" },
      { name: "folded", type: "boolean", default: false, desc: "是否默认折叠该标题下的内容" },
      { name: "plain", type: "boolean", default: false, desc: "禁用行内 Markdown 解析" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: ["feishu doc heading https://xxx.feishu.cn/docx/TOKEN --text '架构设计' --level 2"],
  },
  "doc divider": {
    usage: "feishu doc divider <url_or_token> [--index -1]",
    about: "纯 HTTP 插入分割线块",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [{ name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" }],
    examples: ["feishu doc divider https://xxx.feishu.cn/docx/TOKEN"],
  },
  "doc quote": {
    usage: "feishu doc quote <url_or_token> --text <内容> [--container] [--index -1]",
    about: "纯 HTTP 插入单段引用（quote）或引用容器（--container → quote_container）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "引用正文" },
      { name: "container", type: "boolean", default: false, desc: "创建 quote_container 容器块而非单段 quote" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: [
      "feishu doc quote https://xxx.feishu.cn/docx/TOKEN --text '要点摘录'",
      "feishu doc quote https://xxx.feishu.cn/docx/TOKEN --container --text '多段引用容器'",
    ],
  },
  "doc callout": {
    usage: "feishu doc callout <url_or_token> --text <内容> [--theme yellow] [--emoji 💡] [--index -1]",
    about: "纯 HTTP 插入高亮块（支持 red/orange/yellow/green/blue/purple/neutral 配色）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "高亮块内容" },
      { name: "theme", type: "string", default: "yellow", desc: "主题色：red|orange|yellow|green|blue|purple|neutral" },
      { name: "emoji", type: "string", default: "💡", desc: "左侧图标 emoji" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: ["feishu doc callout https://xxx.feishu.cn/docx/TOKEN --text '注意风险' --theme red --emoji ⚠️"],
  },
  "doc code": {
    usage: "feishu doc code <url_or_token> (--text <代码> | --file <path>) [--lang 'Plain Text'] [--index -1]",
    about: "纯 HTTP 插入代码块",
    aliases: ["doc codeblock"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "text", type: "string", desc: "代码内容" },
      { name: "file", type: "string", desc: "从本地文件读取代码内容" },
      { name: "lang", type: "string", default: "Plain Text", desc: "语言名（首字母大写，如 Python / TypeScript / Go / SQL）" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: ["feishu doc code https://xxx.feishu.cn/docx/TOKEN --text 'console.log(1)' --lang JavaScript"],
  },
  "doc table": {
    usage: "feishu doc table <url_or_token> [--rows 2] [--cols 2] [--data 'h1,h2;v1,v2' | --json '[[...]]' | --file <json>] [--widths 180,630] [--header true|false] [--header-bg rgb(245,246,247)] [--plain] [--index -1]",
    about: "纯 HTTP 插入原生表格块（一步写入全部富文本单元格、列宽与表头底色）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "rows", type: "number", default: 2, desc: "行数（未传数据时生效）" },
      { name: "cols", type: "number", default: 2, desc: "列数（未传数据时生效）" },
      { name: "data", type: "string", desc: "分号分行、逗号分列的表格数据，如 'A,B;1,2'" },
      { name: "json", type: "string", desc: "JSON 二维字符串数组（单元格含逗号/分号时优先使用）" },
      { name: "file", type: "string", desc: "包含 JSON 二维数组的本地文件路径" },
      { name: "widths", type: "string", desc: "逗号分隔的每列像素宽度，如 '180,630'" },
      { name: "header", type: "boolean", default: true, desc: "首行是否为表头（支持 --header false 或 --no-header）" },
      { name: "header-bg", type: "string", default: "rgb(245,246,247)", desc: "表头单元格背景色" },
      { name: "plain", type: "boolean", default: false, desc: "禁用单元格行内 Markdown 富文本解析" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: [
      "feishu doc table https://xxx.feishu.cn/docx/TOKEN --data '列1,列2;值1,值2' --widths 180,630",
      "feishu doc table https://xxx.feishu.cn/docx/TOKEN --json '[[\"字段\",\"说明\"],[\"`uid`\",\"用户 ID\"]]' --widths 200,600",
    ],
  },
  "doc image": {
    usage: "feishu doc image <url_or_token> --file <image_path> [--align center] [--width <px>] [--index -1]",
    about: "纯 HTTP 上传本地图片并插入图片块（支持秒传/分片、自定义展示宽度与失败自动回滚占位块）",
    aliases: ["doc img"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "file", type: "string", required: true, desc: "本地图片文件路径（PNG/JPG/GIF/WebP）" },
      { name: "align", type: "string", default: "center", desc: "对齐方式：left | center | right" },
      { name: "width", type: "number", desc: "期望展示像素宽度（按原图等比缩放，不损原图清晰度）" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: ["feishu doc image https://xxx.feishu.cn/docx/TOKEN --file ./diagram.png --width 720"],
  },
  "doc file": {
    usage: "feishu doc file <url_or_token> (--file <path> | --text <内容>) [--name <文件名>] [--index -1]",
    about: "纯 HTTP 上传本地文件或内联内容并插入附件块（失败自动回滚占位块）",
    aliases: ["doc attach", "doc attachment"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "file", type: "string", desc: "本地附件路径" },
      { name: "text", type: "string", desc: "内联文本内容（如 JSON）" },
      { name: "name", type: "string", desc: "附件显示文件名（--text 时默认 content.json）" },
      { name: "index", type: "number", default: -1, desc: "插入下标（-1 表示末尾）" },
    ],
    examples: [
      "feishu doc file https://xxx.feishu.cn/docx/TOKEN --file ./spec.json",
      "feishu doc file https://xxx.feishu.cn/docx/TOKEN --text '{\"a\":1}' --name data.json",
    ],
  },
  "doc style": {
    usage: "feishu doc style <url_or_token> --block <block_id> --styles bold,italic",
    about: "纯 HTTP 设置整块文字样式（bold / italic / underline / strike / code）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID" },
      { name: "styles", aliases: ["style"], type: "string", default: "bold", desc: "逗号分隔样式名：bold,italic,underline,strike,code" },
    ],
    examples: ["feishu doc style https://xxx.feishu.cn/docx/TOKEN --block BID --styles bold,underline"],
  },
  "doc color": {
    usage: "feishu doc color <url_or_token> --block <block_id> [--color rgb(245,74,69)] [--bg rgb(255,245,184)] [--styles bold]",
    about: "纯 HTTP 设置整块文字颜色与底色",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID" },
      { name: "color", type: "string", desc: "文字颜色（rgb(...) / rgba(...)）" },
      { name: "bg", type: "string", desc: "文字底色（rgb(...) / rgba(...)）" },
      { name: "styles", aliases: ["style"], type: "string", desc: "同时叠加的样式，逗号分隔" },
    ],
    examples: ["feishu doc color https://xxx.feishu.cn/docx/TOKEN --block BID --color 'rgb(245,74,69)' --bg 'rgb(255,245,184)'"],
  },
  "doc align": {
    usage: "feishu doc align <url_or_token> --block <block_id> --to left|center|right",
    about: "纯 HTTP 设置块对齐方式",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID" },
      { name: "to", aliases: ["value"], type: "string", required: true, desc: "对齐值：left | center | right | ''" },
    ],
    examples: ["feishu doc align https://xxx.feishu.cn/docx/TOKEN --block BID --to center"],
  },
  "doc prop": {
    usage: "feishu doc prop <url_or_token> --block <block_id> --key <prop> --to <value>",
    about: "纯 HTTP 设置任意块属性（align/done/folded/hidden/locked/seq/seq_level，自动识别 bool/int 类型）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID" },
      { name: "key", type: "string", required: true, desc: "属性名，如 folded / seq_level / locked / align" },
      { name: "to", aliases: ["value"], type: "string", required: true, desc: "属性值" },
    ],
    examples: [
      "feishu doc prop https://xxx.feishu.cn/docx/TOKEN --block BID --key folded --to true",
      "feishu doc prop https://xxx.feishu.cn/docx/TOKEN --block BID --key seq_level --to 2",
    ],
  },
  "doc type": {
    usage: "feishu doc type <url_or_token> --block <block_id> --to <block_type>",
    about: "纯 HTTP 转换块类型（text / bullet / ordered / todo / heading1..9 / quote / code / divider）",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标块 ID" },
      { name: "to", aliases: ["value"], type: "string", required: true, desc: "目标块类型" },
    ],
    examples: ["feishu doc type https://xxx.feishu.cn/docx/TOKEN --block BID --to bullet"],
  },
  "doc done": {
    usage: "feishu doc done <url_or_token> --block <block_id> [--to true|false]",
    about: "纯 HTTP 勾选或取消待办块完成状态",
    aliases: ["doc todo-check"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [
      { name: "block", type: "string", required: true, desc: "目标待办块 ID" },
      { name: "to", aliases: ["value"], type: "boolean", default: true, desc: "勾选状态：true 或 false" },
    ],
    examples: ["feishu doc done https://xxx.feishu.cn/docx/TOKEN --block BID --to true"],
  },
  "doc rename": {
    usage: "feishu doc rename <url_or_token> --title <新标题>",
    about: "纯 HTTP 修改云文档标题",
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [{ name: "title", type: "string", required: true, desc: "新的文档标题" }],
    examples: ["feishu doc rename https://xxx.feishu.cn/docx/TOKEN --title '最终版方案'"],
  },
  "doc rm": {
    usage: "feishu doc rm <url_or_token>",
    about: "纯 HTTP 将云文档移入回收站",
    aliases: ["doc rm-http"],
    args: [{ name: "url", required: true, desc: "飞书云文档 URL 或 obj_token" }],
    flags: [],
    examples: ["feishu doc rm https://xxx.feishu.cn/docx/TOKEN"],
  },

  // ---------------- doc (视觉截图验收，CDP) ----------------
  "doc shot": {
    usage: "feishu doc shot <url> --out <png_path> [--scroll 0]",
    about: "通过 CDP 截取飞书云文档真实渲染页面高清 PNG 截图用于视觉验收",
    args: [{ name: "url", required: true, desc: "目标飞书云文档 URL" }],
    flags: [
      { name: "out", type: "string", required: true, desc: "PNG 输出路径" },
      { name: "scroll", type: "number", default: 0, desc: "截图前向下滚动的像素数（传 -1 表示直接滚动至文档底部）" },
    ],
    examples: ["feishu doc shot https://xxx.feishu.cn/docx/TOKEN --out ./preview.png"],
  },

  // ---------------- base / bitable (纯 HTTP 多维表格) ----------------
  "base list": {
    usage: "feishu base list [--scope all|mine|shared]",
    about: "纯 HTTP 列出名下与共享可见的飞书多维表格（/base/ 与 /app/）",
    aliases: ["base ls"],
    args: [],
    flags: [
      {
        name: "scope",
        type: "string",
        default: "all",
        desc: "范围过滤：all（全部）| mine（仅我名下）| shared（仅他人共享）",
      },
    ],
    examples: [
      "feishu base list",
      "feishu base list --scope mine --raw",
      "feishu bitable list --scope shared",
    ],
  },
  "base new": {
    usage: "feishu base new [--title <名称>] [--parent <folder_token>]",
    about: "纯 HTTP 新建空白多维表格（可选自动重命名与指定父目录）",
    aliases: ["base create"],
    args: [],
    flags: [
      { name: "title", type: "string", desc: "新建后重命名的多维表名称" },
      { name: "parent", type: "string", desc: "父文件夹 URL 或 token（留空放我的空间根目录）" },
    ],
    examples: ["feishu base new --title '项目台账'"],
  },
  "base rename": {
    usage: "feishu base rename <url_or_token> --title <新名称>",
    about: "纯 HTTP 重命名多维表格",
    args: [{ name: "url", required: true, desc: "多维表 URL（/base/ 或 /app/）或 token" }],
    flags: [{ name: "title", type: "string", required: true, desc: "新的多维表名称" }],
    examples: ["feishu base rename https://xxx.feishu.cn/base/TOKEN --title 'Q4排期表'"],
  },
  "base rm": {
    usage: "feishu base rm <url_or_token>",
    about: "纯 HTTP 将多维表格移入回收站",
    aliases: ["base delete"],
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [],
    examples: ["feishu base rm https://xxx.feishu.cn/base/TOKEN"],
  },
  "base tables": {
    usage: "feishu base tables <url_or_token>",
    about: "纯 HTTP 列出多维表格内全部数据表与仪表盘/工作流块",
    aliases: ["base tbls"],
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [],
    examples: ["feishu base tables https://xxx.feishu.cn/base/TOKEN --raw"],
  },
  "base schema": {
    usage: "feishu base schema <url_or_token> [--table <table_id_or_name>]",
    about: "纯 HTTP 查看数据表的字段定义（含类型与单选/多选选项）及视图列表",
    aliases: ["base fields"],
    args: [{ name: "url", required: true, desc: "多维表 URL（可自带 ?table=）或 token" }],
    flags: [{ name: "table", type: "string", desc: "数据表 ID（tbl...）或表名（默认首张表）" }],
    examples: ["feishu base schema https://xxx.feishu.cn/base/TOKEN --table 任务清单"],
  },
  "base records": {
    usage:
      "feishu base records <url_or_token> [--table <id_or_name>] [--view <id_or_name>] [--filter '字段=值'] [--limit 100] [--offset 0] [--format json|csv|md] [--raw-values] [--out <path>]",
    about: "纯 HTTP 查询并导出多维表记录（自动按字段名与选项名解码，支持超大表自动分页与 JSON/CSV/Markdown 输出）",
    aliases: ["base rows", "base query"],
    args: [{ name: "url", required: true, desc: "多维表 URL（可自带 ?table=&view=）或 token" }],
    flags: [
      { name: "table", type: "string", desc: "数据表 ID 或表名" },
      { name: "view", type: "string", desc: "视图 ID 或视图名（决定列顺序）" },
      { name: "filter", type: "string", desc: "轻量筛选：支持 '字段=值'、'字段!=值' 或 '字段~关键词'" },
      { name: "limit", type: "number", desc: "最多返回条数" },
      { name: "offset", type: "number", default: 0, desc: "跳过前 N 条记录" },
      { name: "format", type: "string", default: "json", desc: "输出格式：json | csv | md" },
      { name: "raw-values", type: "boolean", default: false, desc: "保留飞书原始单元格值（不翻译选项名与日期）" },
      { name: "out", type: "string", desc: "将结果写入本地文件（如 ./export.csv 或 ./export.json）" },
    ],
    examples: [
      "feishu base records https://xxx.feishu.cn/base/TOKEN --table 任务清单 --format md",
      "feishu base records https://xxx.feishu.cn/base/TOKEN --filter '状态=进行中' --format csv --out ./todo.csv",
    ],
  },
  "base record-add": {
    usage: "feishu base record-add <url_or_token> [--table <id_or_name>] [--view <id_or_name>] (--data '<json>' | --file <json_or_csv>)",
    about: "纯 HTTP 新增单条或批量记录（支持字段名与选项名自动映射，支持从 JSON/CSV 批量导入）",
    aliases: ["base add", "base row-add"],
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "table", type: "string", desc: "目标数据表 ID 或表名" },
      { name: "view", type: "string", desc: "视图 ID 或名称" },
      { name: "data", type: "string", desc: "JSON 对象（单条）或 JSON 对象数组（多条），键可写字段名或 field_id" },
      { name: "file", type: "string", desc: "本地 JSON 或 CSV 文件路径（首行为字段名）" },
    ],
    examples: [
      "feishu base record-add https://xxx.feishu.cn/base/TOKEN --data '{\"任务名称\":\"评审方案\",\"优先级\":\"P0\"}'",
      "feishu base record-add https://xxx.feishu.cn/base/TOKEN --table 任务清单 --file ./tasks.csv",
    ],
  },
  "base record-update": {
    usage: "feishu base record-update <url_or_token> --record <rec_id> [--table <id_or_name>] (--data '<json>' | --file <json>)",
    about: "纯 HTTP 更新指定记录的字段值（支持字段名与单选/多选选项名自动映射）",
    aliases: ["base update", "base row-update"],
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "record", type: "string", required: true, desc: "目标记录 ID（rec...）" },
      { name: "table", type: "string", desc: "目标数据表 ID 或表名" },
      { name: "view", type: "string", desc: "视图 ID 或名称" },
      { name: "data", type: "string", desc: "待更新字段的 JSON 对象（传 null 可清空字段）" },
      { name: "file", type: "string", desc: "含待更新字段 JSON 对象的本地文件路径" },
    ],
    examples: [
      "feishu base record-update https://xxx.feishu.cn/base/TOKEN --record recXXXX --data '{\"状态\":\"已完成\"}'",
    ],
  },
  "base record-rm": {
    usage: "feishu base record-rm <url_or_token> --record <rec_id[,rec_id2...]> [--table <id_or_name>]",
    about: "纯 HTTP 删除一条或多条记录（多个 record_id 用逗号分隔）",
    aliases: ["base del", "base row-rm"],
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "record", type: "string", required: true, desc: "记录 ID（支持逗号分隔批量删除）" },
      { name: "table", type: "string", desc: "目标数据表 ID 或表名" },
      { name: "view", type: "string", desc: "视图 ID 或名称" },
    ],
    examples: ["feishu base record-rm https://xxx.feishu.cn/base/TOKEN --record recAAA,recBBB"],
  },
  "base table-add": {
    usage: "feishu base table-add <url_or_token> --name <表名> [--primary <主列名>]",
    about: "纯 HTTP 在多维表格中新建一张数据表",
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "name", type: "string", required: true, desc: "新数据表名称" },
      { name: "primary", type: "string", default: "名称", desc: "默认主索引列名称" },
    ],
    examples: ["feishu base table-add https://xxx.feishu.cn/base/TOKEN --name '里程碑' --primary '阶段名称'"],
  },
  "base table-rm": {
    usage: "feishu base table-rm <url_or_token> --table <table_id_or_name>",
    about: "纯 HTTP 删除多维表格中的指定数据表（至少需保留 1 张表）",
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [{ name: "table", type: "string", required: true, desc: "待删除数据表 ID（tbl...）或表名" }],
    examples: ["feishu base table-rm https://xxx.feishu.cn/base/TOKEN --table 临时表"],
  },
  "base field-add": {
    usage: "feishu base field-add <url_or_token> --name <字段名> [--type text|number|single_select|multi_select|datetime|checkbox|url|phone|user|attachment] [--options 'A,B,C'] [--table <id_or_name>]",
    about: "纯 HTTP 在数据表中新增字段（单选/多选可通过 --options 逗号分隔传入预设选项）",
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "name", type: "string", required: true, desc: "字段名称" },
      {
        name: "type",
        type: "string",
        default: "text",
        desc: "字段类型：text | number | single_select | multi_select | datetime | checkbox | url | phone | user | attachment",
      },
      { name: "options", type: "string", desc: "单选/多选预设选项列表（逗号分隔，如 '待处理,进行中,已完成'）" },
      { name: "table", type: "string", desc: "目标数据表 ID 或表名" },
    ],
    examples: [
      "feishu base field-add https://xxx.feishu.cn/base/TOKEN --name '状态' --type single_select --options '待处理,进行中,已完成'",
      "feishu base field-add https://xxx.feishu.cn/base/TOKEN --name '预算' --type number",
    ],
  },
  "base field-rm": {
    usage: "feishu base field-rm <url_or_token> --field <field_id_or_name> [--table <id_or_name>]",
    about: "纯 HTTP 删除数据表中的指定字段（不可删除主索引列）",
    args: [{ name: "url", required: true, desc: "多维表 URL 或 token" }],
    flags: [
      { name: "field", type: "string", required: true, desc: "字段 ID（fld...）或字段名称" },
      { name: "table", type: "string", desc: "目标数据表 ID 或表名" },
    ],
    examples: ["feishu base field-rm https://xxx.feishu.cn/base/TOKEN --field 临时备注"],
  },
};

/** 将命令别名称映射回规范命令 key（如 `doc set` -> `doc write`、`bitable list` -> `base list`）。 */
export const COMMAND_ALIASES: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [canonical, spec] of Object.entries(COMMANDS)) {
    for (const alias of spec.aliases ?? []) {
      map[alias] = canonical;
    }
  }
  return map;
})();

/** 解析规范命令名（支持主名、别名与 bitable -> base 域别名）。 */
export function resolveCommandKey(rawKey: string): string | null {
  let key = rawKey.trim();
  if (key.startsWith("bitable ")) {
    key = `base ${key.slice("bitable ".length).trim()}`;
  }
  if (key in COMMANDS) return key;
  return COMMAND_ALIASES[key] ?? null;
}

/** 合法的域名称列表。 */
export const VALID_DOMAINS = new Set([...DOMAINS.map((d) => d.domain), "bitable", "login", "init", "status"]);

/** 生成离线 help JSON（整体或单域）。 */
export function buildHelp(domain = ""): Record<string, unknown> {
  const normalizedDomain = domain === "bitable" ? "base" : domain;
  if (normalizedDomain && VALID_DOMAINS.has(normalizedDomain)) {
    const matched: Record<string, { usage: string; about: string; aliases?: string[] }> = {};
    for (const [k, v] of Object.entries(COMMANDS)) {
      if (k === normalizedDomain || k.startsWith(`${normalizedDomain} `)) {
        matched[k] = {
          usage: v.usage,
          about: v.about,
          ...(v.aliases?.length ? { aliases: v.aliases } : {}),
        };
      }
    }
    return {
      version: VERSION,
      domain: normalizedDomain,
      commands: matched,
      next: "feishu describe <cmd> 查看单条命令完整参数 Schema",
    };
  }
  return {
    version: VERSION,
    usage: "feishu <cmd> [args] [flags]",
    principle:
      "免开放平台 AppID 审批，纯 HTTP 读写飞书云文档与多维表格；运行一次 feishu login 在独立隔离 Chrome Profile 扫码登录后，此后纯 HTTP 自动续期 + 无头截图永久零弹窗。",
    topLevel: "login | init | status | help | describe",
    globalFlags: GLOBAL_FLAGS.map((f) =>
      f.type === "boolean" ? `--${f.name}` : `--${f.name} <val>`,
    ),
    domains: DOMAINS,
    next: "首次使用请运行 feishu login（扫码一次永久零弹窗）；feishu describe <cmd> 查看精确参数 Schema",
  };
}
