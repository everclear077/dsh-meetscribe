import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HotkeyStatus, MeetScribeSettings, MinutesModelCatalog, MinutesModelOption, MinutesModelSelection, ModelsStatus } from '../shared/types.ts'
import { formatAsrReplacements, parseAsrReplacements } from '../shared/vocabulary.ts'
import { api } from './api.ts'
import { Icon } from './components.tsx'
import { MinutesTemplateManager } from './templates.tsx'

const EMPTY_CATALOG: MinutesModelCatalog = { current: null, options: [], errors: [] }
const modelKey = (provider: string, model: string): string => JSON.stringify([provider, model])
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

type Message = { kind: 'error' | 'notice'; text: string }

function Toggle({ label, description, checked, onChange }: { label: string; description: string; checked: boolean; onChange: (value: boolean) => void }): ReactNode {
  return <div className="ms-setting-row"><div className="ms-setting-copy"><strong>{label}</strong><small>{description}</small></div><input className="ms-switch" type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} /></div>
}

export function MeetingSettings(): ReactNode {
  const [settings, setSettings] = useState<MeetScribeSettings | null>(null)
  const settingsRef = useRef<MeetScribeSettings | null>(null)
  const saveChain = useRef<Promise<void>>(Promise.resolve())
  const pendingSaves = useRef(0)
  const saveError = useRef<string | null>(null)
  const [vocabularyDraft, setVocabularyDraft] = useState('')
  const [savingVocabulary, setSavingVocabulary] = useState(false)
  const [models, setModels] = useState<ModelsStatus | null>(null)
  const [hotkey, setHotkey] = useState<HotkeyStatus | null>(null)
  const [minutesCatalog, setMinutesCatalog] = useState<MinutesModelCatalog>(EMPTY_CATALOG)
  const [loadingMinutesModels, setLoadingMinutesModels] = useState(false)
  const [savingMinutesModel, setSavingMinutesModel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)
  const [thresholdDraft, setThresholdDraft] = useState(0.65)
  const [silenceDraft, setSilenceDraft] = useState('800')

  const loadMinutesModels = async (): Promise<void> => {
    if (loadingMinutesModels) return
    setLoadingMinutesModels(true)
    try {
      setMinutesCatalog(await api.minutesModels())
    } catch (error: unknown) {
      setMinutesCatalog({ current: null, options: [], errors: [`模型列表读取失败：${errorMessage(error)}`] })
    } finally {
      setLoadingMinutesModels(false)
    }
  }

  useEffect(() => {
    void api.settings().then((value) => {
      settingsRef.current = value
      setSettings(value)
      setThresholdDraft(value.speakerThreshold)
      setSilenceDraft(String(value.silenceMs))
      setVocabularyDraft(formatAsrReplacements(value.asrReplacements ?? []))
    }).catch((error: unknown) => setMessage({ kind: 'error', text: errorMessage(error) }))
    void api.models().then(setModels).catch(() => undefined)
    void api.hotkeyStatus().then(setHotkey).catch(() => undefined)
    void loadMinutesModels()
    const events = new EventSource('/meetscribe/events')
    const update = (): void => { void api.models().then(setModels).catch(() => undefined) }
    events.addEventListener('asr-progress', update); events.addEventListener('asr-ready', update); events.addEventListener('asr-error', update); events.addEventListener('models', update)
    return () => events.close()
  }, [])

  const save = (patch: Partial<MeetScribeSettings>): Promise<boolean> => {
    const base = settingsRef.current
    if (!base) return Promise.resolve(false)
    const optimistic = { ...base, ...patch }
    settingsRef.current = optimistic
    setSettings(optimistic)
    pendingSaves.current += 1
    const task = saveChain.current.then(async (): Promise<boolean> => {
      try {
        const next = await api.saveSettings(patch)
        pendingSaves.current -= 1
        if (patch.speakerThreshold !== undefined) setThresholdDraft(next.speakerThreshold)
        if (patch.silenceMs !== undefined) setSilenceDraft(String(next.silenceMs))
        if (pendingSaves.current === 0) {
          // A queued save may have failed while this one succeeded; always adopt the
          // server's canonical state and surface the first failure instead of hiding it.
          let settled = next
          if (saveError.current) {
            try {
              settled = await api.settings()
            } catch {
              // Keep the successful response; the error message still tells the user to retry.
            }
          }
          settingsRef.current = settled
          setSettings(settled)
          if (saveError.current) {
            setMessage({ kind: 'error', text: saveError.current })
            saveError.current = null
          } else {
            setMessage({ kind: 'notice', text: '设置已保存' })
          }
        }
        return true
      } catch (error: unknown) {
        pendingSaves.current -= 1
        const text = errorMessage(error)
        saveError.current ??= text
        if (pendingSaves.current === 0) {
          try {
            const fresh = await api.settings()
            settingsRef.current = fresh
            setSettings(fresh)
            setThresholdDraft(fresh.speakerThreshold)
            setSilenceDraft(String(fresh.silenceMs))
          } catch {
            settingsRef.current = base
            setSettings(base)
            setThresholdDraft(base.speakerThreshold)
            setSilenceDraft(String(base.silenceMs))
          }
          setMessage({ kind: 'error', text: saveError.current ?? text })
          saveError.current = null
        }
        return false
      }
    })
    saveChain.current = task.then(() => undefined, () => undefined)
    return task
  }
  const saveMinutesModel = async (minutesModel: MinutesModelSelection | null): Promise<void> => {
    if (savingMinutesModel) return
    setSavingMinutesModel(true)
    try { await save({ minutesModel }) } finally { setSavingMinutesModel(false) }
  }
  const saveVocabulary = async (): Promise<void> => {
    if (!settingsRef.current || savingVocabulary) return
    setSavingVocabulary(true)
    try {
      const asrReplacements = parseAsrReplacements(vocabularyDraft)
      if (!await save({ asrReplacements })) return
      setVocabularyDraft(formatAsrReplacements(asrReplacements))
      setMessage({ kind: 'notice', text: `术语表已保存，共 ${asrReplacements.length} 条；后续实时识别与定稿自动生效` })
    } catch (error: unknown) {
      setMessage({ kind: 'error', text: `术语表保存失败：${errorMessage(error)}` })
    } finally {
      setSavingVocabulary(false)
    }
  }
  const download = async (): Promise<void> => {
    setBusy(true)
    setMessage({ kind: 'notice', text: '正在下载、校验并加载本地模型；校验通过的现有文件会直接复用…' })
    try {
      setModels(await api.downloadModels())
      setMessage({ kind: 'notice', text: '所需模型已下载、校验并加载' })
    } catch (error: unknown) {
      const text = errorMessage(error)
      if (text.includes('取消')) setMessage({ kind: 'notice', text: '已取消模型下载' })
      else setMessage({ kind: 'error', text })
      setModels(await api.models().catch(() => null))
    } finally {
      setBusy(false)
      setCancelling(false)
    }
  }
  const cancelDownload = async (): Promise<void> => {
    if (cancelling) return
    setCancelling(true)
    setMessage({ kind: 'notice', text: '正在取消模型下载…' })
    try {
      const result = await api.cancelDownloadModels()
      setModels(result.status)
      setMessage({ kind: 'notice', text: result.cancelled ? '已取消模型下载' : '当前没有正在进行的模型下载' })
    } catch (error: unknown) {
      setMessage({ kind: 'error', text: errorMessage(error) })
    } finally {
      setCancelling(false)
    }
  }
  const chooseDirectory = async (): Promise<void> => {
    if (choosing) return
    setChoosing(true)
    setMessage(null)
    try {
      const { path } = await api.selectOutputDirectory()
      if (path) await save({ outputDir: path })
    } catch (error: unknown) {
      setMessage({ kind: 'error', text: errorMessage(error) })
    } finally {
      setChoosing(false)
    }
  }
  const commitThreshold = (): void => {
    const value = Math.min(0.85, Math.max(0.4, Math.round(thresholdDraft * 100) / 100))
    if (settings && Math.abs(value - settings.speakerThreshold) > 0.0001) void save({ speakerThreshold: value })
  }
  const commitSilence = (): void => {
    if (!settings) return
    const parsed = Number(silenceDraft)
    if (!Number.isFinite(parsed)) {
      setSilenceDraft(String(settings.silenceMs))
      return
    }
    const value = Math.min(4000, Math.max(500, Math.round(parsed / 100) * 100))
    setSilenceDraft(String(value))
    if (value !== settings.silenceMs) void save({ silenceMs: value })
  }

  if (!settings) return <div className="ms-root ms-settings">正在读取语音识别设置…{message && <div className={message.kind === 'error' ? 'ms-error' : 'ms-notice'}>{message.text}</div>}</div>
  const asrReady = !!(models?.asr?.ready && models?.vad?.ready)
  const speakerReady = !settings.speakerEnabled || !!models?.speaker?.ready
  const allReady = asrReady && speakerReady
  const downloading = busy || !!models?.preparing
  const busyOrLoading = downloading || !!models?.loading
  const modelLabel = allReady ? '模型已就绪' : busyOrLoading ? '正在准备模型' : !models?.asr ? '正在读取模型' : models.asr.files?.[0]?.exists === false ? '未安装本地模型' : '模型未就绪'
  const progress = models?.progress ?? models?.asr?.progress ?? models?.vad?.progress ?? models?.speaker?.progress ?? null
  const selectedKey = settings.minutesModel ? modelKey(settings.minutesModel.provider, settings.minutesModel.model) : ''
  const selectedOption = settings.minutesModel
    ? minutesCatalog.options.find((option) => option.provider === settings.minutesModel?.provider && option.model === settings.minutesModel?.model)
    : undefined
  const currentOption = minutesCatalog.current
    ? minutesCatalog.options.find((option) => option.provider === minutesCatalog.current?.provider && option.model === minutesCatalog.current?.model)
    : undefined
  const currentLabel = minutesCatalog.current
    ? currentOption ? `${currentOption.providerName} / ${currentOption.name}` : `${minutesCatalog.current.provider} / ${minutesCatalog.current.model}`
    : '尚未选择'
  const timeoutOptions = [...new Set([...Array.from({ length: 30 }, (_, index) => (index + 1) * 60000), settings.minutesIdleTimeoutMs])].sort((a, b) => a - b)
  const maxSpeakerOptions = [...new Set([...Array.from({ length: 15 }, (_, index) => index + 2), settings.maxSpeakers])].sort((a, b) => a - b)
  const minutesModelGroups = minutesCatalog.options.reduce((groups: Array<{ id: string; name: string; options: MinutesModelOption[] }>, option) => {
    const group = groups.find((item) => item.id === option.provider)
    if (group) group.options.push(option)
    else groups.push({ id: option.provider, name: option.providerName, options: [option] })
    return groups
  }, [])

  return <div className="ms-root ms-settings">
    <header className="ms-settings-heading"><h2>语音识别</h2><p>MeetScribe 在本机完成会议转写与说话人区分，按需生成 Word 纪要。默认快捷键 {settings.shortcut}。</p></header>
    {message && <div className={message.kind === 'error' ? 'ms-error' : 'ms-notice'} style={{ margin: '12px 0' }}>{message.text}</div>}
    <section className="ms-section"><h3>本地识别模型</h3>
      <div className="ms-row"><span className={`ms-model-state ${allReady ? 'is-ready' : ''}`}>{modelLabel}</span><span className="ms-spacer" /><button className="ms-action ms-primary" disabled={busyOrLoading || cancelling} onClick={() => void download()}>{busyOrLoading ? '正在准备…' : allReady ? '重新检查模型' : '检查并准备模型'}</button>{downloading && <button className="ms-action" type="button" disabled={cancelling} onClick={() => void cancelDownload()}>{cancelling ? '正在取消…' : '取消下载'}</button>}</div>
      <p className="ms-hint">transcribe.cpp 0.4.1 · SenseVoice Small Q8 · Silero VAD v6.2{settings.speakerEnabled ? ' · ERes2NetV2 声纹' : ''}。首次准备时，ASR/VAD 约需下载 254 MB{settings.speakerEnabled ? '，启用声纹后合计约 325 MB' : ''}，文件保存到 %LOCALAPPDATA%\dsh-meetscribe\models；固定地址下载，校验文件大小与 SHA-256 后才加载，已校验文件不会重复下载。SenseVoice 按音频段识别，默认 800ms 静音后整段定稿。</p>
      {progress && <><div className="ms-progress"><i style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }} /></div><small className="ms-hint">{[progress.file, `${Math.floor(progress.percent)}%`].filter(Boolean).join(' · ')}</small></>}
      {models?.error && <div className="ms-error" style={{ margin: '10px 0 0' }}>{models.error}</div>}
      <div className="ms-setting-row"><div className="ms-setting-copy"><strong>全局快捷键</strong><small>在 DSH 窗口外也可通过系统辅助组件唤出会议浮窗；组件缺失或被禁用时仍可使用窗口内 {settings.shortcut}。</small></div><span className={`ms-hotkey-state ${hotkey?.registered ? 'is-ready' : ''}`}>{hotkey?.registered ? `已注册 · ${hotkey.shortcut || settings.shortcut}` : hotkey?.error ? '辅助组件不可用' : '未注册'}</span></div>
    </section>
    <section className="ms-section"><div className="ms-settings-section-heading"><h3>纪要生成模型</h3><button type="button" className="ms-icon" title="刷新纪要模型列表" aria-label="刷新纪要模型列表" aria-busy={loadingMinutesModels} disabled={loadingMinutesModels} onClick={() => void loadMinutesModels()}><Icon name="refresh" /></button></div>
      <div className="ms-setting-row ms-model-setting-row"><div className="ms-setting-copy"><strong>纪要模型</strong><small>只作用于点击“生成纪要”后的新任务，不改变 DSH 对话的默认模型。默认跟随 DSH；也可以在这里固定一个模型。</small></div><select className="ms-setting-select" aria-label="纪要模型" value={selectedKey} disabled={loadingMinutesModels || savingMinutesModel} onChange={(event) => {
        const value = event.target.value
        if (!value) { void saveMinutesModel(null); return }
        const option = minutesCatalog.options.find((item) => modelKey(item.provider, item.model) === value)
        if (option) void saveMinutesModel({ provider: option.provider, model: option.model })
      }}>
        <option value="">跟随 DSH 当前模型</option>
        {settings.minutesModel && !selectedOption && <option value={selectedKey}>{settings.minutesModel.provider} / {settings.minutesModel.model}（当前未列出）</option>}
        {minutesModelGroups.map((group) => <optgroup key={group.id} label={group.name}>{group.options.map((option) => <option key={modelKey(option.provider, option.model)} value={modelKey(option.provider, option.model)}>{option.name}</option>)}</optgroup>)}
      </select></div>
      <p className="ms-hint">{loadingMinutesModels ? '正在读取 DSH 对话模型列表…' : `DSH 当前模型：${currentLabel}。`}模型列表与 DSH 对话窗口使用同一份 Harness 目录，MeetScribe 不读取或保存 Provider 凭据。</p>
      {selectedOption && selectedOption.reasoningEfforts.length > 0 && <div className="ms-setting-row ms-model-setting-row"><div className="ms-setting-copy"><strong>推理强度</strong><small>仅使用该模型声明支持的档位。“模型默认”由 Harness 按模型配置决定。</small></div><select className="ms-setting-select" aria-label="纪要推理强度" value={settings.minutesModel?.reasoningEffort ?? ''} disabled={savingMinutesModel} onChange={(event) => {
        if (!settings.minutesModel) return
        const reasoningEffort = event.target.value
        void saveMinutesModel({
          provider: settings.minutesModel.provider,
          model: settings.minutesModel.model,
          ...reasoningEffort ? { reasoningEffort } : {},
        })
      }}><option value="">模型默认{selectedOption.defaultReasoningEffort ? `（${selectedOption.reasoningEfforts.find((effort) => effort.id === selectedOption.defaultReasoningEffort)?.name ?? selectedOption.defaultReasoningEffort}）` : ''}</option>{selectedOption.reasoningEfforts.map((effort) => <option key={effort.id} value={effort.id}>{effort.name}</option>)}</select></div>}
      {selectedOption && selectedOption.reasoningEfforts.length === 0 && <p className="ms-hint">该模型未声明可选推理强度，将使用模型默认设置。</p>}
      <div className="ms-setting-row ms-model-setting-row"><div className="ms-setting-copy"><strong>模型无响应超时</strong><small>只统计完全没有模型数据的等待时间。收到思考、正文或其他流事件后重新计时，因此较长的活跃生成不会被固定总时长中断。</small></div><select className="ms-setting-select ms-timeout-select" aria-label="模型无响应超时" value={settings.minutesIdleTimeoutMs} disabled={savingMinutesModel} onChange={(event) => void save({ minutesIdleTimeoutMs: Number(event.target.value) })}>{timeoutOptions.map((value) => <option key={value} value={value}>{value / 60000} 分钟</option>)}</select></div>
      {minutesCatalog.errors.map((error, index) => <div className="ms-error" role="alert" key={`${index}:${error}`}>{error}</div>)}
      {!loadingMinutesModels && minutesCatalog.options.length === 0 && minutesCatalog.errors.length === 0 && <p className="ms-hint">DSH 尚未报告可用模型；可先在 DSH 的模型设置中配置 Provider。</p>}
    </section>
    <MinutesTemplateManager />
    <section className="ms-section"><h3>识别与说话人</h3>
      <Toggle label="启用说话人区分" description="根据声纹自动聚类。先显示匿名发言人，可在浮窗顶部重命名或合并。" checked={settings.speakerEnabled} onChange={(speakerEnabled) => void save({ speakerEnabled })} />
      <Toggle label="逆文本规范化" description="把数字、日期等口语形式整理为更适合阅读的书面形式。" checked={settings.senseITN} onChange={(senseITN) => void save({ senseITN })} />
      <Toggle label="去除口语填充词" description="在清理视图中隐藏“嗯、呃”等常见填充词；原始逐字稿始终保留。" checked={settings.fillerRemoval} onChange={(fillerRemoval) => void save({ fillerRemoval })} />
      <div className="ms-setting-row"><div className="ms-setting-copy"><strong>说话人相似度阈值</strong><small>当前 {thresholdDraft.toFixed(2)}，默认 0.65。调低会减少同一人被拆成多个匿名发言人，但更容易合并不同声音；调高则相反。修改会从下一段语音开始生效。</small></div><input type="range" min="0.4" max="0.85" step="0.01" value={thresholdDraft} onChange={(e) => setThresholdDraft(Number(e.target.value))} onPointerUp={commitThreshold} onKeyUp={commitThreshold} onBlur={commitThreshold} /></div>
      <div className="ms-setting-row ms-model-setting-row"><div className="ms-setting-copy"><strong>最多识别发言人数量</strong><small>限制单场会议自动创建的匿名发言人数，默认 8。超过上限的新声音会归入已有发言人，可在浮窗中手动调整。</small></div><select className="ms-setting-select" aria-label="最多识别发言人数量" value={settings.maxSpeakers} onChange={(e) => void save({ maxSpeakers: Number(e.target.value) })}>{maxSpeakerOptions.map((value) => <option key={value} value={value}>{value} 人</option>)}</select></div>
      <div className="ms-setting-row"><div className="ms-setting-copy"><strong>句末静音</strong><small>连续静音达到此时长后定稿，当前 {settings.silenceMs} ms。默认 800 ms，减少过于灵敏的断句，并为声纹判断保留更长的语音上下文。连续讲话最长约 12 秒自动分段。</small></div><input type="number" min="500" max="4000" step="100" value={silenceDraft} onChange={(e) => setSilenceDraft(e.target.value)} onBlur={commitSilence} onKeyDown={(e) => { if (e.key === 'Enter') { e.currentTarget.blur() } }} style={{ width: 90 }} /></div>
    </section>
    <section className="ms-section"><h3>行业术语纠正</h3>
      <div className="ms-setting-copy ms-vocabulary-copy"><strong>标准术语与常见误识别</strong><small>每行一条，用“=”分隔标准写法和误识别，用“|”分隔多个误识别。只替换明确配置的写法，不模糊猜词；同时作用于后续临时结果与整段定稿，原始识别文本仍保留。</small></div>
      <textarea className="ms-vocabulary" aria-label="行业术语纠正表" value={vocabularyDraft} onChange={(event) => setVocabularyDraft(event.target.value)} placeholder={'OKR = 欧凯尔 | 欧 k 尔\nAPI = 阿皮 | A P I'} spellCheck={false} />
      <div className="ms-row ms-vocabulary-actions"><span className="ms-hint">最多 100 条，每条最多 20 个误识别写法。示例仅演示格式，请按所在行业填写。</span><button type="button" className="ms-action ms-primary" disabled={savingVocabulary} onClick={() => void saveVocabulary()}>{savingVocabulary ? '正在保存…' : '保存术语表'}</button></div>
    </section>
    <section className="ms-section"><h3>存储与隐私</h3>
      <div className="ms-setting-copy ms-directory-setting"><strong>Word 输出目录</strong><small>点击选择 Windows 文件夹，生成的 Word 纪要会保存在这里。</small></div>
      <button type="button" className="ms-directory" onClick={() => void chooseDirectory()} disabled={choosing} title={settings.outputDir}>
        <Icon name="folder" /><span>{settings.outputDir}</span><strong>{choosing ? '正在选择…' : '选择文件夹'}</strong>
      </button>
      <p className="ms-hint">逐字稿和说话人聚类结果只保存在本机，声纹嵌入不会写入会议文件。插件不保存录音。只有生成 Word，或你主动发送包含会议内容的 DSH 对话草稿时，文本才会发送给所选纪要模型或对话模型；音频不会发送。</p>
      <Toggle label="启动时预加载模型" description="减少第一次记录的等待时间；DSH 启动后只预加载已经安装的 ASR/VAD，声纹模型按需加载，不会静默下载模型文件。" checked={settings.preloadModels} onChange={(preloadModels) => void save({ preloadModels })} />
    </section>
  </div>
}