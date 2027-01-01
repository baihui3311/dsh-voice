/**
 * KevinUI · 共享页面壳（单文件组件）
 * - 统一业务屏的四段式布局：标题区 / 筛选区 / 主内容 / 底部汇总
 * - 零上游依赖：除 react 外不 import 任何东西，便于独立装进客户项目
 * - 类名前缀 kshell，CSS 与 JSX 同步
 */
import { type ReactNode, type Ref } from 'react'

export type KevinuiScreenShellProps = {
  /** 面包屑（详情页用；放在标题上方） */
  crumbs?: ReactNode
  /** 页面标题（15px/600） */
  title: ReactNode
  /** 标题下面一句话说明 */
  subtitle?: ReactNode
  /** 标题区右侧操作区（按钮等） */
  actions?: ReactNode
  /** 筛选区（通常是 <KevinuiFilterBar />） */
  filters?: ReactNode
  /** 主内容 */
  children?: ReactNode
  /** 底部汇总 / 状态条 */
  footer?: ReactNode
  /** data-look 透传（classic / clean / null） */
  look?: string | null
  /** 附加到根节点的类名 */
  className?: string
  /** 根节点引用 —— 屏里要探测外层 data-look（classic / clean）时用 */
  rootRef?: Ref<HTMLDivElement>
}

const STYLE = `
.kshell {
  --kshell-radius: var(--aui-radius, 7px);
  --kshell-surface: var(--aui-surface, #fff);
  --kshell-border: var(--aui-border, rgba(0,0,0,.08));
  --kshell-ink: var(--aui-ink, rgba(0,0,0,.88));
  --kshell-muted: var(--aui-muted, rgba(0,0,0,.45));
  display: grid;
  /* 短内容视图(搜索/日历)行贴顶,防 stretch 把 auto 行均分整屏致内容坠中。 */
  align-content: start;
  gap: 12px;
  padding: 14px;
  min-width: 0;
  color: var(--kshell-ink);
  background: var(--kshell-surface);
  border: 1px solid var(--kshell-border);
  border-radius: var(--kshell-radius);
  animation: kshell-in .22s cubic-bezier(.22,1,.36,1) both;
}
.kshell__crumbs {
  font-size: 12px;
  line-height: 1.5;
  color: var(--kshell-muted);
}
.kshell__head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  /* 页面滚动时标题/操作区常驻:录音·停止按钮与实时时长不随内容滚走。
     负 margin + 等量 padding 抵消卡片内衬:初始布局与视觉不变,
     停驻时以卡片面覆盖穿行内容,底部留呼吸并加分隔线。 */
  position: sticky;
  top: 0;
  z-index: 5;
  background: var(--kshell-surface);
  margin: -14px -14px -10px;
  padding: 14px 14px 10px;
  border-bottom: 1px solid var(--kshell-border);
}
.kshell__head-main {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.kshell__title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  margin: 0;
}
.kshell__subtitle {
  font-size: 12px;
  line-height: 1.5;
  margin: 0;
  color: var(--kshell-muted);
}
.kshell__actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.kshell__filters {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 8px 12px;
  align-items: end;
}
.kshell__filters > * {
  grid-column: 1 / -1;
  min-width: 0;
}
.kshell__body {
  min-width: 0;
}
.kshell__footer {
  display: flex;
  align-items: center;
  gap: 8px 16px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--kshell-border);
  font-size: 12px;
  line-height: 1.5;
  color: var(--kshell-muted);
  font-variant-numeric: tabular-nums;
}
:where(.dark,[data-theme="dark"]) .kshell {
  --kshell-surface: var(--aui-surface, #1c1c1e);
  --kshell-border: var(--aui-border, rgba(255,255,255,.12));
  --kshell-ink: var(--aui-ink, rgba(255,255,255,.9));
  --kshell-muted: var(--aui-muted, rgba(255,255,255,.48));
}
:where(.kshell)[data-look="classic"] { --kshell-radius: var(--aui-radius-lg, 10px); }
:where(.kshell)[data-look="clean"] { --kshell-radius: var(--aui-radius, 7px); }
@media (max-width: 640px) {
  .kshell { padding: 10px; gap: 10px; }
  .kshell__head-main { flex: 1 1 100%; }
  .kshell__actions { margin-left: 0; width: 100%; }
}
@keyframes kshell-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .kshell *, .kshell *::before, .kshell *::after {
    animation-duration: .01ms !important;
    animation-delay: 0ms !important;
    transition-duration: .01ms !important;
  }
}
`

export function KevinuiScreenShell({
  crumbs,
  title,
  subtitle,
  actions,
  filters,
  children,
  footer,
  look,
  className,
  rootRef,
}: KevinuiScreenShellProps) {
  return (
    <div ref={rootRef} className={['kshell', className].filter(Boolean).join(' ')} data-look={look ?? undefined}>
      <style>{STYLE}</style>

      {crumbs ? (
        <nav className="kshell__crumbs" aria-label="面包屑">
          {crumbs}
        </nav>
      ) : null}

      <header className="kshell__head">
        <div className="kshell__head-main">
          <h2 className="kshell__title">{title}</h2>
          {subtitle ? <p className="kshell__subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="kshell__actions">{actions}</div> : null}
      </header>

      {filters ? <div className="kshell__filters">{filters}</div> : null}
      {children ? <div className="kshell__body">{children}</div> : null}
      {footer ? <div className="kshell__footer">{footer}</div> : null}
    </div>
  )
}

export default KevinuiScreenShell
