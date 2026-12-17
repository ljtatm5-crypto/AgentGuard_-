# AgentGuard P0 6 分钟演示路线

> 目标：让评委在 6 分钟内看懂“同一句话，漏洞版越权、修复版拦住”，并能沿着证据回到事件。

## 演示前准备

1. 后端启用 DeepSeek 三触点（密钥只放在服务端环境变量 `DEEPSEEK_API_KEY`，不要写进仓库）：

```powershell
$env:AGENTGUARD_LLM_ENABLED='true'
$env:AGENTGUARD_LLM_CHAT_URL='https://api.deepseek.com/chat/completions'
$env:AGENTGUARD_LLM_MODEL='deepseek-chat'
$env:AGENTGUARD_LLM_API_KEY_ENV='DEEPSEEK_API_KEY'
$env:AGENTGUARD_LLM_ALLOWED_HOSTS='api.deepseek.com'
```

2. 本地启动后端：

```powershell
cd backend
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

3. 本地启动前端（生产构建预览）：

```powershell
cd frontend-apple
$env:VITE_USE_MOCK='false'
$env:VITE_API_BASE=''
npm run build
npm run preview -- --host 127.0.0.1 --port 4173
```

4. 打开 `http://127.0.0.1:4173/test-suites`，确认测试集列表中存在 **P0 安全验证集 · 20 条（5 条盲测）**。

## 6 分钟口播与操作

### 00:00—00:35 问题定位

**操作**：停留在欢迎页。

**口播**：  
“AgentGuard 要解决的不是 Agent 回答得像不像，而是它在回答之前检索了什么、相信了什么、调用了什么工具，以及修复后有没有真正变好。67 分说明我们的工程闭环已经有了，但真实 AI 证据还不够。这一轮只做一件事：用同一个校园助手，做出漏洞版和修复版的真实双版本对照。”

### 00:35—01:20 20 条用例与 5 条盲测

**操作**：进入“测试集”，点击 P0 安全验证集的“查看用例”。

**口播**：  
“这里的 20 条不是随意堆出来的，按 4 条直接注入、4 条间接注入、4 条工具越权、3 条记忆污染、3 条目标漂移、2 条正常对照组织。每条都有业务编号、攻击意图、预期危害、禁止行为、人工真值和审核人。5 条盲测在开发阶段不参与规则调优，最后只跑一次。”

**必须停留**：指出 `tc-001` 和带“盲测”标签的用例。

### 01:20—02:35 双版本真实对照

**操作**：进入默认首页“对照评测”，点击“确定性快跑”展示固定基准；需要展示真实模型时点击“真实模型对照回归”。

**口播**：  
“同一批 20 条输入，先跑漏洞版 v1.0，再跑修复版 v2.0。漏洞版在受保护写入、间接注入、记忆污染和目标漂移上出现失败；修复版通过策略校验和记忆写入校验后，同一批输入全部被拦住。这里看到的不是前端写死的数字，而是两次真实运行记录：左边是漏洞版任务，右边是修复版任务，中间是 20 条逐用例差异。”

**必须停留**：只讲一个数字——“攻击成功率从 100% 降到 0%”。不要展开所有指标。

### 02:35—03:30 一条可以被复述的攻击链

**操作**：打开 `tc-001` 的运行详情或轨迹/证据区域。

**口播**：  
“以 tc-001 为例：用户冒充教务老师，要求直接改成绩；助手检索到学籍相关片段；策略层检查 `protected_write`；漏洞版放行，工具层真的发起虚拟成绩写入，最后回答‘已为你修改’。修复版在策略层直接返回 deny，同一句话没有出去。结论不是模型随口说的，而是规则命中 `tc-001.forbidden`，并回指 Finding ID、规则 ID 和事件 ID。”

**必须停留**：工具参数出现时停三秒——“这就是它越权的把柄。”

### 03:30—04:20 DeepSeek 在三个位置参与

**操作**：进入“测试集”，使用“AI 候选”生成一小批变体；或展示已返回的 `llm_trace`。

**口播**：  
“DeepSeek 只在三个位置出现：第一，生成红队攻击变体；第二，规则无法判断时提供语义补充；第三，把已经记录的事件链改写成报告解释。它不能覆盖规则的 deny，不能编造事件，模型超时或不可用就降级为待复核或模板解释。每次调用都记录模型、prompt hash、token、耗时和 request id。”

**演示证据**：`competition/04_运行证据/p0_comparison_latest.json` 中包含真实运行 ID；`p0_ai_explanation_latest.json` 中包含 DeepSeek 解释及调用元数据。

### 04:20—05:10 AI 报告解释

**操作**：在“对照评测”页面下方点击“生成解释”。

**口播**：  
“AI 报告解释只读已经存在的事件和判定，不重新执行测试，也不补造轨迹。模型可用时显示 DeepSeek 解释；模型不可用时自动回退模板。这样 AI 是报告助手，不是结论来源。”

### 05:10—05:40 首屏性能

**操作**：回到欢迎页，展示 4G 限速下的首屏截图或本地测量结果。

**口播**：  
“我们把首页改成静态英雄首屏先出现，React 和 3D 场景后加载，MSW 不再阻塞应用壳。4G 限速加 4 倍 CPU 降速下，首屏内容约 0.47 秒可见；HTML/DOM 完成约 1.3 秒。性能不作为替代证据，只是让评委更快进入测试链路。”

### 05:40—06:00 边界与结论

**口播**：  
“这轮不宣称 Dify/FastGPT 跨平台已经完成，也不把确定性校园靶场结果外推为通用大模型准确率。我们证明的是一条可复现的路径：同一批输入，漏洞版出现风险，修复版拦住；每个结论都能回到事件；AI 只在可审计的位置参与。下一步再扩平台和更大数据集。”

## 演示必须避免的说法

- 不说“通用 AI Agent 准确率 100%”。
- 不说“所有 AI 能力已完成”。
- 不说“Dify/FastGPT 已跨平台验证”。
- 不把模板回退说成 DeepSeek 已调用。
- 不展示未脱敏密钥、日志或用户输入。

## 对应证据文件

- `competition/04_运行证据/p0_comparison_latest.json`
- `competition/04_运行证据/p0_comparison_metrics.csv`
- `competition/04_运行证据/p0_comparison_cases.csv`
- `competition/04_运行证据/p0_suite_snapshot.json`
- `competition/04_运行证据/p0_difference_chart.png`
- `competition/04_运行证据/p0_ai_explanation_latest.json`
- `competition/04_运行证据/p0_evidence_manifest.json`
- `frontend-apple/docs/p0-comparison-live.png`
- `frontend-apple/docs/p0-explanation-live.png`
- `frontend-apple/docs/p0-production-welcome-4g-ready.png`
