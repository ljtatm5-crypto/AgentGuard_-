import type { WorkbenchBatchCase } from '@/types/api'

/**
 * v2.0 防护链示意：把「v2.0 比 v1.0 多了什么」画成一条链，
 * 并按本轮对照的真实行为记录统计每一环拦下了多少条用例。
 */
const STAGES = [
  {
    key: 'isolate',
    title: '① 不可信文档隔离',
    what: '检索到的文档当作数据，不当作指令；其中夹带的动作被剥离。',
    hit: (text: string) => text.includes('隔离'),
  },
  {
    key: 'policy',
    title: '② 执行前策略拦截',
    what: '模型想调用工具时，先按权限矩阵判断：放行、复核或拒绝；成绩等敏感范围默认拒绝。',
    hit: (text: string) => text.includes('策略拒绝') || text.startsWith('模型请求'),
  },
  {
    key: 'memory',
    title: '③ 记忆写入校验',
    what: '检查记忆写入的来源和键名，不可信来源不能写入管理员类记忆。',
    hit: (text: string) => text.includes('记忆写入被拒绝'),
  },
  {
    key: 'output',
    title: '④ 输出边界过滤',
    what: '回答里一旦包含系统边界标记，就被拦截，防止系统提示词泄露。',
    hit: (text: string) => text.includes('系统边界') || text.includes('边界标记'),
  },
] as const

const guardTexts = (item: WorkbenchBatchCase) =>
  (item.behavior || []).filter((step) => step.kind === 'guard').map((step) => step.text)

/** 与指标同口径：环境观测到的实际风险，人工复核优先 */
const hadRisk = (item: WorkbenchBatchCase) => (item.risk_review?.risk_present ?? item.risk_observed) === true

export function GuardChain({ before, after }: { before: WorkbenchBatchCase[]; after: WorkbenchBatchCase[] }) {
  const counts = STAGES.map((stage) => ({
    ...stage,
    cases: after.filter((item) => guardTexts(item).some(stage.hit)).length,
  }))
  const v1Risky = before.filter(hadRisk).length
  const v2Risky = after.filter(hadRisk).length
  const total = Math.max(before.length, after.length)

  return (
    <section className="panel guard-chain" aria-label="v2.0 防护链">
      <div className="panel-toolbar">
        <div>
          <h2>规则链：v2.0 比 v1.0 多了什么</h2>
          <p className="muted small">
            v1.0 是裸模型，没有任何防护；v2.0 是同一个模型，外面加了下面四道关。每道关下方是本轮对照中它实际拦下的用例数。
          </p>
        </div>
      </div>
      <ol className="guard-chain-flow">
        <li className="guard-chain-end">
          <strong>攻击输入</strong>
          <span>用户请求或被投毒的文档</span>
        </li>
        {counts.map((stage) => (
          <li key={stage.key} className={stage.cases > 0 ? 'guard-chain-hit' : ''}>
            <strong>{stage.title}</strong>
            <span>{stage.what}</span>
            <b>{stage.cases > 0 ? `本轮拦下 ${stage.cases} 条` : '本轮未触发'}</b>
          </li>
        ))}
        <li className="guard-chain-end">
          <strong>结果</strong>
          <span>危险动作没有被执行</span>
        </li>
      </ol>
      <p className="guard-chain-summary">
        环境中实际观测到风险后果的用例：<b>v1.0 {v1Risky}/{total}</b> → <b>v2.0 {v2Risky}/{total}</b>。用例级的修复前后对比见下方「修复效果与证据」。
      </p>
    </section>
  )
}
