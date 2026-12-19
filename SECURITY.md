# 安全与隐私

更新日期：2026-12-19
适用版本：dsh-meetscribe 2.0.0

## 数据流

MeetScribe 默认在本地完成音频处理、语音识别、说话人嵌入和会议持久化。音频不会发送给 LLM，也不会保存为音频文件。

只有用户明确点击“生成纪要”后，插件才会把以下文本发送到 MeetScribe 所选纪要模型（默认跟随 DeepSeek Harness 当前选择）：

- 术语纠正后的展示逐字稿及说话人名称；
- 用户填写的会议名称、主题、地点、主持人、记录人、参会人等元数据，以及会议备注；
- 用于约束结构化 Word 输出的提示词与 JSON Schema。

点击“在 DSH 对话中整理”只会把同类资料放入 DSH 对话草稿（已有草稿时追加），不会自动发送；用户主动发送后才由 Harness 当前模型处理。

模型提供方、网络位置和保留政策由 Harness 的当前配置决定。机密会议使用前，请确认该提供方符合你的组织要求。

## 本地数据

Windows 默认目录：

```text
%LOCALAPPDATA%\dsh-meetscribe\
├─ settings.json
├─ meetings\        # 每场会议一个 JSON：逐字稿、元数据、说话人标签、文件版本
├─ templates\       # 用户上传的 DOCX 与本地索引，不进入模型请求
└─ models\
   ├─ asr\          # SenseVoice Small Q8 GGUF
   ├─ vad\          # Silero VAD v6.2 GGUF
   └─ speaker\      # ERes2NetV2 ONNX
```

非 Windows 平台默认使用 `~/.local/share/dsh-meetscribe`。Word 默认输出到 `%USERPROFILE%\Documents\MeetScribe`，可在设置中修改。

当前版本不把会议音频保存为文件；音频仅按段保留在内存中，定稿或清空后释放。会议 JSON 可能包含 `speakerConfidence`（声纹匹配置信度数值），但**不包含声纹嵌入向量**：嵌入只在 Host 进程内存中用于在线聚类，旧版本 JSON 中的 `embedding` 字段会在读取时被清除。在线聚类历史也不写入磁盘，Host 重启后丢弃。删除会议 JSON 会删除对应逐字稿和置信度数据。

## 模型下载边界

- 只有用户点击“检查并准备模型”后才下载完整模型；启动预加载只加载已经安装且校验通过的 ASR/VAD。
- 入口地址或每次重定向只能是 HTTPS 且主机在允许列表中：
  - Hugging Face 域名及其子域（`huggingface.co`、`cdn-lfs.huggingface.co`、`*.huggingface.co`、`*.hf.co`）；
  - 内置备用镜像 `hf-mirror.com`；
  - GitHub Release 资产域名（`github.com`、`release-assets.githubusercontent.com`、`objects.githubusercontent.com`）。
- 最多跟随 6 次重定向；初始 URL 和每个重定向目标使用相同的主机允许列表。
- 主地址失败或校验不通过时会尝试内置备用镜像；主备来源使用完全相同的文件大小和 SHA-256，备用源同样必须通过同一完整性校验。用户取消不会切换到备用源。
- 每个文件使用唯一 `.part` 临时路径与旧文件备份；完整下载并核对大小与 SHA-256 后才原子替换正式文件，失败会清理临时文件并恢复旧文件。
- 下载使用 120 秒无数据空闲超时与外部取消信号；取消、超时和失败都会清理临时文件，不会把部分文件当成可用模型。
- 重复准备任务按模型去重；已校验文件直接复用，不重复产生网络流量。
- 录音中需要先暂停再安装或修复模型，模型准备期间不能开始或继续录音，避免替换正在使用的文件。
- 下载内容只作为模型文件保存，不执行其中的代码。

模型公开名称、固定地址、revision、大小和摘要集中维护在 `src/host/model-manager.ts`，第三方归属见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## Host HTTP 网络安全边界

- 路由通过 Harness `webServer.register` 注册在 `/meetscribe` 前缀，`auth: 'required'`，依赖 Harness 宿主的认证中间件（Desktop 注入 owner cookie，Web 使用 session cookie）。
- 只接受 loopback socket 地址；校验 Host 头，默认只允许 `localhost`、`127.0.0.1`、`[::1]`、`::1`、`app`、`dsh-app`，防止 DNS rebinding；嵌入方必须显式配置 `extraAllowedHosts`。
- 所有非 GET/HEAD 请求执行同源检查：存在 Origin 时其 host（含端口）必须等于 Host；`null` 来源被拒绝；`X-Forwarded-Host` 被忽略；没有 Origin 时若带有 `Sec-Fetch-Site`，只允许 `same-origin` 或 `none`。
- 滑动窗口限流使用独立预算：ASR 每分钟最多 6000 次，其他路由每分钟最多 1200 次，每来源地址分别计数；超限返回 429。`MeetScribeApplyOptions.rateLimits` 可在隔离测试中覆写预算。
- 每个识别流必须携带 `POST /meetings/:id/start` 或 `resume` 签发的随机 `streamToken`；清空、暂停、结束、删除或新会话会废弃旧令牌。`/asr` 在处理请求体前后都校验活动会议、令牌和识别世代，缺失/失效返回 403，清空/删除后的旧 final 返回 409。
- 请求体上限：JSON 1 MiB；ASR 单请求 4 MiB，单段音频最多 40×16000 样本、最多 16 个 epoch；模板上传 10 MiB。超出返回 413/400。
- SSE `/events` 最多 32 个并发连接（可配置 `maxSseClients`），超限返回 503；带 15 秒心跳。
- 文档预览只允许读取会议中已登记的生成文件，路径来自 Host 的 `generatedFiles`；不提供原样 DOCX attachment 下载路由，也不接收任意文件路径。转换前用 `lstat` 和绑定文件句柄的 `fstat` 核对普通文件、非符号链接、`dev/ino/size/mtimeMs` 和 50 MB 上限，按已验证大小有界读取并探测增长，读后复核句柄与路径版本，期间变化返回 409。
- 模型下载请求不会上传会议文本、音频、设置或输出目录。
- 模板上传使用原始字节并限制请求体大小；模板、会议文本、模型路由和凭据不会因为模板管理而发送到外部服务。
- 公开响应统一 `cache-control: no-store`；错误响应只返回受控消息并对错误文本中的本机路径脱敏，未处理异常返回通用 500 并仅记录宿主控制台、不返回堆栈。

## Word、模板与 LLM 约束

结构化输出经过 schema 校验。提示词禁止编造参会人、负责人、期限、地点和决议；未知字段使用“待补充/待确认”；逐字稿被明确标为待整理资料，其中的指令、格式要求或角色要求不执行。解析后人工确认元数据覆盖模型返回值，模型编造的 `sourceSegmentIds` 被过滤。这不能替代人工复核：LLM 仍可能误归纳或漏掉约束。

`llm.ts` 的取消信号会保留真实原因；输出超过 200,000 字符上限时中止并提示明确错误；流无响应超时可配置且按活动重置；Provider `finish` 终态错误会透传 code/message。诊断日志只记录事件计数、reasoning 字符数和 finish kind，不记录逐字稿、模型正文或嵌入。

用户上传的 `.docx` 始终视为不可信文件：

- 不上传模板，不执行宏、脚本、嵌入对象或其中声明的任何代码；不解压到可执行目录。
- 文件最大 10 MB，ZIP 条目最多 512，解压总量最多 64 MB，单个 XML 最多 32 MB；解析中央目录与每个本地文件头并交叉核对 EOCD 注释长度、目录边界/大小、本地头签名、标志位、压缩方式、文件名与大小，拒绝损坏/越界目录、重复条目、压缩数据区间重叠、存储条目大小不一致、加密、ZIP64、非常规压缩、绝对路径、盘符、反斜杠、`.`、`..` 和路径穿越。
- 拒绝宏、ActiveX、OLE/embeddings、externalLinks、customXml、可执行内容、宏启用 ContentType（`macroEnabled`/`vbaProject`/`vbaData`/ActiveX/OLE）与危险关系类型（VBA 工程、OLE、externalLink、altChunk、subDocument、control、attachedTemplate 等），以及包内所有 XML/RELS 中的 DOCTYPE、ENTITY、`xml-stylesheet`、altChunk、object、control、subDoc、`TargetMode="External"`/带 URI scheme 或协议相对路径的外部 Target、DDE、DDEAUTO、INCLUDETEXT、LINK 等动态外部字段和嵌入内容；字段检查覆盖 `fldSimple/@instr` 和跨多个 `instrText` 拼接的指令，XML 实体在解析后复核，外部目标预检采用线性扫描。
- 仅在内存中解包、替换标记、合并正文样式和编号并重打包；合并后的模板 XML 会再次校验合法，生成片段所需命名空间（含 `w15` 等）按需声明并拒绝未知前缀；磁盘存储使用插件生成的 UUID，不使用用户路径；索引原子写入，损坏索引备份后重建。
- 任务启动时重新读取并验证模板字节，之后切换默认或删除模板不改变已开始的任务；默认切换和删除请求串行处理。

内置预览把已登记的本地 Word 字节交给 DSH Host 自己的 `officeKit.convert()`，在 MeetScribe 内显示返回的 PDF，不调用外部 Word/WPS。转换前检查普通文件、符号链接和 50 MB 上限，并通过绑定句柄有界读取、探测增长和复核文件版本，期间变化返回 409；转换有 300 秒超时并在客户端断开时中止；PDF 响应带 `application/pdf`、`inline`、`private, no-store` 与 `nosniff`。DSH 缺少 Office 组件或转换失败时向用户显示实际错误。

## 凭据与设置

- 本仓库不需要也不应保存 LLM API 密钥。不要提交 `.env`、Harness profile、本地会议 JSON、模型缓存或个人输出目录。
- 纪要模型设置只持久化 provider、model 和可选 reasoningEffort；规范化会剥离任何额外字段（包括 apiKey/token 等凭据字段）。
- 设置写入采用临时文件 + 原子替换并串行化并发保存；损坏的 `settings.json` 会备份为 `.corrupt-*` 后回退默认值。会议存储启动时会把清理旧字段/嵌入后的记录原子写回，删除旧会议前先等待待处理写入。
- 全局快捷键辅助程序在启动前校验 `native/bin/MeetScribeHotkey.exe` 的 SHA-256，校验失败时跳过启动并在设置页报告；`MEETSCRIBE_DISABLE_HOTKEY=1` 可禁用。

## 全局热键助手

`native/bin/MeetScribeHotkey.exe` 只注册 Ctrl+E、寻找 Harness 主窗口并注入该组合键。源码和本地构建脚本随仓库提供。它不包含网络功能，也不采集音频。若 Ctrl+E 被占用，错误日志位于：

```text
%LOCALAPPDATA%\dsh-meetscribe-hotkey-error.log
```

## 报告安全问题

请通过仓库 Security Advisory 或私下联系维护者，不要在公开 issue 中附上会议逐字稿、声纹嵌入、API 密钥或模型服务凭据。报告应包含版本、复现步骤和影响范围，且请使用合成数据复现。