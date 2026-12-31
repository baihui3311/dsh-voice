/**
 * KevinUI · 共享筛选区（单文件组件）
 * - 自适应栅格：宽屏多列并排，窄屏（≤640px）自动收成单列
 * - 占列数用 data-span 表达（1 / 2 / 3），不做内联 style 布局
 * - 零上游依赖：除 react 外不 import 任何东西，便于独立装进客户项目
 * - 类名前缀 kfilter，CSS 与 JSX 同步
 */
import { type ReactNode } from 'react'

export type KevinuiFilterField = {
  /** 字段标签 */
  label: ReactNode
  /** 控件（TextField / Select / NumberInput 等由调用方传入） */
  children: ReactNode
  /** 占几列：1 / 2 / 3，默认 1。用 data-span 属性表达，不许内联 style */
  span?: 1 | 2 | 3
}

export type KevinuiFilterBarProps = {
  /** 筛选项 */
  fields: KevinuiFilterField[]
  /** 右侧动作区（查询 / 重置） */
  actions?: ReactNode
  /** 附加类名 */
  className?: string
}

const STYLE = `
.kfilter {
  --kfilter-ink: var(--aui-ink, rgba(0,0,0,.88));
  --kfilter-muted: var(--aui-muted, rgba(0,0,0,.45));
  display: grid;
  gap: 8px 12px;
  min-width: 0;
  color: var(--kfilter-ink);
  animation: kfilter-in .2s cubic-bezier(.22,1,.36,1) both;
}
.kfilter__grid {
  display: grid;
  /* 两行对半:字段固定两列(组织+来源 / 日期+类别),窄视口收单列防裁切。 */
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px 16px;
  align-items: end;
}
.kfilter__field {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.kfilter__field[data-span="2"] { grid-column: span 2; }
.kfilter__field[data-span="3"] { grid-column: span 3; }
.kfilter__label {
  font-size: 12px;
  line-height: 1.5;
  color: var(--kfilter-muted);
}
.kfilter__actions {
  display: flex;
  align-items: end;
  gap: 8px;
  flex-wrap: wrap;
}
:where(.dark,[data-theme="dark"]) .kfilter {
  --kfilter-ink: var(--aui-ink, rgba(255,255,255,.9));
  --kfilter-muted: var(--aui-muted, rgba(255,255,255,.48));
}
@media (max-width: 640px) {
  .kfilter__field[data-span="2"], .kfilter__field[data-span="3"] { grid-column: span 1; }
}
@media (max-width: 900px) {
  .kfilter__grid { grid-template-columns: minmax(0, 1fr); }
}
@keyframes kfilter-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .kfilter *, .kfilter *::before, .kfilter *::after {
    animation-duration: .01ms !important;
    animation-delay: 0ms !important;
    transition-duration: .01ms !important;
  }
}
`

export function KevinuiFilterBar({ fields, actions, className }: KevinuiFilterBarProps) {
  return (
    <div className={['kfilter', className].filter(Boolean).join(' ')} role="search">
      <style>{STYLE}</style>

      <div className="kfilter__grid">
        {fields.map((field, index) => (
          <div className="kfilter__field" key={index} data-span={field.span ?? 1}>
            <span className="kfilter__label">{field.label}</span>
            {field.children}
          </div>
        ))}
      </div>

      {actions ? <div className="kfilter__actions">{actions}</div> : null}
    </div>
  )
}

export default KevinuiFilterBar
