# 飞书云文档接口对接说明

环境：`<tenant>.feishu.cn`，Chrome 158，docs 前端 `release-web-2026.12.2`。
方法：浏览器远程调试面板记录页面请求，并结合前端资源里的接口常量表交叉核对字段。

---

## 1. 结论（先说重点）

| 能力 | 是否可纯 HTTP 直连登录态 | 接口 |
|---|---|---|
| 读文档全文（含表格/块树） | ✅ 已验证 | `GET /space/api/docx/pages/client_vars?id=<token>` |
| 文档元信息 / 标题 / 归属 | ✅ 已验证 | 同上响应内 `meta_map` |
| 权限动作位（能否 edit 等） | ✅ 已验证 | `POST /space/api/suite/permission/document/actions/state/` |
| 新建文档 | ✅ 载荷已知（FormData） | `POST /space/api/explorer/v2/create/object/` |
| 复制文档 | ✅ 载荷已知（FormData） | `POST /space/api/explorer/v2/clone/` |
| 删除 / 移入回收站 | ✅ 载荷已知（FormData） | `POST /space/api/explorer/v2/remove/object/` |
| 改标题 | ✅ 载荷已知 | `POST /space/api/doc.v2/update_title` |
| 改正文（块级增删改） | ✅ 已打通（文本级） | `POST /space/api/docx/blocks/user_change/` |
| 正文实时协同 | ❌ 走 WS | `wss://ccm-frontier.feishu.cn/ws/v2`（protobuf 二进制帧） |

**关键判断**：正文读取**不需要**碰 WebSocket 和 protobuf。`client_vars` 一次返回整篇文档的
`block_map` + `block_sequence`（实测 771 块 / 2053 块，426 KB 单响应），纯 HTTP 拿全量块树。
写入侧才是 `user_change` 语句流（或 WS 通道），需要构造 op 数组。

---

## 2. 鉴权层：Cookie + CSRF 双要素

浏览器里的登录态直接可用，两样东西缺一不可：

1. **Cookie**（域 `.feishu.cn`）：`session`、`session_list`、`sl_session`、
   `passport_app_access_token`（各子域各一份）、`_csrf_token`。
2. **请求头 `X-CSRFToken`** = `_csrf_token` 的原始值（形如
   `<csrf_hex>-<unix_ts>`）。

实测：去掉 `X-CSRFToken` → `403 csrf token error`；带上 → `200 code:0`。
CSRF 令牌会轮转，页面加载时会 `POST /accounts/csrf` 刷新，**令牌过期需重新从 Cookie 取**。

必带的"指纹类"头（部分接口不校验，但漏了会降级或报参数错）：

```
Referer: https://<tenant>.feishu.cn/docx/<token>
doc-platform: web
doc-os: mac
doc-biz: Lark
ccm-scene: web
F-Version: docs-12-8-1796717515277
X-Request-Id / Request-Id: <随机 28~32 位>
User-Agent: <正常 Chrome UA>
```

`pandora_ws` 的票据走 `POST /space/api/pandora_ws/ws_ticket/`（返回 `data.ticket`，base64）；
passport 侧另有 `GET https://<host>/suite/passport/frontier_ticket/?local_device_id=<did>`。
其中 `member_id`（数字，如 `<member_id>`）≠ `user.id`（如 `<user_id>`），
`user_change` 需要前者。

---

## 3. 读：文档块树

```
GET /space/api/docx/pages/client_vars?id=<doc_token>
```

响应 `data` 字段：

| 字段 | 含义 |
|---|---|
| `block_map` | `{block_id: {id, version, data:{type, children, text, ...}}}` |
| `block_sequence` | 扁平块顺序（渲染序遍历入口） |
| `meta_map` | 标题、owner、create/update/edit 时间、tenant_id |
| `has_more` + `next_cursors` | 超大文档分页（配合 `mode=4&limit=N&cursor=`） |
| `user_map` | 文档内出现过的用户 |

分页参数（来自 JS `fetchRecords`）：`baseURL=/space` + `/api/docx/pages/client_vars`，
`{id, mode:4, limit:N, cursor, block_id}`。注意 `mode=4` 不带合法 cursor 会
`4000091 invalid paging cursor`，默认全量请求不要加。

文本还原：`block.data.text.initialAttributedTexts.text` 是
`{段号: 字符串}` 分片字典，按 key 拼接即得纯文本；`attribs` 是样式区间。

---

## 4. 写：块级变更语句流（已跑通，纯 HTTP 可写）

```
POST /space/api/docx/blocks/user_change/     Content-Type: application/json
{
  "member_id": "<数字，实测用 user.id 亦可>",
  "uuid": "<uuid4>",
  "page_id": "<doc_token>",
  "change_map": {
    "<block_id>": {
      "id": "<block_id>",
      "version": <该块当前 version>,          // 乐观锁，来自 client_vars
      "payload": { "ops": [ {
          "p": ["text"],
          "subType": { "t": "easysync", "o": {
              "zone_changesets": { "0": "<changeset>" },
              "apool": { "numToAttrib": { "0": ["author", "<user_id>"] }, "nextNum": 1 }
          }}
      } ] }
    }
  }
}
→ data.type = "ACCEPT_COMMIT"，块 version +1
```

### changeset 语法（easysync，长度全为 base36）

```
Z:<oldLen><|><delta><ops>$<charBank>
  |        = ">" 增长 / "<" 缩短
  <ops>    = 序列：=N 保留 / -N 删除 / +N 插入 / *M 应用属性集M
  charBank = 插入的文本，紧跟 $ 之后
```

实测样例（块内文本 10 字符 → 追加 7 字符）：

| 操作 | changeset | 结果 |
|---|---|---|
| 追加 | `Z:a>7=a*0+7$+APPEND` | ✅ |
| 整块替换 | `Z:h<9-h*0+8$REPLACED` | ✅ |
| 插入到 pos | `Z:h>3=5*0+3=c$<<<` | ✅ |

解析器源码位置：`4fd003ed…js` 里 `var t=/Z:([0-9a-z]+)([><])([0-9a-z]+)|/.exec(e)`
—— 注意第三个捕获组是 **delta 而非 ops 起始**，ops 从 `t[0].length` 开始、到 `$` 结束。

> 踩过的坑：漏掉 delta 写成 `Z:0>*0+...` 会被引擎当成 insert-at-0；`-N` 与 `*M` 顺序写反会返回
> `4000028 algorithm process fail`。删除必须 `-N*M` 顺序，且 delta 要等于 newLen-oldLen。

实现见 `src/changeset.ts` 与 `src/api_client.ts`：`n36 / csAppend / csReplace / csInsert / commitText`。

### 4b. 造块（新增段落 / 插入块）—— 已打通

块结构变更不走 easysync，走 **op 数组 + action 对象**，一次 commit 里可同时带多个 block：

```json
"change_map": {
  "<新块id>":  {"id":"<新块id>", "version":0,
                 "payload":{"ops":[{"p":[], "action":{"oi": { <完整块JSON> }}}]}},
  "<父块id>":  {"id":"<父块id>", "version":<父当前version>,
                 "payload":{"ops":[{"p":["children", <插入下标>], "action":{"li":"<新块id>"}}]}}
}
```

- `oi`（op insert）= 插入块对象，块 id **由客户端随机生成 27 位字母数字**
- `li`（list insert）= 把块挂到父块 children 的指定下标
- 块对象最小结构：

```json
{"parent_id":"<父块id>","type":"text","children":[],"comments":[],"revisions":[],
 "author":"<user_id>",
 "text":{"initialAttributedTexts":{"text":{"0":""},"attribs":{"0":""}},
         "apool":{"numToAttrib":{},"nextNum":0}},
 "folded":false}
```

落地流程（实测 3 段一次成功）：**commit1 建块+挂载** → **commit2 往新块写 easysync 文本**。

> 长度陷阱：changeset 的 `+N` / `=N` 长度按 **JS UTF-16 code unit** 计，
> Python 里必须用 `len(s.encode('utf-16-le'))//2`，否则 emoji（🚀 占 2）会被截断成半个字符。

### 4c. 样式与块类型（点击菜单才出现的操作）—— 已抓到

**块类型（列表 / 标题 / 引用 / 分割线）** 不碰文本，只改 `type` 属性：

```json
{ "<blockId>": { "id":"…", "version":N, "payload": { "ops": [
    {"p":["type"], "action":{"od":"text", "oi":"bullet"}} ] } } }
```

`od` = 旧值、`oi` = 新值。实测 `text→bullet`、`text→quote` 均 `success`。
分割线则是造块时把 `oi` 块对象的 `type` 直接设为 `divider`（无需 text 字段）。

**字体样式（加粗 / 斜体 / 下划线 / 删除线 / 行内代码）** 走 `p:["text"]` + easysync，
但 easysync **不支持原地改属性**，必须"删除全文 + 带属性重插"：

```
cs      = Z:<n<0  -n  *0*1  +n$原文        # n = 块内文本长度(UTF-16)
apool   = {"numToAttrib": {"0":["author","<uid>"], "1":["bold","true"]},
           "nextNum": 2,
           "attribToNum": {"author,<uid>":0, "bold,true":1}}
```

读回校验：`initialAttributedTexts.attribs[0] == "*0*1+u"`（u = 30，base36 长度）。

> 坑：apool 里**必须**带上 `["author", uid]` 这一项，只写 `["bold","true"]` 会
> `4000002 invalid param`。多属性顺序与 `*` 串顺序一致即可（`*0*1*2`）。

已知的 attrib 键值对：`["bold","true"]`、`["italic","true"]`、`["underline","true"]`、
`["strikethrough","true"]`、`["inlineCode","true"]`（实测 `inline-code` 会报 `4000020 schema mismatch`）、`["author",<uid>]`。

**尚待确认的**：字号、文字颜色/背景色、对齐、有序列表的起始值、代码块语言、callout 图标。
这些 attrib 键名还没抓到，需要用同样方法逐个点一遍 UI 复现。

### 4d. 编辑器动作全量字典（下拉菜单逐项对应）

`user_change` 的 `ops[]` 只有 4 个动词，所有 UI 操作都是它们的组合：

| 动词 | 形态 | 含义 |
|---|---|---|
| `oi` | `{"p":[], "action":{"oi":{<块对象>}}}` | insert 块 |
| `li` | `{"p":["children",i], "action":{"li":"<块id>"}}` | list insert，挂到父块 children[i] |
| `ld` | `{"p":["children",i], "action":{"ld":"<块id>"}}` | list delete，从父块摘掉（实测生效） |
| `od`/`oi` | `{"p":["<属性>"], "action":{"od":旧,"oi":新}}` | 属性替换 |

#### 块属性（`p:["属性名"]`，全部实测通过）

| 属性 | 取值 | 对应 UI 动作 |
|---|---|---|
| `type` | 见下表 | 「转换为」菜单：正文/标题/列表/引用/代码块/分割线… |
| `align` | `""` / `left` / `center` / `right` | 对齐方式 ✅ |
| `done` | `true` / `false` | 待办勾选 ✅ |
| `seq` | 数字字符串 | 有序列表起始序号 |
| `seq_level` | 数字 | 列表层级（tab 缩进） |
| `folded` | bool | 折叠标题下内容 |
| `hidden` | bool | 隐藏块 |
| `locked` | bool | 锁定块 |
| `parent_id` | token | 把块移到别的父块下 |
| `comments` / `revisions` / `author` | 数组/uid | 内部字段，引擎会连带重写 |

#### 内联属性（apool `numToAttrib` 的键值对，共 17 个，来自前端 JSON Schema）

| attrib 键 | 值格式 | 对应 UI 动作 |
|---|---|---|
| `bold` | `"true"` | 加粗 ✅ |
| `italic` | `"true"` | 斜体 ✅ |
| `underline` | `"true"` | 下划线 ✅ |
| `strikethrough` | `"true"` | 删除线 |
| `inlineCode` | `"true"` | 行内代码 |
| `textHighlight` | `rgb(r,g,b)` / `rgba(…)` | **文字颜色** ✅ |
| `textHighlightBackground` | `rgb(…)` / `rgba(…)` | **文字底色** ✅ |
| `link` | url 字符串 | 超链接 |
| `link-id` | 链接 id | 超链接（内部） |
| `unlink` | `"true"` | 取消超链接 |
| `equation` | 公式内容 | 行内公式 |
| `inlineblock` | 块 id | 行内块/引用 |
| `author` | uid | **必带**，缺了会 `4000002` |
| `objectID` / `iframeId` / `trigger` / `folded` | 内部 | 组件/书签/表情等 |

#### 块类型全枚举（`type` 可取值，取自前端 `AI` 常量）

```
text page heading1..heading9 headingn
bullet ordered todo
quote quote_container callout code divider
grid grid_column table table_cell
image file iframe bookmark
sheet bitable base_refer mindnote mindmap diagram whiteboard uml flowchart
equation poll view reference task task_list reminder pending
okr okrx okr_objective okr_key_result okr_progress
meego jira_filter chat_card mention_doc isv fallback selection snapshot topic
```

实测已完成转换：`text↔bullet↔todo↔ordered↔quote`、插入 `heading2` / `divider`、删除块。

#### 附件块 / 内嵌 JSON（已打通）

和图片同一套 `box/upload` 链路，三个差异点：

| 项 | 图片 | 附件 |
|---|---|---|
| prepare 的 `mount_point` | `docx_image` | `docx_file` |
| 分片上传 `/stream/upload/block/` 的 `mount_point` | `docx_image` | `docx_file`（均须先根据 `upload/blocks` 返回的 `needed_upload_blocks` 跳过秒传分片，并带 `seq`/`size`/`checksum`） |
| 回填凭证 的路径 | `p:["image"]` 整体替换 | **`p:["file","token"]`** 嵌套路径，只改 token |

块结构：

```json
{"type":"file", "align":"",
 "file":{"token":"", "mimeType":"application/json", "size":212, "name":"spec.json",
         "width":0, "height":0, "originWidth":0, "originHeight":0}}
```

前端真实行为还会套一层 `view` 块（`view_type:"Preview"`）再挂 file 块，但直接挂到页面下
也能正常渲染，可以省掉。

实测：`spec.json`（212 字节）纯 HTTP 上传 → `file_token` 回填成功 → 客户端打开可见附件卡片。

#### 表格 / 代码块（已打通）

**表格** 一条 commit 建整套：table 块 + 每个 table_cell + 每格里的 text 块。

```
table 块 data:
  type: "table"
  rows_id: ["row" + 36 位字母数字 × 行数]   ← 必须 39 位且以 row 开头！后端 schema ^[0-9a-zA-Z]{39}$，前端按 /(row.+)(col.+)/ 拆分 cell_set，缺前缀会致前端渲染崩溃
  columns_id: ["col" + 36 位字母数字 × 列数] ← 同上，必须以 col 开头
  cell_set: {"<rowId><colId>": {"block_id": <单元格块id>,
                                "merge_info": {"row_span":1,"col_span":1}}}
  column_set: {"<colId>": {"column_width": 180}}  ← 精确像素列宽（窄屏含目录安全总宽 ≤700px）
  header_row: true / false
  header_column: true / false
  children: [<所有单元格块id>]             ← 服务端会清空，不强制

table_cell 块: type "table_cell", parent_id = 表格id, children = [该格里的 text 块id]
  可选属性: background_color (rgb/rgba)、vertical_align (""/top/middle/bottom)
```

**代码块** 就是普通文本块 + 三个额外字段：

```
type: "code", language: "Python", wrap: false,
caption: {text: {initialAttributedTexts: {text: {"0":"\n"}, attribs: {"0":"|1+1"}},
                 apool: {numToAttrib: {}, nextNum: 0}}}
```

`language` 用首字母大写的语言名（Python / JavaScript / Go / SQL / Plain Text …）。

> **多行文本的关键坑**：插入/删除 op 必须带换行计数标记 `|N`，
> 形如 `*0|1+d$内容`（N 为该段文本里的 `\n` 个数）。漏了它，多行内容会
> `4000020 schema mismatch`，单行却能过 —— 代码块、多段正文都会踩。

#### 引用 / 高亮块（已打通）

| 块 | 形态 | 要点 |
|---|---|---|
| `quote` | 自带 `text` 字段 | 单段引用，直接写文本 ✅ |
| `quote_container` | **无 text，只有 children** | 引用容器，内容放在子 `text` 块里 ✅ |
| `callout` | **无 text，只有 children + 主题字段** | 高亮块，必填 `emoji_id`/`emoji_value`/`background_color`/`border_color`/`text_color`/`align`，缺了报 `4000020 schema mismatch` ✅ |

高亮块实测可用配色（背景 / 边框）：

```
red      rgb(254,241,241) / rgb(251,191,188)
orange   rgb(255,245,235) / rgb(254,212,163)
yellow   rgb(254,251,224) / rgb(238,226,146)
green    rgb(238,251,238) / rgb(183,237,178)
blue     rgb(238,246,254) / rgb(168,209,250)
purple   rgb(247,240,254) / rgb(214,187,251)
neutral  rgb(245,246,247) / rgb(222,224,227)
```

`emoji_id` 是飞书内置 emoji 短名（如 `bulb`=💡、`blue_book`=📘、`link`=🔗、`pushpin`=📌、`warning`=⚠️、`rotating_light`=🚨、`x`=❌；注意**不能**固定填 `"x"`，否则图标全显示为红叉 ❌），`emoji_value` 是对应十六进制 code point（💡 = `1f4a1`，❌ = `274c`）。

容器块建法：一条 commit 里同时放三个 ops —— 容器 `oi` + 父块 `li` + 子文本块 `oi`（`parent_id` 指向容器）。

#### 图片块（已打通，纯 HTTP 全链路）

六步，缺一不可：

```
1) user_change  oi 建 image 块，image.token="" 占位（width/height 必须写真实值，0 会导致下一步 90001044）
2) POST /space/api/box/upload/prepare/
   {"mount_point":"docx_image","mount_node_token":"<图片块id>","name":"x.png","size":<字节>,
    "extra":{"drive_route_token":"<doc_token>"},"size_checker":false}
   → {upload_id, block_size, num_blocks}
3) POST /space/api/box/upload/blocks/
   {"blocks":[{"hash":"<base64(sha256(bytes))>","seq":0,"size":N,
               "checksum":"<adler32 十进制>","isUploaded":true}],
    "upload_id":U,"mount_point":"docx_image"}
   → data.needed_upload_blocks（空数组代表秒传命中，直接跳过第 4 步！）
4) 对 needed_upload_blocks 中的每片调用：
   POST https://internal-api-drive-stream.feishu.cn/space/api/box/stream/upload/block/?upload_id=U&seq=S&size=N&checksum=C&mount_point=docx_image
   Content-Type: application/octet-stream, body = 分片原始字节（注：merge_block 会返回 400 Param Error）
5) POST /space/api/box/upload/finish/
   {"upload_id":U,"num_blocks":1,"mount_point":"docx_image","push_open_history_record":0}
   → {file_token:"<file_token>"}
6) user_change  p:["image"] action {od:{token:""}, oi:{token:"<file_token>", align:"center", …}} 回填
```

校验算法（实测比对通过）：`hash = base64(sha256(文件字节))`、`checksum = adler32(文件字节)` 的十进制字符串。

坑：
- 新建的图片块要等 ~1s 才在文件服务可见，太早调 prepare 会 `90001044 mount node not exist`，需要重试。
- 图片块 `width/height` 用 0 也会触发同一错误，必须填真实尺寸。
- `box/file/cdn_url/` 返回的 `url` 拿到的**是密文**（响应里带 `secret`/`nonce`），前端用
  blob 解密后再渲染。要直接下载明文得自己实现解密，否则用编辑器打开验证最省事
  （页面里 `img.src` 是 `blob:`、`naturalWidth>0` 即说明解密渲染成功）。

## 5. 对象层：新建 / 复制 / 删除（FormData，非 JSON）

```python
# 新建（type=22 即 DOCX；parent_token 为空表示我的空间根目录）
POST /space/api/explorer/v2/create/object/
  form: type=22, parent_token=<folder_token>
  → data.obj_token

# 复制
POST /space/api/explorer/v2/clone/
  form: obj_token, obj_type=22, parent_token, title, need_comment=0, copy_source=7

# 删除（apply=1 表示走"申请/确认"流程，返回 233525003 时代表需要审批）
POST /space/api/explorer/v2/remove/object/
  form: obj_token, obj_type=22, apply=1
```

Wiki 空间的删除是另一个：`POST /space/api/wiki/v2/tree/del_node/`
JSON `{space_id, wiki_token, auto_delete_mode:0, synergy_uuid, apply:1}`。

改名：`POST /space/api/doc.v2/update_title`（baseURL `/space/api`，JSON `{token, title}`，待实测）。

---

## 6. 其他已抓到的可用接口

| 接口 | 用途 |
|---|---|
| `POST /space/api/explorer/v2/entity/info/` | 批量查对象归属 `{entities:[{obj_token,obj_type}]}` |
| `GET /space/api/user/` | 当前登录用户 + tenant_id（**验证登录态是否有效的探针**） |
| `GET /space/api/suite/permission/public.v4/` | 分享/公开权限设置 |
| `GET /space/api/docx/doc_info/editors` | 编辑者列表 |
| `POST /space/api/room/watch` | 订阅文档变更房间（长轮询/WS 前置） |
| `POST /space/api/rce/heartbeat` | 协同心跳，`revisions.engine_channel` 就是文档版本号 |
| `GET /space/api/box/stream/download/all/<file_token>/` | 附件/图片裸流下载 |
| `POST /space/api/box/file/cdn_url/` | 批量换图片 CDN 直链 |
| `POST /space/api/comment/commentid/all` | 拉全量评论 ID（query: `obj_type=22&token=<tok>&comment_type_list=0&comment_type_list=1&need_comment_relations=true`，返回 `partCommentIDs`/`wholeCommentIDs`/`finishCommentIDs`） |
| `POST /space/api/comment/batch` | 批量拉评论详情、嵌套回复与点赞统计（`application/x-www-form-urlencoded`：`obj_type=22&token=<tok>&comment_ids=...&need_reply=true&need_reaction=true`，返回 `comments` 及按 `refer_key=reply_id` 关联的 `reactions` 数组） |
| `POST /space/api/comment/add/` | 新增评论（urlencoded：`obj_type=22&token=<tok>&is_whole=1\|0&quote=...&content=...&comment_uuid=&reply_uuid=&notify=true`） |
| `POST /space/api/comment/reply/add/` | 回复评论（urlencoded：`obj_type=22&token=<tok>&comment_id=<cid>&content=...&reply_uuid=&notify=true`） |
| `POST /space/api/reaction/add/` | 评论点赞/表情回应（**必须** `application/x-www-form-urlencoded`，JSON 报 `code=2`：`refer_key=<reply_id>&reaction_key=<THUMBSUP等>&refer_type=COMMENT_REACTION&obj_type=22&obj_token=<tok>`） |
| `POST /space/api/reaction/delete/` | 取消评论点赞/表情回应（同上 urlencoded 字段，返回更新后的 `count` 与 `cur_user.react`） |
| `POST /space/api/comment/update/` | 解决/重开评论（urlencoded：`obj_type=22&token=<tok>&comment_id=<cid>&finish=1\|0`） |
| `GET /space/api/history/page/list/` · `POST /history/page/revert/` | 历史版本 / 回滚 |
| `POST /ssr/docx/blocks/` | 块级 SSR 渲染（转 HTML 用） |
| `POST /synced/create_with_blocks` | 同步块创建 |

---

## 7. 下一步实验（写入链路固化，需要一篇废弃文档）

1. 在页面里临时接管网络请求记录（保存一份请求日志），复现对应操作。
2. 用第 5 节的 HTTP 接口新建一篇空白文档（`type=22`）。
3. 在页面里手动敲一个字，`dump __FS_LOG` → 拿到真实 `user_change` 载荷。
4. 把载荷固化成模板，改文本后直接 HTTP 重放 → 对比 `client_vars` 结果确认落地。
5. 用 `remove/object/` 清掉测试文档。

拿到 op 模板后，正文增删改即全部走纯 HTTP，前后端完全脱离浏览器 UI。

---

## 8. 多维表格（Bitable / Base）纯 HTTP 协议（已全部打通）

飞书对象类型编码（官方枚举）：`0=folder`、`2=doc`、`3=sheet`、`8=bitable`（含 `/base/` 与 `/app/` 应用模式）、`11=mindnote`、`12=file`、`22=docx`、`30=slides`、`36=dashboard`、`83=bitable_table`。

| 能力 | 接口与载荷要点 |
|---|---|
| 列出我的多维表 | `GET /space/api/explorer/v3/my_space/obj/?obj_type=8&length=200`（过滤 `node.type === 8`） |
| 列出跨空间/共享多维表 | `GET /space/api/search/refine_search/?query=&count=50&offset=0&obj_types=8` |
| 新建 / 删除多维表 | `POST /space/api/explorer/v2/create/object/`（form `type=8`）· `remove/object/`（form `obj_type=8, apply=1`） |
| 重命名多维表 | `POST /space/api/bitable/update_meta/`（form `token, title`；注意 `doc.v2/update_title` 对多维表报 `code=2`） |
| 读取表清单、字段、视图与记录 | `GET /space/api/v1/bitable/<token>/clientvars?needBase=true[&tableId=tbl...&viewId=vew...]`，返回 `base`/`table` 字段可能是明文 JSON 或 `base64(gzip(json))` |
| 超大表分页拉取记录 | `GET /space/api/v1/bitable/<token>/records?tableId=<tid>&viewId=<vid>&offset=0&limit=200&tableRev=<rev>`（解压 `data.records` 得 `recordMap`） |
| 写入变更（记录/字段/子表） | `POST /space/api/rce/messages?member_id=<uid>`，请求头 `x-command: api.bitable.rce.message` |

### RCE 写入载荷结构与 ID 长度铁律

```json
{
  "type": "BITABLE_TABLE",          // 表级操作用 BITABLE_TABLE；增删子表用 BITABLE_BASE
  "data": {
    "type": "USER_CHANGES",
    "token": "<tableId 或 baseToken>", // 表级传裸 tbl...（配合 route_key=baseToken）；库级传 baseToken
    "route_key": "<baseToken>",        // 仅 BITABLE_TABLE 必带
    "localRev": 0,                     // 乐观锁版本，来自 table.meta.rev 或 base.rev
    "content_type": "gzip/base64",
    "operations": "<base64(gzip(JSON.stringify([{command, actions}])))>",
    "signature": "<uuid4>",
    "lang": "zh",
    "suiteLang": "zh"
  }
}
```

> **服务端强校验 ID 长度约束（超长或过短直接报 `50006 invalid FieldID format`）**：
> - `fld` + 7 位字母数字 = **10 位**
> - `vew` + 7 位字母数字 = **10 位**
> - `opt` + 7 位字母数字 = **10 位**
> - `rec` + 11 位字母数字 = **14 位**
> - `tbl` + 13 位字母数字 = **16 位**
>
> **操作要点**：
> - 新增字段 `data.addField` 后若含单选/多选 `options`、数字 `formatter` 或日期 `dateFormat`，需在同一 operation 紧跟一条 `data.setFieldAttr` 写入 `property`。
> - 新建子表 `base.addTableV2` 必须在 `data.snapshot` 中携带完整的初始 `fieldMap`、`primaryKey`、`viewMap` 与 `rankInfo`。
> - `data.addRecordV2` 按 base36 `rankStep`（默认 `1048576`）从 `table.rankInfo.nextRank` 递增生成 `tableRank`。
