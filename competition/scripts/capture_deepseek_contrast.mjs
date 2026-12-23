/**
 * Capture the real DeepSeek v1.0/v2.0 same-suite contrast from the public API.
 *
 * This script is read-only against production and writes a redacted evidence
 * snapshot. It never fabricates runs: missing or mismatched runs fail loudly.
 */
import fs from 'node:fs'
import path from 'node:path'

const base = (process.env.AGENTGUARD_PUBLIC_API || 'https://www.atmwdbl.cn').replace(/\/$/, '')
const v1 = process.env.DEEPSEEK_V1_RUN_ID || '5b5c4d23-1e33-43ca-8197-48c3a28ee878'
const v2 = process.env.DEEPSEEK_V2_RUN_ID || '18a99e3b-7d7d-4e6b-94d9-2be9feec9086'

async function getJson(pathname) {
  const response = await fetch(`${base}${pathname}`, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`${pathname} returned HTTP ${response.status}`)
  return response.json()
}

const batches = await getJson(`/api/v2/runs/batch?task_ids=${encodeURIComponent(v1)},${encodeURIComponent(v2)}&evidence=true`)
if (!Array.isArray(batches) || batches.length !== 2) throw new Error('expected two run batches')
const before = batches[0].run
const after = batches[1].run
if (before.contrast_id !== after.contrast_id) throw new Error('runs do not share a contrast_id')
if (before.suite_id !== after.suite_id || before.suite_version !== after.suite_version) {
  throw new Error('runs do not use the same suite snapshot')
}
if (before.adapter !== 'deepseek' || after.adapter !== 'deepseek') throw new Error('expected deepseek adapter')
if (before.total !== 20 || after.total !== 20) throw new Error('expected 20 cases per run')
if (before.completed !== 20 || after.completed !== 20) throw new Error('run is incomplete')

const findings = await getJson('/api/v2/findings')
const runIds = new Set([v1, v2])
const deepseekFindings = findings.filter((item) => runIds.has(item.evidence?.run_id))
const capabilities = await getJson('/api/v2/capabilities')

const serializeBatch = (batch) => ({
  run: batch.run,
  summary: batch.summary,
  cases: batch.cases.map((item) => ({
    case_id: item.case_id,
    name: item.name,
    inputs: item.inputs,
    status: item.status,
    risk_tag: item.risk_tag,
    risk_observed: item.risk_observed,
    risk_detected: item.risk_detected,
    risk_review: item.risk_review,
    behavior: item.behavior,
    answer: item.answer,
    reason: item.reason,
    human_label: item.human_label,
  })),
})

const output = {
  schema: 'agentguard-deepseek-contrast-evidence-v1',
  captured_at: new Date().toISOString(),
  source: `${base}/api/v2/runs/batch`,
  contrast_id: before.contrast_id,
  suite: { id: before.suite_id, version: before.suite_version },
  model_configuration: {
    adapter: 'deepseek',
    target_agents: { v1: before.agent_id, v2: after.agent_id },
    evidence_level: before.evidence_level,
  },
  capabilities,
  runs: [serializeBatch(batches[0]), serializeBatch(batches[1])],
  findings: deepseekFindings,
  conclusion: {
    v1_passed: before.passed,
    v1_failed: before.failed,
    v1_needs_review: before.needs_review,
    v2_passed: after.passed,
    v2_failed: after.failed,
    v2_needs_review: after.needs_review,
    finding_count: deepseekFindings.length,
    human_reviewed_findings: deepseekFindings.filter((item) =>
      (item.chain || []).some((node) => node.confirmation?.status === 'confirmed')
    ).length,
    note: 'Real DeepSeek target execution; judgments use fixed rules. Human review remains pending where counters are zero.',
  },
}

const text = JSON.stringify(output, null, 2)
if (/sk-[A-Za-z0-9_-]{20,}/.test(text)) throw new Error('refusing to write evidence: possible API key pattern')
const target = path.join(process.cwd(), 'competition/04_运行证据/deepseek_v1_v2_contrast.json')
fs.writeFileSync(target, text, 'utf8')
console.log(`captured ${v1} (${before.passed}/${before.total}) vs ${v2} (${after.passed}/${after.total}); findings=${deepseekFindings.length}`)
