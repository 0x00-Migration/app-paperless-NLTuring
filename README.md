# Paperless-ngx · 文档归档与 OCR（Dopame OS 迁移版）

把开源项目 [paperless-ngx](https://github.com/paperless-ngx/paperless-ngx)（★ 48,843，GPL-3.0）迁移到 Dopame OS 的版本。

原项目是一个文档管理系统：导入文档 → OCR → 自动分类 → 全文搜索。本迁移版按项目卡的范围实现这条主线：
创建管理员并登录 → 上传扫描 PDF → OCR 完成后能搜到其中的文字 → 给文档加标签/通讯方/类型 → 建匹配规则让新导入的文档自动打标签。

## 与原项目的关系

| | 原项目 Paperless-ngx（v3.5.1） | 本迁移版 |
|---|---|---|
| 形态 | Django 网页服务 + Celery worker + 导入进程 + Angular 前端 | 一个 Dopame 应用：一个后端进程 + 一个处理子进程 + 纯 DOM 前端 |
| 数据库 | PostgreSQL（必需） | 进程内 SQLite（随包，不需要安装） |
| 全文检索 | PostgreSQL 全文检索 | SQLite FTS5；中文按逐字切分后做短语匹配 |
| 队列 | Redis + Celery（必需） | 文档表里的状态字段 + 处理进程轮询 |
| OCR | 原生 Tesseract + ocrmypdf + Ghostscript + unpaper | Tesseract 的 WASM 版 + MuPDF 的 WASM 版（都在 `vendor/` 随包） |
| 口令 | Django 的 PBKDF2 | `node:crypto` 的 scrypt |
| 界面 | Angular | 纯 DOM 重写，无框架 |

许可证：原项目为 GPL-3.0（Copyright © paperless-ngx contributors）。本仓库的改动按同样的 GPL-3.0 公开，见 [LICENSE](./LICENSE)。

## 核心功能（对应项目卡四条验收项）

1. **创建管理员并登录** —— 第一次启动时界面显示「创建管理员」，创建后自动登录；之后用同一账号登录，退出再登录数据都在。
2. **上传一份扫描 PDF，OCR 完成后能搜到其中的文字** —— 上传后文档进入队列，处理进程逐页判断：有文字层直接取文字，没有（扫描件）就渲染成 300 DPI 位图交给 Tesseract 识别；结果写进全文索引，搜索时命中片段带高亮。
   识别结果过短时（版式特殊或页面几乎空白）会自动换两种分页模式重试，取字最多的一次。
3. **给文档加标签、通讯方、类型** —— 文档详情里可以改标题、勾标签、选通讯方和文档类型；标签/通讯方/类型各有管理页，可以新建和删除。
4. **建匹配规则，新导入的文档自动打标签** —— 规则按「正文 / 文件名 / 标题」加「包含 / 忽略大小写包含 / 完全相同 / 正则」匹配，命中后打标签、指定通讯方、指定类型。文档处理完 OCR 之后自动套用。

## 运行架构

```
┌────────────────────────── 一个 Dopame 应用 ──────────────────────────┐
│                                                                      │
│  窗口（index.html + src/）                                            │
│    │ fetch('/api/…')                                                  │
│    ▼                                                                 │
│  后端 server.ts（API 进程）                                            │
│    ├─ 认证 / 文档 / 标签 / 通讯方 / 类型 / 规则 / 状态                 │
│    └─ 子进程（`bun server.js --worker`）                              │
│         └─ 取队列里的文档 → 提取文字（文字层或 OCR）→ 套规则 → 建索引   │
│                                                                      │
│  数据库：SQLite（$ACDE_APP_DATA/paperless.db，WAL）                   │
│  原文件：$ACDE_APP_DATA/documents/<id>.<扩展名>                       │
│  OCR：MuPDF(WASM) 渲染 + Tesseract(WASM) 识别，语言包随包              │
└──────────────────────────────────────────────────────────────────────┘
```

后端**不监听 TCP 端口**：`acdev` 把 `listen()` 换成了 unix socket，页面用同源的 `/api/…` 访问自己的后端。

OCR 是同步的 WASM 调用，所以放在独立子进程里跑，界面在 OCR 期间不会卡住；子进程起不来时退回在 API 进程里跑，功能不变（设置页会写明当前是哪一种）。
处理进程启动或切换时，会把还停在「处理中」的文档重新排队，不会因为一次崩溃卡死队列。
窗口打开时后端可能还没就绪，页面会自动重试几次；一直连不上会显示「后端还没准备好」和重试按钮，而不是误显示登录页。

## 随包与现场安装

**随包**（都在 `vendor/`，由 `backend.files` 带进包）：

| 内容 | 用途 | 许可 |
|---|---|---|
| `vendor/mupdf/`（10 MB wasm） | PDF/图片渲染、取文字层、页面预览 | MuPDF，AGPL-3.0 |
| `vendor/tesseract/`（两个核心，各 2.8 MB wasm） | OCR 引擎（先试 SIMD 版，不支持退到普通版） | Tesseract / tesseract.js-core，Apache-2.0 |
| `vendor/tessdata/` | 语言包：简体中文 `chi_sim`、英文 `eng` | tessdata，Apache-2.0 |
| `vendor/samples/` | 两份示例扫描件（纯图片、没有文字层的 PDF），方便直接验收 | 本仓库生成 |

**数据库**：进程内 SQLite，随包，不需要安装。

**现场安装**：无。项目卡的「现场安装」一栏为空，验收环境只装本应用即可运行。

## 安装与使用

```bash
bun install          # 只有 @acde/api 一个开发依赖；OCR 的 wasm 和语言包已在仓库里
acdev check          # 检查配置
acdev build          # 构建到 .acde/
acdev dev            # 在 acdev 运行时里跑，改代码自动刷新
acdev test           # 跑 e2e 测试（8 个）
```

在 Dopame OS 上只要装构建出的应用就能启动，不需要另外装任何东西。

### 走一遍四条验收项

1. 打开应用 → 「创建管理员」：用户名至少 3 个字符、密码至少 6 位 → 「创建管理员并登录」。
2. 文档页点「导入示例扫描件」（或「上传文档」选自己的扫描 PDF）→ 列表里状态从「排队中」变成「已完成」。
3. 在「搜索」框输入 `星海科技` → 点「搜索」→ 命中的文档出现，片段里关键词高亮。
4. 点文档的「打开」→ 勾上标签、选通讯方和文档类型 → 「保存」；标签/通讯方/类型可以先在左侧对应页面新建。
   同一页里的「正文」文本框可以直接改 OCR 认错的字 → 「保存正文」。
5. 左侧「匹配规则」：填规则名称、匹配内容（例如 `发票`）、「打标签」选一个标签 → 「新建规则」。
6. 回到文档页再「导入示例扫描件」→ 新文档处理完后自动带上了规则指定的标签。

### 每条核心功能的验证步骤

| 验收项 | 怎么验 | 期望 |
|---|---|---|
| 创建管理员并登录 | 首次启动填用户名、密码 → 提交；退出后再登录 | 进入文档页，侧栏显示「已登录：<用户名>」 |
| 扫描 PDF OCR 后可搜 | 导入示例扫描件 → 等状态变「已完成」→ 搜索 `星海科技`、`开票日期` | 文档命中，片段带高亮；搜不存在的词会提示没有找到 |
| 加标签、通讯方、类型 | 新建标签/通讯方/类型 → 打开文档 → 勾选并保存 | 列表里文档带上对应标签、通讯方、类型 |
| 匹配规则自动打标签 | 新建规则（正文包含 `发票` → 打标签）→ 再导入一份文档 | 新文档处理完后自动带上该标签 |

### 自动化测试

`e2e/paperless.e2e.ts` 里有 8 个测试，每个测试拿一个全新的隔离会话，在真实运行时里走上面的流程：

| 测试 | 验证什么 |
|---|---|
| 创建管理员并登录 | 验收项 1（含退出后重新登录） |
| 导入扫描件，OCR 完成后能搜到其中的文字 | 验收项 2（确认命中来自全文索引而不是模糊匹配兜底） |
| 给文档加标签、通讯方、类型 | 验收项 3 |
| 建匹配规则，新导入的文档自动打标签 | 验收项 4 |
| 用文件选择器上传自己的扫描 PDF | 验收项 2 的另一条路径：走系统文件选择器上传，不靠示例按钮 |
| OCR 正文可以人工校对，改完能被搜到 | 新功能：改正文后索引同步更新 |
| 核心流程连续走两遍不出错 | 「跑得稳」：导入 → 搜索 → 清除连走两遍，文档数正确累加、页面没有错误提示 |
| 总管 AI 的动作能走通同一条验收流程 | 动作接口：建管理员 → 导入 → 等处理 → 搜索 → 打标签 |

## 总管 AI 可以调用的动作

应用在 `acde.config.jsonc` 的 `actions` 里声明了 24 个动作，页面一加载就注册处理函数
（`src/agent-actions.js`），所以**登录页上也能调用 `setup-admin` / `login`**。
动作走的是和界面同一套后端接口，AI 做的和人在界面上做的等价。

| 动作 | 作用 | 对应验收项 |
|---|---|---|
| `setup-admin` / `login` / `logout` | 创建管理员 / 登录 / 退出 | 创建管理员并登录 |
| `upload-document` | 导入文档：给 `path`（本机路径）或 `contentBase64` + `filename` | 上传扫描 PDF |
| `import-sample` | 导入随包的示例扫描件（`zh` / `en`） | 上传扫描 PDF |
| `wait-for-processing` | 等一份文档处理完再返回 | — |
| `list-documents` | 列文档；给 `query` 就是全文搜索 | OCR 后搜到文字 |
| `get-document` | 文档详情，含 OCR 正文 | — |
| `update-document` | 改标题、正文、标签、通讯方、类型 | 加标签、通讯方、类型 |
| `delete-document` / `reprocess-document` | 删除 / 重新排队 | — |
| `list-tags` / `create-tag` / `delete-tag` | 标签 | 加标签 |
| `list-correspondents` / `create-correspondent` / `delete-correspondent` | 通讯方 | 加通讯方 |
| `list-document-types` / `create-document-type` / `delete-document-type` | 文档类型 | 加类型 |
| `list-rules` / `create-rule` / `delete-rule` / `apply-rule` | 匹配规则 | 建规则自动打标签 |
| `status` | 运行状态：存储、OCR、进程、文档数量 | — |

用 `acdev action` 可以像总管 AI 那样调用：

```bash
acdev action paperless-ngx setup-admin '{"username":"admin","password":"secret123"}'
acdev action paperless-ngx import-sample '{"name":"zh"}'
acdev action paperless-ngx wait-for-processing '{"id":1,"timeoutSeconds":60}'
acdev action paperless-ngx list-documents '{"query":"星海科技"}'
acdev action paperless-ngx create-tag '{"name":"发票","color":"#d9480f"}'
acdev action paperless-ngx create-rule '{"name":"发票规则","field":"content","operator":"icontains","value":"发票","assignTagId":1}'
acdev action paperless-ngx update-document '{"id":1,"tagIds":[1],"correspondentId":null}'
```

## 本迁移版新增的功能

原项目没有、这一版加上的：

1. **示例扫描件一键导入** —— 随包两份纯图片 PDF（中文发票、英文发票），点一下就能走完「上传 → OCR → 搜索」，不用自己准备扫描件。
2. **匹配规则一键套用到已有文档** —— 规则建好后可以点「套用到已有文档」，把规则补打到已经处理过的文档上。
3. **OCR 置信度与页数展示** —— 每份文档显示 OCR 过的页数和平均置信度，便于判断哪份需要人工核对。
4. **OCR 正文在线校对** —— 文档详情里的正文可以直接改（修 OCR 认错的字），保存后搜索索引同步更新。原项目的界面不能改 OCR 出来的正文。

## 验证记录

| 验证了什么 | 在哪验的 | 结果 |
|---|---|---|
| 四条验收项 + 上传路径 + 校对 + 连续两遍 + 动作接口（8 个 e2e） | Windows，acdev 运行时（后端跑 Bun） | 全部通过 |
| 动作接口整条链路（建管理员 → 导入 → 等 OCR → 搜索 → 打标签） | Windows，`acdev dev` 会话（后端跑 Node.js） | 通过 |
| 数据不丢：完全退出再打开 | Windows，`acdev dev` 停掉再起 | 管理员账号、文档、OCR 正文都还在 |
| 配置与构建 | GitHub Actions（ubuntu-24.04）：`acdev check --platform linux` + `acdev build` | 通过 |
| Dopame OS 实际运行 | `acdev vm` 虚拟机 | **没跑成**：宿主机的客户机代理连不上（见已知问题） |

## 目录结构

```
server.ts                应用入口：API 进程 + 处理子进程
src/server/
  db.ts                  SQLite 数据层、FTS5 索引、中文分词、规则匹配
  http.ts                HTTP 接口
  pipeline.ts            导入流水线：取文字层或 OCR → 套规则 → 建索引
  ocr.ts                 MuPDF 渲染 + Tesseract 识别（进程内直接驱动 WASM）
src/
  main.js                页面：登录/创建管理员 + 六个页面 + 文档详情
  agent-actions.js       总管 AI 动作的处理函数
  api.js                 后端接口封装
  styles.css
vendor/                  随包的 wasm、语言包、示例扫描件
e2e/paperless.e2e.ts     8 个端到端测试
```

## 已知问题与差异

- **没有在 Dopame OS 真机上跑过。** 开发机是 Windows：7 个 e2e 测试在 acdev 运行时里全部通过，
  动作接口另外用 `acdev action` 在开发会话里跑通了整条链路。CI（`acdev check --platform linux` + `acdev build`）验证了能构建。
  也试过用 `acdev vm` 在 Dopame OS 虚拟机里跑同一套 e2e，但宿主机上虚拟机的客户机代理连不上
  （QGA socket 报 Windows 错误 10055），没跑成，所以 Linux 上的实际运行仍未验证。
- **后端在 Bun 和 Node.js 下都跑过。** Dopame OS 上是 Bun（`bun:sqlite` + `Bun.serve`）；
  开发机上 `acdev dev` 可能用 Node.js 启动后端，这一版两种运行时都支持（`node:sqlite` + `node:http`）。
- **只支持 PDF 和图片**（PNG / JPEG / TIFF / WebP）。原项目用 Tika 处理的 Office 文档没有迁移。
- **OCR 只随包简体中文和英文两种语言**，其他语言需要自己放语言包；原项目可以装任意 tesseract 语言包。
- **不做图像预处理，也不写回 PDF。** 原项目用 unpaper 纠偏去噪、用 Ghostscript 生成带文字层的 PDF/A；
  这一版把原文件原样保存，OCR 文本存在数据库里，预览时按页渲染成图片。
- **全文检索的语义和 PostgreSQL 不一样。** 中文按逐字切分后做短语匹配，英文按词前缀匹配；
  搜不到时会退到模糊匹配，并在界面上写明。
- **只有管理员一个账号**，没有原项目的多用户、分组和权限。
- **没有迁移**：邮件导入、消费目录监听、自定义字段、保存的视图、审计日志、批量编辑、导出、合并/拆分 PDF、REST API token。
- **匹配规则对通讯方和文档类型只在文档还没有值时才设置**，不会覆盖已经填好的；标签是累加的。
- **界面只有中文**，没有做多语言。
- **删除要点两次**（「删除」→「确认删除」），因为运行时没有 `confirm()` 弹窗。

## 使用的 AI 工具

本迁移由 AI 编码助手（ZCode）辅助完成：阅读 acdev 文档与 SDK 类型、验证 OCR 技术路线（MuPDF WASM + Tesseract WASM + SQLite FTS5）、
编写后端与前端、在 acdev 运行时里实测四条验收功能、编写并运行 e2e 测试。代码由人工审阅后提交。

## 署名

- 原项目 [paperless-ngx/paperless-ngx](https://github.com/paperless-ngx/paperless-ngx)，Copyright © paperless-ngx contributors，GPL-3.0。
- 随包的第三方组件：MuPDF（AGPL-3.0，见 `vendor/mupdf/LICENSE`）、Tesseract 与 tesseract.js-core（Apache-2.0，见 `vendor/tesseract/LICENSE`）、
  tessdata 语言包（Apache-2.0）。
