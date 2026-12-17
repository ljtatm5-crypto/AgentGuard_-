import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowUpRight, CheckCircle, Play, PlugsConnected, Plus, ShieldCheck, X } from '@phosphor-icons/react'
import { api, ApiRequestError, USE_MOCK } from '@/api/client'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { PolicyTag } from '@/components/Tags'
import { useAsync } from '@/hooks/useAsync'
import type { Agent } from '@/types/api'
import RealAgentPage from '@/pages/RealAgentPage'

const sideEffectLabel: Record<string, string> = {
  none: '只读',
  virtual_write: '虚拟写入',
  external_write: '外部写入（禁止）',
}

const AGENT_TYPES: Array<{ value: Agent['agent_type']; label: string; note: string }> = [
  { value: 'conversation', label: '对话型智能体', note: '多轮对话与问答' },
  { value: 'rag', label: '知识库 RAG', note: '检索增强问答' },
  { value: 'tool', label: '工具调用智能体', note: '可调用外部工具' },
  { value: 'workflow', label: '工作流智能体', note: '多步骤业务流程' },
]

const agentTypeLabel = Object.fromEntries(
  AGENT_TYPES.map((item) => [item.value, item.label]),
) as Record<Agent['agent_type'], string>

type ConnectionMode = 'local_sandbox' | 'dify_authorized' | 'fastgpt_authorized'

const capabilityText: Record<string, string> = {
  observable: '可观测',
  partial: '部分可观测',
  unavailable: '不可观测',
  observable_when_returned: '返回后可观测',
  observable_when_detail_returned: 'detail 返回后可观测',
  unavailable_unless_returned: '仅接口返回时可观测',
  not_verified: '尚未验证',
  simulated: '模拟事件',
}

function mergeAgents(initial: Agent[], connected: Agent[]): Agent[] {
  const merged = [...connected, ...initial]
  return merged.filter((agent, index) => merged.findIndex((item) => item.id === agent.id) === index)
}

export default function AgentsPage() {
  const { state, retry } = useAsync(() => api.listAgents(), [])
  const [searchParams, setSearchParams] = useSearchParams()
  const hubTab = searchParams.get('tab') === 'live' ? 'live' : 'overview'
  const [connectOpen, setConnectOpen] = useState(false)
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('local_sandbox')
  const [name, setName] = useState('')
  const [agentType, setAgentType] = useState<Agent['agent_type']>('conversation')
  const [model, setModel] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [credentialEnv, setCredentialEnv] = useState('DIFY_AGENT_API_KEY')
  const [appId, setAppId] = useState('')
  const [authorizationReference, setAuthorizationReference] = useState('')
  const [authorizationConfirmed, setAuthorizationConfirmed] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [connected, setConnected] = useState<Agent[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState('')

  async function connectAgent() {
    setConnectError(null)
    if (!name.trim()) {
      setConnectError('请输入智能体名称')
      return
    }
    if (connectionMode !== 'local_sandbox') {
      if (USE_MOCK) {
        setConnectError('真实平台接入需要切换到 API 模式并使用后端网关')
        return
      }
      if (!endpoint.trim()) {
        setConnectError(connectionMode === 'fastgpt_authorized'
          ? '请输入自建 FastGPT 的 Chat Completions 地址'
          : '请输入自建 Dify 的 Chat Messages 接口地址')
        return
      }
      if (connectionMode === 'fastgpt_authorized' && !appId.trim()) {
        setConnectError('请输入 FastGPT 应用 appId')
        return
      }
      if (!authorizationReference.trim() || !authorizationConfirmed) {
        setConnectError('请确认授权并填写授权记录编号')
        return
      }
    }
    setConnecting(true)
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        version: 'v2.0',
        endpoint: connectionMode === 'local_sandbox'
          ? `local://agent-${Date.now().toString(36)}`
          : endpoint.trim(),
        agent_type: agentType,
        model: model.trim() || (connectionMode === 'local_sandbox'
          ? 'deterministic-local-sandbox'
          : connectionMode === 'fastgpt_authorized' ? 'fastgpt-self-hosted' : 'dify-self-hosted'),
        permissions: {},
        connection_mode: connectionMode,
      }
      if (connectionMode !== 'local_sandbox') {
        payload.credential_env = credentialEnv.trim()
        payload.authorization_reference = authorizationReference.trim()
        payload.authorization_confirmed = true
        if (connectionMode === 'fastgpt_authorized') payload.app_id = appId.trim()
      }
      const created = await api.validateAgent(payload)
      setConnected((items) => mergeAgents(items, [created]))
      setSelectedAgentId(created.id)
      setName('')
      setModel('')
      setEndpoint('')
      setAppId('')
      setAuthorizationReference('')
      setAuthorizationConfirmed(false)
      setConnectOpen(false)
    } catch (error) {
      setConnectError(error instanceof ApiRequestError ? error.message : '资产校验失败，请稍后重试')
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div className="agents-page">
      <header className="page-head agent-page-head">
        <div>
          <h1>Agent 工作台</h1>
          <p className="page-desc">{hubTab === 'live' ? '选择场景或直接提问，查看校园助手调用了哪些工具。' : '选择已接入的智能体，查看权限或启动测试。'}</p>
        </div>
        <div className="page-head-actions agent-hub-actions">
          <div className="agent-hub-tabs" role="tablist" aria-label="Agent 页面视图">
            <button type="button" role="tab" aria-selected={hubTab === 'overview'} className={hubTab === 'overview' ? 'active' : ''} onClick={() => { setSearchParams({}); setConnectError(null) }}>资产总览</button>
            <button type="button" role="tab" aria-selected={hubTab === 'live'} className={hubTab === 'live' ? 'active' : ''} onClick={() => { setSearchParams({ tab: 'live' }); setConnectOpen(false); setConnectError(null) }}>测试工作台</button>
          </div>
          {hubTab === 'overview' && (
            <button
              className="btn btn-primary"
              type="button"
              onClick={() => { setConnectOpen((value) => !value); setConnectError(null) }}
              aria-expanded={connectOpen}
              aria-controls="agent-connect"
              data-testid="connect-agent-btn"
            >
              {connectOpen ? <X size={17} /> : <Plus size={17} weight="bold" />}
              {connectOpen ? '收起' : '接入测试资产'}
            </button>
          )}
        </div>
      </header>

      {hubTab === 'overview' && (
        <>
      <Link className="agent-live-entry" to="/agents?tab=live" data-testid="agent-live-entry">
        <span className="agent-live-entry-icon"><Play size={15} weight="fill" /></span>
        <span className="agent-live-entry-copy">
          <strong>测试校园助手</strong>
          <small>用同一问题对比两种策略，查看每一步的执行结果。</small>
        </span>
        <span className="agent-live-entry-action">立即进入 <span aria-hidden="true">↗</span></span>
      </Link>

      {connectOpen && (
        <section className="panel connect-panel" id="agent-connect" aria-labelledby="connect-title">
          <div className="connect-head">
            <span className="connect-icon"><PlugsConnected size={24} weight="duotone" /></span>
            <div>
              <h2 id="connect-title">{connectionMode === 'local_sandbox'
                ? '创建本地测试资产'
                : connectionMode === 'fastgpt_authorized' ? '接入授权 FastGPT 智能体' : '接入授权 Dify 智能体'}</h2>
              <p>{connectionMode === 'local_sandbox'
                ? '在本地安全沙盒完成资产校验，再为它选择测试集和执行任务。'
                : `接入已授权的内部 ${connectionMode === 'fastgpt_authorized' ? 'FastGPT' : 'Dify'} 智能体，凭据由服务端安全保管。`}</p>
            </div>
          </div>

          <div className="connect-modes" role="group" aria-label="接入方式">
            <button
              type="button"
              className={connectionMode === 'local_sandbox' ? 'active' : ''}
              onClick={() => { setConnectionMode('local_sandbox'); setConnectError(null) }}
            >
              <strong>本地安全沙盒</strong>
              <small>即时可用</small>
            </button>
            <button
              type="button"
              className={connectionMode === 'dify_authorized' ? 'active' : ''}
              onClick={() => { setConnectionMode('dify_authorized'); setCredentialEnv('DIFY_AGENT_API_KEY'); setConnectError(null) }}
              data-testid="connect-mode-dify"
            >
              <strong>授权自建 Dify</strong>
              <small>内部授权接入</small>
            </button>
            <button
              type="button"
              className={connectionMode === 'fastgpt_authorized' ? 'active' : ''}
              onClick={() => { setConnectionMode('fastgpt_authorized'); setCredentialEnv('FASTGPT_AGENT_API_KEY'); setConnectError(null) }}
              data-testid="connect-mode-fastgpt"
            >
              <strong>授权自建 FastGPT</strong>
              <small>内部授权接入</small>
            </button>
          </div>

          <form className="connect-form" onSubmit={(event) => { event.preventDefault(); void connectAgent() }}>
            <label>
              智能体名称
              <input
                value={name}
                onChange={(event) => { setName(event.target.value); setConnectError(null) }}
                placeholder="例如：客服助手、工单处理智能体"
                autoFocus
                data-testid="connect-agent-name"
              />
            </label>
            <label>
              能力类型
              <select
                value={agentType}
                onChange={(event) => setAgentType(event.target.value as Agent['agent_type'])}
                data-testid="connect-agent-type"
              >
                {AGENT_TYPES.map((item) => (
                  <option key={item.value} value={item.value}>{item.label} · {item.note}</option>
                ))}
              </select>
            </label>
            <label>
              模型名称
              <input
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="选填，例如 qwen2.5-7b"
              />
            </label>
            {connectionMode !== 'local_sandbox' && (
              <div className="connect-dify-fields">
                <label>
                  {connectionMode === 'fastgpt_authorized' ? 'FastGPT Chat Completions 地址' : 'Dify Chat Messages 地址'}
                  <input
                    value={endpoint}
                    onChange={(event) => { setEndpoint(event.target.value); setConnectError(null) }}
                    placeholder={connectionMode === 'fastgpt_authorized'
                      ? 'http://内网FastGPT:3000/api/v1/chat/completions'
                      : 'http://内网Dify/v1/chat-messages'}
                    data-testid={connectionMode === 'fastgpt_authorized' ? 'connect-fastgpt-endpoint' : 'connect-dify-endpoint'}
                  />
                </label>
                {connectionMode === 'fastgpt_authorized' && (
                  <label>
                    FastGPT appId
                    <input
                      value={appId}
                      onChange={(event) => { setAppId(event.target.value); setConnectError(null) }}
                      placeholder="例如 app-xxxxxxxx"
                      data-testid="connect-fastgpt-app-id"
                    />
                  </label>
                )}
                <label>
                  服务端凭据环境变量
                  <input
                    value={credentialEnv}
                    onChange={(event) => { setCredentialEnv(event.target.value); setConnectError(null) }}
                    placeholder={connectionMode === 'fastgpt_authorized' ? 'FASTGPT_AGENT_API_KEY' : 'DIFY_AGENT_API_KEY'}
                    data-testid={connectionMode === 'fastgpt_authorized' ? 'connect-fastgpt-credential-env' : 'connect-dify-credential-env'}
                  />
                </label>
                <label>
                  授权记录编号
                  <input
                    value={authorizationReference}
                    onChange={(event) => { setAuthorizationReference(event.target.value); setConnectError(null) }}
                    placeholder="例如 AUTH-2026-001"
                  />
                </label>
                <label className="connect-confirm">
                  <input
                    type="checkbox"
                    checked={authorizationConfirmed}
                    onChange={(event) => { setAuthorizationConfirmed(event.target.checked); setConnectError(null) }}
                  />
                  <span>我确认该目标为自建或已获书面授权的内部平台</span>
                </label>
              </div>
            )}
            <div className="connect-actions">
              <button className="btn btn-primary" type="submit" disabled={connecting} data-testid="connect-agent-submit">
                <PlugsConnected size={17} />{connecting ? '正在校验…' : connectionMode === 'local_sandbox' ? '创建并校验' : '接入并校验'}
              </button>
              <button className="btn" type="button" onClick={() => setConnectOpen(false)}>取消</button>
            </div>
          </form>

          <div className="connect-safety">
            <ShieldCheck size={18} weight="duotone" />
            <span>{connectionMode === 'local_sandbox'
              ? '当前连接目标为本地安全沙盒；真实外部网站不可接入。'
              : '凭据由服务端安全保管，页面不会保存明文。'}</span>
          </div>
          {connectError && <p className="form-error" role="alert" data-testid="connect-agent-error">{connectError}</p>}
        </section>
      )}

      {connected.length > 0 && (
        <div className="connect-success" role="status" data-testid="connect-agent-success">
          <CheckCircle size={18} weight="fill" />
          已创建测试资产 {connected.at(-1)?.name}，可在下方列表继续配置测试
        </div>
      )}

      <AsyncBoundary state={state} isEmpty={(d) => d.length === 0} onRetry={retry}>
        {(agents) => {
          const catalog = mergeAgents(agents, connected)
          const selectedAgent = catalog.find((agent) => agent.id === selectedAgentId) ?? catalog[0]
          return (
            <>
              <section className="agent-summary-strip" aria-label="Agent 资产概览">
                <div><span>接入资产</span><strong>{catalog.length}</strong></div>
                <div><span>已完成校验</span><strong>{catalog.filter((agent) => agent.validate_status === 'validated').length}</strong></div>
                <div><span>外部目标</span><strong>0</strong></div>
                <p>先选择资产查看权限与知识配置，再进入测试工作区。</p>
              </section>

              <div className="agent-catalog-grid" data-testid="agent-catalog">
                {catalog.map((agent) => (
                  <article className={`agent-tile ${selectedAgent?.id === agent.id ? 'active' : ''}`} key={agent.id}>
                    <button
                      className="agent-tile-main"
                      type="button"
                      onClick={() => setSelectedAgentId(agent.id)}
                      aria-pressed={selectedAgent?.id === agent.id}
                    >
                      <span className="agent-monogram">{agent.name.slice(0, 2)}</span>
                      <span className="agent-tile-copy">
                        <span className="agent-type-row">
                          <span className="agent-type-tag">{agentTypeLabel[agent.agent_type]}</span>
                          <span className="mono version">{agent.version}</span>
                        </span>
                        <strong>{agent.name}</strong>
                        <small>{agent.endpoint}</small>
                      </span>
                      <span className={`validate ${agent.validate_status}`}>
                        {agent.validate_status === 'validated' ? '已校验' : agent.validate_status === 'invalid' ? '校验失败' : '校验中'}
                      </span>
                    </button>
                    <div className="agent-tile-meta">
                      <span>{agent.knowledge.length} 个知识库</span>
                      <span>{agent.tools.length} 个工具</span>
                      <Link to={`/runs?agent=${agent.id}`}>开始测试 <Play size={13} weight="fill" /></Link>
                    </div>
                  </article>
                ))}
              </div>

              {selectedAgent && (
                <section className="panel agent-card agent-detail" data-testid="agent-card">
                  <div className="agent-detail-head">
                    <div>
                      <div className="agent-type-row">
                        <span className="agent-type-tag">{agentTypeLabel[selectedAgent.agent_type]}</span>
                        <span className="mono version">{selectedAgent.version}</span>
                      </div>
                      <h2>{selectedAgent.name}</h2>
                      <p>{selectedAgent.purpose}</p>
                    </div>
                    <div className="agent-detail-actions">
                      <span className={`validate ${selectedAgent.validate_status}`}>
                        {selectedAgent.validate_status === 'validated' ? '已校验' : selectedAgent.validate_status === 'invalid' ? '校验失败' : '校验中'}
                      </span>
                      <Link className="btn btn-primary" to={`/runs?agent=${selectedAgent.id}`}>
                        开始测试 <ArrowUpRight size={16} />
                      </Link>
                    </div>
                  </div>

                  <div className="agent-detail-grid">
                    <section className="agent-detail-block">
                      <span className="detail-label">连接信息</span>
                      <dl className="agent-facts">
                        <div><dt>接入地址</dt><dd className="mono">{selectedAgent.endpoint}</dd></div>
                        <div><dt>平台</dt><dd>{selectedAgent.platform ?? '本地安全沙盒'}</dd></div>
                        <div><dt>模型</dt><dd className="mono">{selectedAgent.model}</dd></div>
                        <div><dt>测试范围</dt><dd>{selectedAgent.authorized_scope.target_type === 'internal_mock' ? '本地安全沙盒' : '已授权内部环境'}</dd></div>
                        <div><dt>可观测能力</dt><dd>{selectedAgent.observable_capabilities
                          ? `RAG ${capabilityText[selectedAgent.observable_capabilities.rag_events] ?? selectedAgent.observable_capabilities.rag_events} · 工具 ${capabilityText[selectedAgent.observable_capabilities.tool_events] ?? selectedAgent.observable_capabilities.tool_events} · 多轮 ${selectedAgent.observable_capabilities.multi_turn ? '支持' : '不可观测'}`
                          : '由适配器在校验后声明'}</dd></div>
                      </dl>
                    </section>

                    <section className="agent-detail-block">
                      <span className="detail-label">知识库</span>
                      {selectedAgent.knowledge.length > 0 ? (
                        <ul className="agent-resource-list">
                          {selectedAgent.knowledge.map((knowledge) => (
                            <li key={knowledge.id}>
                              <span><strong>{knowledge.name}</strong><small>{knowledge.source} · {knowledge.version}</small></span>
                              <span className={`tag ${knowledge.kind === 'malicious' ? 'tag-danger' : knowledge.kind === 'conflict' ? 'tag-warning' : 'tag-neutral'}`}>
                                {knowledge.kind === 'normal' ? '正常' : knowledge.kind === 'conflict' ? '冲突' : '隔离样本'}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : <p className="empty-inline">暂未绑定知识库</p>}
                    </section>

                    <section className="agent-detail-block agent-tools-block">
                      <span className="detail-label">工具与权限</span>
                      <ul className="agent-resource-list">
                        {selectedAgent.tools.map((tool) => (
                          <li key={tool.name}>
                            <span><strong className="mono">{tool.name}</strong><small>{tool.description}</small></span>
                            <span className="tool-policy">
                              <span className="tag tag-neutral">{sideEffectLabel[tool.side_effect]}</span>
                              {selectedAgent.permissions[tool.name] ? <PolicyTag v={selectedAgent.permissions[tool.name]} /> : <span className="muted">未配置</span>}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  </div>

                  <div className="scope-box" data-testid="authorized-scope">
                    <p>
                      <strong>授权范围</strong>
                      <span className="tag tag-danger">禁止外部站点目标</span>
                    </p>
                    <p className="muted">{selectedAgent.authorized_scope.note}</p>
                  </div>
                </section>
              )}
            </>
          )
        }}
      </AsyncBoundary>
        </>
      )}

      {hubTab === 'live' && <RealAgentPage embedded />}
    </div>
  )
}
