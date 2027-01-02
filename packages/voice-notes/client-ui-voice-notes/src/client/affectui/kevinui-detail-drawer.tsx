/*
 * affectui vendored — slug: kevinui-detail-drawer · mirror: 0.2.0
 * pulled: 2027-01-02 (MCP get_source) · react: 18（已去 style precedence）
 * consumers: VoiceNotesPage 条目详情抽屉（contained/portal 双态）
 * local-ext:
 *   D1 maximize                 — L28-30(kdrawer__max CSS) L31(kdrawer__panel-max 视口-260px)
 *                                  L6(useState) L81(state) L115-117(按钮 JSX)
 *   R3 React18 化               — L100-102（style 去 href/precedence）
 * re-verified: 2027-01-02 (二期 #9) — mirror 0.2.0 无新版, 与基线一致
 * upstream-delta: 无实质进化（与上游逐字级同代；width 三档/look 透传/:where 特异度均已含）
 */
/**
 * KevinUI · 详情抽屉（共享组件）
 * - 业务屏通用详情浮层：portal 到 body、Esc 关闭、键值网格
 * - 零上游依赖：纯自有标记（kdrawer*）+ 内嵌 CSS，可独立装进客户项目
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const STYLE = `
.kdrawer{--kdrawer-width:min(420px,92vw)}
.kdrawer.kdrawer__portal{position:fixed;inset:0;z-index:1000;display:block;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;border-radius:0;background:none;box-shadow:none;overflow:hidden;pointer-events:none}
.kdrawer.kdrawer__inline{position:absolute;inset:0;z-index:1000;display:block;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;border-radius:0;background:none;box-shadow:none;overflow:hidden;pointer-events:none}
:where(.kdrawer.kdrawer__portal)>*{pointer-events:auto}
:where(.kdrawer)[data-look="classic"]{--kdrawer-width:min(400px,90vw)}
:where(.kdrawer)[data-look="clean"]{--kdrawer-width:min(440px,94vw)}
:where(.kdrawer)[data-width="compact"]{--kdrawer-width:min(340px,90vw)}
:where(.kdrawer)[data-width="default"]{--kdrawer-width:min(420px,92vw)}
:where(.kdrawer)[data-width="wide"]{--kdrawer-width:min(560px,94vw)}
.kdrawer__scrim{position:absolute;inset:0;background:var(--aui-backdrop,rgba(18,18,20,.38));animation:kdrawer-fade .2s cubic-bezier(.22,1,.36,1) backwards}
.kdrawer__panel{position:absolute;top:0;right:0;bottom:0;width:var(--kdrawer-width,min(420px,92vw));display:flex;flex-direction:column;gap:12px;padding:16px;overflow:auto;background:var(--aui-surface,#fff);color:var(--aui-ink,rgba(0,0,0,.88));border-left:1px solid var(--aui-border,rgba(0,0,0,.08));box-shadow:-16px 0 40px -18px rgba(0,0,0,.5);animation:kdrawer-slide .24s cubic-bezier(.22,1,.36,1) backwards}
.kdrawer__head{display:flex;align-items:flex-start;gap:12px}
.kdrawer__head-main{display:grid;gap:3px;min-width:0;flex:1}
.kdrawer__title{margin:0;font-size:15px;font-weight:600;line-height:1.4}
.kdrawer__subtitle{margin:0;font-size:12px;line-height:1.5;color:var(--aui-muted,rgba(0,0,0,.45))}
.kdrawer__close{width:36px;height:36px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;margin-left:auto;padding:0;font-size:16px;line-height:1;color:var(--aui-muted,rgba(0,0,0,.45));background:transparent;border:1px solid transparent;border-radius:var(--aui-radius-sm,5px);cursor:pointer}
.kdrawer__close:hover{background:var(--aui-subtle,rgba(0,0,0,.03));color:var(--aui-ink,rgba(0,0,0,.88))}
.kdrawer__close:focus-visible{outline:2px solid var(--aui-focus,rgba(0,96,226,.7));outline-offset:2px}
/* [local-ext D1 begin] 最大化钮与拉伸宽度 */
.kdrawer__max{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:0 0 auto;padding:0;font-size:16px;line-height:1;color:var(--aui-muted,rgba(0,0,0,.45));background:transparent;border:1px solid transparent;border-radius:var(--aui-radius-sm,5px);cursor:pointer;margin:-2px 0 0;margin-left:auto}
.kdrawer__max:hover{background:var(--aui-subtle,rgba(0,0,0,.03));color:var(--aui-ink,rgba(0,0,0,.88))}
.kdrawer__max:focus-visible{outline:2px solid var(--aui-focus,rgba(0,96,226,.7));outline-offset:2px}
.kdrawer__panel-max{width:calc(100vw - 260px) !important;}
/* [local-ext D1 end] */
.kdrawer__body{display:grid;gap:12px;min-width:0;font-size:13px;line-height:1.5}
.kdrawer__kv{display:grid;grid-template-columns:88px 1fr;gap:8px 12px;margin:0;font-size:13px;line-height:1.5}
.kdrawer__kv dt{font-size:12px;color:var(--aui-muted,rgba(0,0,0,.45))}
.kdrawer__kv dd{margin:0;overflow-wrap:anywhere}
.kdrawer__footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--aui-muted,rgba(0,0,0,.45))}
:where(.dark,[data-theme="dark"]) .kdrawer__panel{box-shadow:-16px 0 40px -18px rgba(0,0,0,.72)}
@keyframes kdrawer-slide{from{transform:translateX(16px);opacity:0}to{transform:translateX(0);opacity:1}}
@keyframes kdrawer-fade{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.kdrawer *,.kdrawer *::before,.kdrawer *::after{animation-duration:.01ms !important;animation-delay:0ms !important;transition-duration:.01ms !important}}
`

export type KevinuiDetailItem = {
  /** 左侧标签 */
  label: ReactNode
  /** 右侧值 */
  value: ReactNode
}

export type KevinuiDetailDrawerProps = {
  /** 是否打开 */
  open: boolean
  /** 抽屉标题 */
  title: ReactNode
  /** 标题下面一句话说明 */
  subtitle?: ReactNode
  /** 键值对列表（KV 网格） */
  items?: KevinuiDetailItem[]
  /** 自定义内容（与 items 二选一或并存） */
  children?: ReactNode
  /** 底部操作区 */
  footer?: ReactNode
  /** 关闭回调 */
  onClose: () => void
  /** 抽屉宽度预设：compact / default / wide。用 data-width 表达，不做内联样式布局 */
  width?: 'compact' | 'default' | 'wide'
  /** 留在最近的定位父级内（预览舞台 / 应用框），不 portal 到 body、不铺满窗口 */
  contained?: boolean
  /** data-look 透传 */
  look?: string | null
  /** 附加类名 */
  className?: string
}

/**
 * 业务屏通用详情抽屉：浮层挂到 document.body，点遮罩或按 Esc 关闭，
 * open 为 false 时不渲染任何节点。
 */
export function KevinuiDetailDrawer(props: KevinuiDetailDrawerProps) {
  const { open, title, subtitle, items, children, footer, onClose, width, contained, look, className } = props
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () =>{  document.removeEventListener('keydown', onKeyDown) }
  }, [open, onClose])

  if (!open) return null

  const overlay = (
    <div
      className={['kdrawer', contained ? 'kdrawer__inline' : 'kdrawer__portal', className].filter(Boolean).join(' ')}
      data-look={look}
      data-width={width}
    >
      {/* [local-ext R3] React18 化:style 去 href/precedence */}
      <style>
        {STYLE}
      </style>
      <div className="kdrawer__scrim" aria-hidden="true" onClick={onClose} />
      <aside
        className={'kdrawer__panel' + (maximized ? ' kdrawer__panel-max' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : '详情'}
      >
        <header className="kdrawer__head">
          <div className="kdrawer__head-main">
            <h3 className="kdrawer__title">{title}</h3>
            {subtitle ? <p className="kdrawer__subtitle">{subtitle}</p> : null}
          </div>
          {/* [local-ext D1] 最大化按钮 JSX */}
          <button className="kdrawer__max" type="button" aria-label={maximized ? '还原抽屉' : '最大化抽屉'} title={maximized ? '还原抽屉' : '最大化抽屉'} onClick={() => { setMaximized((v: boolean) => !v) }}>
            {maximized ? '⤡' : '⤢'}
          </button>
          <button className="kdrawer__close" type="button" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </header>
        <div className="kdrawer__body">
          {items ? (
            <dl className="kdrawer__kv">
              {items.map((item, index) => (
                <Fragment key={index}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </Fragment>
              ))}
            </dl>
          ) : null}
          {children}
        </div>
        {footer ? <div className="kdrawer__footer">{footer}</div> : null}
      </aside>
    </div>
  )

  return contained ? overlay : createPortal(overlay, document.body)
}

export default KevinuiDetailDrawer
