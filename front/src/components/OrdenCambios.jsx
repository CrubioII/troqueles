import { useEffect, useState } from 'react'
import { getOrdenCambios } from '../api'

// Trazabilidad de una OP: quién cambió qué, cuándo, dónde, y el antes/después.
// El backend (GET /api/ordenes/{id}/cambios/) ya le quita al Operador los
// cambios de dinero, así que esto se muestra igual a todos.

const fmtFecha = (s) => {
  try {
    return new Date(s).toLocaleString('es-CO', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    })
  } catch { return s }
}

const ROL_COLOR = {
  Administrador: { bg: 'var(--accent-soft, #e8f0fe)', fg: 'var(--accent, #1a56db)' },
  'Jefe de producción': { bg: 'var(--warn-soft, #fef6e7)', fg: 'var(--warn-ink, #8a5a00)' },
}

function RolBadge({ rol }) {
  if (!rol) return null
  const c = ROL_COLOR[rol] || { bg: 'var(--surface-2)', fg: 'var(--ink-2)' }
  return (
    <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: c.bg, color: c.fg, whiteSpace: 'nowrap' }}>
      {rol}
    </span>
  )
}

const largo = (v) => (v && v.length > 160 ? `${v.slice(0, 160)}…` : v)

export function OrdenCambiosHistory({ cambios, loading, error }) {
  if (loading && !cambios?.length) return <div style={{ padding: 20, textAlign: 'center', color: 'var(--ink-3)', fontSize: 13 }}>Cargando…</div>
  if (error) return <div style={{ padding: 20, textAlign: 'center', color: 'var(--danger, #c0392b)', fontSize: 13 }}>✗ {error}</div>
  if (!cambios?.length) return <div style={{ padding: 20, textAlign: 'center', color: 'var(--ink-3)', fontSize: 13 }}>Sin cambios registrados.</div>
  return (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {cambios.map(c => {
        const esEvento = !c.valor_anterior && c.campo === 'evento'
        return (
          <li key={c.id} style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 13 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-3)' }}>
              <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 11 }}>{fmtFecha(c.fecha_hora)}</span>
              <span style={{ fontWeight: 700, color: 'var(--ink)' }}>{c.usuario_nombre || c.usuario_username || 'Sistema'}</span>
              <RolBadge rol={c.usuario_rol} />
              {c.origen_label && <span>· {c.origen_label}</span>}
            </div>
            <div style={{ marginTop: 4, lineHeight: 1.5 }}>
              {esEvento ? (
                <>
                  <strong>{c.campo_label}</strong>
                  {c.valor_nuevo && <span style={{ color: 'var(--ink-2)' }}> — {largo(c.valor_nuevo)}</span>}
                </>
              ) : (
                <>
                  <strong>{c.campo_label}</strong>{': '}
                  <span style={{ color: 'var(--ink-3)', textDecoration: c.valor_anterior ? 'line-through' : 'none' }}>
                    {largo(c.valor_anterior) || '(vacío)'}
                  </span>
                  {' → '}
                  <span style={{ fontWeight: 600 }}>{largo(c.valor_nuevo) || '(vacío)'}</span>
                </>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

// Sección autónoma: carga el historial de la OP y se recarga cuando cambia
// `refreshKey` (p. ej. tras guardar el formulario de arriba).
export default function OrdenCambiosPanel({ ordenId, refreshKey, title = 'Historial de cambios', style }) {
  const [cambios, setCambios] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [abierto, setAbierto] = useState(true)

  useEffect(() => {
    if (!ordenId) return
    let vivo = true
    setLoading(true)
    setError(null)
    getOrdenCambios(ordenId)
      .then(d => { if (vivo) setCambios(Array.isArray(d) ? d : (d?.results || [])) })
      .catch(e => { if (vivo) setError(e?.message || 'No se pudo cargar el historial') })
      .finally(() => { if (vivo) setLoading(false) })
    return () => { vivo = false }
  }, [ordenId, refreshKey])

  if (!ordenId) return null
  return (
    <div className="section" style={{ marginTop: 16, ...style }}>
      <button
        type="button"
        onClick={() => setAbierto(v => !v)}
        style={{
          width: '100%', padding: '12px 16px', border: 'none', borderBottom: abierto ? '1px solid var(--line)' : 'none',
          background: 'transparent', cursor: 'pointer', display: 'flex', justifyContent: 'space-between',
          alignItems: 'center', fontWeight: 700, fontSize: 13, color: 'var(--ink)', textAlign: 'left',
        }}
      >
        <span>{title}{cambios.length ? ` (${cambios.length})` : ''}</span>
        <span style={{ fontSize: 11, color: 'var(--ink-3)', fontWeight: 500 }}>
          Quién cambió qué y cuándo · {abierto ? 'Ocultar' : 'Ver'}
        </span>
      </button>
      {abierto && <OrdenCambiosHistory cambios={cambios} loading={loading} error={error} />}
    </div>
  )
}
