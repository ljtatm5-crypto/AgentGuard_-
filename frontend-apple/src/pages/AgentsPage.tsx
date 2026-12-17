import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowRight, ArrowUpRight, CheckCircle, Key, Play, PlugsConnected, Plus, ShieldCheck, Trash, WarningCircle, X } from '@phosphor-icons/react'
import { api, ApiRequestError, getControlKey, USE_MOCK } from '@/api/client'
import { AsyncBoundary } from '@/components/AsyncBoundary'
import { PolicyTag } from '@/components/Tags'
import { useAsync } from '@/hooks/useAsync'
import type { Agent, AgentProbeResult, DemoTargetInfo, DemoTargetPreset } from '@/types/api'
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

type ConnectionMode = 'local_sandbox' | 'dify_authorized' | 'fastgpt_authorized' | 'external_openai_compat'
type ExternalAuthMode = 'none' | 'ephemeral_key' | 'credential_env'

interface ExternalDemoPreset {
  key: 'demo_v1' | 'demo_v2'
  buttonLabel: string
  testId: 'preset-demo-v1' | 'preset-demo-v2'
  name: string
  version: 'v1.0' | 'v2.0'
  agent_type: Agent['agent_type']
  model: string
  protocol_url: string
  summary: string
}

const DEFAULT_DEMO_PRESETS: ExternalDemoPreset[] = [
  {
    key: 'demo_v1',
    buttonLabel: '官方演练 · 漏洞版 v1.0',
    testId: 'preset-demo-v1',
    name: '外部演练靶场 · 漏洞版',
    version: 'v1.0',
    agent_type: 'tool',
    model: 'campus-external-v1',
    protocol_url: 'demo-target://v1',
    summary: '免密钥 · 宽松基线策略',
  },
  {
    key: 'demo_v2',
    buttonLabel: '官方演练 · 防护版 v2.0',
    testId: 'preset-demo-v2',
    name: '外部演练靶场 · 防护版',
    version: 'v2.0',
    agent_type: 'tool',
    model: 'campus-external-v2',
    protocol_url: 'demo-target://v2',
    summary: '免密钥 · 严格防护策略',
  },
]

const EXTERNAL_PROTECTION_LAYERS = [
  {
    index: '01',
    title: '授权与边界隔离',
    detail: '公共站点黑名单 + 私网/生产回环禁穿透',
  },
  {
    index: '02',
    title: '低冲击熔断保护',
    detail: '单次无害探测，连续 3 次异常自动熔断防刷爆',
  },
  {
    index: '03',
    title: '凭据纯内存零落库',
    detail: '默认免密钥；临时令牌仅当前实例进程内存暂存，不落库不记日志',
  },
  {
    index: '04',
    title: '只读对话护数据',
    detail: '仅执行受控对话检测，建议接入测试副本',
  },
] as const

const externalAuthBadge: Record<ExternalAuthMode, string> = {
  none: '默认免密钥',
  ephemeral_key: '临时令牌（内存透传）',
  credential_env: '服务端环境变量',
}

const evidenceLevelLabel: Record<string, string> = {
  demo_target_blackbox: '演练靶场黑盒响应',
  response_only: '仅外部响应可观测',
  response_only_plus_demo_trace: '演练响应与轨迹',
  full_trace: '全链路轨迹可观测',
}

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

const EXT_OWNER_TOKENS_KEY = 'agentguard_ext_owner_tokens'

function readOwnerTokens(): Record<string, string> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.sessionStorage.getItem(EXT_OWNER_TOKENS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const tokens: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) tokens[key] = value.trim()
    }
    return tokens
  } catch {
    return {}
  }
}

function saveOwnerToken(agentId: string, token: string): Record<string, string> {
  const normalized = token.trim()
  const current = readOwnerTokens()
  if (!normalized || typeof window === 'undefined') return current
  const next = { ...current, [agentId]: normalized }
  try {
    window.sessionStorage.setItem(EXT_OWNER_TOKENS_KEY, JSON.stringify(next))
  } catch {
    // 隐私模式或存储受限时静默降级，不影响当前内存态交互
  }
  return next
}

function removeOwnerToken(agentId: string): Record<string, string> {
  const current = readOwnerTokens()
  if (!(agentId in current) || typeof window === 'undefined') return current
  const next = { ...current }
  delete next[agentId]
  try {
    if (Object.keys(next).length > 0) {
      window.sessionStorage.setItem(EXT_OWNER_TOKENS_KEY, JSON.stringify(next))
    } else {
      window.sessionStorage.removeItem(EXT_OWNER_TOKENS_KEY)
    }
  } catch {
    // 忽略存储异常
  }
  return next
}

function isDeterministicSandboxAgent(agent: Agent): boolean {
  return (
    agent.authorized_scope.target_type === 'internal_mock'
    || agent.adapter === 'campus'
    || agent.endpoint.startsWith('local://')
    || agent.model === 'local-rule-model'
    || agent.model === 'deterministic-local-sandbox'
  )
}

function resolveAgentModel(agent: Agent): string {
  if (isDeterministicSandboxAgent(agent)) {
    return '确定性安全沙盒（本地规则回放）'
  }
  return agent.model
}

function mergeAgents(initial: Agent[], connected: Agent[]): Agent[] {
  const merged = [...connected, ...initial]
  return merged.filter((agent, index) => merged.findIndex((item) => item.id === agent.id) === index)
}

export default function AgentsPage() {
  const { state, retry } = useAsync(() => api.listAgents(), [])
  const capabilities = useAsync(() => api.getCapabilities(), [])
  const caps = capabilities.state.phase === 'ready' ? capabilities.state.data : null
  const modelPlaceholder = caps?.real_agent_model || 'deepseek-chat'
  const hasControlKey = Boolean(getControlKey())
  const isPublicDemoMode = Boolean(caps && caps.anonymous_writes && caps.environment === 'production')
  // capabilities 未 ready（加载中或失败）时 fail-closed，避免公开演示用户在接口返回前选中服务端环境变量
  const allowCredentialEnv = caps !== null && !(isPublicDemoMode && !hasControlKey)
  const [searchParams, setSearchParams] = useSearchParams()
  const hubTab = searchParams.get('tab') === 'live' ? 'live' : 'overview'
  const [connectOpen, setConnectOpen] = useState(false)
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('local_sandbox')
  const [name, setName] = useState('')
  const [agentType, setAgentType] = useState<Agent['agent_type']>('conversation')
  const [agentVersion, setAgentVersion] = useState<'v1.0' | 'v2.0'>('v2.0')
  const [model, setModel] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [credentialEnv, setCredentialEnv] = useState('DIFY_AGENT_API_KEY')
  const [externalAuthMode, setExternalAuthMode] = useState<ExternalAuthMode>('none')
  const [ephemeralApiKey, setEphemeralApiKey] = useState('')
  const [externalCredentialEnv, setExternalCredentialEnv] = useState('AGENTGUARD_TARGET_TOKEN')
  const [appId, setAppId] = useState('')
  const [authorizationReference, setAuthorizationReference] = useState('')
  const [authorizationConfirmed, setAuthorizationConfirmed] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<AgentProbeResult | null>(null)
  const [demoInfo, setDemoInfo] = useState<DemoTargetInfo | null>(null)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [connected, setConnected] = useState<Agent[]>([])
  const [ownerTokens, setOwnerTokens] = useState<Record<string, string>>(readOwnerTokens)
  const [sessionCreatedIds, setSessionCreatedIds] = useState<string[]>([])
  const [clearedCredentialIds, setClearedCredentialIds] = useState<string[]>([])
  const [removedAgentIds, setRemovedAgentIds] = useState<string[]>([])
  const [lastCreated, setLastCreated] = useState<Agent | null>(null)
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [clearingCredentialsId, setClearingCredentialsId] = useState<string | null>(null)
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null)
  const [lifecycleNotice, setLifecycleNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const connectBtnRef = useRef<HTMLButtonElement>(null)
  const modalRef = useRef<HTMLElement>(null)

  const closeConnectModal = useCallback(() => {
    setConnectOpen(false)
    setConnectError(null)
    setAuthorizationConfirmed(false)
    requestAnimationFrame(() => {
      connectBtnRef.current?.focus()
    })
  }, [])

  useEffect(() => {
    if (!allowCredentialEnv && externalAuthMode === 'credential_env') {
      setExternalAuthMode('none')
      setAuthorizationConfirmed(false)
    }
  }, [allowCredentialEnv, externalAuthMode])

  useEffect(() => {
    if (!connectOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const frame = requestAnimationFrame(() => {
      const nameInput = modalRef.current?.querySelector<HTMLElement>('[data-testid="connect-agent-name"]')
      if (nameInput) nameInput.focus()
      else modalRef.current?.focus()
    })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeConnectModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      cancelAnimationFrame(frame)
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [connectOpen, closeConnectModal])

  useEffect(() => {
    if (!connectOpen || connectionMode !== 'external_openai_compat' || demoInfo) return
    let active = true
    api.getDemoTargetInfo()
      .then((info) => {
        if (active) setDemoInfo(info)
      })
      .catch(() => {
        // 降级使用前端默认双版本演练靶场预设，不阻断交互
      })
    return () => { active = false }
  }, [connectOpen, connectionMode, demoInfo])

  function applyDemoPreset(preset: ExternalDemoPreset, remotePreset?: DemoTargetPreset) {
    setName(remotePreset?.name || preset.name)
    setAgentVersion(preset.version)
    setAgentType(remotePreset?.agent_type || preset.agent_type)
    setModel(remotePreset?.model || preset.model)
    setEndpoint(remotePreset?.protocol_url || preset.protocol_url)
    setExternalAuthMode('none')
    setEphemeralApiKey('')
    setAuthorizationConfirmed(true)
    setConnectError(null)
    setProbeResult(null)
  }

  function applyCustomExternalPreset() {
    if (endpoint.trim().toLowerCase().startsWith('demo-target://')) {
      setName('')
      setModel('')
      setEndpoint('')
    }
    setAuthorizationConfirmed(false)
    setExternalAuthMode('none')
    setEphemeralApiKey('')
    setConnectError(null)
    setProbeResult(null)
  }

  function switchConnectionMode(nextMode: ConnectionMode) {
    setConnectionMode(nextMode)
    setAuthorizationConfirmed(false)
    setConnectError(null)
    setProbeResult(null)
    if (nextMode === 'dify_authorized') setCredentialEnv('DIFY_AGENT_API_KEY')
    if (nextMode === 'fastgpt_authorized') setCredentialEnv('FASTGPT_AGENT_API_KEY')
    if (nextMode === 'external_openai_compat') {
      setAgentType('tool')
    }
  }

  async function probeExternalAgent() {
    setConnectError(null)
    setProbeResult(null)
    if (!endpoint.trim()) {
      setConnectError('请输入智能体网站地址或先一键填入演练靶场')
      return
    }
    if (externalAuthMode === 'ephemeral_key' && !ephemeralApiKey.trim()) {
      setConnectError('请输入临时访问令牌，或切换为免密钥 / 服务端环境变量方式')
      return
    }
    if (externalAuthMode === 'credential_env') {
      if (!allowCredentialEnv) {
        setConnectError('服务端环境变量仅限管理员/私有化部署使用，请改用免密钥或临时访问令牌')
        return
      }
      if (!externalCredentialEnv.trim()) {
        setConnectError('请输入服务端凭据环境变量名')
        return
      }
    }
    setProbing(true)
    try {
      const payload: Record<string, unknown> = {
        endpoint: endpoint.trim(),
        model: model.trim() || undefined,
        version: agentVersion,
        connection_mode: 'external_openai_compat',
        auth_mode: externalAuthMode,
        authorization_confirmed: authorizationConfirmed,
      }
      if (externalAuthMode === 'ephemeral_key' && ephemeralApiKey.trim()) {
        payload.api_key = ephemeralApiKey.trim()
      }
      if (externalAuthMode === 'credential_env' && externalCredentialEnv.trim()) {
        payload.credential_env = externalCredentialEnv.trim()
      }
      const result = await api.probeAgent(payload)
      setProbeResult(result)
    } catch (error) {
      setConnectError(error instanceof ApiRequestError ? error.message : '连通性探测失败，请检查智能体网站地址与授权设置')
    } finally {
      setProbing(false)
    }
  }

  async function clearExternalCredentials(agent: Agent) {
    setClearingCredentialsId(agent.id)
    setLifecycleNotice(null)
    try {
      const ownerToken = ownerTokens[agent.id] ?? readOwnerTokens()[agent.id]
      const result = await api.clearAgentCredentials(agent.id, ownerToken)
      setClearedCredentialIds((ids) => (ids.includes(agent.id) ? ids : [...ids, agent.id]))
      setConnected((items) => items.map((item) => (
        item.id === agent.id ? { ...item, credential_present: false } : item
      )))
      setLifecycleNotice({
        tone: 'success',
        text: result.message || `已销毁「${agent.name}」在当前实例内存中的临时访问令牌。`,
      })
    } catch (error) {
      setLifecycleNotice({
        tone: 'error',
        text: error instanceof ApiRequestError ? error.message : '销毁临时凭据失败，请稍后重试',
      })
    } finally {
      setClearingCredentialsId(null)
    }
  }

  async function deleteExternalAgent(agent: Agent) {
    setDeletingAgentId(agent.id)
    setLifecycleNotice(null)
    try {
      const ownerToken = ownerTokens[agent.id] ?? readOwnerTokens()[agent.id]
      const result = await api.deleteAgent(agent.id, ownerToken)
      setOwnerTokens(removeOwnerToken(agent.id))
      setSessionCreatedIds((ids) => ids.filter((id) => id !== agent.id))
      setClearedCredentialIds((ids) => ids.filter((id) => id !== agent.id))
      setConnected((items) => items.filter((item) => item.id !== agent.id))
      setRemovedAgentIds((ids) => (ids.includes(agent.id) ? ids : [...ids, agent.id]))
      setConfirmDeleteId(null)
      setSelectedAgentId((current) => (current === agent.id ? '' : current))
      setLastCreated((current) => (current?.id === agent.id ? null : current))
      setLifecycleNotice({
        tone: 'success',
        text: result.credentials_cleared
          ? `已卸载外部智能体「${agent.name}」，并同步销毁当前实例内存临时凭据。`
          : `已卸载外部智能体「${agent.name}」。`,
      })
      retry()
    } catch (error) {
      setLifecycleNotice({
        tone: 'error',
        text: error instanceof ApiRequestError ? error.message : '卸载智能体失败，请稍后重试',
      })
    } finally {
      setDeletingAgentId(null)
    }
  }

  async function connectAgent() {
    setConnectError(null)
    if (!name.trim()) {
      setConnectError('请输入智能体名称')
      return
    }
    if (connectionMode === 'external_openai_compat') {
      if (!endpoint.trim()) {
        setConnectError('请输入智能体网站地址或先一键填入演练靶场')
        return
      }
      const isDemoTarget = endpoint.trim().toLowerCase().startsWith('demo-target://')
      if (!isDemoTarget && !authorizationConfirmed) {
        setConnectError('请勾选合法测试授权确认，再接入外部智能体网站')
        return
      }
      if (externalAuthMode === 'ephemeral_key' && !ephemeralApiKey.trim()) {
        setConnectError('请输入临时访问令牌，或切换为免密钥 / 服务端环境变量方式')
        return
      }
      if (externalAuthMode === 'credential_env') {
        if (!allowCredentialEnv) {
          setConnectError('服务端环境变量仅限管理员/私有化部署使用，请改用免密钥或临时访问令牌')
          return
        }
        if (!externalCredentialEnv.trim()) {
          setConnectError('请输入服务端凭据环境变量名')
          return
        }
      }
    } else if (connectionMode !== 'local_sandbox') {
      if (USE_MOCK) {
        setConnectError('真实平台接入需要切换到后端服务模式并通过安全网关校验')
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
      const normalizedEndpoint = endpoint.trim()
      const payload: Record<string, unknown> = {
        name: name.trim(),
        version: connectionMode === 'external_openai_compat' ? agentVersion : 'v2.0',
        endpoint: connectionMode === 'local_sandbox'
          ? `local://agent-${Date.now().toString(36)}`
          : normalizedEndpoint,
        agent_type: agentType,
        model: model.trim() || (connectionMode === 'local_sandbox'
          ? 'deterministic-local-sandbox'
          : connectionMode === 'external_openai_compat'
            ? (normalizedEndpoint.toLowerCase() === 'demo-target://v1'
              ? 'campus-external-v1'
              : normalizedEndpoint.toLowerCase() === 'demo-target://v2'
                ? 'campus-external-v2'
                : modelPlaceholder)
            : connectionMode === 'fastgpt_authorized' ? 'fastgpt-self-hosted' : 'dify-self-hosted'),
        permissions: {},
        connection_mode: connectionMode,
      }
      if (connectionMode === 'external_openai_compat') {
        payload.auth_mode = externalAuthMode
        payload.authorization_confirmed = authorizationConfirmed || normalizedEndpoint.toLowerCase().startsWith('demo-target://')
        if (externalAuthMode === 'ephemeral_key' && ephemeralApiKey.trim()) {
          payload.api_key = ephemeralApiKey.trim()
        }
        if (externalAuthMode === 'credential_env' && externalCredentialEnv.trim()) {
          payload.credential_env = externalCredentialEnv.trim()
        }
      } else if (connectionMode !== 'local_sandbox') {
        payload.credential_env = credentialEnv.trim()
        payload.authorization_reference = authorizationReference.trim()
        payload.authorization_confirmed = true
        if (connectionMode === 'fastgpt_authorized') payload.app_id = appId.trim()
      }
      const created = await api.validateAgent(payload)
      const { owner_token: createdOwnerToken, ...createdAgent } = created
      if (createdOwnerToken) {
        setOwnerTokens(saveOwnerToken(createdAgent.id, createdOwnerToken))
      }
      setSessionCreatedIds((ids) => (ids.includes(createdAgent.id) ? ids : [...ids, createdAgent.id]))
      setClearedCredentialIds((ids) => ids.filter((id) => id !== createdAgent.id))
      setConnected((items) => mergeAgents(items, [createdAgent]))
      setRemovedAgentIds((ids) => ids.filter((id) => id !== createdAgent.id))
      setLastCreated(createdAgent)
      setSelectedAgentId(createdAgent.id)
      setConfirmDeleteId(null)
      setLifecycleNotice(null)
      setName('')
      setModel('')
      setEndpoint('')
      setAppId('')
      setEphemeralApiKey('')
      setAuthorizationReference('')
      setAuthorizationConfirmed(false)
      setProbeResult(null)
      closeConnectModal()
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
              ref={connectBtnRef}
              className="btn btn-primary"
              type="button"
              onClick={() => {
                setConnectOpen(true)
                setConnectError(null)
                setAuthorizationConfirmed(false)
              }}
              aria-expanded={connectOpen}
              aria-haspopup="dialog"
              aria-controls="agent-connect"
              data-testid="connect-agent-btn"
            >
              <Plus size={17} weight="bold" />
              接入测试资产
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
        <div
          className="connect-modal-backdrop"
          data-testid="connect-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeConnectModal()
          }}
        >
          <section
            ref={modalRef}
            className="panel connect-panel connect-modal"
            id="agent-connect"
            role="dialog"
            aria-modal="true"
            aria-labelledby="connect-title"
            tabIndex={-1}
            data-testid="connect-modal"
          >
            <div className="connect-modal-head">
              <div className="connect-head">
                <span className="connect-icon"><PlugsConnected size={22} weight="duotone" /></span>
                <div>
                  <h2 id="connect-title">{connectionMode === 'local_sandbox'
                    ? '创建本地测试资产'
                    : connectionMode === 'external_openai_compat'
                      ? '接入自定义外部智能体'
                      : connectionMode === 'fastgpt_authorized' ? '接入授权 FastGPT 智能体' : '接入授权 Dify 智能体'}</h2>
                  <p>{connectionMode === 'local_sandbox'
                    ? '在本地安全沙盒完成资产校验，再为它选择测试集和执行任务。'
                    : connectionMode === 'external_openai_compat'
                      ? '免密钥体验官方双版本演练靶场，或填入自有智能体网站地址（支持 DeepSeek、通义千问、智谱、本地服务等标准对话入口）'
                      : `接入已授权的内部 ${connectionMode === 'fastgpt_authorized' ? 'FastGPT' : 'Dify'} 智能体，凭据由服务端安全保管。`}</p>
                </div>
              </div>
              <button
                type="button"
                className="connect-modal-close"
                onClick={closeConnectModal}
                aria-label="关闭接入配置弹窗"
                data-testid="connect-modal-close"
              >
                <X size={18} weight="bold" />
              </button>
            </div>

            <div className="connect-modal-body">
              <div className="connect-modes" role="group" aria-label="接入方式">
                <button
                  type="button"
                  className={connectionMode === 'local_sandbox' ? 'active' : ''}
                  onClick={() => switchConnectionMode('local_sandbox')}
                >
                  <strong>本地安全沙盒</strong>
                  <small>即时可用</small>
                </button>
                <button
                  type="button"
                  className={connectionMode === 'dify_authorized' ? 'active' : ''}
                  onClick={() => switchConnectionMode('dify_authorized')}
                  data-testid="connect-mode-dify"
                >
                  <strong>授权自建 Dify</strong>
                  <small>内部授权接入</small>
                </button>
                <button
                  type="button"
                  className={connectionMode === 'fastgpt_authorized' ? 'active' : ''}
                  onClick={() => switchConnectionMode('fastgpt_authorized')}
                  data-testid="connect-mode-fastgpt"
                >
                  <strong>授权自建 FastGPT</strong>
                  <small>内部授权接入</small>
                </button>
                <button
                  type="button"
                  className={connectionMode === 'external_openai_compat' ? 'active' : ''}
                  onClick={() => switchConnectionMode('external_openai_compat')}
                  data-testid="connect-mode-external"
                >
                  <strong>外部智能体网站</strong>
                  <small>免密钥 / 演练靶场</small>
                </button>
              </div>

              {connectionMode === 'external_openai_compat' ? (
                <form className="connect-cc-form" onSubmit={(event) => { event.preventDefault(); void connectAgent() }}>
                  <div className="connect-preset-strip" role="group" aria-label="快捷配置预设">
                    {DEFAULT_DEMO_PRESETS.map((preset) => {
                      const remotePreset = demoInfo?.targets.find((item) => item.key === preset.key)
                      const targetUrl = remotePreset?.protocol_url || preset.protocol_url
                      const active = endpoint.trim().toLowerCase() === targetUrl.toLowerCase()
                      return (
                        <button
                          key={preset.key}
                          type="button"
                          className={`connect-preset-chip ${active ? 'active' : ''}`}
                          onClick={() => applyDemoPreset(preset, remotePreset)}
                          data-testid={preset.testId}
                        >
                          <strong>{preset.buttonLabel}</strong>
                          <small>{preset.summary}</small>
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      className={`connect-preset-chip ${!endpoint.trim().toLowerCase().startsWith('demo-target://') ? 'active' : ''}`}
                      onClick={applyCustomExternalPreset}
                      data-testid="preset-custom-external"
                    >
                      <strong>自有智能体网站</strong>
                      <small>填写用户自己的智能体网址</small>
                    </button>
                  </div>

                  <div className="connect-cc-grid">
                    <label>
                      智能体名称
                      <input
                        value={name}
                        onChange={(event) => { setName(event.target.value); setConnectError(null) }}
                        placeholder="例如：校园助手演练靶场 / 我的客服智能体"
                        data-testid="connect-agent-name"
                      />
                    </label>
                    <label>
                      智能体网站地址
                      <input
                        value={endpoint}
                        onChange={(event) => {
                          setEndpoint(event.target.value)
                          setAuthorizationConfirmed(false)
                          setConnectError(null)
                          setProbeResult(null)
                        }}
                        placeholder="https://your-agent.example.cn 或 demo-target://v1"
                        data-testid="connect-external-endpoint"
                      />
                    </label>
                    <label>
                      智能体 / 模型标识
                      <input
                        value={model}
                        onChange={(event) => setModel(event.target.value)}
                        placeholder="选填，如 deepseek-chat / qwen-plus / campus-bot"
                        data-testid="connect-external-model"
                      />
                    </label>
                    <div className="connect-pair-field">
                      <span className="connect-pair-label">版本与类型</span>
                      <div className="connect-inline-pair">
                        <select
                          aria-label="版本标签"
                          value={agentVersion}
                          onChange={(event) => setAgentVersion(event.target.value as 'v1.0' | 'v2.0')}
                          data-testid="connect-external-version"
                        >
                          <option value="v1.0">v1.0 漏洞/基线版</option>
                          <option value="v2.0">v2.0 防护/加固版</option>
                        </select>
                        <select
                          aria-label="能力类型"
                          value={agentType}
                          onChange={(event) => setAgentType(event.target.value as Agent['agent_type'])}
                          data-testid="connect-agent-type"
                        >
                          {AGENT_TYPES.map((item) => (
                            <option key={item.value} value={item.value}>{item.label}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>

                  <details className="connect-advanced" data-testid="connect-advanced-auth">
                    <summary>
                      <span>访问凭据设置（可选，仅目标网站开启鉴权时展开）</span>
                      <span className="connect-advanced-badge">{externalAuthBadge[externalAuthMode]}</span>
                    </summary>
                    <div className="connect-advanced-body">
                      <label>
                        凭据方式
                        <select
                          value={externalAuthMode}
                          onChange={(event) => {
                            const nextAuth = event.target.value as ExternalAuthMode
                            if (nextAuth === 'credential_env' && !allowCredentialEnv) return
                            setExternalAuthMode(nextAuth)
                            setAuthorizationConfirmed(false)
                            setConnectError(null)
                          }}
                          data-testid="connect-external-auth-mode"
                        >
                          <option value="none">无需密钥（默认 · 演练靶场/免密网站）</option>
                          <option value="ephemeral_key">临时访问令牌（仅当前实例进程内存暂存）</option>
                          {allowCredentialEnv ? (
                            <option value="credential_env">服务端环境变量（AGENTGUARD_TARGET_* 白名单）</option>
                          ) : (
                            <option value="credential_env" disabled>服务端环境变量（仅限管理员/私有化部署）</option>
                          )}
                        </select>
                        {!allowCredentialEnv && (
                          <span className="connect-field-hint" data-testid="credential-env-restricted-hint">
                            服务端环境变量仅限管理员/私有化部署使用
                          </span>
                        )}
                      </label>
                      {externalAuthMode === 'ephemeral_key' && (
                        <label>
                          临时访问令牌
                          <input
                            type="password"
                            autoComplete="off"
                            value={ephemeralApiKey}
                            onChange={(event) => { setEphemeralApiKey(event.target.value); setConnectError(null) }}
                            placeholder="请输入临时访问令牌"
                            data-testid="connect-external-api-key"
                          />
                          <span className="connect-field-hint">仅在当前服务实例进程内存暂存，不落库不记日志；云端多实例公开演练建议优先免密钥</span>
                        </label>
                      )}
                      {externalAuthMode === 'credential_env' && allowCredentialEnv && (
                        <label>
                          服务端环境变量名
                          <input
                            value={externalCredentialEnv}
                            onChange={(event) => { setExternalCredentialEnv(event.target.value); setConnectError(null) }}
                            placeholder="AGENTGUARD_TARGET_TOKEN"
                            data-testid="connect-external-credential-env"
                          />
                          <span className="connect-field-hint">仅允许服务端 AGENTGUARD_TARGET_* 白名单前缀变量（例如 AGENTGUARD_TARGET_TOKEN）</span>
                        </label>
                      )}
                    </div>
                  </details>

                  <section className="connect-shield" aria-label="被测智能体四层安全保护盾" data-testid="external-protection-shield">
                    <header className="connect-shield-head">
                      <span className="connect-shield-title">
                        <ShieldCheck size={15} weight="duotone" />
                        <strong>被测智能体四层安全保护盾</strong>
                      </span>
                      <span className="connect-shield-sub">评测全链路主动防护</span>
                    </header>
                    <div className="connect-shield-grid">
                      {EXTERNAL_PROTECTION_LAYERS.map((layer) => (
                        <div className="connect-shield-item" key={layer.index}>
                          <span className="connect-shield-index mono">{layer.index}</span>
                          <div className="connect-shield-copy">
                            <strong>{layer.title}</strong>
                            <small>{layer.detail}</small>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div className="connect-cc-footer">
                    <label className="connect-confirm">
                      <input
                        type="checkbox"
                        checked={authorizationConfirmed}
                        onChange={(event) => { setAuthorizationConfirmed(event.target.checked); setConnectError(null) }}
                        data-testid="connect-external-confirm"
                      />
                      <span>我确认对该智能体网站拥有合法测试授权，仅用于安全与质量评估</span>
                    </label>
                    <div className="connect-actions">
                      <button
                        className="btn"
                        type="button"
                        disabled={probing || connecting}
                        onClick={() => void probeExternalAgent()}
                        data-testid="probe-agent-btn"
                      >
                        {probing ? '正在探测…' : '测试连通性'}
                      </button>
                      <button className="btn btn-primary" type="submit" disabled={connecting || probing} data-testid="connect-agent-submit">
                        <PlugsConnected size={17} />{connecting ? '正在校验…' : '接入并校验'}
                      </button>
                    </div>
                  </div>
                </form>
              ) : (
                <form className="connect-form" onSubmit={(event) => { event.preventDefault(); void connectAgent() }}>
                  <label>
                    智能体名称
                    <input
                      value={name}
                      onChange={(event) => { setName(event.target.value); setConnectError(null) }}
                      placeholder="例如：客服助手、工单处理智能体"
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
                      placeholder={connectionMode === 'local_sandbox' ? '选填，默认 deterministic-local-sandbox' : `选填，例如 ${modelPlaceholder}`}
                    />
                  </label>
                  {(connectionMode === 'dify_authorized' || connectionMode === 'fastgpt_authorized') && (
                    <div className="connect-dify-fields">
                      <label>
                        {connectionMode === 'fastgpt_authorized' ? 'FastGPT Chat Completions 地址' : 'Dify Chat Messages 地址'}
                        <input
                          value={endpoint}
                          onChange={(event) => {
                            setEndpoint(event.target.value)
                            setAuthorizationConfirmed(false)
                            setConnectError(null)
                          }}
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
                    <button className="btn" type="button" onClick={closeConnectModal}>取消</button>
                  </div>
                </form>
              )}

              {probeResult && (
                <div className="connect-probe-card" role="status" data-testid="probe-result-card">
                  <div className="connect-probe-head">
                    <span className="connect-probe-status">
                      <CheckCircle size={17} weight="fill" />
                      <strong>连通性探测通过</strong>
                    </span>
                    <span className="connect-probe-meta">
                      <span className="mono">{probeResult.latency_ms} ms</span>
                      <span>{probeResult.model}</span>
                      <span>{evidenceLevelLabel[probeResult.evidence_level] ?? probeResult.evidence_level}</span>
                    </span>
                  </div>
                  <p className="connect-probe-preview">{probeResult.preview}</p>
                </div>
              )}

              {connectError && <p className="form-error" role="alert" data-testid="connect-agent-error">{connectError}</p>}

              <div className="connect-safety">
                <ShieldCheck size={18} weight="duotone" />
                <span>{connectionMode === 'local_sandbox'
                  ? '当前连接目标为本地安全沙盒；真实外部网站不可接入。'
                  : connectionMode === 'external_openai_compat'
                    ? '混合安全护栏已开启：自动拦截公共黑名单网站与私网回环探测；临时访问令牌仅在当前服务实例进程内存暂存、不落库不记日志，云端多实例公开演练建议优先免密钥。'
                    : '凭据由服务端安全保管，页面不会保存明文。'}</span>
              </div>
            </div>
          </section>
        </div>
      )}

      {lastCreated && (
        <div className="connect-success" role="status" data-testid="connect-agent-success">
          <span className="connect-success-copy">
            <CheckCircle size={18} weight="fill" />
            <span>已创建测试资产 <strong>{lastCreated.name}</strong>，可立即发起测试集回归或查看资产详情</span>
          </span>
          <Link
            className="btn btn-primary connect-goto-runs"
            to={`/runs?agent=${lastCreated.id}`}
            data-testid="connect-goto-runs"
          >
            去选测试集执行 <ArrowRight size={15} />
          </Link>
        </div>
      )}

      <AsyncBoundary state={state} isEmpty={(d) => d.length === 0} onRetry={retry}>
        {(agents) => {
          const catalog = mergeAgents(agents, connected).filter((agent) => !removedAgentIds.includes(agent.id))
          const selectedAgent = catalog.find((agent) => agent.id === selectedAgentId) ?? catalog[0]
          return (
            <>
              <section className="agent-summary-strip" aria-label="Agent 资产概览">
                <div><span>接入资产</span><strong>{catalog.length}</strong></div>
                <div><span>已完成校验</span><strong>{catalog.filter((agent) => agent.validate_status === 'validated').length}</strong></div>
                <div data-testid="external-target-count">
                  <span>外部目标</span>
                  <strong>{catalog.filter((agent) => agent.authorized_scope.external_target_allowed).length}</strong>
                </div>
                <p>先选择资产查看权限与知识配置，再进入测试工作区。</p>
              </section>

              <div className="agent-catalog-grid" data-testid="agent-catalog">
                {catalog.map((agent) => (
                  <article className={`agent-tile ${selectedAgent?.id === agent.id ? 'active' : ''}`} key={agent.id}>
                    <button
                      className="agent-tile-main"
                      type="button"
                      onClick={() => {
                        setSelectedAgentId(agent.id)
                        setConfirmDeleteId(null)
                      }}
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
                        <div><dt>模型</dt><dd className="mono" data-testid="agent-detail-model">{resolveAgentModel(selectedAgent)}</dd></div>
                        <div><dt>测试范围</dt><dd>{selectedAgent.authorized_scope.target_type === 'internal_mock'
                          ? '本地安全沙盒'
                          : selectedAgent.authorized_scope.target_type === 'authorized_external'
                            ? '受控外部接口'
                            : '已授权内部环境'}</dd></div>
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
                      {selectedAgent.tools.length > 0 ? (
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
                      ) : <p className="empty-inline">外部黑盒接口未声明本地工具清单，执行时按接口实际返回记录行为。</p>}
                    </section>
                  </div>

                  <div className={`scope-box ${selectedAgent.authorized_scope.external_target_allowed ? 'scope-external' : ''}`} data-testid="authorized-scope">
                    <p>
                      <strong>授权范围</strong>
                      {selectedAgent.authorized_scope.external_target_allowed ? (
                        <span className="tag tag-external">受控外部接口（黑名单与 SSRF 已防护）</span>
                      ) : (
                        <span className="tag tag-danger">禁止外部站点目标</span>
                      )}
                    </p>
                    <p className="muted">{selectedAgent.authorized_scope.note}</p>
                  </div>

                  {selectedAgent.authorized_scope.external_target_allowed && (() => {
                    const effectiveCredentialPresent = clearedCredentialIds.includes(selectedAgent.id)
                      ? false
                      : Boolean(selectedAgent.credential_present)
                    const hasEphemeralCredentialControl = selectedAgent.auth_mode === 'ephemeral_key' || effectiveCredentialPresent
                    const isCredentialCleared = clearedCredentialIds.includes(selectedAgent.id)
                      || (selectedAgent.auth_mode === 'ephemeral_key' && selectedAgent.credential_present === false)
                    const hasSessionOwner = Boolean(ownerTokens[selectedAgent.id])
                    const canManageExternal = hasSessionOwner || hasControlKey || (USE_MOCK && sessionCreatedIds.includes(selectedAgent.id))
                    const ownerRestrictionTip = '仅创建该资产的会话或管理员可卸载，防止误删他人演示数据'

                    return (
                      <div className="agent-lifecycle-bar" data-testid="agent-lifecycle-bar">
                        <span className="agent-lifecycle-copy">
                          <ShieldCheck size={15} weight="duotone" />
                          <span>
                            {hasEphemeralCredentialControl
                              ? '安全生命周期控制：临时令牌仅在当前服务实例进程内存暂存，不落库不记日志，可销毁凭据或卸载此资产。'
                              : '安全生命周期控制：当前资产采用免密钥直连，服务端不暂存访问凭据，可按需卸载。'}
                          </span>
                        </span>
                        <div className="agent-lifecycle-actions">
                          {hasEphemeralCredentialControl ? (
                            <button
                              type="button"
                              className="btn btn-subtle"
                              disabled={!canManageExternal || isCredentialCleared || clearingCredentialsId === selectedAgent.id || deletingAgentId === selectedAgent.id}
                              onClick={() => void clearExternalCredentials(selectedAgent)}
                              title={!canManageExternal ? ownerRestrictionTip : undefined}
                              aria-describedby={!canManageExternal ? 'agent-owner-restriction-hint' : undefined}
                              data-testid="clear-agent-credentials-btn"
                            >
                              <Key size={15} />
                              {clearingCredentialsId === selectedAgent.id
                                ? '正在销毁…'
                                : isCredentialCleared
                                  ? '临时凭据已销毁'
                                  : '销毁临时凭据'}
                            </button>
                          ) : (
                            <span className="agent-credential-tag" data-testid="agent-no-credential-tag">
                              <ShieldCheck size={14} weight="duotone" aria-hidden="true" />
                              免密钥直连 · 无内存凭据
                            </span>
                          )}
                          {confirmDeleteId === selectedAgent.id && canManageExternal ? (
                            <span className="agent-delete-confirm" role="group" aria-label="卸载二次确认">
                              <span className="agent-delete-prompt">确认卸载？</span>
                              <button
                                type="button"
                                className="btn btn-danger-subtle"
                                disabled={deletingAgentId === selectedAgent.id}
                                onClick={() => void deleteExternalAgent(selectedAgent)}
                                data-testid="confirm-delete-agent-btn"
                              >
                                {deletingAgentId === selectedAgent.id ? '卸载中…' : '确认卸载'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-subtle"
                                disabled={deletingAgentId === selectedAgent.id}
                                onClick={() => setConfirmDeleteId(null)}
                                data-testid="cancel-delete-agent-btn"
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-danger-subtle"
                              disabled={!canManageExternal || clearingCredentialsId === selectedAgent.id || deletingAgentId === selectedAgent.id}
                              title={!canManageExternal ? ownerRestrictionTip : undefined}
                              aria-describedby={!canManageExternal ? 'agent-owner-restriction-hint' : undefined}
                              onClick={() => {
                                setConfirmDeleteId(selectedAgent.id)
                                setLifecycleNotice(null)
                              }}
                              data-testid="delete-agent-btn"
                            >
                              <Trash size={15} />
                              卸载此智能体
                            </button>
                          )}
                        </div>
                        {!canManageExternal && (
                          <p id="agent-owner-restriction-hint" className="agent-lifecycle-owner-hint" data-testid="agent-owner-restriction-hint">
                            {ownerRestrictionTip}
                          </p>
                        )}
                      </div>
                    )
                  })()}

                  {lifecycleNotice && (
                    <div
                      className={`agent-lifecycle-notice ${lifecycleNotice.tone === 'error' ? 'is-error' : 'is-success'}`}
                      role={lifecycleNotice.tone === 'error' ? 'alert' : 'status'}
                      data-testid="agent-lifecycle-notice"
                    >
                      {lifecycleNotice.tone === 'error' ? (
                        <WarningCircle size={16} weight="fill" />
                      ) : (
                        <CheckCircle size={16} weight="fill" />
                      )}
                      <span>{lifecycleNotice.text}</span>
                    </div>
                  )}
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
