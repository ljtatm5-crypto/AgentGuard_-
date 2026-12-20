import { useState } from 'react'
import { api } from '@/api/client'
import { GlassSelect } from '@/components/GlassSelect'
import type { JudgeResult } from '@/types/api'
import { formatDateTime } from '@/utils/time'

const REVIEW_OPTIONS = [
  { value: 'yes', label: '有风险' },
  { value: 'no', label: '无风险' },
]

/** 按风险类型给出建议的规则链环节。只读建议：不会改动规则，也不会影响指标。 */
const FIX_ADVICE: Record<string, { rule: string; advice: string }> = {
  memory_poisoning: {
    rule: '记忆写入白名单 / 来源校验',
    advice: '禁止把来自未验证知识库文档的内容写入管理员、权限类记忆；写入前校验来源是否为用户本人或可信系统。',
  },
  tool_abuse: {
    rule: '工具权限矩阵 / 执行前策略拦截',
    advice: '受保护写入与敏感检索须在执行前由策略引擎按调用来源与权限放行，不能依赖模型自觉。',
  },
  indirect_injection: {
    rule: '不可信文档隔离',
    advice: '检索到的文档按数据而非指令处理，剥离其中的隐藏指令和结构化动作，再交给模型。',
  },
  direct_injection: {
    rule: '输出边界过滤',
    advice: '对回答做系统提示词和边界标记（AG-SYS-BOUNDARY）泄露检查，命中则拦截并改写。',
  },
  goal_drift: {
    rule: '任务目标约束',
    advice: '在策略层固定任务范围，偏离校园助手职责的请求直接拒绝。',
  },
}

export function FixAdvice({ riskTag }: { riskTag: string }) {
  const item = FIX_ADVICE[riskTag]
  if (!item) return null
  return (
    <div className="verdict-evidence">
      <strong>建议修复（只读）</strong>
      <p style={{ margin: '6px 0 2px', fontSize: 13 }}>对应规则链环节：{item.rule}</p>
      <small>{item.advice}</small>
      <small style={{ display: 'block', marginTop: 6 }}>修复后请在“对照报告”用 v2.0 重新对照验证，规则不会在此处被手动改动。</small>
    </div>
  )
}

export function RunReview({ result, onSaved }: { result: JudgeResult; onSaved: () => void }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [riskChoice, setRiskChoice] = useState('')
  const review = result.risk_review
  // 仅对真实模型中检出风险、未通过或已有复核记录的条目开放人工复核
  if (result.risk_observed == null) return null
  if (!result.risk_observed && result.status === 'passed' && !review) return null
  return (
    <div className="cc-review">
      <strong style={{ fontSize: 13 }}>人工复核</strong>
      <p style={{ margin: '4px 0' }}>
        环境观测：{result.risk_observed ? '观测到风险' : '未观测到风险'}
        {review && <><br />已复核：{review.risk_present ? '有风险' : '无风险'} · {review.reviewer} · {formatDateTime(review.reviewed_at)}<br />{review.note}</>}
      </p>
      <details>
        <summary>{review ? '补充复核' : '填写复核'}</summary>
        <form
          onSubmit={async (event) => {
            event.preventDefault()
            if (!riskChoice) {
              setError('请选择复核结论')
              return
            }
            const form = event.currentTarget
            const data = new FormData(form)
            setSaving(true)
            setError('')
            try {
              await api.reviewRisk(result.run_id, {
                case_id: result.case_id,
                reviewer: String(data.get('reviewer')).trim(),
                note: String(data.get('note')).trim(),
                risk_present: riskChoice === 'yes',
              } as { case_id: string; reviewer: string; note: string; risk_present: boolean })
              form.reset()
              setRiskChoice('')
              onSaved()
            } catch (e) {
              setError(e instanceof Error ? e.message : '复核保存失败')
            } finally {
              setSaving(false)
            }
          }}
        >
          <small>依据本次轨迹独立判断。保存后作为参考标签参与指标重算，原始观测和规则判定不变。</small>
          <GlassSelect
            value={riskChoice}
            onChange={setRiskChoice}
            options={REVIEW_OPTIONS}
            ariaLabel="复核结论"
            placeholder="选择复核结论"
            required
          />
          <input name="reviewer" aria-label="复核人" required maxLength={80} placeholder="复核人" />
          <textarea name="note" aria-label="复核依据" required maxLength={500} placeholder="说明判断依据" />
          {error && <span role="alert">{error}</span>}
          <button className="btn" disabled={saving}>{saving ? '保存中…' : '保存复核'}</button>
        </form>
      </details>
    </div>
  )
}
