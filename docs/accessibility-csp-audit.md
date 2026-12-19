# 前端 CSP 与可访问性审计记录（2026-12-19）

## 1. 生产 CSP（nginx）

配置文件：`deploy/nginx.conf`（HTTPS）、`deploy/nginx.http.conf`（HTTP / SLB 场景）。

主页面策略（`$app_csp`）：

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
img-src 'self' data: blob: https:;
font-src 'self' data: https://fonts.gstatic.com;
connect-src 'self';
media-src 'self' blob: data:;
worker-src 'self' blob:;
frame-src 'self';
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'none'
```

说明与取舍：

| 项 | 原因 |
|---|---|
| `script-src 'self'`（无 `unsafe-inline` / `unsafe-eval`） | 防止 XSS 注入内联脚本；Vite 产物均为同源外部模块 |
| `style-src 'unsafe-inline'` | Vite 插件内联关键 CSS（`<style>`）以及 Vue 动态 `:style` 绑定需要；DOM XSS 面由 `script-src` 收敛 |
| `style-src/font-src` Google Fonts | 字体非阻塞加载，失败自动回退系统字体；若不需要可移除域名并删除 `src/main.js` 的字体加载器 |
| `img-src https:` | Markdown 回答/引用可能包含外部图片 |
| `media-src blob: data:` | Web Speech / TTS 音频 blob 播放 |
| `worker-src 'self' blob:` | Markdown 渲染 Web Worker（同源打包 chunk） |
| `frame-src 'self'` | CodeRunner 沙箱 iframe（见下） |
| `Permissions-Policy` | 仅允许同源使用麦克风（语音输入），禁用摄像头/定位 |

其他安全头：`Strict-Transport-Security`、`X-Content-Type-Options: nosniff`、
`X-Frame-Options: DENY`、`Referrer-Policy: strict-origin-when-cross-origin`。

⚠️ nginx 的 `add_header` 不会继承到自身定义了 `add_header` 的 `location`
（如静态资源缓存 / HTML 不缓存 / 私有上传），这些 location 均重复声明了安全头。

⚠️ 若启用 `VITE_CDN_URL` 将静态资源托管到外部 CDN，需把 CDN 域名追加进
`script-src` / `style-src` / `font-src` / `img-src`。

### CodeRunner 沙箱与 CSP 冲突处理

原实现用 `<iframe srcdoc>` 内联执行用户 JS。srcdoc 文档会继承父页面 CSP，
`script-src 'self'` 会拦截其中的内联脚本。改为：

- 新增 `public/sandbox-runner.html`：同源独立文档，只监听父页面 `postMessage` 并用
  `script` 元素执行传入脚本（无业务数据）。
- nginx 为 `location = /sandbox-runner.html` 单独下发 CSP：
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; ...`
- 主页面仍保持严格 CSP；iframe 使用 `sandbox="allow-scripts"`（无 same-origin）。

### 被移除的 CSP 违规写法

- `index.html` 的字体 `<link ... onload="this.media='all'">`：内联事件属性被
  `script-src 'self'` 拦截 → 改为 `src/main.js` 在 `load` 后动态插入 `<link>`。
- `vite-plugin-perf.js` 对构建 CSS 的 `media="print" onload="this.media='all'"` 改写：
  同上会被拦截导致完整样式永不生效 → 保留标准 `<link rel="stylesheet">`（配合 preload）。

## 2. 可访问性审计与修复

### 全局

- `src/style.css`：新增 `:focus-visible` 统一高对比焦点轮廓；新增
  `@media (prefers-reduced-motion: reduce)` 关闭非必要动画/过渡/平滑滚动。
- `src/App.vue`：新增「跳到主要内容」skip link（键盘首个 Tab 可达）；`<main>` 加
  `id="main-content"` 与 `tabindex="-1"`。

### 对话框 / 焦点管理

- `ConfirmDialog.vue`：`role="dialog" aria-modal="true" aria-labelledby/aria-describedby`；
  打开时聚焦、关闭时归还焦点；`Esc` 关闭；按钮补 `type="button"`。
- `CitationPopup.vue`：`aria-modal="true"` + `aria-labelledby`；打开聚焦对话框、关闭归还焦点。
- `CodeRunner.vue`：`role="dialog" aria-modal="true"`；打开聚焦、`Esc` 关闭、卸载归还焦点；
  装饰 SVG `aria-hidden`；iframe 加 title。
- `AddDocumentModal.vue` / `KnowledgeBase.vue` 预览与删除弹窗：补 `role="dialog"`、
  `aria-modal`、`aria-labelledby`；关闭按钮补 `aria-label`。
- `MobileSidebar.vue`（既有实现）已具备 dialog / aria-modal / Esc / 焦点归还。
- 焦点陷阱（2026-12-19 补充）：新增 `src/utils/focusTrap.js`（`getFocusableElements` +
  `trapTabKey`）与 `src/composables/useDialogFocus.js`，接入 `ConfirmDialog` /
  `CitationPopup` / `CodeRunner` / `MobileSidebar` / `AddDocumentModal` /
  `KnowledgeBase` 预览与删除弹窗；Tab / Shift+Tab 在弹窗内首尾循环、焦点在容器外时拉回。

### 可交互元素语义与键盘可达

- 会话列表（`ConversationList.vue`）与收藏列表（`FavoritesPanel.vue`）：点击切换的
  `div` 加 `role="button" tabindex="0"` + Enter/Space 键盘处理；折叠标题加
  `aria-expanded`；搜索框/编辑框补 `aria-label`；图标按钮补 `aria-label`、`title`、
  `type="button"`；hover 才显示的操作栏加 `focus-within:opacity-100`，键盘可达。
- `ProcessCard.vue`：步骤勾选按钮补 `aria-label` / `aria-pressed`。
- `AgentToolPanel.vue`：折叠按钮补 `aria-expanded`。
- 其余按钮补齐 `type="button"` 与装饰图标 `aria-hidden="true"`。

### 表单与图标按钮名称

- 登录页（`Login.vue`）：字段错误提示加 `role="alert"`；加载提示 `role="status"`。
- 个人中心（`ProfilePanel.vue`）：密码输入补齐 `aria-label` 与 `autocomplete`。
- 知识库搜索/筛选（`KnowledgeBase.vue`）、百科搜索/筛选（`WikiBrowse.vue`）、
  会话搜索、文档添加弹窗（全部字段 `<label for>` 关联）、运行回放输入
  （`OperationsDashboard.vue`）、评测版本输入（`RagasDashboard.vue`）、聊天输入等
  补 `aria-label` 或显式 label 关联。
- 聊天/消息操作（`MessageActions.vue`、`MessageBubble.vue`、`ChatBox.vue`、
  `VoiceRecorder.vue`）：点赞/点踩/收藏/编辑/分叉/重发等补 `aria-label` 与
  `aria-pressed`；语音波形 canvas 标记 `aria-hidden`。
- 侧栏（`Sidebar.vue`）：导航容器 `role="navigation" aria-label="主导航"`，当前页
  `aria-current="page"`。
- Toast（`ToastManager.vue`）：容器 `aria-live="polite"`，错误 toast `role="alert"`，
  关闭按钮补 `aria-label`。
- 长会话消息（`MessageList.vue`）：滚动容器 `tabindex="0"`（键盘可滚动），
  骨架屏 `aria-hidden`，思考中/重连提示 `role="status" aria-live="polite"`。

### 静态检查门禁（2026-12-19 补充）

- 新增 `scripts/a11y-audit.mjs`（`npm run a11y:audit`，CI 已接入）：扫描 `src/**/*.vue` 模板的
  高置信问题——`<img>` 缺 alt、`<button>` 无可读文本/aria-label/title、表单控件既无
  aria-label/id 也未被 `<label>` 包裹、**同一 class 内前景色与背景色对比度低于 4.5:1**。
- 管理页补齐：`EvalContentViewer` 评语输入 `aria-label` + 评分按钮 `aria-pressed`；
  `EvalScoring` 评测报告选择 `aria-label`；`RagFeedback` 搜索/筛选 `aria-label`；
  评测与反馈页按钮统一 `type="button"`。

对比度规则的边界（避免误报与误改）：

- 只在前景色与背景色**同时出现在同一个 class** 时判定；背景靠父级继承时静态无法判定，不报。
- `:class="[ cond ? 'A' : 'B' ]"` 按引号分组后**组内配对**——三元两分支互斥，跨分支配对是误报。
- WCAG 1.4.3 豁免"非活动 UI 组件"：带 `cursor-not-allowed` 的禁用态不报。
- 调色板仅覆盖 slate / gray / wut；其它色族不判定。

### 对比度修复记录（2026-12-19）

| 位置 | 修改前 | 修改后 |
|---|---|---|
| `ChatBox` 快捷命令提示 | `slate-400` on `slate-50` = 2.45:1 | `slate-600` = 7.24:1 |
| `ConversationList` / `FavoritesPanel` 计数徽标 | `slate-400` on `slate-100` = 2.34:1 | `slate-600` = 6.92:1 |
| `TaskDetail` / `RagFeedback` / `WikiEntry` 徽标 | `slate-500` on `slate-100` = 4.34:1 | `slate-600` = 6.92:1 |
| `CodeRunner` 语言标签 | `gray-500` on `slate-800` = 3.03:1 | `gray-300` = 9.93:1 |
| `VoiceRecorder` 空闲态按钮 | `slate-400` on `slate-200` = 2.08:1 | `slate-600` = 6.15:1 |
| `Login` 根节点 | `slate-900` on `slate-950` = 1.13:1 | `text-white` = 20.17:1 |

⚠️ 浅色改深时**必须同时补 `dark:` 配对**：例如 `TaskDetail` 徽标原本没有 dark 变体，
只把浅色改成 `slate-600` 会让深色模式掉到 `slate-600 on gray-800` = 1.94:1，比修复前更糟。

### CSP 真实浏览器验证（2026-12-19）

新增 `scripts/e2e/csp-verify.cjs`（`npm run csp:verify`，需先 `npm run build`）：
用系统 Chrome/Edge 跑真实 `dist/` 产物，CSP 头**直接从 `deploy/nginx.conf` 解析**（不硬编码），
验证 12 项：应用挂载、内联关键 CSS 生效、完整样式表加载、字体由 JS 插入、运行时无内联
`on*`、注入的内联 `on*` 被拦截、内联 `<script>` 被拦截、页面脚本上下文 `new Function`/`eval`
被拦截、沙箱页可执行用户代码、沙箱无法访问父页面 DOM、沙箱页 CSP 独立放宽。

> ⚠️ 踩坑：`page.evaluate()` 走 CDP `Runtime.evaluate`，**默认绕过 CSP**，用它测
> `eval` 拦截会得到假阴性。必须在页面自身脚本上下文（加载同源外部脚本）里测。

### 已知残留 / 后续可做

- 背景靠父级继承的 `text-slate-400` 辅助文字（约 84 处）静态无法判定对比度，
  需 Lighthouse 实测后按页面收敛；`npm run a11y:audit` 只覆盖可证明的组合。
- 全部主要弹窗已接入初始聚焦 / 焦点归还 / 焦点陷阱（通用 `useDialogFocus` composable）：
  `ConfirmDialog`、`CitationPopup`、`CodeRunner`、`MobileSidebar`、`AddDocumentModal`、
  知识库预览与删除弹窗。
- 管理页（运营看板、Agent 任务、评测页）已通过静态可访问名检查，但复杂交互（动态表单、
  错误聚焦、键盘快捷键）尚未逐项人工审计。
