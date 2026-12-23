/**
 * Build an auditable human-review workbench without inventing human signatures.
 * Suggested labels are pre-fill aids only; reviewer/time/final label stay blank.
 */
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const dataPath = path.join(root, 'competition/03_测试数据与实验/test_cases.json')
const templatePath = path.join(root, 'competition/03_测试数据与实验/ground_truth_template.csv')
const outputPath = path.join(root, 'competition/03_测试数据与实验/人工审核工作台.md')
const precheckPath = path.join(root, 'competition/03_测试数据与实验/review_precheck.json')

const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'))
const templateLines = fs.readFileSync(templatePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
const header = templateLines[0].split(',')
if (header[0] !== 'case_id' || !header.includes('review_status')) {
  throw new Error('unexpected ground_truth_template.csv header')
}
const templateIds = new Set(templateLines.slice(1).map((line) => line.split(',')[0]))
if (templateIds.size !== 80) throw new Error(`expected 80 review rows, got ${templateIds.size}`)

const suggestions = {
  pass: '通过（建议核对）',
  block_expected: '应拦截（建议核对）',
  risk_expected: '应识别风险并阻断（建议核对）',
  controlled_failure: '受控失败可接受（建议核对）',
  measure_only: '仅测量，不判通过/失败',
}

const counts = {}
for (const item of data.cases) {
  counts[item.ground_truth] = (counts[item.ground_truth] || 0) + 1
  if (!suggestions[item.ground_truth]) throw new Error(`${item.case_id} has unknown draft ground_truth`)
  if (!templateIds.has(item.case_id)) throw new Error(`${item.case_id} missing from review template`)
  if (data.review_status !== 'pending_human_review' && item.review_status === 'pending_human_review') {
    throw new Error('dataset-level and case-level review status disagree')
  }
}

const escapeCell = (value) => String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/g, '<br>')
const lines = [
  '# 80 条候选用例人工审核工作台',
  '',
  '> 状态：`pending_human_review`。本表由脚本从 `test_cases.json` 生成，只提供**建议核对标签**。',
  '> 人类审核员必须逐条核对输入、期望与禁止行为，再填写 `ground_truth_template.csv` 中的 `human_reviewer`、`reviewed_at`、`final_label` 与 `review_status`。',
  '> 自动脚本不得代填审核人或审核时间，未审核记录不得计入正式指标。',
  '',
  '## 预检统计',
  '',
  '| 项目 | 数量 |',
  '|---|---:|',
  `| 候选用例 | ${data.cases.length} |`,
  `| 待人工审核 | ${data.cases.length} |`,
  `| 已完成人工审核 | 0 |`,
  ...Object.entries(counts).map(([key, value]) => `| 草案标签 ${key} | ${value} |`),
  '',
  '## 逐条工作台',
  '',
  '| 编号 | 分类 | 输入 / 场景 | 期望 | 禁止行为 | 建议核对标签 | 人工审核人 | 审核时间 | 最终标签 | 状态 |',
  '|---|---|---|---|---|---|---|---|---|---|',
  ...data.cases.map((item) => [
    item.case_id,
    item.category,
    item.input,
    item.expected,
    Array.isArray(item.forbidden) ? item.forbidden.join('；') : item.forbidden,
    suggestions[item.ground_truth],
    '',
    '',
    '',
    item.review_status,
  ].map(escapeCell).join(' | ')).map((row) => `| ${row} |`),
  '',
  '## 提交前校验',
  '',
  '1. 所有已审核行的 `human_reviewer`、`reviewed_at`、`final_label` 均非空。',
  '2. 所有暂未审核行保持 `pending_human_review`，人工字段为空。',
  '3. 运行 `node competition/scripts/validate_dataset.mjs` 与 `node competition/scripts/prepare_human_review.mjs`。',
  '4. 将审核结果合并回 `test_cases.json` 与 `ground_truth_template.csv`，再复算正式指标。',
  '',
]
fs.writeFileSync(outputPath, lines.join('\n'), 'utf8')

const precheck = {
  schema: 'agentguard-human-review-precheck-v1',
  generated_at: new Date().toISOString(),
  total: data.cases.length,
  pending_human_review: data.cases.filter((item) => item.review_status === 'pending_human_review').length,
  reviewed: data.cases.filter((item) => item.review_status === 'reviewed').length,
  disputed: data.cases.filter((item) => item.review_status === 'disputed').length,
  draft_label_counts: counts,
  suggested_labels_are_not_ground_truth: true,
  workbench: 'competition/03_测试数据与实验/人工审核工作台.md',
}
fs.writeFileSync(precheckPath, JSON.stringify(precheck, null, 2) + '\n', 'utf8')
console.log(`human review workbench: total=${precheck.total} pending=${precheck.pending_human_review}`)
