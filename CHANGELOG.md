# Changelog

本项目遵循 Keep a Changelog 的结构，版本号采用语义化版本。

## [Unreleased]

### Added

- 新增 `src/client/dsh-integration.ts`：集中放置无 React/DOM 依赖的 DSH 版本桥接逻辑（快捷键默认值与运行端提示、右侧栏页签与导览定义、打开右侧栏面板的会话检查、工作区草稿交接与错误文案）。
- 新增 `test/dsh-integration.test.mjs`（9 项契约测试），并在 `test/templates.test.mjs`、`test/http-api.test.mjs` 补充 DSH 0.3 `OfficeKitError` 全错误码与 HTTP 映射回归；测试总数由 97 项增加到 107 项（13 个测试文件）。

### Changed

- 文档同步 DSH 0.3 适配：注明 DSH 0.3 宿主 Node 要求（`^24.22.3 || >=26.13.1`，打包 Desktop 自带运行时）、桌面/Web 快捷键差异、右侧栏会议面板入口、OfficeKit 错误语义，以及真实桌面端尚未端到端验证的边界。
- `package.json` 的 `dsh.client.inject` 补充 `@deepseek-ai/dsh-client-ui-sidebar` 与 `@deepseek-ai/dsh-client-ui-renderer`；`meeting-controller.ts` 的 `conversationHandoff` 支持异步回调并新增 `showError()`；浮窗顶部新增“在右侧栏打开”按钮，`components.tsx` 新增 `sidebar` 图标。

### Fixed

- 修复 DSH 0.3 快捷键注册必然失败：`meetscribe.toggle` 的 Web 默认键位由非法的 `Ctrl+E` 改为 DSH 0.3 允许的 `Mod+Shift+,`（`Comma + primary + shift`，三平台通用，避开内置 `Mod+/` 等默认值），桌面端保持 Ctrl+E；输入框入口提示按运行端显示对应快捷键，注册抛错时继续使用 DOM Ctrl+E 兜底。
- 修复 DSH 0.3 右侧栏会议面板不可达且被直接注册为浮窗 Portal：注册 `sidebar.right.pane.tab` 时改用 `MeetingPanelApp`（显式 `panel` 模式），为页签定义增加 `guide` 导览入口“会议记录”，浮窗顶部按钮调用 `sidebarRight.openTab('meetscribe')` 并在成功后关闭浮窗；当前没有显示中会话（如主工作台）时显示中文引导提示并保持浮窗，不泄露内部错误。
- 修复 DSH 0.3 `OfficeKitError` 被统一落成通用 500：按 `unavailable`/`busy`（503）、`timeout`（504）、`source-changed`（409）、`input-too-large`（413）、`output-too-large`/`invalid-output`（502）、`unsupported-format`（415）、`invalid-document`（422）、`invalid-request`（400）、`failed`/未知码（500）映射为固定中文消息，不返回引擎诊断或本机路径，并保留旧版中文/英文不可用消息的 503 兼容。
- 修复窄屏浮窗头部横向溢出：新增“在右侧栏打开”按钮后，≤380px 视口隐藏装饰性品牌标记，360px 宽度下 9 个头部控制按钮全部可见且不溢出。
- 修复 DSH 0.3 无 Workspace 时“在 DSH 对话中整理”静默丢弃草稿：异步交接先等待 `workspaces`/`sessions` 列表 ready，已有工作区时由 DSH 选择当前/最近工作区，首次安装调用 `initializeDefault()` 并显式传入返回的 `workspaceId`；无法初始化、超时或取消时显示中文错误并保持浮窗打开，DSH 0.2.2 无 `workspaces` 服务时保持原有 `startSession` 调用。

### Verified

- `npm run typecheck` 通过；`npm test` **107/107 通过**（13 个测试文件）；`npm run build`、`npm run sample:ui`（组件交互断言含浮窗右侧栏入口与 360px 窄屏头部布局、12 张截图重新生成）通过；`npm pack --dry-run` 通过（36 个文件，包体约 1.8 MB，解压后约 3.4 MB）；文档相对链接与脱敏扫描通过。
- 已对照官方 `@deepseek-ai/dsh@0.3.0-rc.4` 包核对快捷键注册校验与内置默认键位、右侧栏页签/导览与 `openTab` 行为、`workspaces` 服务与 `startSession` 草稿逻辑、`OfficeKitError` 错误码及 `dsh.client` manifest 字段。
- 未在真实 DSH 0.3 Desktop 中执行端到端 GUI 验证（当前开发环境 Node 版本不满足 0.3 CLI 引擎要求）；真实快捷键分发、右侧栏宿主渲染、工作区 RPC 和真实 OfficeKit 转换仍需在目标环境验收，详见 [TESTING.md](TESTING.md)。

## [2.0.0] - 2026-12-19

### Added

- 浮窗新增“结束会议”控制与 Host `POST /meetings/:id/finish`：先定稿当前句再将会话标记为 `completed` 并写入 `endedAt`；已结束会议不可继续录音，但可生成纪要或新建会议。
- 展开逐字稿新增“自动跟随”开关与原始/清理文本切换；设置页新增全局快捷键状态、最多发言人数（默认 8，支持 2–16）和“取消下载”按钮。
- 模型下载新增无数据空闲超时（默认 120 秒）与 `/models/download/cancel`；取消或超时不会切换镜像、不会把部分 `.part` 文件当作模型，并会恢复旧文件。
- 纪要模型目录优先读取 Harness 0.3 `modelController.catalog()`，兼容 0.2.2 `sessionController.modelCatalog()`；保留 Provider 分组/顺序、推理强度和 failures，读取失败不回退到另一套枚举。
- 新增 4 个自动化测试文件（`hardening.test.mjs`、`http-api.test.mjs`、`client-asr.test.mjs`、`features.test.mjs`），并补充安全边界、Host HTTP 全链路、浏览器 ASR flush/恢复/重试、下载超时取消、模板前缀与恶意包、Word 版本命名防覆盖与取消等回归；测试总数由 83 项扩充到 97 项（仍为 12 个测试文件）。
- 新增 `.github/workflows/ci.yml`，在 Windows runner 上对 Node 22/24 执行 `npm ci`、类型检查、97 项测试与 `sample:word`。
- 新增 `npm run verify:models` / `smoke:asr` 的前置构建，以及 `src/shared/errors.ts`、`src/shared/version.ts` 统一错误与版本来源。
- 新增识别流令牌：`POST /meetings/:id/start` 与 `resume` 签发随机 `streamToken`，所有 `/asr`  PCM 请求必须携带匹配令牌；清空、暂停、结束、删除或新会话会废弃旧令牌。
- 新增 `MeetScribeApplyOptions.rateLimits`（ASR/普通路由独立预算）供隔离测试覆写限流，同时保留 `maxSseClients`、`disableRateLimit` 等测试选项。

### Changed

- 声纹嵌入向量不再写入会议 JSON：只在 Host 内存中用于在线聚类；读取旧会议时清除 `embedding`、未知顶层字段和损坏记录，异常 recording 状态恢复为 `idle`。在线聚类历史不跨 Host 重启保存，已有标签与段落保留。
- 自定义 Word 模板合并支持 `w:`、自定义前缀（如 `w2:`）和无前缀默认命名空间，必要时补齐生成片段实际使用的命名空间声明（含 `w14`、`w15` 等编号扩展前缀），拒绝未知前缀与冲突绑定；缺少 styles/numbering 时安全创建部件与关系，并重映射编号 ID；关系与 `[Content_Types].xml` 合并保留根元素前缀和单/双引号属性并按已有 ID 去重。
- Word 输出改为不覆盖的版本化命名：优先短会议 ID，冲突时使用完整会议 ID，再冲突时附加时间戳；DOCX 使用同目录临时文件 + 原子无覆盖发布（硬链接或 `COPYFILE_EXCL` 独占复制），并发同名冲突（`EEXIST`）自动换下一候选重试；只有显式 `overwrite: true` 才替换已有文件。`safeName` 按 Unicode 码点截断 70 字符、剔除孤立代理项并去除结尾点/空格。
- 设置页保存请求按顺序串行；排队期间的失败不会丢失后续保存或误报成功。SSE 断线重连后重新读取会议、模型、设置与任务状态；flush 等待上限调整为 30 秒并在超时后显示提示。
- 模型生成结果解析后使用人工确认元数据覆盖模型 metadata，并过滤模型编造或不存在的 `sourceSegmentIds`；纪要 prompt 将逐字稿明确标为待整理资料。
- 设置保存并发请求串行合并，损坏的 `settings.json` 备份为 `.corrupt-*` 后回退默认值；未知字段与凭据字段在规范化时剥离。
- `Stop`/暂停/结束流程先 flush 当前正在说的句子再释放采集；清空使用 `finalize: false` 放弃未完成句；`stop()` 会等待已启动的在途 final。
- 公开依赖与构建范围更新：`engines.dsh` 调整为 `>=0.2.2-rc.5 <0.4.0-0`，React peer 增加 `react-dom` 并兼容 18/19，开发锁定 React 19.3.x；`package-lock.json` tarball 地址统一为官方 npm registry。
- 文档整体更新并脱敏：使用环境变量/合成占位路径，不包含个人本机路径、账号或凭据；同步架构、产品、模板、安全、测试、贡献指南与第三方声明。

### Fixed

- 修复停止/暂停/结束时当前句丢失：客户端 `stop()` 默认定稿并等待 Host 接收，清空时才放弃未完成句。
- 修复 VAD partial 将未确认尾部上传给 Host 的问题：上传严格限制在已确认检测范围，`sliceChunks` 返回精确长度的 PCM 拷贝。
- 修复客户端 ASR 403 会话过期、临时 5xx 与响应异常后的恢复：partial 从已检测范围重发，final 全量重发并保留重试；重试耗尽显示可操作中文错误，后续成功清空错误。
- 修复过期 final 在清空/删除后写回的问题：Host 用会议存在性、活动会话与世代校验拒绝并返回 409；暂停时在途 final 被丢弃而不污染新会议。
- 修复设置并发保存丢失字段、损坏设置导致启动失败、模板索引损坏或缺失文件管理异常，以及会议 JSON 接受未知字段/越界数值/旧嵌入的问题。
- 修复模型下载在停滞时无限挂起、无法取消、取消后误试镜像，以及替换失败不能恢复旧文件的问题；声纹 `ready()` 现在会等待在途初始化。
- 修复模板 ZIP/XML 校验缺口：交叉核对中央目录与本地文件头（EOCD 注释长度、中央目录边界/大小、本地头签名、标志位、压缩方式、文件名与大小），拒绝重复条目、压缩数据区间重叠、存储条目大小不一致、损坏中央目录、加密、ZIP64、非常规压缩与超大解压/XML；覆盖 `fldSimple` 与跨 `instrText` runs 拼接的 DDE/外部字段、XML 实体编码绕过以及 `altChunk`/`object`/`control`/`subDoc`。
- 修复模板宏与关系绕过：拒绝宏启用/ActiveX/OLE ContentType、危险部件名与 VBA/OLE/externalLink/altChunk/subDocument/control/attachedTemplate 等关系类型；拒绝 `TargetMode="External"`、带 URI scheme 或协议相对路径的 Target；将外部目标预检改为线性扫描，移除二次方回溯正则。
- 修复模板合并边界：生成片段使用 `w15` 等扩展前缀时自动补齐命名空间声明并拒绝未知前缀；兼容前缀化关系/内容类型节点与单引号属性，按已有 `Id` 去重，合并后再次校验 XML；修复自闭合段落/文本节点与文本框嵌套段落的替换问题。
- 修复 JSON 提取误截断字符串值中的三重反引号以及前后说明中的花括号；JSON Schema 对可空数组和非空白字符串的约束与校验器对齐。
- 修复 Word 输出并发覆盖竞态：默认使用临时文件 + 硬链接/独占复制原子无覆盖发布，`EEXIST` 时重新枚举候选；修复 `safeName` 对孤立代理项和 Windows 结尾点/空格的处理。
- 修复预览 TOCTOU 与无界读取：通过绑定句柄核对 `dev/ino/size/mtimeMs`，按已验证大小分配缓冲区读取并探测文件增长，读后复核句柄与路径版本；新增 404/409/422/503 映射和组件不可用提示。
- 修复 Host 协议与状态边界：识别流令牌绑定当前会话；已完成会议拒绝 start/pause/resume/finish（409）且 UI 禁用；会议 PATCH 在修改内存前一次性校验全部字段；模板默认/删除串行执行；模型下载与会议切换互斥；清空后旧引擎 403 不再触发恢复；`stop()` 最长等待在途 final 30 秒后提示超时。
- 修复错误响应泄露与状态恢复：模型目录失败返回 502、预览超时 504，错误消息中的本机路径脱敏，意外错误统一为通用 500；会议存储启动时原子写回脱敏后的旧记录；设置页排队保存失败时保留真实错误并在之后成功后清理。
- 修复模型引用编造、取消原因丢失和超长输出未中止的问题；LLM 流支持取消原因透传与 200,000 字符输出上限，并保留真实 Provider 终态错误。
- 修复 360px 窄屏设置页横向溢出，以及模板/说话人/快捷键等新增设置行在窄屏下的布局。
- 修复纪要文件预览标题与列表/浮窗入口不一致的问题，统一显示实际登记文件 basename。

### Security

- Host 路由补齐分层保护：仅 loopback、Host 头允许列表（防 DNS rebinding）、写操作同源与 `Sec-Fetch-Site` 检查（忽略 `X-Forwarded-Host`）、ASR 与普通路由独立预算的有界滑动窗口限流、SSE 连接上限、JSON/ASR/模板请求体与音频段上限。
- 识别流令牌与状态校验：`/start`、`/resume` 签发随机令牌，`/asr` 在读取请求体和异步处理前后校验活动会议、令牌、会议存在性与世代；旧会话请求返回 403/409。
- 统一受控错误映射（400/403/404/409/413/422/429/502/503/504/500），响应 `cache-control: no-store`，错误消息脱敏本机路径，不向客户端返回堆栈；意外错误只返回通用 500 消息。
- 热键助手启动前新增 `MeetScribeHotkey.exe` SHA-256 校验，并支持 `MEETSCRIBE_DISABLE_HOTKEY=1`。
- 模板校验拒绝宏启用/ActiveX/OLE ContentType、危险关系类型、`TargetMode="External"`/带 scheme 的 Target、ZIP 本地头不一致与压缩数据区间重叠；XML 实体在解析后复核。
- 模板、预览与下载边界继续拒绝任意路径、符号链接、超限文件和外部内容；预览通过绑定句柄有界读取并核对文件版本（期间变化 409）；PDF 使用 `private, no-store` 与 `nosniff`；不支持原样 DOCX 下载路由。

### Verified

- `npm run typecheck` 通过；`npm test` **97/97 通过**（12 个测试文件）；`npm run build`、`npm run sample:word`、`npm run sample:ui` 通过；gallery 重新生成 12 张截图并验证 360px 窄屏无横向溢出。
- `npm pack --dry-run` 通过：36 个文件，包体约 1.8 MB（解压后约 3.4 MB）；文档已检查无个人本机路径、账号或凭据信息。
- 本轮未执行真实 DSH Desktop GUI 端到端、真实本地模型下载/推理或真实 Office 预览转换；自动化分别使用合成 Host 服务、mock 模型加载器与 Playwright 组件 gallery，真实 Host 认证中间件也未在桌面端验证，详细边界见 [TESTING.md](TESTING.md)。

## [1.3.0] - 2026-11-22

### Added

- 独立工作台纪要文件列表、已完成生成任务和浮窗“纪要文件”统一使用 **DSH 内置打开**：Host 直接复用 Harness `officeKit.convert()` 将已登记的本地 DOCX 转为 PDF，Client 在 MeetScribe 对话框中显示；加载、转换失败和关闭状态完整呈现，不调用外部 Word/WPS。
- 新增本地纪要模板管理：上传 `.docx`、查看模板列表、设为默认和删除；当前默认模板被删除后，新任务自动回退到内置模板。
- 自定义模板支持独立 `{{MEETSCRIBE_BODY}}` 正文标记及会议名称、主题、日期、时间、地点、主持人、记录人、参会人等元数据标记，包括被 Word 拆成多个 runs 的标记；保留模板页面设置、页眉和页脚。
- 模板合并使用独立 `MeetScribeTitle/Heading1/Heading2` 样式并重新映射编号 ID，避免覆盖用户样式或引用不存在的编号。
- 新增模板存储、不可变任务快照、真实模板生成链路、DSH Office 字节读取/异常，以及跨 runs 标记、样式编号合并和恶意包拒绝测试。

### Changed

- 内置 Word 模板重设计为克制的 A4 黑白灰正式版式，正文调整为“会议议题、讨论要点、议定事项、任务分工、待核实事项、下次会议安排”；行动表由七列改为六列，交付说明放回任务单元格，表头跨页重复。
- 纪要提示词进一步禁止逐人流水账、机械重复句式、换句话重复讨论正文、为凑结构生成决议及无依据交付要求；保留原有事实、来源和未知值约束。
- 新任务在 LLM 请求之前读取并重新验证所选模板字节，之后修改默认模板或删除模板不会改变运行中任务；自定义模板真正进入 DOCX 生成，而非只保存设置。
- 更新合成 Word 样张为明确标记的 4 页正式纪要，并更新工作台浅色/深色、任务和窄屏截图及模板管理交互。

### Security

- 用户模板按不可信 ZIP/XML 处理：限制 10 MB 文件、512 个条目和 64 MB 解压总量；拒绝 ZIP64、加密、路径穿越、宏、ActiveX、OLE、externalLinks、customXml 和可执行内容。
- 校验包内所有 XML/RELS 部件，拒绝 DOCTYPE、ENTITY、嵌入/外部内容、外部 Relationship、DDE 和 INCLUDETEXT；模板仅在本机内存中解包、合并和重打包，不执行或上传。
- 移除原样 DOCX attachment 下载 Host 路由及 Client URL 辅助方法，避免在 UI 改名后仍保留变相下载入口；文件访问只接受会议 ID 与已登记版本，不接收任意路径。

### Verified

- TypeScript、构建与 **60/60 项测试**通过；覆盖模板快照先于模型请求、自定义模板真实生成、跨 runs 标记、样式/编号合并、所有 XML/RELS 安全校验，以及 Office 转换读取、缺少组件和预览期间文件变化。
- 合成 UI gallery 通过：独立工作台、浮窗纪要文件和完成任务均无下载链接并可打开 PDF dialog/iframe；模板默认切换与标记说明可用，浅色/深色和 360px 窄屏无横向溢出；共更新 12 张组件截图。
- 明确标记的合成 Word 样张经 Microsoft Word 后台导出为 4 页 PDF，并逐页渲染检查页眉、页码、表格跨页、长文本和待确认字段；LibreOffice/WPS 未验证。
- `npm pack --dry-run` 通过，共 36 个文件，不包含模型缓存、会议 JSON、个人输出目录或测试 artifacts。
- 真实 DSH 桌面端 Office 转换与模板管理链路需在目标环境人工验收；合成 iframe/mock PDF 不记为真实 Electron GUI 通过。

## [1.2.0] - 2026-11-22

### Added

- 独立工作台新增 Host 持有的纪要生成任务：显示准备、模型、解析、Word 阶段和接收字符数，支持失败重试与完成版本下载；浮窗关闭或页面切换不中断任务。
- 新增 `GET /minutes-tasks`、生成接口 202 任务响应及 `minutes-task` / `minutes-tasks-removed` SSE；同会议 running 任务去重，终态任务最多保留 20 个。
- 浮窗新增“在 DSH 对话中整理”：完整逐字稿、人工元数据和 Markdown 纪要要求通过 `uiWorkspace.startSession` 追加到 DSH 对话草稿，不覆盖已有草稿、不自动发送。
- “识别设置”新增纪要模型选择：默认跟随 DSH，也可固定 Harness 已注册的 Provider/Model，并只展示该模型实际声明的推理强度；插件仅保存路由标识，不读取或保存凭据。
- 新增 `GET /minutes-models`，直接复用 DSH 对话选择器的 `sessionController.modelCatalog()`；MeetScribe 与对话窗口使用同一模型目录，保持 Provider 分组、账号/官方 Provider 优先顺序、组内模型顺序、reasoning 元数据和单 Provider 故障信息，不再自行遍历出一份可能不同的列表。

### Changed

- 新装默认说话人阈值由 0.56 调整为 **0.65**；已有自定义阈值不自动迁移，会议内修改设置从下一段生效且保留已有声纹历史。
- 只有高置信声纹匹配才更新在线质心，避免一次边界误并污染后续所有判断；人工改名、合并和逐段重指派保持可用。
- 纪要请求由固定 **120 秒总超时**改为默认 **5 分钟无响应超时**，可在设置中调整 1–30 分钟；每个思考、正文或其他流事件都会重置计时，持续活跃的长生成不再被总时限切断。
- 模型阶段同时报告实际 reasoning 与正文字符数；只有正文到达后才把阶段进度提高到 45%，不虚构完成比例。

### Fixed

- 会议开段由固定 RMS 音量门限改为连续 Silero VAD 主判，保留 1.5 秒滚动前置音频，避免低音量句子无法进入 ASR；VAD 加载、请求失败或积压时自动回退 RMS，恢复后继续 VAD。
- VAD 结果与音频使用全局样本序号对齐；partial 不上传未检测尾部，静音定稿只提交已确认头部，在途尾部留给下一段，避免异步切句丢字或重复。
- VAD 确认后的短语音不再被 250ms 规则直接删除；final 重试耗尽、空文本和 RMS 短段丢弃增加不含音频/文本的本地诊断日志。
- 纪要 LLM 现在处理 Harness `finish` 的 error/aborted 终态并显示实际 Provider code/message，不再把认证、网络或适配器错误统一误报为“大模型返回了空内容”；同时区分 reasoning-only、长度上限、超时和真正空流。
- 修复短模型响应结束时不补报最终字符进度、异步任务快照乱序回退，以及删除/清空会议后旧终态任务残留；running 任务期间禁止对应破坏性操作。
- Word 纪要请求现在真正使用 MeetScribe 显式选择的 Provider/Model/reasoningEffort；未选择时才读取 `agentDefaultModel.currentSelection()`。模型通道失效或推理强度不支持时给出指向“识别设置”的可操作错误。

### Verified

- TypeScript 与 **54 项测试**通过；新增双人边界、质心污染、动态设置、DSH 对话模型目录复用与顺序、目录故障不替换数据源、显式模型覆盖、无响应中止、活跃流重置计时、LLM 终态错误、进度字符数和 Host 任务生命周期回归，完整保留上述 VAD 测试。
- ERes2NetV2 双人合成样本回归：默认 0.65 与保守质心更新在两种发言顺序下均形成两个标签并正确归类后续段；0.50/0.56 在同一复现样本上仍全部合并。不据此承诺真人、远场或重叠语音准确率。
- 合成会议在隔离测试数据上完成 ASR → 202 后台任务 → DSH 当前模型 → Word 第 1 版端到端流程；任务推进至 100%，临时会议和测试 Word 仅存在于隔离环境。
- 工作台组件验证进行中、失败、重试、完成打开、草稿交接及 360px 窄屏；纪要模型、推理强度和无响应超时的保存及窄屏布局由合成组件响应验证。真实桌面链路（含录音或重启场景）需在目标环境人工验收，不记为 GUI 通过。
- 真实 Silero 对同一段约 10 秒合成中文连续处理 100 个 100ms 窗口；正常 RMS 0.0558 与低 RMS 0.0050 均检出 83 个语音窗，后者低于旧 RMS 开段门限 0.015。

## [1.1.0] - 2026-11-22

### Added

- ASR、VAD 和声纹模型全部由插件直接下载到 `%LOCALAPPDATA%\dsh-meetscribe\models`，不再依赖外部应用预先安装模型。
- 模型目录集中维护固定下载 revision、精确文件大小与 SHA-256；ASR/VAD 主地址连接失败时自动尝试内置备用镜像，校验要求保持一致。
- 新增真实模型下载与原生加载验证脚本，覆盖三类模型的下载、缓存复用、ASR 原生推理、VAD 会话和声纹 embedding。

### Changed

- 下载器逐个验证重定向主机，使用唯一临时文件；只有完整下载并通过大小和 SHA-256 校验后才替换旧文件，失败会清理临时文件。
- “检查并准备模型”按 ASR、VAD、声纹顺序执行下载与加载，重复任务去重并显示当前文件进度；启动预加载不再隐含下载。
- 磁盘模型被校验替换后会等待在途任务并重建原生实例；VAD 同时清理旧会话，普通缓存检查不会重复加载。
- 录音中的声纹懒加载只使用已安装且校验通过的文件，缺失时不再隐式下载并阻塞识别定稿；模型准备与开始/继续录音互斥。
- 公开说明、界面文案和开发文档统一为插件自身的本地模型管理能力。

### Verified

- TypeScript 与 32 项单元测试通过；新增缓存复用、校验失败保护、重定向限制、并发去重、备用源切换、无网络安装检查、声纹录音路径禁下载和原生实例重载回归用例。
- 真实网络已下载并校验三类模型；最终同一目录复测全部缓存命中，生产 runtime 已完成 ASR 原生推理、VAD session 调用和 192 维声纹 embedding。

## [1.0.0] - 2026-11-21

### Added

- 新增 Harness 左侧 **MeetScribe** 独立入口与主工作台：集中列出所有会议的 Word 纪要版本，显示所属会议、版本和生成时间，并支持搜索、名称/时间正倒序、刷新和下载。
- 模型检查、识别与说话人、行业术语、输出目录和隐私设置迁入独立工作台的“识别设置”，不再注册 Harness `settings.section`；原浮窗、右侧会议面板和 Ctrl+E 保持可用。
- 历史会议支持二次确认后全部清空；录音中会创建空白会议并自动继续识别，保留输出目录中的 Word 文件。
- 增加本地真实模型与 Harness Host 冒烟脚本，覆盖已知文本的直接转写、临时快照、整段定稿、持久化和测试会议自动清理。
- 增加全局“行业术语纠正”设置：按标准术语配置一个或多个常见误识别，统一作用于实时结果、整段定稿和纪要输入；原始模型文本与纠正后的展示文本分别保留。
- 增加可复测的公开语音声纹模型对照脚本，覆盖完整句、短句、同人/不同人相似度与尾垫稳定性。
- 打开浮窗即自动使用系统默认麦克风开始或继续录音，无需点击开始按钮。
- 由真实音频电平驱动的动态声波，以及“检测到有声音”状态。
- 一键清空当前逐字稿和说话人标签；保留会议信息与已生成 Word 版本，清空后使用新会议 ID 防止在途识别写回。
- 自动跟随 Harness 与系统外观的浅色/深色主题；深色使用黑白灰，浅色使用白色与浅蓝色。
- 可最小化的会议浮窗；录音期间折叠为状态栏后继续采集，可一键恢复。
- Windows 原生文件夹选择器，用于设置 Word 输出目录。
- 浅色/深色浮窗、展开面板、最小化状态和设置页组件截图。

### Changed

- 工作台的文档清单使用单一边界容器和固定元数据列，窄屏折叠为两行；设置沿用现有组件和 Host API，不引入第二份配置状态。
- 文字识别由 Streaming Zipformer + sherpa-onnx SenseVoice 切换为指定的 `SenseVoiceSmall-Q8_0.gguf`，通过 `transcribe.cpp 0.4.1` 推理；Silero VAD 同样使用同一 GGUF。旧 sherpa ASR、worker 和 `sherpa-onnx` 依赖已移除，`sherpa-onnx-node` 仅保留声纹嵌入。
- 针对 SenseVoice 非流式能力，改为分段期间有界刷新临时快照、800ms 静音后整段定稿；同一模型的原生计算串行，同一 epoch 的并发 final 共享结果，清空/reset 后旧结果不得写回复用 epoch。
- 句末静音默认由 500ms 调整为 800ms，减少过敏断句并增加声纹上下文；说话人新建标签阈值由 0.62 调整为 0.56，降低短句把同一人拆成多个标签的概率，但相似音色更容易合并，仍可手动调整。
- 设置页显示实际本地引擎和模型，移除旧 SenseVoice 定稿开关与模型镜像设置；构建和运行要求更新为 Node 22+。
- 简化录音操作：移除开始按钮与音频设备/来源选择，默认麦克风由系统决定；暂停/继续、清空和生成纪要移到顶部并改为纯图标按钮，录音状态使用绿色圆点。
- 会议断句默认静音先后由 1500ms 调整为 500ms、再调整为 800ms；连续语音分段上限由 30 秒调整为 12 秒，在减少多人连续发言混入同一声纹段与避免断句过敏之间折中。
- 中文声纹模型由 CAM++ 切换为 ERes2NetV2；官方公开音频对照中，完整句同人平均相似度由 0.8046 提升至 0.8333，最短同人与最高异人分数间隔由 0.3208 提升至 0.3978。该结果不等同于真实会议室准确率。
- 生成纪要改用术语纠正后的展示文本，原始模型文本继续独立保存。
- 修复设置页“模型已就绪”复用纯圆点样式导致的竖排文字，并在设置页标明实际模型版本。
- 浮窗通过 React Portal 挂载到 `document.body` 并提升层级，修复展开后被 Harness 左侧栏遮挡的问题。
- 修复展开“会议信息”时字段遮挡操作区的问题；字段独立滚动，保存和顶部录音控制保持可见。
- 重设计会议浮窗、逐字稿、展开面板与设置页，强化文本层级、键盘焦点和窄屏布局。
- Harness 设置菜单名称由“MeetScribe 会议记录”改为“语音识别”。

### Verified

- 工作台组件测试验证 3 个生成版本全部列出、按会议名称搜索、名称正序、时间最新优先、打开 URL、刷新和文档/设置视图切换；360px 窄屏检查无横向溢出，浅色/深色文档库与设置截图均已生成。
- 合成音频与测试数据回归覆盖本地模型状态、`vadOnly`、partial、final、raw/display 文本、整理草稿和 Word 生成链路；真实桌面 GUI、全局热键与系统麦克风链路需在目标环境人工验收。
- 合成语音短段经过本地 ASR 与声纹链路形成稳定说话人标签；合成样本结果不等同于真人、远场或重叠语音的准确率。
- 全部历史清空通过临时目录持久化测试和合成 UI 二次确认、录音中自动续录测试；不依赖任何真实会议数据。
- Windows 文件夹选择路由与完整设置保存流程由自动化路由测试和合成组件响应验证；真实桌面交互仍需人工验收。

## [0.1.0] - 2026-11-21

### Added

- DeepSeek Harness 会议浮窗、展开工作台、设置页和右侧会议面板。
- Windows 全局 Ctrl+E 原生助手及应用内快捷键。
- sherpa-onnx 本地流式中文/英文识别、Silero VAD 分段和 SenseVoice 整句复识别。
- CAM++ 本地声纹嵌入、在线说话人聚类、改名、合并和逐段重新指派。
- 原始/清理文本视图、人工记录、会议元数据、历史会议与原子 JSON 持久化。
- 显式调用 Harness 当前 LLM 的结构化纪要流程。
- 原生 DOCX 商务模板、版本化文件记录和下载入口。
- 本地模型下载、主机允许列表、重定向校验和 SHA-256 校验。
- 单元测试、UI 组件截图、Word 示例和真实 Harness 测试报告。

### Verified

- 合成语音与测试数据验证麦克风 → 本地 ASR → 持久化 → 浮窗显示 / 聊天整理链路；真实系统麦克风权限与采集需在目标环境人工验收。
- 合成语音样本可形成独立的在线声纹标签，并覆盖中英文识别。
- Windows 全局 Ctrl+E 原生助手由 Hash 校验与脚本测试覆盖；真实桌面唤起热键需在目标环境人工验收。
- 使用受控模型响应生成 DOCX，并通过自动化 ZIP/XML 断言和样例渲染检查；真实 DSH 模型服务与 Office 桌面预览需在目标环境人工验收。

### Known limitations

- Harness 0.2.2-rc.5 拒绝 `getDisplayMedia`，系统声音和混合采集尚未取得可用权限。
- 实测存在断句偏早、漏字和重复词；重叠语音与真实远场会议仍待验证。
- 长会议尚未实现自动分块和层级汇总。
