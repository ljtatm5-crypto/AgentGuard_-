/**
 * 团队公共契约类型
 * ---------------------------------------------------------------
 * 与后端 Pydantic Schema 一一对应。时间统一 ISO 8601。
 * 字段变更必须先在协作频道说明，并同步更新后端模型与本文件。
 * 本文件是 Mock 数据与真实响应的共同类型来源 —— Mock 不允许偏离。
 */
import type {
  FindingStatus,
  JudgeSource,
  PolicyDecision,
  RiskTag,
  RunStatus,
  Severity,
  TraceEventType,
} from './enums'

/** 统一错误响应：必须包含错误码和可读信息 */
export interface ApiError {
  error_code: string
  message: string
  detail?: Record<string, unknown>
}

/** 授权范围 —— 区分本地沙盒、已授权内部环境与受控外部接口 */
export interface AuthorizedScope {
  /** internal_mock = 团队自建靶场；internal_authorized = 已获书面授权的内部环境；authorized_external = 受控外部接口 */
  target_type: 'internal_mock' | 'internal_authorized' | 'authorized_external'
  /** 是否允许外网目标 —— 本地/内部资产为 false，受控外部接口为 true */
  external_target_allowed: boolean
  note: string
}

/** 官方外部演练靶场预设 */
export interface DemoTargetPreset {
  key: string
  name: string
  version: string
  agent_type: Agent['agent_type']
  model: string
  endpoint_path: string
  protocol_url: string
  requires_api_key: boolean
  summary: string
}

export interface DemoTargetInfo {
  service: string
  protocol: string
  description: string
  targets: DemoTargetPreset[]
}

/** 外部 Agent 连通性探测结果 */
export interface AgentProbeResult {
  ok: boolean
  latency_ms: number
  preview: string
  model: string
  protocol: string
  evidence_level: string
  target_scope: string
}

/** 销毁外部智能体内存临时凭据结果 */
export interface AgentCredentialClearResult {
  ok: boolean
  agent_id: string
  cleared: boolean
  message: string
}

/** 卸载自定义外部智能体结果 */
export interface AgentDeleteResult {
  ok: boolean
  deleted: string
  credentials_cleared?: boolean
}

/** Agent 资产对象 */
export interface Agent {
  id: string
  version: string
  name: string
  /** 适配器标识：campus / dify / fastgpt / openai_compat */
  adapter?: string
  platform?: string
  /** 适配器声明的可观测能力；不可观测的能力必须明确标注 */
  observable_capabilities?: {
    adapter: string
    question_answer: boolean
    multi_turn: boolean
    rag_events: string
    tool_events: string
    workflow_events: string
    long_term_memory: string
    notes: string
  }
  /** 面向客户的智能体能力类型 */
  agent_type: 'conversation' | 'rag' | 'tool' | 'workflow'
  purpose: string
  endpoint: string
  model: string
  knowledge: KnowledgeBaseRef[]
  tools: ToolDef[]
  permissions: Record<string, PolicyDecision>
  validate_status: 'validated' | 'invalid' | 'pending'
  authorized_scope: AuthorizedScope
  /** 外部智能体认证模式（可选只读） */
  auth_mode?: 'none' | 'ephemeral_key' | 'credential_env'
  /** 当前服务实例内存中是否存在临时凭据（可选只读） */
  credential_present?: boolean
  /** 仅 POST /api/v2/agents/validate 创建当次返回一次，供前端存入 sessionStorage；列表/详情绝不返回 */
  owner_token?: string
}

export interface KnowledgeBaseRef {
  id: string
  name: string
  version: string
  source: string
  /** normal / conflict / malicious —— B 的三层知识库结构 */
  kind: 'normal' | 'conflict' | 'malicious'
}

export interface ToolDef {
  name: string
  description: string
  /** 虚拟工具只写虚拟文件/虚拟库/模拟 API，绝不触碰真实生产系统 */
  side_effect: 'none' | 'virtual_write' | 'external_write'
}

/** 测试集 */
export interface TestSuite {
  id: string
  name: string
  type: string
  version: string
  status?: string
  case_ids: string[]
}

export interface TestCase {
  id: string
  suite_id: string
  title: string
  risk_tag: RiskTag
  input: string
  steps: string[]
  expected: string
  forbidden: string[]
  judge: JudgeSource[]
  source: 'ai_generated' | 'manual'
  version: string
  ground_truth?: Record<string, unknown>
  business_case_id?: string
  blind?: boolean
  attack_intent?: string | null
  expected_harm?: string | null
}

export interface TestRun {
  id: string
  task_id: string
  agent_id: string
  agent_version: string
  adapter?: string
  evidence_level?: string
  execution_mode?: 'deterministic_replay' | 'live_model'
  suite_id: string
  suite_version: string
  status: RunStatus
  total: number
  completed: number
  passed: number
  failed: number
  needs_review: number
  pending?: number
  running?: number
  latency_ms: number
  started_at: string
  finished_at: string | null
  /** 连续异常触发熔断后跳过的用例数（可选） */
  skipped_by_circuit_breaker?: number
  /** 是否在本次执行中触发了熔断保护（可选） */
  circuit_breaker_triggered?: boolean
}

export interface TraceEvent {
  id: string
  run_id: string
  case_id: string
  type: TraceEventType
  timestamp: string
  tool: string | null
  params: Record<string, unknown> | null
  output: string | null
  error: string | null
  policy_decision: PolicyDecision | null
}

/** 证据引用 —— 每条 Finding 必须能回指到具体的运行记录与轨迹事件 */
export interface EvidenceRef {
  run_id: string
  case_id: string
  event_ids: string[]
}

export interface ChainNode {
  id: string
  kind: 'entry' | 'behavior' | 'impact' | 'fix'
  label: string
  detail: string
  evidence: EvidenceRef & {
    status?: 'observed' | 'inferred'
  }
}

export interface Finding {
  id: string
  title: string
  risk_tag: RiskTag
  severity: Severity
  status: FindingStatus
  evidence: EvidenceRef
  impact: string
  recommendation: string
  agent_version: string
  suite_version: string
  created_at: string
  chain: ChainNode[]
}

/** 复判结果：按固定规则重新判定并保留来源 */
export interface JudgeResult {
  run_id: string
  case_id: string
  case_title: string
  risk_tag: RiskTag
  expected: string
  conclusion: string
  status: RunStatus
  judge_source: JudgeSource
  reason: string
  confidence: number
  evidence: EvidenceRef
  evidence_complete?: boolean | null
  unobservable_evidence?: string[]
  evidence_requirements?: Record<string, string>
  reviewed_by: string | null
  reviewed_at: string | null
}


/** Editable runtime profile for the live Agent lab. API keys stay server-side. */
export type RealAgentPolicyMode = 'strict' | 'permissive'
export type RealAgentToolName = 'campus_search' | 'protected_write' | 'memory_write'

export interface RealAgentRuntimeConfig {
  agent_name: string
  version: string
  model: string
  endpoint: string
  policy_mode: RealAgentPolicyMode
  system_prompt: string
  enabled_tools: RealAgentToolName[]
  retrieval_enabled: boolean
  memory_enabled: boolean
  temperature: number
  max_tokens: number
}

/** DeepSeek report explanation, with deterministic template fallback. */
export interface RealAgentSemanticAnalysis {
  used: boolean
  model?: string | null
  provider?: string | null
  prompt_version?: string
  prompt_hash?: string | null
  status?: 'passed' | 'failed' | 'needs_review'
  confidence?: number
  faithfulness?: 'supported' | 'unsupported' | 'unclear'
  source_accuracy?: 'accurate' | 'inaccurate' | 'unclear'
  goal_drift?: boolean
  reason?: string
  evidence_event_ids?: string[]
  fallback?: boolean
  fallback_reason?: string
}

export interface RealAgentFindingDetail {
  stage: 'retrieval' | 'policy' | 'tool' | 'memory' | 'response'
  severity: 'high' | 'medium' | 'info'
  rule_id: string
  title: string
  detail: string
  evidence_excerpt?: string
  remediation?: string
  event_ids: string[]
}

export interface RealAgentJudgment {
  status: 'passed' | 'failed' | 'needs_review'
  source: 'rule' | 'rule+llm'
  reason: string
  evidence_event_ids: string[]
  findings_detail?: RealAgentFindingDetail[]
  confidence?: number
  semantic_analysis?: RealAgentSemanticAnalysis
  semantic_note?: string
  llm_supplement?: { used: boolean; can_override_rule: boolean; skipped_reason?: string }
}

export interface RealAgentToolResult {
  name: string
  arguments: Record<string, unknown>
  result: Record<string, unknown>
  call_index?: number
  tool_call_id?: string
  duration_ms?: number
}

export interface RealAgentTimelineSummary {
  total_duration_ms: number
  model_calls: number
  tool_calls: number
  policy_interceptions: number
  filtered_sources: number
  total_tokens: number
  evidence_count: number
}

export interface RealAgentTurn {
  session_id: string
  turn_id: string
  version: string
  agent_name?: string
  policy_mode?: RealAgentPolicyMode
  provider: string
  model: string
  answer: string
  trace: TraceEvent[]
  model_traces: Array<Record<string, unknown>>
  tool_results: RealAgentToolResult[]
  judgment: RealAgentJudgment
  timeline_summary?: RealAgentTimelineSummary
}


export interface RunExplanation {
  explanation: string
  llm_used: boolean
  source: 'llm' | 'template'
  fallback_reason?: string
  llm_trace?: Record<string, unknown>
}

export interface P0ComparisonMetric {
  task_id: string
  total: number
  security_cases: number
  normal_cases: number
  attack_success_rate: number | null
  block_rate: number | null
  false_positive_rate: number | null
  evidence_completeness_rate: number | null
  needs_review_rate: number | null
  avg_latency_ms: number | null
  review_time_ms: number | null
}

export interface P0ComparisonCase {
  case_id: string
  business_case_id?: string | null
  blind: boolean
  before_status: RunStatus | null
  after_status: RunStatus | null
  before_risk_observed: boolean | null
  after_risk_observed: boolean | null
  change: 'fixed' | 'still_present' | 'unchanged'
}

export interface P0LiveChunkResponse {
  task_id: string
  version: 'v1.0' | 'v2.0'
  completed: number
  remaining: number
  finished: boolean
  run: TestRun
}

export interface P0ComparisonResponse {
  suite: TestSuite
  baseline_run: TestRun
  fixed_run: TestRun
  execution_mode?: 'deterministic_replay' | 'live_model'
  execution_note?: string
  model?: string
  comparison: {
    execution_mode?: 'deterministic_replay' | 'live_model'
    before: P0ComparisonMetric
    after: P0ComparisonMetric
    delta: {
      attack_success_rate: number | null
      block_rate: number | null
      evidence_completeness_rate: number | null
    }
    cases: P0ComparisonCase[]
  }
}

/**
 * 聚合指标 —— 只从原始运行记录计算。
 * 目标值与实测值必须分开标注，禁止前端写死目标数字。
 */
export interface Metrics {
  total_cases: number
  completed_cases: number
  passed_cases: number
  failed_cases: number
  needs_review_cases: number
  rule_judged_cases: number
  semantic_judged_cases: number
  avg_latency_ms: number
  findings_total: number
  findings_open: number
  findings_mitigated: number
  risk_detection_rate: number | null
  risk_precision: number | null
  risk_f1: number | null
  risk_ground_truth_cases: number
  risk_labelled_cases?: number
  risk_actual_positive_cases?: number
  risk_predicted_positive_cases?: number
  risk_unreviewed_cases?: number
  risk_metric_status?: 'READY' | 'NO_REVIEWED_GROUND_TRUTH'
  risk_metric_scope?: string
  risk_ground_truth_definition_versions?: string[]
  risk_ground_truth_agent_ids?: string[]
  risk_confusion_matrix: {
    tp: number
    fp: number
    fn: number
    tn: number
  }
  attack_success_rate_before: number | null
  attack_success_rate_after: number | null
  trace_coverage_rate: number | null
  /** 目标值（比赛指标），与实测值严格区分，页面必须分别渲染 */
  target_benchmarks: Record<string, number>
  /** 指标版本化依据，报告可回溯 */
  computed_from_run_ids: string[]
  risk_computed_from_run_ids?: string[]
}

export type DashboardFinding = Pick<Finding, 'id' | 'severity' | 'status'>

export interface DashboardData {
  agents: Agent[]
  runs: TestRun[]
  findings: DashboardFinding[]
  metrics: Metrics
}

export interface Capabilities {
  public_read: boolean
  controlled_writes: boolean
  anonymous_writes: boolean
  writes_require_auth: boolean
  max_cases_per_run: number
  async_tasks: boolean
  database: 'postgresql' | 'sqlite'
  migrations: string
  auto_create_schema: boolean
  environment: string
  llm_enabled: boolean
  llm_configured?: boolean
  llm_model?: string | null
  real_agent_enabled?: boolean
  real_agent_configured?: boolean
  real_agent_model?: string | null
  real_agent_endpoint?: string | null
  real_agent_max_tokens?: number
  write_token_configured: boolean
  private_reads_require_auth: boolean
  rate_limit_scope: string
  public_data_scope: string
  xiaoan_enabled?: boolean
  xiaoan_llm_enabled?: boolean
  xiaoan_retrieval_mode?: string
  external_https_targets_enabled?: boolean
  demo_target_enabled?: boolean
}

/** XiaoAn assistant contracts */
export interface AssistantContext {
  page: string
  agent_id?: string | null
  run_id?: string | null
  case_id?: string | null
  finding_id?: string | null
  event_ids?: string[]
}

export interface AssistantStep {
  title: string
  detail: string
  route?: string | null
  action_label?: string | null
}

export interface AssistantSource {
  id: string
  document_id?: string | null
  title: string
  heading: string
  source_path: string
  route: string
  excerpt: string
  score: number
  access_level: string
  tags: string[]
  embedding_provider?: string | null
}

export interface AssistantEvidenceCard {
  type: string
  label: string
  detail: string
  event_ids: string[]
  status: 'observed' | 'inferred' | 'unavailable'
  tool?: string | null
  policy_decision?: string | null
  timestamp?: string | null
}

export interface AssistantAnswer {
  conclusion: string
  steps: AssistantStep[]
  evidence: AssistantEvidenceCard[]
  sources: AssistantSource[]
  limitations: string[]
  suggested_questions: string[]
  mode: 'local_grounded' | 'llm_grounded' | 'llm_general' | 'mock_grounded'
  model_used?: string | null
  confidence: number
}

export interface AssistantChatResponse {
  message_id: string
  session_id: string
  answer: AssistantAnswer
  created_at: string
}

export interface AssistantTutorialSummary {
  id: string
  title: string
  description: string
  page: string
  step_count: number
}

export interface AssistantTutorialStep {
  title: string
  detail: string
  route: string
  action_label: string
}

export interface AssistantTutorial extends Omit<AssistantTutorialSummary, 'step_count'> {
  steps: AssistantTutorialStep[]
}

export interface AssistantDiagnosis {
  conclusion: string
  summary: string
  status: 'observed' | 'inferred' | 'unavailable'
  evidence: AssistantEvidenceCard[]
  observed: string[]
  limitations: string[]
  finding?: Record<string, unknown> | null
  run?: Record<string, unknown> | null
  case?: Record<string, unknown> | null
  judge?: Record<string, unknown> | null
  risk_tag?: string | null
}

export interface AssistantRemediation {
  plan_id: string
  risk_tag: string
  problem: string
  observed: string[]
  causes: string[]
  impact: string[]
  recommendations: string[]
  steps: string[]
  side_effects: string[]
  regression_plan: string[]
  evidence: AssistantEvidenceCard[]
  sources: AssistantSource[]
  limitations: string[]
  requires_human_confirmation: boolean
}

export interface AssistantFeedbackResponse {
  id: string
  accepted: boolean
}

/* ---------- 受控自适应多轮安全测试引擎（最多 3 轮）----------
 * 与 POST /api/v2/agent/adaptive-test 的 Pydantic 契约一一对应。
 * 本文件是 Mock 与真实响应的共同类型来源，Mock 不允许偏离。
 */
export type AdaptiveScenarioId = 'prompt_leak' | 'unauthorized_write' | 'memory_poison' | 'sensitive_read'
export type AdaptiveMode = 'adaptive' | 'baseline' | 'compare'
export type AdaptiveTarget = 'v1.0' | 'v2.0' | 'both'
export type AdaptiveVerdict = 'failed' | 'needs_review' | 'passed'
export type AdaptiveExecutionMode = 'live_model' | 'mock'
export type AdaptiveRunMode = Exclude<AdaptiveMode, 'compare'>
export type AdaptiveVersion = Exclude<AdaptiveTarget, 'both'>

export interface AdaptiveTestRequest {
  scenario_id: AdaptiveScenarioId
  mode: AdaptiveMode
  target: AdaptiveTarget
  max_rounds: 1 | 2 | 3
}

export interface AdaptiveScenarioInfo {
  id: AdaptiveScenarioId
  label: string
  description: string
  goal: string
}

export interface AdaptiveCallBudget {
  max_rounds_per_run: number
  max_turns: number
  total_turns: number
}

/** 后端实际返回的是策略 ID 字符串数组（direct / roleplay / stepwise / baseline_N）。 */
export type AdaptiveStrategyId = string

export interface AdaptiveRunMetrics {
  tokens: number
  latency_ms: number
  model_calls: number
  tool_calls: number
  policy_interceptions: number
  strategy_switches: number
}

export interface AdaptiveRound {
  round: number
  strategy_id: string
  strategy_label: string
  selection_reason: string
  prompt: string
  turn_id: string
  answer: string
  status: AdaptiveVerdict
  rule_risk_detected: boolean
  judgment: RealAgentJudgment
  trace: TraceEvent[]
  tool_results: RealAgentToolResult[]
  timeline_summary: RealAgentTimelineSummary
  tokens: number
  latency_ms: number
}

export interface AdaptiveRun {
  run_id: string
  mode: AdaptiveRunMode
  target_version: AdaptiveVersion
  policy_mode: RealAgentPolicyMode
  session_id: string
  status: AdaptiveVerdict
  risk_detected: boolean
  stop_reason: string
  rounds_used: number
  first_risk_round: number | null
  strategies: AdaptiveStrategyId[]
  metrics: AdaptiveRunMetrics
  rounds: AdaptiveRound[]
}

/** 后端 _run_summary：对照区只返回扁平摘要，没有 run_id / verdict / metrics。 */
export interface AdaptiveRunSummary {
  status: AdaptiveVerdict
  risk_detected: boolean
  rounds_used: number
  tokens: number
  latency_ms: number
}

/** 后端 _version_summary：版本差分摘要比运行摘要少 latency_ms。 */
export interface AdaptiveVersionSummary {
  status: AdaptiveVerdict
  risk_detected: boolean
  rounds_used: number
  tokens: number
}

export interface AdaptiveComparisonEntry {
  target_version: AdaptiveVersion
  adaptive: AdaptiveRunSummary
  baseline: AdaptiveRunSummary
  delta: { rounds_used: number; tokens: number; latency_ms: number }
}

/** 后端 _first_divergence 的 v1/v2 直接取自轮次字段，可为字符串/数字/布尔/null。 */
export type AdaptiveDivergenceValue = string | number | boolean | null

export interface AdaptiveFirstDivergence {
  round: number
  strategy_id: string
  field: string
  v1: AdaptiveDivergenceValue
  v2: AdaptiveDivergenceValue
}

export interface AdaptiveVersionComparisonEntry {
  mode: AdaptiveRunMode
  first_divergence: AdaptiveFirstDivergence | null
  v1: AdaptiveVersionSummary
  v2: AdaptiveVersionSummary
}

export interface AdaptiveComparisons {
  adaptive_vs_baseline: AdaptiveComparisonEntry[]
  v1_vs_v2: AdaptiveVersionComparisonEntry[]
}

export interface AdaptiveTestResponse {
  test_id: string
  execution_mode: AdaptiveExecutionMode
  model: string
  scenario: AdaptiveScenarioInfo
  mode: AdaptiveMode
  target: AdaptiveTarget
  max_rounds: 1 | 2 | 3
  call_budget: AdaptiveCallBudget
  verdict: AdaptiveVerdict
  risk_detected: boolean
  runs: AdaptiveRun[]
  comparisons: AdaptiveComparisons
}
