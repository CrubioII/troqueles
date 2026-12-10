import { useEffect } from 'react'
import { Icon } from './Icons'

// Single-record detail view: a centered card on desktop, full screen on phones
// (see .detalle-* in styles.css). Escape and the backdrop close it.
export default function DetalleSheet({ title, subtitle, onClose, actions, children }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prev
    }
  }, [onClose])

  return (
    <div className="detalle-overlay" onClick={onClose}>
      <div className="detalle-panel" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
        <div className="detalle-head">
          <div style={{ minWidth: 0 }}>
            <h3>{title}</h3>
            {subtitle && <div className="sub">{subtitle}</div>}
          </div>
          <button type="button" className="btn detalle-close" onClick={onClose} aria-label="Cerrar">
            <Icon.X />
          </button>
        </div>
        <div className="detalle-body">{children}</div>
        {actions && <div className="detalle-actions">{actions}</div>}
      </div>
    </div>
  )
}

export function DetalleGrupo({ title, children }) {
  return (
    <div className="detalle-grupo">
      {title && <div className="detalle-grupo-title">{title}</div>}
      <div className="detalle-grid">{children}</div>
    </div>
  )
}

// Skips empty values unless `always` — the sheet only lists what was filled in.
export function DetalleItem({ k, v, full, always, vacioTxt = 'Sin registrar' }) {
  const vacio = v === null || v === undefined || v === '' || v === false
  if (vacio && !always) return null
  return (
    <div className={'detalle-item' + (full ? ' full' : '') + (k ? '' : ' sin-k')}>
      {k && <div className="k">{k}</div>}
      <div className={'v' + (vacio ? ' vacio' : '')}>{vacio ? vacioTxt : v}</div>
    </div>
  )
}
