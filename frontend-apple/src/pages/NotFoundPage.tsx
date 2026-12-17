import { Link, useLocation } from 'react-router-dom'
import { ArrowLeft, Compass, WarningCircle } from '@phosphor-icons/react'

const SUGGESTIONS = [
  { to: '/overview', label: '总览', hint: '查看测试统计、通过率与最近执行任务' },
  { to: '/agents', label: 'Agent 工作台', hint: '资产总览、实时攻防与七阶段证据链' },
  { to: '/test-suites', label: '测试集', hint: '查看 20 条 P0 审核用例与 AI 候选生成' },
  { to: '/reports', label: '对照评测', hint: '查看双版本指标、20 条用例矩阵与七阶段 Diff' },
  { to: '/findings', label: '攻击链路', hint: '查看攻击链节点、缺陷证据与回指定位' },
]

/**
 * 404 页面
 * ---------------------------------------------------------------
 * 之前的 `*` 路由直接重定向到 /overview，非法地址会被静默吞掉，
 * 用户无法区分「链接输错」和「页面加载失败」。这里显式给出 404 与可用入口。
 *
 * 注意：GitHub Pages 把 index.html 复制为 404.html，因此深层链接（/runs/run-001）
 * 仍由 SPA 正常解析；只有真正不匹配的路由才会落到本页。
 */
export default function NotFoundPage() {
  const { pathname } = useLocation()

  return (
    <div className="notfound-page" data-testid="notfound-page">
      <section className="panel notfound-card">
        <span className="notfound-badge">
          <WarningCircle size={20} weight="duotone" aria-hidden="true" />
          404
        </span>
        <h1>没有找到这个页面</h1>
        <p className="page-desc">
          地址 <code className="mono">{pathname}</code> 不在当前工作空间的导航范围内。
          可能是链接已变更，或手动输入的路径有误。
        </p>

        <div className="notfound-actions">
          <Link className="btn btn-primary" to="/overview" data-testid="notfound-home">
            <ArrowLeft size={17} aria-hidden="true" />返回总览
          </Link>
          <Link className="btn" to="/agents?tab=live">
            <Compass size={17} aria-hidden="true" />去调试测试 Agent
          </Link>
        </div>

        <h2>可以前往</h2>
        <ul className="notfound-links">
          {SUGGESTIONS.map((item) => (
            <li key={item.to}>
              <Link to={item.to}>
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </Link>
            </li>
          ))}
        </ul>

        <p className="muted small">
          提示：按 <kbd>Ctrl</kbd> + <kbd>K</kbd> 可打开页面搜索。
        </p>
      </section>
    </div>
  )
}
