# 贡献指南

更新日期：2026-12-19

## 开发环境

- Windows 10/11 x64（完整桌面验证平台）
- Node.js 22+（transcribe.cpp 要求）
- DeepSeek Harness Desktop（兼容 `>=0.2.2-rc.5 <0.4.0-0`）
- 可选：Playwright Chromium（运行 `npm run sample:ui`）
- 可选：Microsoft Word / LibreOffice / 兼容转换工具（用于 DOCX 视觉复核）

```powershell
npm ci
npm run verify
```

不要提交 `.env`、个人 Harness profile、API 密钥、真实会议 JSON、声纹嵌入、模型缓存、真实输出目录、个人绝对路径或包含本机账号信息的测试截图。

## 目录

```text
src/index.ts              Host 路由、安全边界和业务编排
src/host/                模型、下载、ASR、声纹、存储、LLM、模板、预览与安全
src/client/              React UI、音频采集、ASR 客户端和会议控制器
src/shared/              共享类型、错误、版本、术语与聚类
src/word/                结构化纪要 schema、提示词和原生 DOCX/模板
native/                  Windows Ctrl+E 助手与构建脚本
scripts/                 样例、UI gallery 与真实链路诊断脚本
test/                    Node 自动化测试（13 个文件，107 项）
docs/                    产品、架构、模板规范和合成截图/样例
```

## 修改原则

- 保持音频本地处理；新增外传路径必须获得用户明确操作授权并更新隐私文档。
- 不用模型输出覆盖用户填写的会议元数据，不编造未知事实；模型编造的来源引用必须过滤。
- 原始逐字稿不可被清理视图覆盖；声纹嵌入不写入会议 JSON。
- 保持会议、说话人、段落 ID 稳定；会议、设置和索引等 JSON 持久化写入使用临时文件 + 原子替换；Word 输出使用临时文件 + 硬链接/独占复制原子无覆盖发布；破坏性操作先检查运行中任务和在途写入。
- Word 交付必须是原生 `.docx`，不能以 Markdown 或扩展名伪装替代；输出文件名和发布过程不得覆盖已有版本。
- 模板始终按不可信 ZIP/XML 处理，新增 OOXML 合并逻辑必须同时补安全拒绝测试；模板 ZIP 校验需交叉核对中央目录与本地文件头并拒绝区间重叠。
- Host 路由必须保持 loopback + Host + 同源/CSRF + 请求体/速率/SSE 上限、`/start`/`resume` 签发的识别流令牌校验；新增错误路径应映射到受控 HTTP 状态和消息，不返回堆栈或本机路径。
- UI 样例必须标记合成数据；识别验证必须来自真实应用链路和实际保存段落，并明确区分已验证/未验证。

## 验证

提交前至少运行：

```powershell
npm run typecheck
npm test
npm run sample:word
npm run sample:ui
```

- `npm run verify` 组合执行 `typecheck` 和 `npm test`（构建 + 全部测试）。
- `npm run sample:ui` 需要 `npx playwright install chromium`（或等价方式安装浏览器）。脚本会更新 `docs/images/` 下的组件截图；提交前请目视检查差异。
- 修改 DOCX/模板后，还要将合成样例渲染为 PDF/PNG 并逐页查看，而不只检查 ZIP/XML。
- 修改全局热键、音频、ASR 或真实预览后，需在真实 Harness Desktop 中操作并更新 `TESTING.md`，明确成功、失败和未验证项目。
- 如果修改了 `native/bin/MeetScribeHotkey.exe`，必须同步更新 `src/host/native-helper.ts` 中的 `HOTKEY_HELPER_SHA256`，否则 Host 会拒绝启动助手。
- 如果修改了隐私边界、模型来源或下载允许列表，同时更新 `SECURITY.md`、`THIRD_PARTY_NOTICES.md` 和 `README.md`。

CI（`.github/workflows/ci.yml`）在 Windows runner 上对 Node 22/24 运行 `npm ci`、`typecheck`、`test` 和 `sample:word`，不访问真实模型或外部模型服务。不要在 CI 或自动化测试中引入真实模型下载、真实会议数据或网络 Provider 调用。

## 全局热键助手

```powershell
Get-Process MeetScribeHotkey -ErrorAction SilentlyContinue | Stop-Process -Force
.\native\build-helper.ps1
```

`Add-Type` 无法覆盖正在运行的 EXE，因此先停止助手。重新构建后更新 `HOTKEY_HELPER_SHA256`，完整重启 Harness，并从另一个应用测试 Ctrl+E。`MEETSCRIBE_DISABLE_HOTKEY=1` 可用于临时禁用。

## 提交与 Pull Request

- 使用聚焦的小提交，描述行为变化而非仅列文件名。
- PR 说明测试命令、自动化结果、真实桌面/真实模型验证（如执行）和剩余限制。
- 不要在 PR、issue、日志或截图中粘贴真实逐字稿、嵌入向量、密钥、账号、本机路径或 Provider 配置。
- 新增或更新文档时使用环境变量占位路径（如 `%LOCALAPPDATA%`、`%USERPROFILE%`）和合成示例数据。