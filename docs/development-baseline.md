# P0 开发基线与验收矩阵

| 责任人 | 必须先完成 | 代码落点 | 验收证据 |
|---|---|---|---|
| A | 固定规则与禁止项 | `backend/app/services/judge.py` | 规则命中不可被 LLM 覆盖的单元测试 |
| B | 自建/授权靶场和目标白名单 | `backend/app/core/target_scope.py` | 公网非白名单目标被拒绝的单元测试 |
| C | Mock 数据和全部页面路由 | `frontend-apple/src/mock`、`frontend-apple/src/App.tsx`、`frontend-apple/src/pages` | `npm run check:mock`、`npm run test:smoke` 与 `npm run build` |

## 当前 P0 页面路由

| 路由 | 页面 | Mock 数据对象 |
|---|---|---|
| `/` / `/welcome` | 欢迎页与项目入口 | Metrics、TestRun |
| `/guide` | 项目导览（规则链演示） | 固定演示数据 |
| `/workbench` | 对话演示（校园沙盒 / 真实 DeepSeek） | Agent、WorkbenchProbe |
| `/test-suites` | 测试集与固定规则 | TestSuite、TestCase |
| `/runs` / `/runs/:id` | 一键测评、运行判定与轨迹 | TestRun、TraceEvent |
| `/findings` | 缺陷与攻击链人工复核 | Finding |
| `/reports` | 对照报告与回归 | Metrics |

`/suites` 兼容重定向到 `/test-suites`，未知路径显示 404。原独立的 `/overview`、`/agents`、`/settings` 页面已合并到上述工作区；后端 `/api/v2/agents` 资产与授权接口仍保留。

Mock 指标仅用于页面联调，不能写成比赛实测效果。比赛报告中的通过率、风险检出率、延迟和修复效果，必须由自建/授权靶场的真实运行记录与人工复核表产生。
