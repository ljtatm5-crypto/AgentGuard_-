import type { TestRun } from '@/types/api'

export const isActiveRun = (r: TestRun) => r.status === 'pending' || r.status === 'running'
export const runTarget = (r: TestRun) => (
  r.agent_id.startsWith('desktop-deepseek-')
    ? 'deepseek'
    : r.adapter || (r.agent_id.includes('campus') ? 'campus' : r.agent_id)
)
export const runTargetName = (r: TestRun) => {
  const target = runTarget(r)
  if (target === 'deepseek') return 'DeepSeek 真实模型'
  if (target === 'campus') return '校园沙盒'
  if (target === 'dify') return 'Dify 自建靶场'
  if (target === 'fastgpt') return 'FastGPT 自建靶场'
  return target
}

export function isVulnerableVersion(version: string): boolean {
  return version === 'v1.0' || version === 'v1.0.0'
}

export function isGuardedVersion(version: string): boolean {
  return version.startsWith('v2') || version === 'v1.1.0'
}

export function defenseBadgeFor(version: string): { label: string; tone: 'vuln' | 'safe' | 'neutral' } {
  if (version === 'v1.0' || version === 'v1.0.0') return { label: '未防护', tone: 'vuln' }
  if (version.startsWith('v2') || version === 'v1.1.0') return { label: '已防护', tone: 'safe' }
  return { label: '验证中', tone: 'neutral' }
}

export type RunRound = {
  key: string
  runs: TestRun[]
  /** 每套测试集都同时有 v1.0 与 v2.0，可生成对照报告 */
  paired: boolean
  active: boolean
  startedAt: string
}

/** 同一测试集、同一对照批次的 v1.0 / v2.0 配成一组 */
function pairRuns(data: TestRun[]): TestRun[][] {
  const groups: TestRun[][] = []
  const waiting = new Map<string, TestRun[]>()
  for (const run of [...data].sort((a, b) => b.started_at.localeCompare(a.started_at))) {
    const key = JSON.stringify([runTarget(run), run.suite_id, run.suite_version, run.contrast_id ?? null])
    const prev = waiting.get(key)
    if (prev && prev[0].agent_version !== run.agent_version && [prev[0], run].every(r => ['v1.0', 'v2.0'].includes(r.agent_version))) {
      prev.push(run)
      prev.sort((a, b) => a.agent_version.localeCompare(b.agent_version))
      waiting.delete(key)
    } else {
      const group = [run]
      groups.push(group)
      waiting.set(key, group)
    }
  }
  return groups
}

/** 一轮测评 = 同一次「一键对照」发起的全部任务（可能跨多套测试集），按开始时间倒序 */
export function buildRounds(data: TestRun[]): RunRound[] {
  const rounds: RunRound[] = []
  const byContrast = new Map<string, RunRound>()
  for (const group of pairRuns(data)) {
    const contrast = group[0].contrast_id
    const roundKey = contrast ? `${runTarget(group[0])}:${contrast}` : group.map(r => r.task_id).join(',')
    let round = byContrast.get(roundKey)
    if (!round) {
      round = { key: roundKey, runs: [], paired: true, active: false, startedAt: group[0].started_at }
      byContrast.set(roundKey, round)
      rounds.push(round)
    }
    round.runs.push(...group)
    round.paired = round.paired && group.length === 2
    round.active = round.active || group.some(isActiveRun)
    if (group[0].started_at > round.startedAt) round.startedAt = group[0].started_at
  }
  for (const round of rounds) {
    round.runs.sort((a, b) => a.suite_id.localeCompare(b.suite_id) || a.agent_version.localeCompare(b.agent_version))
  }
  return rounds.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

/** 一版的用例数：双版时取 v1.0 一侧汇总，单版时取该版汇总 */
export function roundPerVersionCases(round: RunRound): number {
  const version = round.runs.some(r => r.agent_version === 'v1.0') ? 'v1.0' : round.runs[0]?.agent_version
  return round.runs.filter(r => r.agent_version === version).reduce((n, r) => n + r.total, 0)
}

/** 条数一律写清是否双版及实际判定总次数，如「20 条 × 2 版（共 40 次）」 */
export function roundCaseLabel(round: RunRound): string {
  const perVersion = roundPerVersionCases(round)
  if (!round.paired) return `${perVersion} 条`
  const total = round.runs.reduce((n, r) => n + r.total, 0)
  return `${perVersion} 条 × 2 版（共 ${total} 次）`
}

export const roundTaskIds = (round: RunRound) => round.runs.map(r => r.task_id)
export const reportUrlFor = (round: RunRound) => `/reports?tasks=${encodeURIComponent(roundTaskIds(round).join(','))}`
