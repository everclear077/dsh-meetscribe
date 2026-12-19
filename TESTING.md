# 测试与验证

更新日期：2026-12-19
目标宿主：DeepSeek Harness Desktop（`engines.dsh`: `>=0.2.2-rc.5 <0.4.0-0`；模型目录支持 0.3 `modelController.catalog()` 并兼容 0.2.2 `sessionController.modelCatalog()`；本轮补充 DSH 0.3 快捷键、右侧栏、工作区交接与 OfficeKit 错误码适配）
平台：Windows 10/11 x64 为主要验证平台，另提供非 Windows 数据目录回退；DSH 0.3 宿主自身需要 Node `^24.22.3 || >=26.13.1`（打包 Desktop 自带运行时），本插件源码构建仍为 Node 22+

本文件区分**本轮自动化测试**、**真实 Desktop 安装与加载验证**、**历史真实链路验证**和**尚未验证的运行边界**，避免把组件样例或 mock 转换当成真实桌面/模型验证。

## 1. 本轮自动化结果（v2.0.0）

```text
npm run typecheck       通过（Host + Client 两套 TypeScript strict 配置）
npm test                107/107 通过（13 个测试文件，构建后运行）
npm run build           通过（lib/index.js、lib/word/index.js、lib/client.js）
npm run sample:word     通过（重新生成合成 DOCX 与 JSON 样例）
npm run sample:ui       通过（真实 React 组件 gallery、交互断言、12 张截图、360px 窄屏检查）
npm pack --dry-run      通过（36 个文件，包体约 1.8 MB，解压后约 3.4 MB，仅 files 白名单）
```

测试不下载真实模型、不访问外部网络、不调用外部模型 Provider、不读写用户真实会议数据；所有临时目录与临时端口在测试结束时清理。

### 1.1 自动化覆盖范围

| 测试文件 | 覆盖内容 |
| --- | --- |
| `core.test.mjs` | 会议存储与原子持久化、摘要/版本、说话人改名/合并/逐段指派、清空/全部清空、设置校验与迁移、声纹聚类与质心策略、术语解析/替换、文档列表搜索与排序、原生 DOCX 结构等核心逻辑 |
| `local-asr.test.mjs` | 本地 ASR 非流式 partial 快照、final 整段识别、raw/display 文本、final 缓存与并发去重、reset 后旧世代隔离、模型状态与错误、VAD 帧概率/PCM 对齐 |
| `model-download.test.mjs` | 精确大小与 SHA-256 复用、缺失/损坏重下、校验失败保护旧文件、`.part` 清理、重定向主机允许列表、并发共享 Promise、主备镜像切换、取消/超时不误切换镜像、声纹懒加载不触发下载、替换文件后安全重载原生实例 |
| `vad-segmentation.test.mjs` | 连续 Silero VAD 开段与 800ms 静音定稿、低音量语音保留、异步检测尾部不重叠、VAD 失败回退 RMS |
| `llm.test.mjs` | 模型目录读取与排序、显式 Provider/Model/reasoningEffort 覆盖、跟随 DSH 默认、流式 text-delta 收集与 block-end 去重、reasoning 字符计数、无响应看门狗按活动重置、取消原因、输出长度上限、Provider 终态错误透传、reasoning-only/空流区分 |
| `minutes-tasks.test.mjs` | Host 任务生命周期（preparing/model/parsing/document/completed）、同会议去重、失败保留阶段与错误、重试替换失败卡片、进度单调、删除/清空后任务移除、并发锁与 dispose |
| `templates.test.mjs` | 自定义模板上传/默认/删除/回退、模板快照先于模型请求、缺失/重复正文标记、外部关系/宏/路径穿越拒绝、跨 runs 标记与元数据、样式与编号合并、保留页面设置/页眉页脚、Office 预览授权读取/文件变化/缺少组件拒绝、DSH 0.3 `OfficeKitError` 全错误码状态与中文消息映射及引擎诊断/路径不泄露、旧版不可用消息兼容 |
| `word.test.mjs` | 内置正式模板章节、A4/固定宽度/六列表格/跨页表头/待确认、任务列表编号、JSON 提取与 schema 校验、字符串值内代码围栏与说明中花括号保留、schema 与校验器约束对齐、默认不覆盖写入、事实约束提示词、原生 DOCX ZIP 签名/页码/编号 |
| `hardening.test.mjs` | 安全边界（loopback/Host 允许列表/同源与 `Sec-Fetch-Site`/额外允许主机）、滑动窗口限流与清理、设置损坏备份 `.corrupt-*`、并发保存串行与临时文件清理、会议输入校验与旧 embedding/未知字段清理、路径穿越安全、非法 JSON 忽略、声纹合并/配置、纪要元数据与引用过滤、`ValidationError`/`HttpError` |
| `http-api.test.mjs` | 真实本地 `http.createServer` 全链路：健康/安全/404/400/405；设置读写与落盘/clamp；文件夹选择；模型状态/下载取消钩子；模板上传/默认/删除；SSE 连接上限与事件；会议 CRUD/元数据校验/手动段落/说话人操作/对话提示；被拒绝的 PATCH 不修改内存与落盘会议；录音 start/pause/resume/finish/clear 生命周期、ASR 403/offset gap/vadOnly/reset/partial/final 缓存/并发 final/录音中冲突/generation 丢弃；识别流令牌签发/失效/缺失拒绝；ASR 与普通路由独立限流桶；后台生成 202、任务去重、运行中清空/删除冲突、完成版本与自定义模板 DOCX、预览 PDF 响应头与缓存、OfficeKitError `busy` 503 / `invalid-document` 422 HTTP 错误响应、删除全部后重启会议 |
| `client-asr.test.mjs` | 打包后的浏览器 ASR 客户端（mock AudioContext/fetch/计时）：`stop()` 默认 flush 当前句并保证 Host 收到完整样本、等待已在途 final、30 秒 flush 超时提示、`finalize:false` 不 flush；VAD partial 不上传未确认尾部；partial 403 恢复从 0 重发；final 403 恢复后全量重试并携带流令牌；临时失败有限重试并在耗尽时显示可操作错误、后续成功清空错误 |
| `dsh-integration.test.mjs` | 打包后的 DSH 版本桥接模块：桌面/Web 快捷键默认值符合 DSH 0.3 的 Web 允许组合且不与已知内置默认值冲突、快捷键提示按运行端切换；侧边栏页签 `id/kind/keepMounted` 与 `guide` 导览入口；`openMeetingSidebar()` 在有/无显示中会话、旧宿主抛错、未知内部错误下的行为与文案；`handoffToConversation()` 的 DSH 0.2 兼容、等待 workspace/sessions ready、首次 `initializeDefault()`、无工作区/超时/取消/服务异常时不调用 `startSession` 且返回中文错误 |
| `features.test.mjs` | `modelController.catalog()` 优先且不回退旧接口；外部取消 Error/字符串原因与 `maxOutputChars` 保留；下载空闲超时与取消不弹镜像；自定义 `w2:`/默认命名空间模板合并；字段 DDE/跨 run 指令/实体编码/altChunk/重复 ZIP 条目/损坏中央目录/伪造大小/加密/ZIP64/超大解压拒绝；宏 ContentType、改名 VBA 目标、关系类型与压缩数据区间重叠拒绝；生成片段命名空间（含 `w15`）补齐、未知前缀拒绝与前缀/单引号关系合并；自闭合/表格/文本框嵌套段落安全；Word 版本文件名与预留冲突防覆盖、人工元数据与引用过滤、取消信号不调用模型 |

### 1.2 组件与截图验证

`npm run sample:ui` 在本地 gallery 页面驱动真实 React 组件（合成接口响应与合成会议数据），不访问网络或 DSH Host：

- 浮窗浅色/深色、展开、会议信息、自动跟随、原始/清理切换、结束会议按钮、最小化、清空当前与二次确认清空全部、历史会议、录音中清空自动续录、DSH 对话草稿追加、任务列表与 360px 布局；浮窗顶部“在右侧栏打开”按钮存在，触发侧栏入口回调后关闭浮窗。
- 工作台文档列表 3 个合成版本、搜索/排序/刷新、打开预览 dialog/iframe、无 DOCX 下载入口；模板设置为默认/删除与标记说明。
- 设置页模型状态（唯一“模型已就绪”）、快捷键状态、最多发言人数、纪要模型 Provider 分组与推理强度、无响应超时、模板管理、术语表保存；浅色/深色截图。
- 360px 窄屏工作台与识别设置页无横向溢出，纪要模型下拉与新增的说话人/快捷键设置行保持可见；360px 窄屏浮窗头部 9 个控制按钮全部可见且不溢出（≤380px 隐藏装饰性品牌标记）。
- 重新生成 12 张组件截图：`floating-transcript*.png`、`expanded-transcript*.png`、`meeting-details.png`、`minimized-dark.png`、`workspace-documents-*.png`、`workspace-tasks-narrow.png`、`workspace-task-states-light.png`、`settings-*.png`。

### 1.3 样例与打包

- `docs/samples/meeting-minutes-sample.docx` 与 `.json` 由 `npm run sample:word` 使用明确标记的合成会议数据生成；JSON 包含当前 schema 的 `notes` 字段。`docs/images/word-sample/page-*.png` 是此前导出的 4 页视觉参考图，本轮未重新用桌面 Office 导出。
- 本轮 `npm pack --dry-run` 通过：共 36 个文件、包体约 1.8 MB（解压后约 3.4 MB），仅包含 `package.json` 的 `files` 白名单（`lib/`、`native/`、`docs/`、配置、说明文档与许可），不含模型缓存、会议 JSON、输出目录、测试 artifacts 或个人路径；发布前请重新执行确认。

### 1.4 真实 DSH 0.3 Desktop 安装与加载验证（2026-12-19）

- 使用 DeepSeek Harness Desktop 0.3.0-rc.4 自带运行时 CLI 执行 `dsh plugin --profile desktop add .`；安装前完全退出 Desktop。安装后 profile 中 `dsh-meetscribe` 以本地 link 指向当前仓库并更新为 2.0.0，`engines.dsh` 兼容性预检通过，bundle 保持启用，其余直接依赖仍可解析。
- 重新启动 Desktop 后，会话输入区的 MeetScribe 入口正常渲染；点击后浮窗对话框显示会议记录面板与“在右侧栏打开”入口；点击“在右侧栏打开”后浮窗关闭，右侧栏出现“会议记录”标签并渲染 MeetScribe 面板；收起右侧栏后原界面恢复。
- 上述验证覆盖安装、启动加载以及浮窗/右侧栏宿主渲染；未在真实 Desktop 中执行录音、生成纪要、文档预览、快捷键分发或发送对话草稿，这些能力仍由自动化契约/合成测试覆盖并在下方列为未验证边界。

## 2. 连续集成

`.github/workflows/ci.yml` 在 `windows-latest` 上对 Node 22 和 24 运行：

```text
npm ci
npm run typecheck
npm test
npm run sample:word
```

CI 只使用合成测试和 mock 模型文件，不运行 `sample:ui`（避免安装浏览器依赖）、不下载真实模型、不访问外部模型 Provider。

## 3. 历史真实链路验证（早期版本记录，非本轮重跑）

以下能力在项目早期阶段曾通过隔离测试目录、合成会议/合成 WAV 或公开语音 fixture 验证；进入 2.0.0 前又加入了更多安全边界、取消/超时和协议恢复逻辑，因此这些记录**不能替代**在目标机器上的 2.0.0 复测：

- 真实模型下载：固定来源下载、精确大小与 SHA-256 校验、二次运行缓存复用、原生加载后 ASR 推理完成、VAD 会话返回布尔结果、声纹 extractor 生成 embedding；验证脚本输出不记录向量内容。
- Host 冒烟：已知合成 WAV 经 `/meetings` → start → partial/final → 持久化 → 查询 → 删除测试会议；公开响应不含 embedding。
- 双人声纹回归：使用公开说话人模型与合成语音确认默认阈值 0.65 与保守质心更新在两种发言顺序下形成两个标签；结果不构成真人会议室、远场或重叠语音准确率承诺。
- 真实桌面链路（早期版本）：插件加载与健康接口、默认麦克风自动录音、真实音量声波、暂停/继续、最小化不中断、全局 Ctrl+E、Windows 文件夹选择、生成并渲染 DOCX 等曾在真实 Harness Desktop 中手工/半自动验证。

真实模型/语音链路复测可运行（需要网络、真实模型文件与自行准备的 16 kHz 单声道 PCM16 WAV）：

```powershell
npm run verify:models -- <隔离的模型目录>
node scripts/smoke-local-asr.mjs <sample.wav>
node scripts/smoke-harness-asr.mjs http://127.0.0.1:<host-port> <sample.wav>
```

`smoke-harness-asr.mjs` 会创建并最后删除一个明确标记的合成测试会议；它会从 `/start` 响应读取 `streamToken` 并自动附加到后续 ASR 请求。真实 Host 路由要求认证时，可通过 `--cookie` / `MEETSCRIBE_COOKIE` 或 `--authorization` / `MEETSCRIBE_AUTHORIZATION` 临时提供当前会话凭据（不要写入文档或仓库）；建议先暂停真实录音并使用隔离的 Host 数据目录。

## 4. 尚未验证与限制

- **真实桌面录制与生成链路未在本轮桌面端验证**：Host HTTP 集成测试使用真实 `http.createServer` 与 mock 服务，UI 验证使用 Playwright 合成 gallery；本轮另在真实 DSH 0.3.0-rc.4 Desktop 中完成安装、启动加载、浮窗入口与右侧栏面板渲染验证（见 1.4），但未在桌面端执行录音/麦克风、模型生成、Office 预览转换、快捷键分发或工作区草稿交接的端到端操作，真实 Host `auth: 'required'` 认证中间件与真实 Host 服务注入也仍以自动化测试为准。
- **DSH 0.3 适配验证边界**：快捷键默认值/冲突检查、右侧栏页签与导览定义、无会话打开提示、工作区草稿交接和 OfficeKit 错误码映射已对照官方 0.3.0-rc.4 包完成静态核对，并由 `dsh-integration.test.mjs`、`templates.test.mjs`、`http-api.test.mjs` 与类型检查覆盖；真实 Desktop 已验证安装、启动加载及浮窗/右侧栏宿主渲染（见 1.4）。真实快捷键分发、工作区 RPC 和真实 `officeKit.convert()` 仍需在目标环境验收。
- **本轮未执行 2.0.0 的真实模型下载、取消下载和原生推理**：下载超时/取消/校验、模型加载失败与替换重载均由 mock fetcher/loader 覆盖；真实 `verify:models`、真实 WAV 转写与真实 VAD/声纹仍需联网环境验证。
- **未验证的真实桌面能力**：DSH `officeKit.convert()` 真实 PDF 转换与内置 PDF 查看器、自定义模板在真实企业 Word 文件上的兼容性、真实 Windows 全局热键助手与 `MEETSCRIBE_DISABLE_HOTKEY`、系统默认麦克风采集与真实声波、PowerShell 重新构建热键助手。
- **Office 渲染兼容性**：合成样张此前导出为 4 页 PDF 并人工目视检查；本轮只运行结构与合并测试，未重新导出。WPS、LibreOffice、复杂页眉页脚和任意第三方模板未做通用保证。
- **识别准确率**：SenseVoice 非流式；短句、行业词、重叠说话、相似音色、远场噪声仍需人工复核；每个 final 段只做一次声纹判断，不做段内多人切分。
- **Host 内存状态**：纪要任务列表和在线聚类历史不跨进程重启恢复；重启后任务消失、新语音重新建立在线簇，但已落盘会议、Word 和说话人标签保留。
- **平台与输入限制**：系统声音/混合采集当前无入口且旧路径未验证成功；仅支持系统默认麦克风；非 Windows 平台未做桌面验证；Windows 全局热键助手固定 Ctrl+E，应用内快捷键桌面端默认 Ctrl+E、Web 端默认 Ctrl+Shift+,（macOS ⌘⇧,）并依赖 DSH 快捷键设置改键；右侧栏会议面板需要当前有显示中的会话；长会议未做层级总结，可能受模型上下文限制。
- **依赖网络环境**：模型下载允许列表和备用镜像的实际连通性随网络环境变化，未在网络受限环境重新验证；CI 不包含真实下载。

## 5. 截图与样例来源

- `floating-transcript*.png`、`expanded-transcript*.png`、`meeting-details.png`、`minimized-dark.png`：真实 React 组件 + 明确合成会议数据。
- `workspace-documents-*.png`：真实工作台组件 + 3 个合成 Word 条目与合成任务，不含真实文件列表。
- `workspace-task-states-light.png`、`workspace-tasks-narrow.png`：合成失败/完成/进行中任务与 360px 布局。
- `settings-*.png`：真实设置组件 + 模拟模型/设置/模板目录响应，包含内置与合成部门模板、合成占位路径，不含个人本机信息。
- `word-sample/*.png`：由合成样例 DOCX 渲染的视觉参考，不是 Word 界面样机。
- `harness-desktop-transcript.png`：历史版本窗口截图，仅作历史存档，不代表 2.0.0 输出或识别准确率。