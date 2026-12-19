import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MinutesValidationError,
  buildMinutesJson,
  generateMinutesDocx,
  validateMinutes,
} from "../lib/word/index.js";

const sampleInput = {
  metadata: {
    name: "【合成示例】产品周会",
    topic: "11 月版本验收、灰度反馈与发布安排",
    date: "2026-11-19",
    startTime: "14:00",
    endTime: "15:35",
    location: "总部 3 层会议室 / 腾讯会议",
    format: "混合",
    host: "李敏",
    recorder: "陈晨",
    attendees: ["李敏", "陈晨", "赵磊", "周宁", "孙悦", "何川", "林晓", "郭凯"],
    absentees: ["王强（客户评审）"],
    project: "MeetScribe 1.4 版本",
    confidentiality: "内部",
  },
  agenda: [
    "核对 1.4 版本验收结果及剩余阻塞项",
    "复盘灰度期间的识别稳定性反馈，确定正式发布节奏",
  ],
  discussion: [
    {
      topic: "版本验收与阻塞项",
      content:
        "客户端已完成 Windows 11 中文会议场景的回归，连续两小时录音未出现浮窗卡死；长姓名、无待办和跨页任务表也已复核。仍有 2 台测试机在系统声音回采驱动切换后出现约 1 秒空白，日志已保留，暂不将该项视为通过。",
      speaker: "赵磊",
      keyPoints: [
        "常规回归项通过，回采驱动切换问题仍需复现并补充日志。",
        "验收报告只记录已经执行的项目，未覆盖的 WPS 旧版本单独标注。",
      ],
      sourceSegmentIds: ["seg-20261119-014", "seg-20261119-018"],
    },
    {
      topic: "灰度数据与用户反馈",
      content:
        "本周灰度覆盖 36 场内部会议。多数中断集中在会议软件更新后的首次启动，重新选择输入设备后可恢复。用户对面板中的说话人改名和术语同步反馈较好，但有 4 场会议出现远程发言人合并，现有样本不足以判断是否与特定声卡有关。",
      speaker: "周宁",
      sourceSegmentIds: ["seg-20261119-031", "seg-20261119-037"],
    },
    {
      topic: "发布范围与回退条件",
      content:
        "会议确认先维持 10% 灰度，不在本周直接全量。客户端补齐设备切换提示后，由测试完成两轮定向回归；若回采空白不再出现且崩溃率维持现有基线，再扩大灰度。出现音频丢失或历史纪要无法打开时立即停止推送并回退到上一稳定包，不等待例行周会。",
      speaker: "李敏",
      sourceSegmentIds: ["seg-20261119-052", "seg-20261119-061"],
    },
  ],
  decisions: [
    {
      content:
        "1.4 版本本周保持 10% 灰度；设备切换提示和两轮定向回归完成前，不扩大发布范围。",
      sourceSegmentIds: ["seg-20261119-052"],
    },
    {
      content:
        "将音频丢失、历史纪要无法打开列为即时回退条件，值班负责人可直接暂停推送并通知产品、测试和客户端负责人。",
      sourceSegmentIds: ["seg-20261119-061"],
    },
  ],
  actionItems: [
    {
      task: "整理 2 台异常测试机的驱动版本、系统日志和回采时间轴，提交可复现记录",
      owner: "赵磊",
      collaborators: ["郭凯"],
      due: "2026-11-20 16:00",
      status: "进行中",
      notes: "保留原始日志，不只提交整理后的截图",
      sourceSegmentIds: ["seg-20261119-018", "seg-20261119-066"],
    },
    {
      task: "在设备切换失败时增加明确提示，并提供重新选择输入设备入口",
      owner: "何川",
      collaborators: ["林晓"],
      due: "2026-11-23",
      status: "进行中",
      notes: "提示文案沿用现有错误码，不新增设置项",
      sourceSegmentIds: ["seg-20261119-069"],
    },
    {
      task: "按设备切换、会议软件更新两个维度完成两轮定向回归并更新验收报告",
      owner: "赵磊",
      collaborators: ["孙悦"],
      due: "2026-11-24 18:00",
      status: "未开始",
      notes: "第二轮需包含一台未安装过历史版本的干净环境",
      sourceSegmentIds: ["seg-20261119-071"],
    },
    {
      task: "核对 4 场远程发言人合并样本，标注声卡、会议软件和发言重叠区间",
      owner: "周宁",
      collaborators: ["陈晨"],
      due: "2026-11-23 12:00",
      status: "未开始",
      notes: "样本仅用于内部分析，导出前移除会议正文",
      sourceSegmentIds: ["seg-20261119-037", "seg-20261119-074"],
    },
    {
      task: "补充灰度停止推送和稳定包回退的操作清单，明确值班通知顺序",
      owner: "李敏",
      collaborators: ["何川", "赵磊"],
      due: "2026-11-20",
      status: "未开始",
      notes: "清单放入版本发布目录",
      sourceSegmentIds: ["seg-20261119-061", "seg-20261119-077"],
    },
    {
      task: "更新灰度看板，分别展示回采空白、进程崩溃和纪要打开失败三类指标",
      owner: "孙悦",
      collaborators: [],
      due: "2026-11-24",
      status: "未开始",
      notes: "沿用现有统计口径，不回填缺失数据",
      sourceSegmentIds: ["seg-20261119-080"],
    },
    {
      task: "确认 WPS 旧版本兼容测试的最低版本范围和可用测试环境",
      owner: null,
      collaborators: ["孙悦"],
      due: null,
      status: "待确认",
      notes: "负责人和时限未在会上明确",
      sourceSegmentIds: ["seg-20261119-083"],
    },
    {
      task: "在下次周会前汇总扩大灰度所需证据，并标注尚未关闭的风险项",
      owner: "陈晨",
      collaborators: ["周宁"],
      due: "2026-11-26 10:00",
      status: "未开始",
      notes: "只汇总已有测试记录和用户反馈",
      sourceSegmentIds: ["seg-20261119-086"],
    },
    {
      task: "更新 1.4 灰度发布说明，列出设备切换提示和已知兼容限制",
      owner: "林晓",
      collaborators: ["陈晨"],
      due: "2026-11-25",
      status: "未开始",
      notes: "不写入尚未确认的修复结论",
      sourceSegmentIds: ["seg-20261119-092"],
    },
    {
      task: "向灰度用户发送问题反馈入口和日志采集说明，列明无法复现时需要补充的信息",
      owner: "周宁",
      collaborators: ["孙悦"],
      due: "2026-11-25",
      status: "未开始",
      notes: "只采集用户主动提交的日志，不收集会议音频",
      sourceSegmentIds: ["seg-20261119-095"],
    },
  ],
  openIssues: [
    {
      issue: "远程发言人合并是否与特定声卡有关，现有样本不足以判断。",
      detail: "待新增样本完成设备维度标注后再评估；本周不调整聚类阈值，避免影响现有灰度结果。",
      sourceSegmentIds: ["seg-20261119-037", "seg-20261119-089"],
    },
  ],
  nextMeeting: {
    date: "2026-11-26",
    startTime: "14:00",
    endTime: "15:00",
    location: "总部 3 层会议室 / 腾讯会议",
    topic: "复核定向回归结果并决定是否扩大灰度",
  },
};

const validated = validateMinutes(sampleInput);
if (!validated.success) {
  throw new MinutesValidationError(validated.errors);
}

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = resolve(scriptDirectory, "../docs/samples");
const docxPath = resolve(outputDirectory, "meeting-minutes-sample.docx");
const jsonPath = resolve(outputDirectory, "meeting-minutes-sample.json");

await mkdir(outputDirectory, { recursive: true });
await generateMinutesDocx(validated.data, docxPath, { overwrite: true });
await writeFile(jsonPath, `${buildMinutesJson(validated.data)}\n`, "utf8");

console.log(`Word sample: ${docxPath}`);
console.log(`JSON fixture: ${jsonPath}`);
