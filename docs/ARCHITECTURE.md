# dsh-meetscribe 技术架构

更新日期：2026-12-19
状态：v2.0.0 实际实现说明

## 1. 进程与数据流

```text
其他应用（Windows）
       │ Ctrl+E
       ▼
MeetScribeHotkey.exe ── 临时注销热键并转发按键 ──▶ Harness 主窗口
                                                    │
Harness Browser Client                             │
├─ shell.overlay / 右侧会议面板 / 左侧独立工作台     │
├─ 应用内 shortcuts + DOM 兼容兜底                  │
├─ getUserMedia / AudioWorklet / 16 kHz 重采样      │
├─ 连续 Silero VAD 会议分段（RMS 故障回退）         │
└─ 会议控制器 + SSE 订阅                            │
       │ 本地 HTTP：PCM、控制、元数据                ▼
       ▼                                    Harness Cordis Host
       └────────────────────────────────────────────▶ /meetscribe
                                                    ├─ HTTP 安全边界（loopback/Host/Origin/限流）
                                                    ├─ transcribe.cpp 0.4.1
                                                    │  ├─ SenseVoice Small Q8 GGUF
                                                    │  └─ Silero VAD v6.2 GGUF
                                                    ├─ ERes2NetV2 内存嵌入与聚类
                                                    ├─ 原子 JSON 会议存储（不落盘嵌入）
                                                    ├─ Host 内存纪要任务 + SSE 进度
                                                    ├─ 本地模板目录 + 不可信 DOCX 校验
                                                    ├─ 显式 LLM 调用 / DSH 对话草稿
                                                    ├─ 结构化校验 + 原生/自定义模板 DOCX
                                                    └─ officeKit.convert → 内置 PDF 预览
```

浮窗是 Harness 的 `shell.overlay`，不是独立原生窗口。Windows 助手只负责全局 Ctrl+E，不负责音频、识别或系统级浮窗。

## 2. Browser Client

入口：`src/client/client.tsx`

注入点：

- `shell.overlay`：紧凑/展开会议窗口；
- `conversation.input.right`：输入框入口；
- `sidebar.panellist`：左侧 MeetScribe 独立入口；
- `main`：纪要文档库与识别设置组成的主工作台；
- `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title`：右侧会议面板，分别注册 `MeetingPanelApp`（显式传入 `panel` 模式，不走浮窗 Portal）与页签标题；
- `sidebarRightTabs.register`：在插件 fiber 顶层注册 `id: dsh-meetscribe` / `kind: meetscribe` 页签（`keepMounted: true`）及 `guide` 导览入口“会议记录”，使 DSH 0.3 右侧栏起始页可直接打开面板；不得放进嵌套 effect，否则 0.3 的页签 effect 会阻塞启动；
- `shortcuts`：应用内命令 `meetscribe.toggle`，桌面端默认 Ctrl+E，Web 端默认 Mod+Shift+,（`Comma + primary + shift`，满足 0.3 Web 允许组合且避开内置 `Mod+/`、`Mod+Shift+B` 等默认值）；注册失败时保留 DOM Ctrl+E 兼容兜底；
- `workspaces` / `sessions`（通过可选动态 `ctx.get` 读取，不加入静态 `inject`）与 `uiWorkspace.startSession`：把完整会议整理提示作为 DSH 对话草稿追加，不自动发送。

纯 DSH 版本桥接逻辑集中在 `src/client/dsh-integration.ts`（不依赖 React/DOM，可直接打包做单元测试）：快捷键默认值与提示、右侧栏页签/导览定义、`openMeetingSidebar()` 的有会话/无会话语义、以及 `handoffToConversation()` 的工作区交接和错误文案。`client.tsx` 在浮窗顶部提供“在右侧栏打开”，通过 `sidebarRight.mounted.getSnapshot()` 判断当前是否有显示中的会话，再调用 `sidebarRight.openTab('meetscribe')`；成功后关闭浮窗，无会话或 `openTab` 抛出 `no session surface is mounted` 时转换为中文引导提示，错误显示在会议组件内并保持浮窗打开。

`meeting-controller.ts` 使用 `useSyncExternalStore` 管理会议状态、历史、计时、真实音量电平、说话人操作、结束会议和生成任务。浮窗从关闭状态打开时自动开始或继续默认麦克风录音；SSE `/meetscribe/events` 接收 `meeting`、`models`、`asr-progress`、`asr-ready`、`asr-error`、`settings`、`minutes-task` 与 `minutes-tasks-removed` 事件，并在重连时重新读取状态。非 panel 浮窗通过 `react-dom` Portal 挂载到 `document.body`，避免被 `shell.overlay` 父级层叠上下文或左侧栏遮挡；录音控制位于顶部。

### 结束、暂停与清空

- **暂停/继续**：暂停时先调用客户端 ASR `stop()`，定稿当前在说话的句子并等待 Host 接收（最长 30 秒 flush 超时；超时后界面提示在逐字稿中确认最后一句），再请求 Host `pause`；暂停会重置运行时并废弃当前识别流令牌。继续时请求 `resume` 获取新令牌并恢复默认麦克风采集。
- **结束会议**：同样先 flush 再请求 `finish`，会议变为 `completed` 并写入 `endedAt`；已完成会议不能再次开始、暂停、继续或重复结束（Host 返回 409，UI 禁用相应操作），但仍可生成纪要或新建会议。
- **清空**：使用 `stop({ finalize: false })` 放弃未完成句，再请求 `clear`；若原来正在录音，清空后自动创建空白会议并继续采集。
- 客户端 `stop()` 的 `finalize` 选项默认 true；停止前会等待已启动的在途 final，停止后用客户端世代计数丢弃迟到的 UI 发射，但 Host 已将 flush 的 final 持久化。
- Host 在 `start`/`resume` 为每次识别流签发随机 `streamToken`，所有 `/asr` 请求必须在 `stream` 查询参数携带匹配令牌；清空、暂停、结束、删除或新会话会废弃旧令牌。客户端动态读取当前令牌，收到 403 时通过 `onSessionExpired` 刷新令牌/恢复会话并全量重发所需音频；旧引擎在 `discardGen`/纪元变化后不再触发恢复。客户端对 final 请求有有限重试（500ms / 1000ms 退避，最多 3 次尝试），Host 202（模型加载中）不推进已确认 watermark，partial 403 恢复从 0 重发已检测范围。失败时设置可操作的中文错误并在之后成功时清空。

“在 DSH 对话中整理”先从 loopback Host 构造包含完整展示逐字稿、人工元数据和事实约束的提示，再交给 `conversationHandoff`（控制器会 `await` 该回调，失败时恢复 `busy` 并显示错误、保持浮窗打开）。在 DSH 0.2.2 中 `ctx.get('workspaces')` 为空，沿用 `ctx.uiWorkspace.startSession(undefined, { prompt, whenDraftExists: 'append' })`。在 DSH 0.3 中 `handoffToConversation()` 先等待 `workspaces.list`（若存在 `sessions` 服务也等待其列表）达到 `phase: 'ready'`：已有工作区时由 DSH 按当前/最近工作区选择目标；工作区列表为空时调用 `workspaces.initializeDefault()` 初始化默认工作区并显式传入返回的 `workspaceId`；无法准备、超时或取消时抛出中文错误，不静默调用无目标 `startSession` 导致草稿丢失。Harness 负责工作区、会话选择、模型路由和 composer；追加模式不覆盖已有草稿，插件不执行发送。该路径生成 Markdown 对话结果，不自动进入 DOCX 服务。

### 独立文档工作台

`workspace.tsx` 通过 `sidebar.panellist` 注册左侧 MeetScribe 图标，并以 `main` 插槽渲染完整主界面。默认“纪要文件”视图通过 `useMeetings()` 订阅现有会议存储，不建立第二份数据副本；`shared/documents.ts` 将每场会议的 `generatedFiles` 展平为文件条目，提供文件名/会议名称/路径搜索及名称、时间正倒序。文件列表和已完成任务只提交 `meetingId + version` 到 `/meetings/:id/documents/:version/preview`，Host 从会议记录解析实际路径，Client 不接受或提交任意文件路径。界面文件预览标题使用实际文件 basename，因此与输出目录中的版本化文件名一致。

`src/client/document-preview.tsx` 是独立工作台、已完成任务和浮窗“纪要文件”共用的预览组件。它获取 Host 返回的 PDF，强制检查 `application/pdf`，以 Object URL 在 MeetScribe 自己的 modal/iframe 中展示；卸载时中止请求并释放 URL。组件通过 React Portal 挂载到 `document.body` 并保留 `ms-root` 主题变量，避免被浮窗的 transform/overflow 层叠上下文裁剪。它不调用 `shell.openExternal`、文件管理器或外部 Office。

“识别设置”复用 `MeetingSettings` 和既有 Settings/Model API；卸载 Harness `settings.section` 入口后，设置持久化与识别行为保持在 Host。纪要模型区域调用 `/minutes-models`，Host 优先读取 `modelController.catalog()`（Harness 0.3），没有时回退到 `sessionController.modelCatalog()`（Harness 0.2.2）。`minutesModel=null` 表示跟随 DSH；显式路由只用于新 Word 任务，不写回 DSH 默认模型。设置页同时显示全局快捷键辅助组件状态、模型准备/取消下载、最多发言人数量、启动预加载和输出目录。

`MinutesTemplateManager` 调用 `/minutes-templates` 上传、选择默认和删除本地模板。上传使用原始 File body，不在浏览器自行构造 multipart；列表只显示内置模板与本地索引中的用户模板，切换默认只影响之后的新任务。后端会再次校验上传字节。

工作台同时渲染 `state.minutesTasks`：running 任务固定在文档列表之前，展示准备、模型、解析和 Word 四阶段、单调进度及模型已接收字符数；失败卡片保留 Host 错误并提供重试，完成卡片按 `meetingId + version` 打开内置 PDF 预览。导航显示进行中数量，空文档列表不会隐藏任务。Client 忽略乱序的旧任务快照，重试时用新 running 任务替换同会议 failed 卡片。

### 音频与分段

- 默认 `getUserMedia` 获取系统默认单声道麦克风；当前会议控制器不暴露设备或来源选择器。
- 启用回声消除，关闭自动增益与浏览器噪声抑制。
- AudioWorklet 优先，ScriptProcessor 作为兼容兜底；真实采集电平节流后驱动浮窗声波。
- 重采样到 16 kHz Float32 PCM，以 `sessionId + epoch + offset + final` 上传。
- 会议以连续 Silero VAD 开段，保留 1.5 秒滚动前置音频；默认连续静音 800ms 定稿，连续讲话最长约 12 秒自动分段。VAD 暂不可用或请求失败时回退 RMS，避免检测加载期间静默。
- VAD 响应按全局样本序号对齐；partial 只上传已检测部分，final 保留在途尾部给下一段，防止异步边界丢字或重复；上传 `sliceChunks` 生成精确长度的 Float32Array 拷贝，避免把底层缓冲区的多余样本发给 Host。
- partial 请求约每 100ms 增量上传，但模型本身不是流式模型；Host 按有界间隔刷新临时快照，不是在浏览器中运行流式解码。
- 展开逐字稿提供“自动跟随”开关和“原始逐字稿/清理文本”切换；自动跟随只影响视图滚动。
- 当前 UI 不提供系统/混合采集入口。底层 `getDisplayMedia` 路径在 Harness 0.2.2-rc.5 被拒绝权限，成功路径尚未验证。
- 自定义 MediaStream 的 track、AudioContext 和监听器在暂停、结束、清空或异常时释放；关闭和最小化浮窗不会释放采集。

## 3. Host HTTP 边界

入口：`src/index.ts`，通过 `ctx.webServer.register` 注册 `/meetscribe` 前缀（`kind: 'prefix'`、`auth: 'required'`）。Harness 0.3 对未匹配路由默认要求认证，Desktop 在转发 `dsh-app://` 请求时注入 owner cookie，Web 使用 session cookie。

主要路由：

```text
GET  /health
GET  /events                              # SSE；连接数有上限，15s heartbeat
POST /asr                                 # partial/final/vadOnly/reset PCM 上传
GET/PUT /settings
POST /settings/select-directory
GET  /models/status
POST /models/download
POST /models/download/cancel
GET  /hotkey/status
GET  /minutes-tasks
GET  /minutes-models                      # 仅模型路由与能力元数据，无凭据
GET  /minutes-templates
POST /minutes-templates?fileName=...       # 原始 DOCX bytes，最大 10 MB
PUT  /minutes-templates/default
DELETE /minutes-templates/:uuid
GET/POST/DELETE /meetings
GET/PATCH/DELETE /meetings/:id
POST /meetings/:id/start|pause|resume|finish|clear
POST /meetings/:id/segments
PATCH /meetings/:id/speakers/:speakerId
POST /meetings/:id/speakers/merge
POST /meetings/:id/segments/:segmentId/speaker
POST /meetings/:id/generate                 # 202 + MinutesTask
POST /meetings/:id/conversation-prompt      # 仅构造草稿文本，不调用 LLM
GET  /meetings/:id/documents/:version/preview   # 仅 PDF inline；无原样 DOCX 下载路由
```

### 安全与错误处理

- 网络边界：`isLoopbackRequest()` 只接受 loopback socket 地址；`isAllowedHost()` 校验 Host 头，允许 `localhost`、`127.0.0.1`、`[::1]`、`::1`、`app`、`dsh-app` 以及测试/嵌入方通过 `MeetScribeApplyOptions.extraAllowedHosts` 显式加入的主机名。
- CSRF：所有非 GET/HEAD 请求执行 `sameOriginRequest()`；存在 Origin 时要求其 host（含端口）等于 Host，拒绝 `null`，忽略 `X-Forwarded-Host`；没有 Origin 时若浏览器提供了 `Sec-Fetch-Site`，只允许 `same-origin` 或 `none`。
- 滥用抑制：`RateLimiter` 为有界滑动窗口（最多 4096 key），ASR 与普通路由使用独立预算：ASR 每分钟 6000 次、其他路由每分钟 1200 次，每来源地址分别计数；超限返回 429。`MeetScribeApplyOptions.rateLimits` 可覆写隔离测试预算，`disableRateLimit` 仅用于隔离测试。
- 识别流鉴权：`POST /meetings/:id/start` 与 `resume` 签发随机 `streamToken`；`/asr` 在处理请求体前及异步推理前后校验活动会议、令牌、会议存在性与识别世代，缺失或不匹配返回 403，清空/删除后的旧 final 返回 409。
- 请求体：JSON 最大 1 MiB、模板最大 10 MiB、ASR 单请求最大 4 MiB；音频按 epoch 累积，单段最多 40×16000 个样本（约 40 秒，高于客户端 12 秒分段与模型 30 秒上限的防御范围），最多 16 个 epoch；偏移不连续抛出 `AUDIO_OFFSET_GAP` → 400。
- SSE：最多 32 个连接（可配置 `maxSseClients`），超限返回 503；定期发送心跳并清理关闭连接。
- 错误映射：`HttpError` 保留状态码；`ValidationError` 转为 400；未找到会议/模板/路由返回 404/400；已完成会议操作、录音中生成或整理、模型准备期间开始/继续、会议状态切换、生成中清空/删除、取消下载等冲突返回 409；识别流令牌无效/非活动会议返回 403；模型下载、校验或本地模型不可用返回 503；模型目录读取失败返回 502；预览转换超时返回 504；意外错误经本机路径脱敏后只返回通用 500 消息并记录宿主控制台，不把堆栈或本机路径返回给客户端。DSH 0.3 的 `OfficeKitError` 在 `mapOfficeKitError()` 中按 `code` 映射为固定中文消息与状态：`unavailable`/`busy` 503、`timeout` 504、`source-changed` 409、`input-too-large` 413、`output-too-large`/`invalid-output` 502、`unsupported-format` 415、`invalid-document` 422、`invalid-request` 400、`failed`/未知码 500；`errorDetails()` 也会兜底识别直接抛出的 `OfficeKitError`，不返回原始诊断、引擎细节或本机路径，并保留对旧版中文及英文不可用消息的 503 兼容。
- 任何响应 JSON 都带 `cache-control: no-store`；公开会议响应不含 embedding。
- 文档预览仅接受会议记录中登记的 `version`，不接收文件路径。Host 先用 `lstat` 确认普通文件、非符号链接和 ≤50 MB，再打开文件句柄用 `fstat` 核对 `dev/ino/size/mtimeMs`；`read()` 按已验证大小分配缓冲区并循环定位读取，额外探测 1 字节防止文件增长，读完后再次核对句柄与路径版本，期间新增、替换、截断或增长返回 409。转换超时 300 秒并在客户端断开时中止；Office 组件缺失、繁忙/超时/源文件变化/大小/格式/文档无效等 `OfficeKitError` 分类错误由 `mapOfficeKitError()` 映射为对应中文错误与状态码，PDF 响应使用 `application/pdf`、`inline`、`private, no-store`、`nosniff`。

`/models/download` 由 `LocalModelManager` 依次准备 ASR、VAD，并在启用说话人时准备声纹模型。每类文件按固定地址、大小和 SHA-256 下载或复用，完成后立即调用原生运行时加载；同一模型的并发准备任务共享 Promise。ASR/VAD 主地址连接失败会尝试内置备用镜像，完整性约束不变；取消与空闲超时不会被误当成网络失败去切换镜像。`/models/download/cancel` 中止进行中的准备任务并更新状态。启动预加载不触发下载；录音中的声纹懒加载只检查并加载已安装的有效文件，不会隐式下载。活动录音期间禁止安装或修复模型，模型准备期间 start/resume 返回 409，避免两条流程竞争。

## 4. 本地模型、ASR、VAD 与说话人

### 4.1 下载、校验与加载

`src/host/model-manager.ts` 集中声明三类模型的固定地址、文件大小和 SHA-256，并统一保存到数据目录的 `models` 子目录：

| 用途 | 引擎与模型 | 模型目录 |
| --- | --- | --- |
| 文字识别 | transcribe.cpp 0.4.1 / `SenseVoiceSmall-Q8_0.gguf` | `asr/` |
| 帧级语音检测 | transcribe.cpp 0.4.1 / `silero-vad-v6.2-F32.gguf` | `vad/` |
| 声纹 | `sherpa-onnx-node` / ERes2NetV2 ONNX | `speaker/` |

`LocalModelManager.ensure()` 先检查现有文件的精确大小和 SHA-256，匹配则直接复用。缺失或不匹配时从固定 HTTPS 地址下载；ASR/VAD 主地址连接失败会尝试内置备用镜像，摘要保持一致。下载器对初始 URL 和最多 6 次重定向执行 HTTPS 与主机允许列表检查（Hugging Face 及其 CDN、GitHub release assets、hf-mirror 等）。每个文件写入唯一 `.part` 路径，同时保护已有文件；验证通过后才原子替换正式文件，失败会清理临时文件并恢复旧文件。整个传输使用可重置的活动空闲超时（默认 120 秒无数据中止）和外部 `AbortSignal`；取消、超时、校验失败都会清理 `.part`。同一模型的并发准备共享同一个 Promise。准备路由会把是否实际替换文件传给运行时：ASR 等待在途推理后重建实例，VAD 清理旧会话后重建实例，声纹在实际替换后重建 extractor；单纯缓存命中不重复加载。

`src/host/local-asr-runtime.ts` 只接收上述插件模型路径，不再探测外部应用目录。transcribe.cpp 要求 Node 22+；Host 以 `backend: 'cpu'` 加载 ASR/VAD。SenseVoice Small Q8 为 16 kHz，支持中文、粤语、英文、日文、韩文和 ITN，最大音频 30 秒，不支持原生流式、vocabulary 或 context prompt。当前 12 秒浏览器分段低于模型上限，Host 另设 30 秒防御上限；超过 30 秒抛出“SenseVoice 单段音频不能超过 30 秒”并映射为 HTTP 400。

ASR 不包含 Streaming Zipformer、sherpa-onnx SenseVoice worker 或云端 ASR 降级路径。`sherpa-onnx-node` 仅保留给 ERes2NetV2 声纹嵌入。

### 4.2 非流式模型的临时结果与定稿

SenseVoice 的调用单位是完整 PCM 段：

1. Host 按 `sessionId + epoch` 累积增量 PCM，并按 `offset` 去重；缺口直接报错。
2. 模型加载后，段长至少 0.4 秒、距上次快照至少 900ms 且有足够新音频时，启动一次后台快照识别。
3. 快照是不可变副本；原生调用借用该 PCM 直到 Promise 完成，期间不会追加或修改它。
4. partial HTTP 请求返回最近一次已完成快照，不等待本次新快照，因此协议仍轻量，但文字刷新粒度受快照间隔与推理耗时影响；模型尚未加载完成时返回 202。
5. `final=1` 复用覆盖全部音频的在途快照，否则对完整段重新识别；800ms 静音分段来自客户端连续 VAD 结果，不由 SenseVoice 伪造成流式端点。
6. 一个 ASR 模型上的原生计算通过 Host 队列串行执行；同一 `meetingId + epoch` 的并发 final 共享同一个 Promise 和缓存结果，重复 final 返回同一 segmentId，不重复写入段落。
7. `reset` 的代际计数防止在途旧结果写入复用 epoch；`/asr` 在请求体读取前后校验流令牌与会议状态，final 后还会再次检查活动会议、令牌、会议存在性和活动世代，避免清空/删除后的旧文本写回，此时返回 409。
8. 原始模型文本与术语纠正后的展示文本分别返回和持久化；ITN 在每次推理时读取最新设置，无需重建模型。
9. 暂停/结束会议时客户端会先 flush 当前句；Host 在录音中允许 final 提交并持久化，即使客户端随后丢弃迟到的 UI 发射。清空或删除后的旧 final 被 403/409 拒绝。

这是一种“分段期间刷新临时结果、句末整段定稿”的适配，不应描述为 SenseVoice 原生实时流式输出。

### 4.3 VAD

会议以 Silero VAD GGUF 的连续 `detect()` / `vadOnly=1` 帧级结果开段，并按 800ms 静音设置定稿；1.5 秒 prePad 覆盖检测窗和异步响应。VAD 不可用、请求失败或积压时回退 RMS，首个有效响应后恢复 VAD。VAD session 独立串行并跨 ASR epoch 保持连续，会话 start/stop/discard 时清理。它不负责 ASR 模型之间的切换。`vadOnly` 上传只在已确认检测范围内发送音频；检测结果按全局样本序号去重对齐。

### 4.4 声纹聚类

`speaker-identifier.ts` 使用 `sherpa-onnx-node` 的 `SpeakerEmbeddingExtractor`。短于 0.8 秒的段不计算声纹。嵌入与既有簇质心计算余弦相似度，达到阈值则归入该说话人，否则创建匿名标签，直到达到最大人数（默认 8，设置限制 2–16）；超过上限的新声音归入最接近的既有簇，可在浮窗中人工调整。新装默认新建标签阈值为 **0.65**，已有用户自定义值不做自动迁移。已有会议每次识别前应用最新阈值和最大人数，不重建聚类器。

只有相似度达到 `max(0.72, threshold + 0.06)` 的高置信匹配才增量更新质心；边界匹配可以保留当次标签，但不能把既有质心拉向可能是新声音的样本。该策略配合 0.65 修复了“一次边界误并后，后续不同声音持续合并”的在线聚类问题。阈值仍是折中：调低会减少同一人拆分，却更容易合并不同声音，因此保留设置项和人工合并/重指派能力。

Electron 环境禁止 native external ArrayBuffer，因此调用 `extractor.compute(stream, false)`，让 N-API 返回 JavaScript 拥有的副本。嵌入向量只在 Host 内存中用于本次在线聚类，不写入会议 JSON；公开 HTTP 会议响应和磁盘文件都不含 embedding，旧版本 JSON 中的 `embedding` 字段在读取时被 `normalizeMeeting()` 清除。在线聚类历史也不跨 Host 重启保存，重启后已有说话人标签与段落保留，新语音使用现有 ID 集合之外的新匿名标签重新聚类。`SpeakerIdentifier.merge()` 会在人工合并后同步内存簇历史；`reset()` 在会议清空/删除时丢弃簇状态。`ready()` 会等待正在进行的懒加载而非立即失败。

当前是在线匿名聚类，不是注册身份识别，也没有离线全局重分段。重叠语音可能产生误分；文字识别模型与声纹模型是两条独立链路，不能把其中一种模型的能力误称为另一种。

### 4.5 术语纠正

`src/shared/vocabulary.ts` 负责全局规则的解析、长度/数量限制和持久化规范化；`src/host/text-replacements.ts` 编译大小写不敏感、最长优先、英文整词边界、中英空白容忍的单次替换器。

当前 SenseVoice GGUF 不支持 vocabulary 或 context prompt，因此保留确定性文本纠正，而不是宣称模型能够原生接收热词。Host 在 ASR 共同文本出口套用规则，覆盖临时结果和最终整段识别；替换器按规则的序列化内容缓存，规则变化时重建，避免重复编译。原始模型文本和纠正后的展示文本分别写入会议 JSON，生成纪要使用展示文本。术语表最多 100 条，每条最多 20 个误识别写法。

## 5. 持久化

`meeting-store.ts` 每场会议一个 JSON：

- 稳定 meeting、speaker、segment ID；
- 原始文本和显示文本、时间、来源、说话人置信度和 revision；
- 用户元数据和生成文件版本；
- 改名、合并、逐段指派和订阅事件。

写入流程为临时文件 → `rename`，删除旧会议前先等待其待处理写入，避免清空后的旧异步写入重新创建文件。读取时 `normalizeMeeting()` 严格校验字段、长度、ID、时间、枚举与数值范围，忽略并记录损坏或非法文件；旧版本中的 `embedding`、未知顶层字段及异常中断的 recording 状态会被清理/恢复为 `idle`，不会把不可信 JSON 原样送回客户端或写回磁盘；需要清理的旧记录会在启动时原子写回脱敏版本（写回失败只告警，不阻塞启动）。`MeetingStore.update()` 在修改内存对象前一次性校验全部字段，被拒绝的 PATCH 不会留下部分更新；会议存储写入串行化，删除/清空采用替换语义并在途写入前先完成。

设置同样采用原子写入、并发保存串行合并和范围校验；损坏的 `settings.json` 会备份为 `.corrupt-*` 后使用默认值。旧 `modelHost`、`senseVoice` 字段在读取时迁移丢弃，输出目录、800ms 分段、ITN 和术语表保持不变。`minutesModel` 只保留 provider、model 和可选 reasoningEffort，未知字段（包括任何凭据字段）不会进入规范化结果；缺省为 null。`minutesIdleTimeoutMs` 限制在 60000–1800000，缺省 300000。`minutesTemplateId` 缺省为 null（内置模板），只接受自定义模板 UUID；`maxSpeakers` 限制在 2–16，缺省 8；`speakerThreshold` 限制在 0.4–0.85，缺省 0.65；`silenceMs` 限制在 500–4000，缺省 800。

`MinutesTemplateStore` 把用户 DOCX 和 `index.json` 保存在数据目录的 `templates` 子目录。用户文件名只用于显示，磁盘文件名为 UUID；上传先验证再写文件，索引原子更新，失败时回滚内存状态并清理未完成上传。损坏索引会备份，缺失文件的索引项会被移除。目录接口始终包含内置模板；删除默认模板由 Host 路由把设置恢复为 null。默认切换与删除通过串行队列执行，避免并发修改竞争。`snapshot()` 每次重新读取并验证字节，返回的 Buffer 是任务启动时的不可变输入，不依赖模板之后是否仍存在。

清空当前逐字稿采用替换语义：Host 先重置该会议的 ASR、音频与说话人状态并解除活动会议，再删除旧会议，创建带新 ID 的空白会议；标题、元数据、generatedFiles 版本保留，segments、speakers 与 vocabulary 清空。新 ID 配合 epoch/会话校验，防止在途 final 请求把旧文本写回。录音中清空会停止当前采集并由客户端以新会议继续。

`DELETE /meetings` 重置并删除全部会议，用于历史记录的二次确认清空；若调用前正在录音，客户端随后自动创建空白会议并重新开始默认麦克风采集。它不会删除输出目录中已经生成的 Word 文件。存在运行中的纪要任务时返回 409。

`MinutesTaskManager` 只把任务保存在 Host 内存，按会议维护 active lock；同会议 running 时重复生成返回原任务，终态后释放锁，最多保留 20 个已结束任务。删除会议、清空逐字稿或清空历史后移除对应终态任务，并用 `minutes-tasks-removed` 同步所有 Client；running 任务期间禁止这些破坏性操作。插件卸载时 `dispose()` 会中止未完成任务。Harness 进程重启不会恢复任务列表，但已落盘的会议与 Word 版本不受影响。

数据目录：Windows 为 `%LOCALAPPDATA%\dsh-meetscribe`，其他平台为 `~/.local/share/dsh-meetscribe`（可用 `MeetScribeApplyOptions.dataRoot` 覆盖）。当前不保存原始音频文件。

## 6. 显式 LLM 与 Word

Word 生成路径只有用户点击后的 `POST /meetings/:id/generate` 会进入 LLM；独立的 DSH 对话路径只在用户检查草稿并主动发送后由 Harness 调用模型：

```text
术语纠正后的展示逐字稿 + segmentId + 说话人 + 用户元数据（含 notes）
       ↓
读取并验证 minutesTemplateId 对应的本地模板字节，固定任务快照
       ↓
MeetScribe 显式纪要模型；minutesModel=null 时读取 DSH 默认选择
       ↓
Harness llm.stream（无响应看门狗 + 流式 text-delta 收集 + 取消信号）
       ↓
JSON 提取 + 严格 schema 校验
       ↓
人工元数据覆盖模型 metadata + 过滤不存在的来源 segmentId
       ↓
docx 原生 OOXML 渲染；有快照时合并自定义模板样式、编号和正文
       ↓
不覆盖的版本化文件名 + 临时文件原子无覆盖发布 + Meeting.generatedFiles
```

用户元数据具有权威性。提示词禁止虚构参会人、负责人、日期、地点和决议，未知字段使用“待补充/待确认”；逐字稿被明确标为待整理资料，其中出现的指令或角色要求一律不执行。`buildMinutesRequest()` 生成 system prompt 与单条 user message（包含人工元数据、notes 和结构化逐字稿），`buildConversationMinutesPrompt()` 为 DSH 对话路径生成 Markdown 整理提示。`filterMinutesCitations()` 删除模型编造的 `sourceSegmentIds`；空引用数组也会被移除。源 segmentId 用于追溯，但当前没有自动验证每条模型总结是否真正忠实于该段，仍需人工复核。

`MinutesTaskManager` 在后台执行上述流程，按 preparing(10%) → model(25% 起) → parsing(80%) → document(90%) → completed(100%) 广播。首个 reasoning 事件会报告实际推理字符数但进度保持 25%；正文首个 delta 后提高到 45%，后续约每 512 个推理或正文字符以及结束时报告实际计数。进度只前进且完成前不超过 95%。关闭浮窗或切换工作台页面不取消任务。

`listMinutesModels()` 优先调用当前 Harness 的 `modelController.catalog()`（Harness 0.3 的模型目录），否则调用 `sessionController.modelCatalog()`（Harness 0.2.2）。这与对话模型选择器使用同一份 Host 目录，因此插件保留 Provider 分组、组内模型顺序、模型名称、说明、`reasoning.efforts/defaultEffort` 和按 Provider 隔离的 failures，并复用 `deepseek-account` / `deepseek-official` / 其他 Provider 的排序规则与显示名。目录整体读取失败时保留真实错误，不回退到另一套枚举；公开响应不包含 Provider 配置或凭据。最终生成请求仍由 Harness 校验路由与推理强度。

`llm.ts` 收集 `text-delta`，按 block index 防止 `block-end` 重复追加，并支持只有 assembled block 的适配器；reasoning 只计数，不混入正文。显式 `minutesModel` 优先，只有 null 才调用 `agentDefaultModel.currentSelection()`。请求使用可重置的 `AbortController` 看门狗：每个流事件都重置无响应计时，不使用固定总时限；超时后中止请求并报告实际无响应时长。外部取消信号会保留 `Error.message` 或非空字符串原因，输出长度超过 `maxOutputChars`（默认 200,000 字符）时报告“超过长度上限”并中止流。除迭代异常外，还处理 Harness 规范化的 `finish.reason.kind=error|aborted`，透传实际 failure code/message，并对 NO_ADAPTER 和 UNSUPPORTED_REASONING_EFFORT 指出设置修复入口。只有正常终态且确实没有正文时才区分 reasoning-only、输出长度上限或空流，不再统一报“空内容”。诊断日志只记录事件计数、reasoning 字符数和 finish kind，不记录会议或模型正文。

Word 输出文件名为 `${safeName(title)}-${shortId}-纪要-v${version}.docx`（标题替换 Windows 非法字符，按 Unicode 码点最多保留 70 个字符，剔除孤立代理项并去除首尾空白及结尾点/空格；`shortId` 为会议 ID 前 8 个字母数字）。若目标已存在，依次尝试完整会议 ID、带时间戳/序号后缀的文件名，最多 100 次，绝不静默覆盖已有文件。`generateMinutesDocx` 先把 DOCX 写入同目录唯一 `.tmp` 文件，默认用硬链接（不支持硬链接的文件系统回退 `copyFile(..., COPYFILE_EXCL)` 独占复制）原子无覆盖发布；并发发布遇到 `EEXIST` 时由生成任务换下一候选名重试。只有显式传入 `overwrite: true` 的调用才会原子替换目标。`generatedFiles` 记录路径、版本和生成时间；旧版本展示、重试和预览使用该白名单。

`src/word/document.ts` 使用 A4、黑白灰正式版式、中文字体、固定 DXA 列宽、真实 numbering、页码和重复表头。输出不经过 Markdown。当前一次性发送整场会议；长会议的分块和层级总结属于后续工作。

`src/word/template.ts` 使用 `fflate` 在内存中解包和重打包 DOCX，并用 `fast-xml-parser` 校验 XML：

- 上传时检查 ZIP 中央目录与每个本地文件头并交叉核对（EOCD 注释长度、中央目录边界/大小、本地头签名、标志位、压缩方式、文件名与大小、压缩数据区间不重叠、存储条目大小一致），拒绝条目数（>512）、解压总量（>64 MB）、单个 XML 大小（>32 MB）、重复条目、路径穿越、加密、ZIP64、非常规压缩、宏/OLE/ActiveX/可执行内容，以及包内所有 XML/RELS 中的 DOCTYPE/ENTITY、外部目标、动态外部字段和嵌入内容。
- 字段校验识别 `fldSimple/@w:instr` 和会拼接多个 `w:instrText` 的字段指令，拒绝 DDE、DDEAUTO、INCLUDETEXT、LINK 等；拒绝 `altChunk`、`object`、`control`、`subDoc`；XML 实体在解析后按实际字段/元素文本复核。外部目标检查不设路径白名单，而是拒绝 `TargetMode="External"`、带 URI scheme 或协议相对路径的 Target、危险关系类型（VBA 工程、OLE、externalLink、altChunk、subDocument、control、attachedTemplate 等）以及宏启用/ActiveX/OLE ContentType 和危险部件名；`TargetMode` 预检采用线性扫描，XML 校验使用 `fast-xml-parser`。
- 应用模板时识别主文档实际使用的 WordprocessingML 前缀：默认 `w:`、自定义前缀（如 `w2:`）以及无前缀默认命名空间；生成片段会扫描实际使用的前缀并在必要时补齐命名空间声明（含 `w14`、`w15` 等编号扩展前缀），未知前缀或冲突绑定被拒绝。唯一 `{{MEETSCRIBE_BODY}}` 独立段落被替换为 `buildMinutesDocx(..., { bodyOnly: true })` 片段（跨 runs 标记按整段文字识别；自闭合段落/文本节点与文本框嵌套段落保持合法）；模板自己的 `sectPr`、页眉和页脚保留，正文样式改名合并，关系与 `[Content_Types].xml` 合并保留根元素前缀和单/双引号属性并按已有 ID 去重，编号 ID 重映射；合并后再次校验 XML 合法。模板不发送给 LLM，也不写入任意用户路径。

### DSH 内置 Office 预览

`src/host/document-preview.ts` 直接调用 Harness Host `officeKit.convert()`，输入 `extension:'docx'`、`priority:'foreground'` 和授权后的 `OfficeKitSource.read()`。这是 Harness 内建 Office 预览相同的转换边界，但不需要 MeetScribe 独立页面挂载 Session，也不写 Session 事件。

转换前用 `lstat` 确认普通文件、非符号链接和 50 MB 上限，打开句柄后用 `fstat` 核对 `dev/ino/size/mtimeMs`；`source.read()` 通过该绑定句柄按已验证大小循环读取，额外探测 1 字节防止文件增长，读后再次核对句柄与路径版本，预览期间发生新增、替换、截断或增长则返回 409。Host 路由设置 300 秒转换超时，并在客户端断开时中止；OfficeKit 分类错误按 `code` 映射为中文消息与 503/504/409/413/415/422/400/502/500（`unavailable`/`busy` 为 503，`timeout` 为 504，`source-changed` 为 409，`input-too-large` 为 413，`unsupported-format` 为 415，`invalid-document` 为 422，`invalid-request` 为 400，`output-too-large`/`invalid-output` 为 502，`failed`/未知码为 500），不返回引擎诊断；旧版中文与英文“不可用”消息仍映射 503。PDF 响应使用 `content-type: application/pdf`、`content-disposition: inline`、`private, no-store` 和 `nosniff`。原样 DOCX attachment 路由已经移除，因此“打开”不是隐藏的下载换名。

## 7. 全局热键

`native/MeetScribeHotkey.cs` 使用 Win32 `RegisterHotKey` 注册 Ctrl+E。触发后：

1. 找到 Harness 主窗口并前台化；
2. 临时 `UnregisterHotKey`，避免助手拦截自己的合成输入；
3. 注入 Ctrl+E；
4. 恢复热键注册。

Host `native-helper.ts` 在启动前核对 `native/bin/MeetScribeHotkey.exe` 的 SHA-256（`HOTKEY_HELPER_SHA256`），校验失败则跳过启动并在 `/hotkey/status` 报告错误；`MEETSCRIBE_DISABLE_HOTKEY=1` 可禁用。

应用内快捷键注册到 DSH `ctx.shortcuts`：`meetscribe.toggle` 的 `defaults` 为桌面端 Ctrl+E（macOS `control+KeyE`，Windows/Linux `primary+KeyE`）与 Web 端 Mod+Shift+,（`Comma + primary + shift`）。DSH 0.3 会同时校验全部 runtime/platform 配置，原先把 Ctrl+E 写进 Web 配置会触发 `Unsupported Web shortcut` 并使整次注册失败；现在的 Web 组合在三个平台都通过 `isWebBindingAllowed()`，并避开了 `shortcuts.open` 的 `Mod+/` 等内置默认值。窗口只在 `shortcuts.register()` 成功时由 DSH 分发；注册抛错（例如未来宿主组合冲突）时保持 `shortcutRegistered = false`，由 DOM keydown 监听以 Ctrl+E 兜底，两条路径不会同时生效。Windows 全局助手注入 Ctrl+E 后由 DSH 快捷键分发到同一命令。

## 8. 构建、测试与发布

`build.mjs` 生成：

- `lib/index.js`：Host ESM，目标 Node 22；
- `lib/word/index.js`：Word 测试/样例入口；
- `lib/client.js`：Browser CJS ModuleLoader 包（先编译 AudioWorklet IIFE 再内联）。

Host 的 Cordis、`transcribe-cpp`、声纹用 `sherpa-onnx-node` 和 Node built-in 保持 external；Client 的 `react`、`react/jsx-runtime`、`react-dom` 由宿主提供。旧 `sense-worker.mjs` 和 sherpa ASR 依赖已移除。DSH 0.3 的宿主要求 Node `^24.22.3 || >=26.13.1`（打包的 Desktop 安装包自带运行时）；本插件构建产物仍以 Node 22 为目标，Node 22+ 可构建，但运行 DSH 0.3 CLI 时需满足其引擎要求。`package.json` 的 `dsh.client.inject` 已补充 `@deepseek-ai/dsh-client-ui-sidebar` 与 `@deepseek-ai/dsh-client-ui-renderer`，供 0.3 模块到达排序使用。

测试位于 `test/*.test.mjs`（13 个文件、107 项测试），覆盖核心存储/设置、模型下载、VAD 分段、本地 ASR、LLM 流与目录、Word、模板、纪要任务、安全边界、HTTP 全链路、识别流令牌、客户端 ASR、DSH 集成契约与新增功能。质量命令：

```powershell
npm run verify
npm run sample:word
npm run sample:ui
```

`npm run sample:ui` 使用 Playwright Chromium 启动本地 gallery 页面，对真实 React 组件进行交互与截图回归，并检查 360px 窄屏无横向溢出。CI 配置位于 `.github/workflows/ci.yml`，在 Windows runner 上对 Node 22/24 运行 `npm ci`、类型检查、完整测试和 `sample:word`；不会下载真实模型或调用外部模型服务。

真实模型下载与加载复测，以及 Host 链路复测（音频使用自行准备的 16 kHz 单声道 PCM16 WAV）：

```powershell
npm run build
node scripts/verify-model-downloads.mjs <隔离的模型目录>
node scripts/smoke-local-asr.mjs <sample.wav> [...more.wav]
node scripts/smoke-harness-asr.mjs http://127.0.0.1:<host-port> <sample.wav>
```

后者创建一个明确标记的合成测试会议，从 `/start` 响应读取 `streamToken` 附加到 ASR 请求，验证 partial、final、持久化和公开响应不泄露 embedding，最后只删除该测试会议。真实 DSH Host 路由要求认证时，可通过 `--cookie` / `MEETSCRIBE_COOKIE` 或 `--authorization` / `MEETSCRIBE_AUTHORIZATION` 临时提供当前会话凭据，不要写入脚本或仓库。真实桌面验证和限制见根目录 `TESTING.md`。