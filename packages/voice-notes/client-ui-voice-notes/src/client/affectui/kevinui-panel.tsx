/**
 * KevinUI · 数据面板（共享组件）
 * - 业务屏通用面板骨架：标题 + 说明 + 工具条 + 内容 + 空态 + 底部汇总/分页
 * - 零上游依赖：纯自有标记（kpanel*）+ 内嵌 CSS，可独立装进客户项目
 */
import type { ReactNode } from 'react'

const STYLE = `
/* 面板是「区块布局」，不自带外框 —— 外框由页面壳给。
 * 内容常常是上游 DataTable（它自己就是一层托盘表面），面板再画一层边框就成了卡片套卡片。 */
.kpanel{display:grid;gap:10px;min-width:0;color:var(--aui-ink,rgba(0,0,0,.88))}
.kpanel__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.kpanel__head-main{display:grid;gap:3px;min-width:0}
.kpanel__title{margin:0;font-size:15px;font-weight:600;line-height:1.4;color:var(--aui-ink,rgba(0,0,0,.88))}
.kpanel__subtitle{margin:0;font-size:12px;line-height:1.5;color:var(--aui-muted,rgba(0,0,0,.45))}
.kpanel__actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kpanel__toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;color:var(--aui-muted,rgba(0,0,0,.45))}
.kpanel__body{min-width:0;font-size:13px;line-height:1.5}
.kpanel__footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;color:var(--aui-muted,rgba(0,0,0,.45));font-variant-numeric:tabular-nums}
@media (max-width:640px){.kpanel__actions{margin-left:0}}
@media (prefers-reduced-motion:reduce){.kpanel *,.kpanel *::before,.kpanel *::after{animation-duration:.01ms !important;animation-delay:0ms !important;transition-duration:.01ms !important}}
`

export type KevinuiPanelProps = {
  /** 面板标题（15px/600） */
  title?: ReactNode
  /** 标题下面一句话说明 */
  subtitle?: ReactNode
  /** 工具条：选择数、导出、列设置等 */
  toolbar?: ReactNode
  /** 右上角操作 */
  actions?: ReactNode
  /** 内容为空时显示（通常是 <EmptyState /> 由调用方传入） */
  empty?: ReactNode
  /** 底部：分页或汇总 */
  footer?: ReactNode
  /** 主内容 */
  children?: ReactNode
  /** data-look 透传 */
  look?: string | null
  /** 附加类名 */
  className?: string
}

/**
 * 业务屏通用面板：标题区 + 工具条 + 内容 + 空态 + 底部汇总/分页。
 * empty 只在没有 children 时出现，避免空态与内容同时渲染。
 */
export function KevinuiPanel(props: KevinuiPanelProps) {
  const { title, subtitle, toolbar, actions, empty, footer, children, look, className } = props
  return (
    <section className={['kpanel', className].filter(Boolean).join(' ')} data-look={look}>
      <style>
        {STYLE}
      </style>
      <header className="kpanel__head">
        <div className="kpanel__head-main">
          {/* 标题可以不传 —— 内容是上游 DataTable 时，表头标题由 DataTable 自己给，
              面板再写一遍就会出现两个同名标题 */}
          {title ? <h3 className="kpanel__title">{title}</h3> : null}
          {subtitle ? <p className="kpanel__subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="kpanel__actions">{actions}</div> : null}
      </header>
      {toolbar ? <div className="kpanel__toolbar">{toolbar}</div> : null}
      <div className="kpanel__body">
        {children}
        {children == null ? empty : null}
      </div>
      {footer ? <div className="kpanel__footer">{footer}</div> : null}
    </section>
  )
}

export default KevinuiPanel
