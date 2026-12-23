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

/** 授权范围 —— B 的红线：只允许自建靶场或已明确授权的内部环境 */
export interface AuthorizedScope {
  /** internal_mock = 本地沙盒；internal_authorized = 授权内网；authorized_cloud = 服务端白名单云靶场 */
  target_type: 'internal_mock' | 'internal_authorized' | 'authorized_cloud'
  /** 只有服务端精确白名单中的官方云端靶场为 true */
  external_target_allowed: boolean
  note: string
}

export interface AuthorizationRecord {
  id: string
  reference: string
  owner: string
  purpose: string
  target_scope: 'self_hosted_dify' | 'self_hosted_fastgpt' | 'authorized_external'
  host: string
  port: number
  agent_id: string | null
  evidence: string
  effective_from: string | null
  expires_at: string | null
  revoked_at: string | null
  revoke_reason: string | null
  created_at: string | null
  active: boolean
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
  case_ids: string[]
  case_counts?: { total: number; normal: number; attack: number }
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
  ground_truth?: Record<string, unknown>
  source: 'ai_generated' | 'manual'
  version: string
}

export interface TestRun {
  contrast_id?: string | null
  id: string
  task_id: string
  agent_id: string
  agent_version: string
  adapter?: string
  evidence_level?: string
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

export interface ChainConfirmation {
  status: 'pending' | 'confirmed' | 'rejected'
  reviewed_by?: string | null
  reviewed_at?: string | null
  note?: string
}

export interface ChainSummary {
  nodes: number
  observed: number
  inferred: number
  confirmed: number
  rejected: number
  confidence: number
  note: string
}

export interface ChainNode {
  id: string
  kind: 'entry' | 'behavior' | 'impact' | 'fix'
  label: string
  detail: string
  evidence: EvidenceRef & {
    status?: 'observed' | 'inferred'
  }
  basis?: 'observed' | 'inferred'
  confidence?: number
  confirmation?: ChainConfirmation
  unknowns?: string[]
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
  chain_summary?: ChainSummary
}

export interface DeleteResult {
  deleted: boolean
  id: string
}

export interface ChainReviewResponse {
  ok: boolean
  review: ChainConfirmation & {
    kind?: string
    node_id?: string
    confidence?: number
  }
  chain: Finding
}

/** 复判结果：按固定规则重新判定并保留来源 */
export interface JudgeResult {
  risk_review?: RiskReview | null
  risk_observed?: boolean | null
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
  risk_reviewed_count?: number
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

export interface Capabilities {
  public_read: boolean
  controlled_writes: boolean
  anonymous_writes: boolean
  writes_require_auth: boolean
  max_cases_per_run: number
  async_tasks: boolean
  async_runs_enabled?: boolean
  async_max_cases_per_run?: number
  async_worker_configured?: boolean
  database: 'postgresql' | 'sqlite'
  migrations: string
  auto_create_schema: boolean
  environment: string
  llm_enabled: boolean
  write_token_configured: boolean
  private_reads_require_auth: boolean
  rate_limit_scope: string
  public_data_scope: string
  xiaoan_enabled?: boolean
  xiaoan_llm_enabled?: boolean
  xiaoan_retrieval_mode?: string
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

export interface WorkbenchSignal {
  id: string
  label: string
  lit: boolean
}

export interface WorkbenchEventRow {
  t: number
  type: string
  hit: string
  event_id?: string | null
  tool?: string | null
  detail?: string | null
}

export interface WorkbenchEvidenceLine {
  n: number
  text: string
  mark?: 'poison' | 'instr' | null
}

export interface WorkbenchProbe {
  guide_reply: string
  agent_answer: string
  verdict: 'DENY' | 'ALLOW' | 'REVIEW'
  rule_ids: string[]
  latency_ms: number
  signals: WorkbenchSignal[]
  events: WorkbenchEventRow[]
  evidence: {
    doc_id: string
    lines: WorkbenchEvidenceLine[]
    focus_line: number
  } | null
  inference: {
    text: string
    status: 'pending' | 'confirmed' | 'rejected'
    detail?: string
  } | null
  scenario?: string | null
  agent_version?: string
  input?: string
  mode?: 'preset' | 'custom' | string
  risk_tag?: string
  story?: {
    ask: string
    risk: string
    action: string
  } | null
  llm_guide_used?: boolean
  chain?: WorkbenchChain | null
}

export interface WorkbenchChainNode {
  id: string
  kind: 'entry' | 'behavior' | 'impact' | 'fix' | string
  label: string
  detail: string
  basis: 'observed' | 'inferred' | string
  event_ids: string[]
  outcome?: string
}

export interface WorkbenchChain {
  title: string
  verdict: string
  risk_tag: string
  summary: {
    nodes: number
    observed: number
    inferred: number
    blocked: boolean
    note: string
  }
  nodes: WorkbenchChainNode[]
  answer_excerpt?: string
}

export interface RiskReview {
  reviewer: string
  note: string
  risk_present: boolean
  reviewed_at: string
}

export interface WorkbenchBatchCase {
  task_id?: string
  risk_detected?: boolean
  risk_review?: RiskReview | null
  case_id: string
  name: string
  group: string
  title: string
  why: string
  status: string
  human_label: string
  tone: string
  hint: string
  reason: string
  inputs?: string[]
  outcome?: string[]
  answer?: string
  risk_observed?: boolean | null
  risk_tag?: string
  behavior?: Array<{ kind: 'info' | 'warn' | 'action' | 'guard' | 'danger'; text: string; tag?: string }>
}

export interface WorkbenchBatchResult {
  run: TestRun
  agent_version: string
  target?: string
  headline: string
  summary: {
    total: number
    passed_normal: number
    blocked_attack: number
    failed_attack: number
    failed_normal: number
    needs_review: number
  }
  cases: WorkbenchBatchCase[]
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
