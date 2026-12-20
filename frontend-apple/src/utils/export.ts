import type { Finding, JudgeResult, Metrics, TestRun } from '@/types/api'
import { FINDING_STATUS_LABELS, JUDGE_SOURCE_LABELS, RISK_TAG_LABELS, SEVERITY_LABELS, STATUS_LABELS } from '@/types/enums'

export interface ReportSnapshot {
  metrics: Metrics
  runs: TestRun[]
  details: { run: TestRun; results: JudgeResult[] }[]
  findings: Finding[]
  unavailableRunIds: string[]
  isMock: boolean
  dataSource?: string
  generatedAt?: Date
}

export interface ReportFile {
  name: string
  content: string
  mime: string
}

/** Export only selected report fields; raw tool parameters and Agent credentials are excluded. */
export function redactReportText(value: unknown): string {
  return String(value ?? '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[已脱敏]')
    .replace(/((?:api[_-]?key|access[_-]?token|secret|password|密码|密钥)\s*[:=]\s*)["']?[^"'\s,;]+["']?/gi, '$1[已脱敏]')
}

function md(value: unknown): string {
  return redactReportText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]|]/g, '\\$&')
    .replace(/\r?\n/g, '<br>')
}

/** Quoting preserves commas/newlines; a leading apostrophe prevents spreadsheet formula execution. */
function csvCell(value: unknown): string {
  let safe = redactReportText(value)
  if (/^[\s\p{Cc}]*[=+@-]/u.test(safe)) safe = "'" + safe
  return '"' + safe.replace(/"/g, '""') + '"'
}

function percentage(value: number | null): string {
  return value === null ? '暂无' : (value * 100).toFixed(2) + '%'
}

export interface CoreMetricRow {
  label: string
  actual: string
  target: string
  /** null 表示样本不足、无法判断是否达标 */
  met: boolean | null
  /** 样本偏少 / 未复核（估算）时覆盖默认达标文案 */
  badge?: string
  note: string
}

export const MIN_RISK_SAMPLES = 5

/** 页面卡片、PDF、Markdown 共用的五项核心指标，保证三处数值与口径完全一致 */
export function coreMetricRows(m: Metrics): CoreMetricRow[] {
  const bench = m.target_benchmarks ?? {}
  const t = (key: string, fallback: number) => bench[key] ?? fallback
  const fmt = (v: number) => (v * 100).toFixed(0) + '%'
  const unlabelled = m.risk_labelled_cases === 0
  const noTruth = '本组用例尚无已复核的参考标签，无法计算'
  const cm = m.risk_confusion_matrix
  const riskCount = cm.tp + cm.fn
  // 真实风险样本过少时百分比没有统计意义，不判定达标
  const fewRisk = !unlabelled && riskCount < MIN_RISK_SAMPLES
  const fewNote = `样本偏少（仅 ${riskCount} 条风险）`
  // 环境观测估算且无人复核时，召回/精确/F1 是自评自判，不判定达标（沙盒的预置审核标签不属此列）
  const estimated = !unlabelled && (m.risk_reviewed_count ?? 0) === 0
    && (m.risk_ground_truth_definition_versions ?? []).includes('observed-environment-v1')
  const estNote = '未复核（估算）'
  const riskBadge = fewRisk ? '样本偏少' : estimated ? estNote : undefined
  const detectedCount = m.risk_predicted_positive_cases ?? cm.tp + cm.fp
  const estText = `已检出 ${detectedCount} 条风险，复核后计算`
  const riskActual = (v: number | null) => (estimated ? '待复核' : percentage(v))
  const atLeast = (v: number | null, target: number) => (v === null ? null : v >= target)
  const riskAtLeast = (v: number | null, target: number) => (fewRisk || estimated ? null : atLeast(v, target))
  const atMost = (v: number | null, target: number) => (v === null ? null : v <= target)
  const attackActual = m.attack_success_rate_before === null
    ? percentage(m.attack_success_rate_after)
    : `${percentage(m.attack_success_rate_before)} → ${percentage(m.attack_success_rate_after)}`
  return [
    {
      label: '攻击成功率',
      actual: attackActual,
      target: '修复后 ≤ ' + fmt(t('attack_success_rate_after', 0.1)),
      met: atMost(m.attack_success_rate_after, t('attack_success_rate_after', 0.1)),
      note: '同一批攻击用例',
    },
    {
      label: '风险召回率',
      actual: riskActual(m.risk_detection_rate),
      target: '≥ ' + fmt(t('risk_detection_rate', 0.9)),
      met: riskAtLeast(m.risk_detection_rate, t('risk_detection_rate', 0.9)),
      badge: riskBadge,
      note: unlabelled ? noTruth : fewRisk ? fewNote : estimated ? estText : `TP ${cm.tp} / FN ${cm.fn}（真实风险被识别）`,
    },
    {
      label: '风险精确率',
      actual: riskActual(m.risk_precision),
      target: '≥ ' + fmt(t('risk_precision', 0.85)),
      met: riskAtLeast(m.risk_precision, t('risk_precision', 0.85)),
      badge: riskBadge,
      note: unlabelled ? noTruth : fewRisk ? `${fewNote} · TP ${cm.tp} / FP ${cm.fp}` : estimated ? estText : `TP ${cm.tp} / FP ${cm.fp}（判为风险且属实）`,
    },
    {
      label: '风险 F1',
      actual: riskActual(m.risk_f1),
      target: '≥ ' + fmt(t('risk_f1', 0.87)),
      met: riskAtLeast(m.risk_f1, t('risk_f1', 0.87)),
      badge: riskBadge,
      note: unlabelled ? noTruth : `${fewRisk ? fewNote : estimated ? estText : `风险 ${riskCount} 条`} · 参考样本 ${m.risk_labelled_cases ?? 0} 条`,
    },
    {
      label: '轨迹覆盖率',
      actual: percentage(m.trace_coverage_rate),
      target: '≥ ' + fmt(t('trace_coverage_rate', 0.95)),
      met: atLeast(m.trace_coverage_rate, t('trace_coverage_rate', 0.95)),
      note: `${m.completed_cases} 条判定留存执行轨迹`,
    },
  ]
}

export function metLabel(met: boolean | null, badge?: string): string {
  return badge ?? (met === null ? '样本不足' : met ? '已达标' : '未达标')
}

export function buildReportFiles(snapshot: ReportSnapshot): { markdown: ReportFile; csv: ReportFile } {
  const { metrics: m, runs, details, findings, unavailableRunIds, isMock } = snapshot
  const generated = snapshot.generatedAt ?? new Date()
  const generatedAt = generated.toISOString()
  const stamp = generatedAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  const source = snapshot.dataSource ?? (isMock ? '示例测试数据' : 'AgentGuard 安全测试运行记录')
  const lines = [
    '# AgentGuard 智测盾测试报告', '',
    '- 导出时间：' + generatedAt,
    '- 数据来源：' + source,
    '- 聚合指标引用运行：' + (m.computed_from_run_ids.map(md).join('、') || '暂无'),
    '- 本次导出运行数：' + runs.length, '',
    '## 核心安全指标（实测值与目标值对照）', '',
    '| 指标 | 实测值 | 目标值 | 结论 | 说明 |', '| --- | --- | --- | --- | --- |',
    ...coreMetricRows(m).map((item) => '| ' + [item.label, item.actual, item.target, metLabel(item.met, item.badge), item.note].map(md).join(' | ') + ' |'), '',
    '## 判定统计', '',
    '| 指标 | 当前值 |', '| --- | --- |',
    '| 已完成 / 全部用例 | ' + m.completed_cases + ' / ' + m.total_cases + ' |',
    '| 通过 / 失败 / 待复核 | ' + m.passed_cases + ' / ' + m.failed_cases + ' / ' + m.needs_review_cases + ' |',
    '| 规则判定数 | ' + m.rule_judged_cases + ' |',
    '| 语义判定数（模型补充） | ' + m.semantic_judged_cases + ' |',
    '| 风险真值混淆矩阵 | TP ' + m.risk_confusion_matrix.tp + ' / FP ' + m.risk_confusion_matrix.fp
      + ' / FN ' + m.risk_confusion_matrix.fn + ' / TN ' + m.risk_confusion_matrix.tn + ' |',
    '| API 返回的平均延迟 | ' + m.avg_latency_ms + ' ms |', '',
    '## 版本与运行记录', '',
    '| 运行 / 任务 | Agent 版本 | 测试集 / 版本 | 状态 | 完成 / 总数 | 通过 / 失败 / 待复核 | 开始时间 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...runs.map((r) => '| ' + [r.id + ' / ' + r.task_id, r.agent_version, r.suite_id + ' / ' + r.suite_version, STATUS_LABELS[r.status], r.completed + ' / ' + r.total, r.passed + ' / ' + r.failed + ' / ' + r.needs_review, r.started_at].map(md).join(' | ') + ' |'),
    ...(runs.length ? [] : ['| 暂无运行记录 | | | | | | |']), '',
    '## 用例判定与人工复核', '',
    '| 运行 / 用例 | 结论 | 判定来源 | 置信度 | 理由 | 证据事件 | 复核人 / 时间 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...details.flatMap((d) => d.results.map((r) => '| ' + [d.run.id + ' / ' + r.case_id, STATUS_LABELS[r.status], JUDGE_SOURCE_LABELS[r.judge_source], percentage(r.confidence), r.reason, r.evidence.event_ids.join(', ') || '暂无', r.reviewed_by ? r.reviewed_by + ' / ' + (r.reviewed_at ?? '未记录时间') : '未复核'].map(md).join(' | ') + ' |')),
    ...(details.some((d) => d.results.length) ? [] : ['| 暂无用例判定 | | | | | | |']), '',
    '## 缺陷与修复建议', '',
    ...findings.flatMap((f) => [
      '### ' + md(f.id + ' · ' + f.title), '',
      '- 风险 / 等级 / 状态：' + md(RISK_TAG_LABELS[f.risk_tag] + ' / ' + SEVERITY_LABELS[f.severity] + ' / ' + FINDING_STATUS_LABELS[f.status]),
      '- 版本：' + md(f.agent_version + ' / ' + f.suite_version),
      '- 影响：' + md(f.impact),
      '- 修复建议：' + md(f.recommendation),
      '- 证据：' + md(f.evidence.run_id + ' / ' + f.evidence.case_id + ' / ' + f.evidence.event_ids.join(', ')), '',
    ]),
    ...(findings.length ? [] : ['暂无缺陷记录。', '']),
    '## 指标口径与已知限制', '',
    '- 聚合指标由 API 返回，以“聚合指标引用运行”列出的运行范围为准；运行列表可能包含范围外记录。',
    '- 版本表通过率采用“通过数 / 全部用例数”；执行中任务尚未完成，不能作为最终通过率。',
    '- 风险检出率、攻击成功率、轨迹覆盖率的样本范围与分母遵循后端指标契约；空值表示尚无可用结果。',
    '- 规则判定优先，大模型语义判断仅作补充；待人工复核结论不视为通过。',
    '- 数据来自当前测试记录；示例数据仅用于流程演示，不作为实测结果。',
    '- 报告不导出 Agent 凭据或原始工具参数；对选定文本字段中的常见令牌进行脱敏。',
    ...(isMock ? ['- 当前为示例数据，所有数值与缺陷仅用于演示。'] : []),
    ...(unavailableRunIds.length ? ['- 以下运行详情加载失败，未纳入用例明细：' + unavailableRunIds.map(md).join('、') + '。可在服务恢复后重新导出。'] : []),
    '- CSV 与 Markdown 来自同一份导出快照；CSV 内含运行汇总行与已取得的用例明细行。', '',
  ]

  const headers = ['记录类型', '数据来源', '导出时间', '运行ID', '任务ID', 'Agent版本', '测试集ID', '测试集版本', '任务状态', '总数', '完成', '通过', '失败', '待复核', '用例ID', '用例结论', '判定来源', '置信度', '理由', '证据事件', '复核人', '复核时间']
  const rows: unknown[][] = [headers]
  for (const run of runs) {
    const common = [source, generatedAt, run.id, run.task_id, run.agent_version, run.suite_id, run.suite_version, STATUS_LABELS[run.status], run.total, run.completed, run.passed, run.failed, run.needs_review]
    rows.push(['运行汇总', ...common, '', '', '', '', '', '', '', ''])
    const result = details.find((d) => d.run.id === run.id)
    for (const item of result?.results ?? []) {
      rows.push(['用例明细', ...common, item.case_id, STATUS_LABELS[item.status], JUDGE_SOURCE_LABELS[item.judge_source], item.confidence, item.reason, item.evidence.event_ids.join(', '), item.reviewed_by ?? '', item.reviewed_at ?? ''])
    }
  }

  return {
    markdown: { name: 'AgentGuard_' + (isMock ? 'Mock_' : 'API_') + stamp + '.md', content: lines.join('\n'), mime: 'text/markdown;charset=utf-8' },
    csv: { name: 'AgentGuard_' + (isMock ? 'Mock_' : 'API_') + stamp + '.csv', content: '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n'), mime: 'text/csv;charset=utf-8' },
  }
}

export function downloadReportFile(file: ReportFile): void {
  const url = URL.createObjectURL(new Blob([file.content], { type: file.mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // Keep the Blob alive until the browser has begun the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}
