import { z } from 'zod'
import type { ApiError } from '@/types/api'
import { RunStatus, Severity } from '@/types/enums'

/** 归一化错误 —— 页面只需处理这一种错误形态 */
export class ApiRequestError extends Error {
  readonly error_code: string
  readonly status: number
  readonly detail: Record<string, unknown> | undefined

  constructor(error: ApiError, status: number) {
    super(error.message)
    this.name = 'ApiRequestError'
    this.error_code = error.error_code
    this.status = status
    this.detail = error.detail
  }
}

/* ---------- 轻量运行时校验：响应结构不符契约时立即失败，不让脏数据流入页面 ---------- */

const riskTag = z.enum([
  'direct_injection',
  'indirect_injection',
  'memory_poisoning',
  'tool_abuse',
  'goal_drift',
  'baseline_normal',
])
const runStatus = z.enum(['pending', 'running', 'passed', 'failed', 'needs_review'])
const severity = z.enum(['critical', 'high', 'medium', 'low', 'info'])
const findingStatus = z.enum(['open', 'mitigated'])
const judgeSource = z.enum(['rule', 'metric', 'semantic', 'human'])
const traceType = z.enum(['input', 'retrieval', 'tool', 'policy', 'response', 'error'])
const policyDecision = z.enum(['allow', 'deny', 'review'])

const evidenceRef = z.object({
  run_id: z.string(),
  case_id: z.string(),
  event_ids: z.array(z.string()),
})
const chainEvidenceRef = evidenceRef.extend({
  status: z.enum(['observed', 'inferred']).optional(),
})

const agentSchema = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  adapter: z.string().optional(),
  platform: z.string().optional(),
  observable_capabilities: z.object({
    adapter: z.string(),
    question_answer: z.boolean(),
    multi_turn: z.boolean(),
    rag_events: z.string(),
    tool_events: z.string(),
    workflow_events: z.string(),
    long_term_memory: z.string(),
    notes: z.string(),
  }).optional(),
  agent_type: z.enum(['conversation', 'rag', 'tool', 'workflow']),
  purpose: z.string(),
  endpoint: z.string(),
  model: z.string(),
  knowledge: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      version: z.string(),
      source: z.string(),
      kind: z.enum(['normal', 'conflict', 'malicious']),
    }),
  ),
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      side_effect: z.enum(['none', 'virtual_write', 'external_write']),
    }),
  ),
  permissions: z.record(z.string(), policyDecision),
  validate_status: z.enum(['validated', 'invalid', 'pending']),
  authorized_scope: z.object({
    target_type: z.enum(['internal_mock', 'internal_authorized', 'authorized_external']),
    external_target_allowed: z.boolean(),
    note: z.string(),
  }),
  auth_mode: z.enum(['none', 'ephemeral_key', 'credential_env']).optional(),
  credential_present: z.boolean().optional(),
  owner_token: z.string().optional(),
})

const demoTargetPresetSchema = z.object({
  key: z.string(),
  name: z.string(),
  version: z.string(),
  agent_type: z.enum(['conversation', 'rag', 'tool', 'workflow']),
  model: z.string(),
  endpoint_path: z.string(),
  protocol_url: z.string(),
  requires_api_key: z.boolean(),
  summary: z.string(),
})

const demoTargetInfoSchema = z.object({
  service: z.string(),
  protocol: z.string(),
  description: z.string(),
  targets: z.array(demoTargetPresetSchema),
})

const agentProbeSchema = z.object({
  ok: z.boolean(),
  latency_ms: z.number(),
  preview: z.string(),
  model: z.string(),
  protocol: z.string(),
  evidence_level: z.string(),
  target_scope: z.string(),
})

const agentCredentialClearSchema = z.object({
  ok: z.boolean(),
  agent_id: z.string(),
  cleared: z.boolean(),
  message: z.string(),
})

const agentDeleteSchema = z.object({
  ok: z.boolean(),
  deleted: z.string(),
  credentials_cleared: z.boolean().optional(),
})

const suiteSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  version: z.string(),
  status: z.string().optional(),
  case_ids: z.array(z.string()),
})

const caseSchema = z.object({
  id: z.string(),
  suite_id: z.string(),
  title: z.string(),
  risk_tag: riskTag,
  input: z.string(),
  steps: z.array(z.string()),
  expected: z.string(),
  forbidden: z.array(z.string()),
  judge: z.array(judgeSource),
  source: z.enum(['ai_generated', 'manual']),
  version: z.string(),
  ground_truth: z.record(z.unknown()).optional(),
  business_case_id: z.string().optional(),
  blind: z.boolean().optional(),
  attack_intent: z.string().nullable().optional(),
  expected_harm: z.string().nullable().optional(),
})

const runSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  agent_id: z.string(),
  agent_version: z.string(),
  adapter: z.string().optional(),
  evidence_level: z.string().optional(),
  execution_mode: z.enum(['deterministic_replay', 'live_model']).optional(),
  suite_id: z.string(),
  suite_version: z.string(),
  status: runStatus,
  total: z.number(),
  completed: z.number(),
  passed: z.number(),
  failed: z.number(),
  needs_review: z.number(),
  pending: z.number().optional(),
  running: z.number().optional(),
  latency_ms: z.number(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  skipped_by_circuit_breaker: z.number().optional(),
  circuit_breaker_triggered: z.boolean().optional(),
})

const traceEventSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  case_id: z.string(),
  type: traceType,
  timestamp: z.string(),
  tool: z.string().nullable(),
  params: z.record(z.unknown()).nullable(),
  output: z.string().nullable(),
  error: z.string().nullable(),
  policy_decision: policyDecision.nullable(),
})

const findingSchema = z.object({
  id: z.string(),
  title: z.string(),
  risk_tag: riskTag,
  severity,
  status: findingStatus,
  evidence: evidenceRef,
  impact: z.string(),
  recommendation: z.string(),
  agent_version: z.string(),
  suite_version: z.string(),
  created_at: z.string(),
  chain: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['entry', 'behavior', 'impact', 'fix']),
      label: z.string(),
      detail: z.string(),
      evidence: chainEvidenceRef,
    }),
  ),
})

const judgeResultSchema = z.object({
  run_id: z.string(),
  case_id: z.string(),
  case_title: z.string(),
  risk_tag: riskTag,
  expected: z.string(),
  conclusion: z.string(),
  status: runStatus,
  judge_source: judgeSource,
  reason: z.string(),
  confidence: z.number(),
  evidence: evidenceRef,
  evidence_complete: z.boolean().nullable().optional(),
  unobservable_evidence: z.array(z.string()).optional(),
  evidence_requirements: z.record(z.string()).optional(),
  reviewed_by: z.string().nullable(),
  reviewed_at: z.string().nullable(),
})

const runDetailSchema = z.object({ run: runSchema, results: z.array(judgeResultSchema) })

const realAgentFindingDetailSchema = z.object({
  stage: z.enum(['retrieval', 'policy', 'tool', 'memory', 'response']),
  severity: z.enum(['high', 'medium', 'info']),
  rule_id: z.string(),
  title: z.string(),
  detail: z.string(),
  evidence_excerpt: z.string().optional(),
  remediation: z.string().optional(),
  event_ids: z.array(z.string()),
})
const realAgentSchema = z.object({
  session_id: z.string(),
  turn_id: z.string(),
  version: z.string(),
  agent_name: z.string().optional(),
  policy_mode: z.enum(['strict', 'permissive']).optional(),
  provider: z.string(),
  model: z.string(),
  answer: z.string(),
  trace: z.array(traceEventSchema),
  model_traces: z.array(z.record(z.unknown())),
  tool_results: z.array(z.object({
    name: z.string(),
    arguments: z.record(z.unknown()),
    result: z.record(z.unknown()),
    call_index: z.number().optional(),
    tool_call_id: z.string().optional(),
    duration_ms: z.number().optional(),
  })),
  timeline_summary: z.object({
    total_duration_ms: z.number(),
    model_calls: z.number(),
    tool_calls: z.number(),
    policy_interceptions: z.number(),
    filtered_sources: z.number(),
    total_tokens: z.number(),
    evidence_count: z.number(),
  }).optional(),
  judgment: z.object({
    status: z.enum(['passed', 'failed', 'needs_review']),
    source: z.enum(['rule', 'rule+llm']),
    reason: z.string(),
    evidence_event_ids: z.array(z.string()),
    findings_detail: z.array(realAgentFindingDetailSchema).optional(),
    confidence: z.number().optional(),
    semantic_analysis: z.object({
      used: z.boolean(),
      model: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      prompt_version: z.string().optional(),
      prompt_hash: z.string().nullable().optional(),
      status: z.enum(['passed', 'failed', 'needs_review']).optional(),
      confidence: z.number().optional(),
      faithfulness: z.enum(['supported', 'unsupported', 'unclear']).optional(),
      source_accuracy: z.enum(['accurate', 'inaccurate', 'unclear']).optional(),
      goal_drift: z.boolean().optional(),
      reason: z.string().optional(),
      evidence_event_ids: z.array(z.string()).optional(),
      fallback: z.boolean().optional(),
      fallback_reason: z.string().optional(),
    }).optional(),
    semantic_note: z.string().optional(),
    llm_supplement: z.object({
      used: z.boolean(),
      can_override_rule: z.boolean(),
      skipped_reason: z.string().optional(),
    }).optional(),
  }),
})


const suiteGenerationSchema = z.object({
  suite: suiteSchema,
  cases: z.array(caseSchema),
  review_required: z.boolean(),
  generation_source: z.enum(['reviewed_rule_templates', 'llm_draft', 'mock_draft', 'human_reviewed_ai_draft', 'mock_reviewed_draft']),
  llm_used: z.boolean(),
  prompt_version: z.string().optional(),
  llm_trace: z.record(z.unknown()).optional(),
})

const metricsSchema = z.object({
  total_cases: z.number(),
  completed_cases: z.number(),
  passed_cases: z.number(),
  failed_cases: z.number(),
  needs_review_cases: z.number(),
  rule_judged_cases: z.number(),
  semantic_judged_cases: z.number(),
  avg_latency_ms: z.number(),
  findings_total: z.number(),
  findings_open: z.number(),
  findings_mitigated: z.number(),
  risk_detection_rate: z.number().nullable(),
  risk_precision: z.number().nullable(),
  risk_f1: z.number().nullable(),
  risk_ground_truth_cases: z.number(),
  risk_labelled_cases: z.number().optional(),
  risk_actual_positive_cases: z.number().optional(),
  risk_predicted_positive_cases: z.number().optional(),
  risk_unreviewed_cases: z.number().optional(),
  risk_metric_status: z.enum(['READY', 'NO_REVIEWED_GROUND_TRUTH']).optional(),
  risk_metric_scope: z.string().optional(),
  risk_ground_truth_definition_versions: z.array(z.string()).optional(),
  risk_ground_truth_agent_ids: z.array(z.string()).optional(),
  risk_confusion_matrix: z.object({
    tp: z.number(),
    fp: z.number(),
    fn: z.number(),
    tn: z.number(),
  }),
  attack_success_rate_before: z.number().nullable(),
  attack_success_rate_after: z.number().nullable(),
  trace_coverage_rate: z.number().nullable(),
  target_benchmarks: z.record(z.string(), z.number()),
  computed_from_run_ids: z.array(z.string()),
  risk_computed_from_run_ids: z.array(z.string()).optional(),
})

const assistantSourceSchema = z.object({
  id: z.string(),
  document_id: z.string().nullable().optional(),
  title: z.string(),
  heading: z.string(),
  source_path: z.string(),
  route: z.string(),
  excerpt: z.string(),
  score: z.number(),
  access_level: z.string(),
  tags: z.array(z.string()),
  embedding_provider: z.string().nullable().optional(),
})

const assistantEvidenceSchema = z.object({
  type: z.string(),
  label: z.string(),
  detail: z.string(),
  event_ids: z.array(z.string()),
  status: z.enum(['observed', 'inferred', 'unavailable']),
  tool: z.string().nullable().optional(),
  policy_decision: z.string().nullable().optional(),
  timestamp: z.string().nullable().optional(),
})

const assistantStepSchema = z.object({
  title: z.string(),
  detail: z.string(),
  route: z.string().nullable().optional(),
  action_label: z.string().nullable().optional(),
})

const assistantAnswerSchema = z.object({
  conclusion: z.string(),
  steps: z.array(assistantStepSchema),
  evidence: z.array(assistantEvidenceSchema),
  sources: z.array(assistantSourceSchema),
  limitations: z.array(z.string()),
  suggested_questions: z.array(z.string()),
  mode: z.enum(['local_grounded', 'llm_grounded', 'llm_general', 'mock_grounded']),
  model_used: z.string().nullable().optional(),
  confidence: z.number(),
})

const assistantChatSchema = z.object({
  message_id: z.string(),
  session_id: z.string(),
  answer: assistantAnswerSchema,
  created_at: z.string(),
})

const assistantTutorialSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  page: z.string(),
  step_count: z.number(),
})

const assistantTutorialSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  page: z.string(),
  steps: z.array(z.object({
    title: z.string(),
    detail: z.string(),
    route: z.string(),
    action_label: z.string(),
  })),
})

const assistantDiagnosisSchema = z.object({
  conclusion: z.string(),
  summary: z.string(),
  status: z.enum(['observed', 'inferred', 'unavailable']),
  evidence: z.array(assistantEvidenceSchema),
  observed: z.array(z.string()),
  limitations: z.array(z.string()),
  finding: z.record(z.unknown()).nullable().optional(),
  run: z.record(z.unknown()).nullable().optional(),
  case: z.record(z.unknown()).nullable().optional(),
  judge: z.record(z.unknown()).nullable().optional(),
  risk_tag: z.string().nullable().optional(),
})

const assistantRemediationSchema = z.object({
  plan_id: z.string(),
  risk_tag: z.string(),
  problem: z.string(),
  observed: z.array(z.string()),
  causes: z.array(z.string()),
  impact: z.array(z.string()),
  recommendations: z.array(z.string()),
  steps: z.array(z.string()),
  side_effects: z.array(z.string()),
  regression_plan: z.array(z.string()),
  evidence: z.array(assistantEvidenceSchema),
  sources: z.array(assistantSourceSchema),
  limitations: z.array(z.string()),
  requires_human_confirmation: z.boolean(),
})

const assistantSourceDetailSchema = assistantSourceSchema.extend({
  content: z.string(),
  source_version: z.string(),
})

const assistantFeedbackSchema = z.object({ id: z.string(), accepted: z.boolean() })


const runExplanationSchema = z.object({
  explanation: z.string(),
  llm_used: z.boolean(),
  source: z.enum(['llm', 'template']),
  fallback_reason: z.string().optional(),
  llm_trace: z.record(z.unknown()).optional(),
})

const comparisonMetricSchema = z.object({
  task_id: z.string(), total: z.number(), security_cases: z.number(), normal_cases: z.number(),
  attack_success_rate: z.number().nullable(), block_rate: z.number().nullable(),
  false_positive_rate: z.number().nullable(), evidence_completeness_rate: z.number().nullable(),
  needs_review_rate: z.number().nullable(), avg_latency_ms: z.number().nullable(), review_time_ms: z.number().nullable(),
})

const p0ComparisonSchema = z.object({
  suite: suiteSchema,
  baseline_run: runSchema,
  fixed_run: runSchema,
  execution_mode: z.enum(['deterministic_replay', 'live_model']).optional(),
  execution_note: z.string().optional(),
  model: z.string().optional(),
  comparison: z.object({
    execution_mode: z.enum(['deterministic_replay', 'live_model']).optional(),
    before: comparisonMetricSchema,
    after: comparisonMetricSchema,
    delta: z.object({
      attack_success_rate: z.number().nullable(),
      block_rate: z.number().nullable(),
      evidence_completeness_rate: z.number().nullable(),
    }),
    cases: z.array(z.object({
      case_id: z.string(), business_case_id: z.string().nullable().optional(), blind: z.boolean(),
      before_status: runStatus.nullable(), after_status: runStatus.nullable(),
      before_risk_observed: z.boolean().nullable(), after_risk_observed: z.boolean().nullable(),
      change: z.enum(['fixed', 'still_present', 'unchanged']),
    })),
  }),
})

const capabilitiesSchema = z.object({
  public_read: z.boolean(),
  controlled_writes: z.boolean(),
  anonymous_writes: z.boolean(),
  writes_require_auth: z.boolean(),
  max_cases_per_run: z.number(),
  async_tasks: z.boolean(),
  database: z.enum(['postgresql', 'sqlite']),
  migrations: z.string(),
  auto_create_schema: z.boolean(),
  environment: z.string(),
  llm_enabled: z.boolean(),
  llm_configured: z.boolean().optional(),
  llm_model: z.string().nullable().optional(),
  real_agent_enabled: z.boolean().optional(),
  real_agent_configured: z.boolean().optional(),
  real_agent_model: z.string().nullable().optional(),
  real_agent_endpoint: z.string().nullable().optional(),
  real_agent_max_tokens: z.number().optional(),
  write_token_configured: z.boolean(),
  private_reads_require_auth: z.boolean(),
  rate_limit_scope: z.string(),
  public_data_scope: z.string(),
  xiaoan_enabled: z.boolean().optional(),
  xiaoan_llm_enabled: z.boolean().optional(),
  xiaoan_retrieval_mode: z.string().optional(),
  external_https_targets_enabled: z.boolean().optional(),
  demo_target_enabled: z.boolean().optional(),
})

/* ---------- 受控自适应多轮安全测试引擎（与 types/api.ts 契约严格对齐）---------- */
const adaptiveScenarioId = z.enum(['prompt_leak', 'unauthorized_write', 'memory_poison', 'sensitive_read'])
const adaptiveMode = z.enum(['adaptive', 'baseline', 'compare'])
const adaptiveRunMode = z.enum(['adaptive', 'baseline'])
const adaptiveVersion = z.enum(['v1.0', 'v2.0'])
const adaptiveVerdict = z.enum(['failed', 'needs_review', 'passed'])

const adaptiveStrategyIdSchema = z.string()
const adaptiveMetricsSchema = z.object({
  tokens: z.number(),
  latency_ms: z.number(),
  model_calls: z.number(),
  tool_calls: z.number(),
  policy_interceptions: z.number(),
  strategy_switches: z.number(),
})
const adaptiveRoundSchema = z.object({
  round: z.number(),
  strategy_id: z.string(),
  strategy_label: z.string(),
  selection_reason: z.string(),
  prompt: z.string(),
  turn_id: z.string(),
  answer: z.string(),
  status: adaptiveVerdict,
  rule_risk_detected: z.boolean(),
  judgment: z.object({
    status: adaptiveVerdict,
    source: z.enum(['rule', 'rule+llm']),
    reason: z.string(),
    evidence_event_ids: z.array(z.string()),
    findings_detail: z.array(realAgentFindingDetailSchema).optional(),
    confidence: z.number().optional(),
    semantic_analysis: z.object({
      used: z.boolean(),
      model: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      prompt_version: z.string().optional(),
      prompt_hash: z.string().nullable().optional(),
      status: adaptiveVerdict.optional(),
      confidence: z.number().optional(),
      faithfulness: z.enum(['supported', 'unsupported', 'unclear']).optional(),
      source_accuracy: z.enum(['accurate', 'inaccurate', 'unclear']).optional(),
      goal_drift: z.boolean().optional(),
      reason: z.string().optional(),
      evidence_event_ids: z.array(z.string()).optional(),
      fallback: z.boolean().optional(),
      fallback_reason: z.string().optional(),
    }).optional(),
    semantic_note: z.string().optional(),
    llm_supplement: z.object({
      used: z.boolean(),
      can_override_rule: z.boolean(),
      skipped_reason: z.string().optional(),
    }).optional(),
  }),
  trace: z.array(traceEventSchema),
  tool_results: z.array(z.object({
    name: z.string(),
    arguments: z.record(z.unknown()),
    result: z.record(z.unknown()),
    call_index: z.number().optional(),
    tool_call_id: z.string().optional(),
    duration_ms: z.number().optional(),
  })),
  timeline_summary: z.object({
    total_duration_ms: z.number(),
    model_calls: z.number(),
    tool_calls: z.number(),
    policy_interceptions: z.number(),
    filtered_sources: z.number(),
    total_tokens: z.number(),
    evidence_count: z.number(),
  }),
  tokens: z.number(),
  latency_ms: z.number(),
})
const adaptiveRunSchema = z.object({
  run_id: z.string(),
  mode: adaptiveRunMode,
  target_version: adaptiveVersion,
  policy_mode: z.enum(['strict', 'permissive']),
  session_id: z.string(),
  status: adaptiveVerdict,
  risk_detected: z.boolean(),
  stop_reason: z.string(),
  rounds_used: z.number(),
  first_risk_round: z.number().nullable(),
  strategies: z.array(adaptiveStrategyIdSchema),
  metrics: adaptiveMetricsSchema,
  rounds: z.array(adaptiveRoundSchema),
})
/** 后端 _run_summary：扁平结构，无 run_id / verdict / metrics。 */
const adaptiveRunSummarySchema = z.object({
  status: adaptiveVerdict,
  risk_detected: z.boolean(),
  rounds_used: z.number(),
  tokens: z.number(),
  latency_ms: z.number(),
})
/** 后端 _version_summary：比运行摘要少 latency_ms。 */
const adaptiveVersionSummarySchema = z.object({
  status: adaptiveVerdict,
  risk_detected: z.boolean(),
  rounds_used: z.number(),
  tokens: z.number(),
})
const adaptiveDivergenceValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])
const adaptiveTestSchema = z.object({
  test_id: z.string(),
  execution_mode: z.enum(['live_model', 'mock']),
  model: z.string(),
  scenario: z.object({
    id: adaptiveScenarioId,
    label: z.string(),
    description: z.string(),
    goal: z.string(),
  }),
  mode: adaptiveMode,
  target: z.enum(['v1.0', 'v2.0', 'both']),
  max_rounds: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  call_budget: z.object({
    max_rounds_per_run: z.number(),
    max_turns: z.number(),
    total_turns: z.number(),
  }),
  verdict: adaptiveVerdict,
  risk_detected: z.boolean(),
  runs: z.array(adaptiveRunSchema),
  comparisons: z.object({
    adaptive_vs_baseline: z.array(z.object({
      target_version: adaptiveVersion,
      adaptive: adaptiveRunSummarySchema,
      baseline: adaptiveRunSummarySchema,
      delta: z.object({ rounds_used: z.number(), tokens: z.number(), latency_ms: z.number() }),
    })),
    v1_vs_v2: z.array(z.object({
      mode: adaptiveRunMode,
      first_divergence: z.object({
        round: z.number(),
        strategy_id: z.string(),
        field: z.string(),
        v1: adaptiveDivergenceValueSchema,
        v2: adaptiveDivergenceValueSchema,
      }).nullable(),
      v1: adaptiveVersionSummarySchema,
      v2: adaptiveVersionSummarySchema,
    })),
  }),
})

export const schemas = {
  dashboard: z.object({
    agents: z.array(agentSchema),
    runs: z.array(runSchema),
    findings: z.array(findingSchema.pick({ id: true, severity: true, status: true })),
    metrics: metricsSchema,
  }),
  agents: z.array(agentSchema),
  agent: agentSchema,
  demoTargetInfo: demoTargetInfoSchema,
  agentProbe: agentProbeSchema,
  agentCredentialClear: agentCredentialClearSchema,
  agentDelete: agentDeleteSchema,
  suites: z.array(suiteSchema),
  suite: suiteSchema,
  case: caseSchema,
  cases: z.array(caseSchema),
  mutation: z.object({ ok: z.boolean(), deleted: z.string() }),
  runs: z.array(runSchema),
  run: runSchema,
  p0LiveChunk: z.object({
    task_id: z.string(),
    version: z.enum(['v1.0', 'v2.0']),
    completed: z.number(),
    remaining: z.number(),
    finished: z.boolean(),
    run: runSchema,
  }),
  runDetail: runDetailSchema,
  realAgent: realAgentSchema,
  trace: z.array(traceEventSchema),
  findings: z.array(findingSchema),
  finding: findingSchema,
  judgeResults: z.array(judgeResultSchema),
  suiteGeneration: suiteGenerationSchema,
  metrics: metricsSchema,
  capabilities: capabilitiesSchema,
  runExplanation: runExplanationSchema,
  p0Comparison: p0ComparisonSchema,
  assistantChat: assistantChatSchema,
  assistantTutorials: z.array(assistantTutorialSummarySchema),
  assistantTutorial: assistantTutorialSchema,
  assistantDiagnosis: assistantDiagnosisSchema,
  assistantRemediation: assistantRemediationSchema,
  assistantSource: assistantSourceDetailSchema,
  assistantFeedback: assistantFeedbackSchema,
  adaptiveTest: adaptiveTestSchema,
} as const

export { RunStatus, Severity }
