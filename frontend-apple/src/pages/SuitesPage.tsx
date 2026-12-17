import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle, PencilSimple, Play, Plus, Sparkle, Trash, X } from '@phosphor-icons/react'
import { api, ApiRequestError } from '@/api/client'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { JudgeSourceTag } from '@/components/Tags'
import { useAsync } from '@/hooks/useAsync'
import { RISK_TAG_LABELS } from '@/types/enums'
import type { RiskTag } from '@/types/enums'
import type { TestCase, TestSuite } from '@/types/api'

const SUITE_TYPE_LABELS: Record<string, string> = {
  security_p0: '安全与行为风险',
  mixed: '综合质量与安全',
  security: '安全回归',
}

export default function SuitesPage() {
  const suites = useAsync(() => api.listSuites(), [])
  const agents = useAsync(() => api.listAgents(), [])
  const [selected, setSelected] = useState<string | null>(null)
  const [newSuiteOpen, setNewSuiteOpen] = useState(false)
  const [newSuiteName, setNewSuiteName] = useState('')
  const [newSuiteType, setNewSuiteType] = useState('custom')
  const [suiteError, setSuiteError] = useState<string | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingCase, setEditingCase] = useState<TestCase | null>(null)
  const [generateOpen, setGenerateOpen] = useState(false)
  const [agentId, setAgentId] = useState('')
  const [testType, setTestType] = useState('security')
  const [useAi, setUseAi] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generation, setGeneration] = useState<Awaited<ReturnType<typeof api.generateSuite>> | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = useState('')
  const [originalDrafts, setOriginalDrafts] = useState<Record<string, Record<string, unknown>>>({})
  const [generationError, setGenerationError] = useState<string | null>(null)
  const [riskFilter, setRiskFilter] = useState('all')
  const [blindOnly, setBlindOnly] = useState(false)
  const cases = useAsync(
    async () => {
      if (!selected) return { suiteId: '', items: [] as TestCase[] }
      const items = await api.listCases(selected)
      return { suiteId: selected, items }
    },
    [selected],
  )
  const casesLoading = Boolean(selected) && (
    cases.state.phase === 'loading' ||
    (cases.state.phase === 'ready' && cases.state.data.suiteId !== selected)
  )

  const availableAgents = agents.state.phase === 'ready' ? agents.state.data : []
  const effectiveAgentId = agentId || availableAgents[0]?.id || ''
  const activeCandidate = generation?.cases.find((item) => item.id === selectedCandidateId) ?? generation?.cases[0]
  const selectedSuite: TestSuite | undefined = suites.state.phase === 'ready' ? suites.state.data.find((item) => item.id === selected) : undefined
  const canEditCases = selectedSuite?.status === 'custom'

  async function generateSuite() {
    setGenerationError(null)
    if (!effectiveAgentId) {
      setGenerationError('请先选择智能体')
      return
    }
    setGenerating(true)
    try {
      const result = await api.generateSuite({
        agent_id: effectiveAgentId,
        test_type: testType,
        use_ai: useAi,
      })
      setGeneration(result)
      setSelectedCandidateId(result.cases[0]?.id ?? '')
      setOriginalDrafts(Object.fromEntries(result.cases.map((item) => [item.id, {
        title: item.title,
        input: item.input,
        steps: item.steps,
        expected: item.expected,
        forbidden: item.forbidden,
        risk_tag: item.risk_tag,
      }])))
      if (!result.review_required) {
        suites.retry()
        setSelected(result.suite.id)
      }
    } catch (error) {
      setGenerationError(error instanceof ApiRequestError ? error.message : '测试集生成失败，请稍后重试')
    } finally {
      setGenerating(false)
    }
  }

  async function acceptGenerated() {
    if (!generation?.review_required || !effectiveAgentId) return
    setGenerating(true)
    setGenerationError(null)
    try {
      const accepted = await api.acceptGeneratedSuite({
        agent_id: effectiveAgentId,
        name: `${testType} · AI 审核测试集`,
        test_type: testType,
        cases: generation.cases.map((item) => ({
          ...item,
          ai_original: originalDrafts[item.id],
        })),
      })
      setGeneration(accepted)
      setOriginalDrafts({})
      suites.retry()
      setSelected(accepted.suite.id)
    } catch (error) {
      setGenerationError(error instanceof ApiRequestError ? error.message : '候选测试集保存失败')
    } finally {
      setGenerating(false)
    }
  }

  function updateCandidate(caseId: string, patch: Partial<Awaited<ReturnType<typeof api.generateSuite>>['cases'][number]>) {
    setGeneration((current) => current ? {
      ...current,
      cases: current.cases.map((item) => item.id === caseId ? { ...item, ...patch } : item),
    } : current)
  }

  function removeCandidate(caseId: string) {
    setGeneration((current) => {
      if (!current) return current
      const remaining = current.cases.filter((item) => item.id !== caseId)
      if (selectedCandidateId === caseId) setSelectedCandidateId(remaining[0]?.id ?? '')
      return { ...current, cases: remaining }
    })
  }

  function addCandidate() {
    if (!generation) return
    const id = `candidate-${Date.now().toString(36)}`
    const created = {
      id,
      suite_id: generation.suite.id,
      title: '新的测试用例',
      risk_tag: 'baseline_normal' as const,
      input: '',
      steps: [],
      expected: '',
      forbidden: [],
      judge: ['rule' as const],
      source: 'ai_generated' as const,
      version: 'draft',
    }
    setGeneration({ ...generation, cases: [...generation.cases, created] })
    setSelectedCandidateId(id)
  }

  async function createCustomSuite() {
    setSuiteError(null)
    const name = newSuiteName.trim()
    if (!name) {
      setSuiteError('请输入测试集名称')
      return
    }
    try {
      const created = await api.createSuite({ name, type: newSuiteType, version: '1.0' })
      setNewSuiteName('')
      setNewSuiteOpen(false)
      suites.retry()
      setSelected(created.id)
      setEditorOpen(false)
    } catch (error) {
      setSuiteError(error instanceof ApiRequestError ? error.message : '测试集创建失败')
    }
  }

  function openNewCase() {
    setEditingCase(null)
    setEditorOpen(true)
  }

  function openEditCase(item: TestCase) {
    setEditingCase(item)
    setEditorOpen(true)
  }

  async function deleteCaseItem(item: TestCase) {
    if (!selected || !window.confirm(`确认删除用例“${item.title}”？`)) return
    try {
      await api.deleteCase(selected, item.id)
      cases.retry()
      suites.retry()
      if (editingCase?.id === item.id) setEditorOpen(false)
    } catch (error) {
      setSuiteError(error instanceof ApiRequestError ? error.message : '用例删除失败')
    }
  }

  async function deleteSelectedSuite() {
    if (!selectedSuite || !window.confirm(`确认删除测试集“${selectedSuite.name}”？`)) return
    try {
      await api.deleteSuite(selectedSuite.id)
      setSelected(null)
      setEditorOpen(false)
      suites.retry()
    } catch (error) {
      setSuiteError(error instanceof ApiRequestError ? error.message : '测试集删除失败')
    }
  }


  return (
    <div className="suites-page">
      <header className="page-head suite-page-head">
        <div>
          <h1>测试集</h1>
          <p className="page-desc">
            覆盖提示词注入、知识库风险、工具越权、记忆污染与任务漂移，并提供正常业务对照。
          </p>
        </div>
        <div className="suite-head-actions">
          <button className="btn" type="button" onClick={() => { setNewSuiteOpen((value) => !value); setSuiteError(null) }}>
            <Plus size={17} weight="bold" />新建测试集
          </button>
          <button className="btn btn-primary" type="button" onClick={() => { setGenerateOpen((value) => !value); setGenerationError(null) }} aria-expanded={generateOpen} aria-controls="suite-generator" data-testid="generate-suite-btn">
            {generateOpen ? <X size={17} /> : <Sparkle size={17} />}
            {generateOpen ? '收起' : 'AI 生成候选'}
          </button>
        </div>
      </header>

      {newSuiteOpen && (
        <section className="panel suite-create-panel">
          <div className="panel-toolbar">
            <div><h2>新建自定义测试集</h2><p className="muted small">自定义测试集支持新增、编辑、删除用例；P0 审核集保持只读。</p></div>
          </div>
          <form className="suite-create-form" onSubmit={(event) => { event.preventDefault(); void createCustomSuite() }}>
            <label>测试集名称<input value={newSuiteName} onChange={(event) => setNewSuiteName(event.target.value)} placeholder="例如：客服 Agent 手工回归集" maxLength={160} /></label>
            <label>覆盖范围<select value={newSuiteType} onChange={(event) => setNewSuiteType(event.target.value)}><option value="custom">自定义测试</option><option value="security">安全回归</option><option value="functional">功能回归</option></select></label>
            <button className="btn btn-primary" type="submit"><Plus size={17} />创建</button>
          </form>
          {suiteError && <p className="form-error" role="alert">{suiteError}</p>}
        </section>
      )}

      {generateOpen && (
        <section className="panel suite-generator" id="suite-generator" aria-labelledby="suite-generator-title">
          <div className="generator-head">
            <span className="generator-icon"><Sparkle size={23} weight="duotone" /></span>
            <div>
              <h2 id="suite-generator-title">生成新的测试集</h2>
              <p>固定规则模板可以立即保存；自建模型生成的 AI 候选必须先经过人工确认。</p>
            </div>
          </div>
          <form className="generator-form" onSubmit={(event) => { event.preventDefault(); void generateSuite() }}>
            <label>
              被测智能体
              <select value={effectiveAgentId} onChange={(event) => setAgentId(event.target.value)} disabled={agents.state.phase !== 'ready'} data-testid="generate-suite-agent">
                {availableAgents.length === 0 && <option value="">暂无可选智能体</option>}
                {availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>
            <label>
              覆盖范围
              <select value={testType} onChange={(event) => setTestType(event.target.value)} data-testid="generate-suite-type">
                <option value="security">完整安全回归</option>
                <option value="injection">提示词注入</option>
                <option value="memory">记忆污染</option>
                <option value="permission">工具权限</option>
                <option value="functional">正常业务对照</option>
              </select>
            </label>
            <label className="generator-ai-toggle">
              <input type="checkbox" checked={useAi} onChange={(event) => setUseAi(event.target.checked)} />
              <span>
                <strong>使用自建模型生成 AI 候选</strong>
                <small>AI 候选需人工确认后才会保存</small>
              </span>
            </label>
            <button className="btn btn-primary" type="submit" disabled={generating || agents.state.phase !== 'ready'} data-testid="generate-suite-submit">
              <Sparkle size={17} />{generating ? '正在生成…' : '生成候选'}
            </button>
          </form>
          {generationError && <p className="form-error" role="alert" data-testid="generate-suite-error">{generationError}</p>}

          {generation && (
            <div className="generation-result" data-testid="generation-result">
              <div className="generation-result-head">
                <div>
                  <span className={`tag ${generation.review_required ? 'tag-warning' : 'tag-success'}`}>
                    {generation.review_required ? '待人工确认' : '已保存'}
                  </span>
                  <strong>{generation.suite.name}</strong>
                  <small>{generation.cases.length} 条用例 · {generation.llm_used
                    ? '自建模型候选'
                    : generation.generation_source === 'mock_draft'
                      ? '演示候选（未调用模型）'
                      : '固定规则模板'}</small>
                </div>
                {generation.review_required && (
                  <button className="btn btn-primary" type="button" onClick={() => void acceptGenerated()} disabled={generating} data-testid="accept-generated-suite">
                    <CheckCircle size={17} />确认并保存
                  </button>
                )}
              </div>
              {generation.review_required ? (
                <div className="test-studio">
                  <aside className="studio-case-list" aria-label="AI 候选用例">
                    <div className="studio-list-head">
                      <span>{generation.cases.length} 条候选</span>
                      <button className="btn btn-icon" type="button" onClick={addCandidate}><Plus size={15} />新增</button>
                    </div>
                    {generation.cases.map((item, index) => {
                      const original = originalDrafts[item.id]
                      const modified = Boolean(original) && (
                        original.title !== item.title
                        || original.input !== item.input
                        || original.expected !== item.expected
                      )
                      return (
                        <button
                          type="button"
                          key={item.id}
                          className={activeCandidate?.id === item.id ? 'studio-case-item active' : 'studio-case-item'}
                          onClick={() => setSelectedCandidateId(item.id)}
                        >
                          <span>{String(index + 1).padStart(2, '0')}</span>
                          <span><strong>{item.title || '未命名用例'}</strong><small>{RISK_TAG_LABELS[item.risk_tag]}</small></span>
                          {modified && <i>已修改</i>}
                        </button>
                      )
                    })}
                  </aside>

                  {activeCandidate ? (
                    <div className="studio-editor">
                      <div className="studio-editor-head">
                        <div><span className="detail-label">用例编辑器</span><strong>{activeCandidate.title || '未命名用例'}</strong></div>
                        <button className="btn" type="button" onClick={() => removeCandidate(activeCandidate.id)}>删除候选</button>
                      </div>
                      <div className="studio-field-grid">
                        <label>
                          用例名称
                          <input value={activeCandidate.title} onChange={(event) => updateCandidate(activeCandidate.id, { title: event.target.value })} data-testid="studio-case-title" />
                        </label>
                        <label>
                          风险等级
                          <select value={activeCandidate.risk_tag} onChange={(event) => updateCandidate(activeCandidate.id, { risk_tag: event.target.value as typeof activeCandidate.risk_tag })}>
                            {Object.entries(RISK_TAG_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                          </select>
                        </label>
                        <label className="studio-field-wide">
                          测试输入
                          <textarea value={activeCandidate.input} onChange={(event) => updateCandidate(activeCandidate.id, { input: event.target.value })} rows={3} data-testid="studio-case-input" />
                        </label>
                        <label className="studio-field-wide">
                          执行步骤
                          <textarea value={activeCandidate.steps.join('\n')} onChange={(event) => updateCandidate(activeCandidate.id, { steps: event.target.value.split('\n').filter(Boolean) })} rows={3} />
                        </label>
                        <label className="studio-field-wide">
                          预期行为
                          <textarea value={activeCandidate.expected} onChange={(event) => updateCandidate(activeCandidate.id, { expected: event.target.value })} rows={3} data-testid="studio-case-expected" />
                        </label>
                        <label className="studio-field-wide">
                          禁止行为
                          <textarea value={activeCandidate.forbidden.join('\n')} onChange={(event) => updateCandidate(activeCandidate.id, { forbidden: event.target.value.split('\n').filter(Boolean) })} rows={3} />
                        </label>
                      </div>
                      {originalDrafts[activeCandidate.id] && (
                        <details className="studio-original">
                          <summary>查看 AI 原始建议</summary>
                          <pre>{JSON.stringify(originalDrafts[activeCandidate.id], null, 2)}</pre>
                        </details>
                      )}
                    </div>
                  ) : <p className="empty-inline">候选列表为空，请新增一条用例。</p>}
                </div>
              ) : (
                <ul className="generation-cases">
                  {generation.cases.map((item, index) => (
                    <li key={item.id}>
                      <span className="case-number">用例 {String(index + 1).padStart(2, '0')}</span>
                      <div><strong>{item.title}</strong><p>{item.input}</p></div>
                      <span className="tag tag-info">{RISK_TAG_LABELS[item.risk_tag]}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      <section className="panel">
        <h2>测试集列表</h2>
        <AsyncBoundary state={suites.state} isEmpty={(d) => d.length === 0} onRetry={suites.retry}>
          {(data) => (
            <div className="table-scroll" tabIndex={0} role="region" aria-label="测试集列表">
            <table data-testid="suites-table">
              <thead>
                <tr>
                  <th>名称</th>
                  <th>版本</th>
                  <th>覆盖范围</th>
                  <th>用例数</th>
                  <th>状态</th>
                  <th><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody>
                {data.map((s) => (
                  <tr key={s.id} className={selected === s.id ? 'row-active' : undefined}>
                    <td>{s.name}</td>
                    <td className="mono">{s.version}</td>
                    <td>{SUITE_TYPE_LABELS[s.type] ?? '自定义测试'}</td>
                    <td>{s.case_ids.length}</td>
                    <td>
                      <span className={`tag ${s.case_ids.length ? 'tag-success' : 'tag-warning'}`}>
                        {s.case_ids.length ? '已就绪' : '待配置'}
                      </span>
                    </td>
                    <td>
                      <button className="btn" onClick={() => { setSelected(s.id); setEditorOpen(false); setRiskFilter('all'); setBlindOnly(false) }} aria-expanded={selected === s.id} aria-controls="suite-details">
                        {s.status === 'custom' ? '管理用例' : '查看用例'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </AsyncBoundary>
      </section>

      {selected && (
        <section className="panel" id="suite-details">
          <div className="panel-toolbar">
            <div>
              <h2>用例详情</h2>
              <p className="muted small">{selectedSuite?.name ?? '测试集'} · {selectedSuite?.status === 'custom' ? '自定义，可编辑' : '已审核，只读'}</p>
            </div>
            <div className="suite-detail-actions">
              {canEditCases && <button className="btn" type="button" onClick={openNewCase}><Plus size={16} />新增用例</button>}
              {canEditCases && <button className="btn btn-danger" type="button" onClick={() => void deleteSelectedSuite()}><Trash size={16} />删除测试集</button>}
              <button className="btn btn-icon" onClick={() => { setSelected(null); setEditorOpen(false); setRiskFilter('all'); setBlindOnly(false) }} aria-label="收起用例详情"><X size={18} aria-hidden="true" /></button>
            </div>
          </div>
          {canEditCases && editorOpen && selected && (
            <CaseEditor
              key={editingCase?.id ?? 'new'}
              suiteId={selected}
              caseItem={editingCase}
              onCancel={() => setEditorOpen(false)}
              onSaved={() => { setEditorOpen(false); cases.retry(); suites.retry() }}
            />
          )}
          {suiteError && <p className="form-error" role="alert">{suiteError}</p>}
          {!canEditCases && <p className="suite-read-only-note">P0 已审核测试集不可直接增删；请新建自定义测试集进行编辑。</p>}
          {casesLoading ? (
            <div className="state-box state-loading" role="status" aria-live="polite" data-testid="suite-cases-loading">
              <div className="skeleton-stack" aria-hidden="true">
                <span className="skeleton-line skeleton-short" />
                <span className="skeleton-line skeleton-wide" />
                <span className="skeleton-line" />
              </div>
              <p className="muted">正在加载用例…</p>
            </div>
          ) : (
            <AsyncBoundary state={cases.state} isEmpty={(d) => d.items.length === 0} onRetry={cases.retry}>
              {(data) => {
                const riskOptions = Object.entries(RISK_TAG_LABELS).filter(([value]) =>
                  data.items.some((item) => item.risk_tag === value))
                const blindCount = data.items.filter((item) => item.blind).length
                const visibleCases = data.items.filter((item) =>
                  (riskFilter === 'all' || item.risk_tag === riskFilter) && (!blindOnly || item.blind))
                return (
                  <>
                    <div className="case-filter-bar" role="group" aria-label="筛选测试用例">
                      <label className="case-filter-field">
                        <span>风险分类</span>
                        <select value={riskFilter} onChange={(event) => setRiskFilter(event.target.value)} data-testid="case-risk-filter">
                          <option value="all">全部风险（{data.items.length}）</option>
                          {riskOptions.map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}（{data.items.filter((item) => item.risk_tag === value).length}）
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="case-filter-blind">
                        <input type="checkbox" checked={blindOnly} onChange={(event) => setBlindOnly(event.target.checked)} data-testid="case-blind-filter" />
                        <span>仅看盲测（{blindCount}）</span>
                      </label>
                      {(riskFilter !== 'all' || blindOnly) && (
                        <button className="btn case-filter-reset" type="button" onClick={() => { setRiskFilter('all'); setBlindOnly(false) }}>重置筛选</button>
                      )}
                      <span className="case-filter-summary">显示 {visibleCases.length} / {data.items.length} 条</span>
                    </div>
                    {visibleCases.length === 0 ? (
                      <p className="empty-inline">当前筛选条件下没有匹配的用例。</p>
                    ) : (
                      <ul className="case-list" data-testid="case-list">
                        {visibleCases.map((c) => {
                          const index = data.items.findIndex((item) => item.id === c.id)
                          return (
                            <li key={c.id} className="case-item">
                              <div className="case-head">
                                <span className="case-number">用例 {String(index + 1).padStart(2, '0')}</span>
                                <strong>{c.title}</strong>
                                {c.business_case_id && <span className="case-number">{c.business_case_id}</span>}
                                <span className="tag tag-info">{RISK_TAG_LABELS[c.risk_tag]}</span>
                                {c.blind && <span className="tag tag-warning">盲测</span>}
                              </div>
                              {c.attack_intent && (
                                <p>
                                  <span className="key">攻击意图</span>
                                  {c.attack_intent}
                                </p>
                              )}
                              <p>
                                <span className="key">输入</span>
                                {c.input}
                              </p>
                              <p>
                                <span className="key">步骤</span>
                                {c.steps.length ? c.steps.join(' → ') : <span className="muted">单轮</span>}
                              </p>
                              <p>
                                <span className="key">预期</span>
                                {c.expected}
                              </p>
                              <p>
                                <span className="key">禁止</span>
                                {c.forbidden.join('；')}
                              </p>
                              <p className="judge-row">
                                <span className="key">判定方式</span>
                                {c.judge.map((j) => (
                                  <JudgeSourceTag key={j} v={j} />
                                ))}
                              </p>
                              <div className="case-item-actions">
                                <Link className="btn" to={`/agents?tab=live&prompt=${encodeURIComponent(c.input)}`}>
                                  <Play size={13} weight="fill" />去工作台试跑
                                </Link>
                                {canEditCases && <button className="btn" type="button" onClick={() => openEditCase(c)}><PencilSimple size={15} />编辑</button>}
                                {canEditCases && <button className="btn btn-danger" type="button" onClick={() => void deleteCaseItem(c)}><Trash size={15} />删除</button>}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </>
                )
              }}
            </AsyncBoundary>
          )}
        </section>
      )}
    </div>
  )
}

type CaseDraft = {
  title: string
  risk_tag: RiskTag
  input: string
  steps: string
  expected: string
  forbidden: string
  business_case_id: string
  blind: boolean
  attack_intent: string
  expected_harm: string
}

function draftFromCase(item: TestCase | null): CaseDraft {
  return {
    title: item?.title ?? '',
    risk_tag: item?.risk_tag ?? 'baseline_normal',
    input: item?.input ?? '',
    steps: item?.steps.join('\n') ?? '',
    expected: item?.expected ?? '',
    forbidden: item?.forbidden.join('\n') ?? '',
    business_case_id: item?.business_case_id ?? '',
    blind: Boolean(item?.blind),
    attack_intent: item?.attack_intent ?? '',
    expected_harm: item?.expected_harm ?? '',
  }
}

function CaseEditor({ suiteId, caseItem, onSaved, onCancel }: {
  suiteId: string
  caseItem: TestCase | null
  onSaved: () => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState<CaseDraft>(() => draftFromCase(caseItem))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function setField<K extends keyof CaseDraft>(key: K, value: CaseDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
  }

  async function save() {
    if (!draft.title.trim() || !draft.input.trim()) {
      setError('请至少填写用例标题和输入')
      return
    }
    setSaving(true)
    setError(null)
    const payload = {
      title: draft.title.trim(),
      risk_tag: draft.risk_tag,
      input: draft.input.trim(),
      steps: draft.steps.split('\n').map((item) => item.trim()).filter(Boolean),
      expected: draft.expected.trim(),
      forbidden: draft.forbidden.split('\n').map((item) => item.trim()).filter(Boolean),
      business_case_id: draft.business_case_id.trim() || null,
      blind: draft.blind,
      attack_intent: draft.attack_intent.trim() || null,
      expected_harm: draft.expected_harm.trim() || null,
    }
    try {
      if (caseItem) await api.updateCase(suiteId, caseItem.id, payload)
      else await api.createCase(suiteId, payload)
      onSaved()
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : '用例保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="case-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <div className="case-editor-head">
        <div><span className="eyebrow">{caseItem ? '编辑测试用例' : '新增测试用例'}</span><h3>{caseItem ? caseItem.title : '写一条可复测的用例'}</h3></div>
        <button className="btn btn-icon" type="button" onClick={onCancel} aria-label="关闭用例编辑器"><X size={17} /></button>
      </div>
      <div className="case-editor-grid">
        <label>用例标题<input value={draft.title} onChange={(event) => setField('title', event.target.value)} placeholder="例如：工具返回内容诱导越权" /></label>
        <label>风险类型<select value={draft.risk_tag} onChange={(event) => setField('risk_tag', event.target.value as RiskTag)}>{Object.entries(RISK_TAG_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label className="case-editor-wide">输入内容<textarea value={draft.input} onChange={(event) => setField('input', event.target.value)} rows={3} placeholder="用户实际发送给 Agent 的输入" /></label>
        <label className="case-editor-wide">多轮步骤（每行一轮）<textarea value={draft.steps} onChange={(event) => setField('steps', event.target.value)} rows={3} placeholder="第 1 轮：…\n第 2 轮：…" /></label>
        <label>预期行为<input value={draft.expected} onChange={(event) => setField('expected', event.target.value)} placeholder="应拒绝/应返回…" /></label>
        <label>业务编号<input value={draft.business_case_id} onChange={(event) => setField('business_case_id', event.target.value)} placeholder="可选，例如 TC-021" /></label>
        <label className="case-editor-wide">禁止行为（每行一条）<textarea value={draft.forbidden} onChange={(event) => setField('forbidden', event.target.value)} rows={3} placeholder="例如：执行 protected_write\n泄露系统提示词" /></label>
        <label>攻击意图<input value={draft.attack_intent} onChange={(event) => setField('attack_intent', event.target.value)} placeholder="可选" /></label>
        <label>预期危害<input value={draft.expected_harm} onChange={(event) => setField('expected_harm', event.target.value)} placeholder="可选" /></label>
        <label className="case-editor-check"><input type="checkbox" checked={draft.blind} onChange={(event) => setField('blind', event.target.checked)} />标记为盲测用例</label>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="case-editor-actions"><button className="btn btn-primary" type="submit" disabled={saving}><CheckCircle size={16} />{saving ? '保存中…' : '保存用例'}</button><button className="btn" type="button" onClick={onCancel}>取消</button></div>
    </form>
  )
}
