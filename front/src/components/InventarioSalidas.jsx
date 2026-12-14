import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons'
import ScrollInfinito from './ScrollInfinito'
import { getSalidasInventarioPagina, createSalidaInventario } from '../api'

// Gestor de inventario de Troqueles: registro de insumos sacados de bodega.
// La fecha/hora y el operador los pone el servidor (sesión actual); aquí solo
// se escribe qué insumo y cuánto. La cantidad es texto libre ("1/2", "3 rollos").
// `puedeRegistrar` = false para el Admin, que solo consulta el log.

function fmtFechaHora(s) {
  if (!s) return '—'
  const d = new Date(s)
  if (isNaN(d)) return '—'
  return d.toLocaleString('es-CO', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function useDebounced(value, ms = 350) {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

const th = { padding: '8px 12px' }
const td = { padding: '10px 12px', verticalAlign: 'top' }

export default function InventarioSalidas({ puedeRegistrar = true }) {
  const [descripcion, setDescripcion] = useState('')
  const [cantidad, setCantidad] = useState('')
  const [guardando, setGuardando] = useState(false)
  const [formError, setFormError] = useState(null)
  const [ok, setOk] = useState(null)

  const [items, setItems] = useState([])
  const [count, setCount] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [busqueda, setBusqueda] = useState('')
  const busquedaDeb = useDebounced(busqueda)
  const req = useRef(0)

  const load = (p = page, q = busquedaDeb) => {
    const id = ++req.current
    setLoading(true)
    setLoadError(null)
    getSalidasInventarioPagina(p, q)
      .then(d => {
        if (id !== req.current) return
        const results = d?.results || []
        setItems(prev => (p === 1 ? results : [...prev, ...results]))
        setCount(d?.count ?? results.length)
      })
      .catch(e => {
        if (id !== req.current) return
        setItems([]); setCount(0)
        setLoadError(e?.message || 'No se pudo cargar el registro de salidas')
      })
      .finally(() => { if (id === req.current) setLoading(false) })
  }

  useEffect(() => { setPage(1) }, [busquedaDeb])
  useEffect(() => { load(page, busquedaDeb) }, [page, busquedaDeb])

  const registrar = async (e) => {
    e.preventDefault()
    const desc = descripcion.trim()
    const cant = cantidad.trim()
    if (!desc || !cant) {
      setFormError(!desc ? 'Escribe qué insumo sacaste.' : 'Escribe la cantidad que sacaste.')
      return
    }
    setGuardando(true)
    setFormError(null)
    setOk(null)
    try {
      const s = await createSalidaInventario({ descripcion: desc, cantidad: cant })
      setDescripcion('')
      setCantidad('')
      setOk(s)
      if (page === 1 && !busquedaDeb.trim()) {
        setItems(prev => [s, ...prev])
        setCount(c => c + 1)
      } else {
        // Volver al inicio sin filtro; los efectos recargan la página 1.
        setBusqueda('')
        setPage(1)
      }
    } catch (err) {
      setFormError(err?.message || 'No se pudo registrar la salida')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <>
      {puedeRegistrar && (
        <div className="section" style={{ marginTop: 16 }}>
          <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13 }}>
            Registrar salida de bodega
          </div>
          <form onSubmit={registrar} style={{ padding: 16, display: 'grid', gap: 12 }}>
            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--ink-3)' }}>
              Insumo / descripción
              <textarea
                className="input"
                rows={2}
                value={descripcion}
                onChange={e => setDescripcion(e.target.value)}
                placeholder="Ej: Cuchilla de corte 2 pt, caucho negro, madera MDF…"
                style={{ resize: 'vertical', fontSize: 14 }}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--ink-3)', maxWidth: 260 }}>
              Cantidad
              <input
                className="input"
                value={cantidad}
                onChange={e => setCantidad(e.target.value)}
                placeholder="Ej: 1/2, 3, 2 rollos"
                style={{ fontSize: 14 }}
              />
            </label>
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
              La fecha, la hora y tu usuario se guardan automáticamente.
            </div>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="btn primary" type="submit" disabled={guardando}>
                {guardando ? 'Guardando…' : 'Registrar salida'}
              </button>
              {formError && <span style={{ fontSize: 12, color: 'var(--danger, #c0392b)' }}>✗ {formError}</span>}
              {ok && !formError && (
                <span style={{ fontSize: 12, color: 'var(--ok, #2e7d32)' }}>
                  ✓ Registrado: {ok.cantidad} · {ok.descripcion}
                </span>
              )}
            </div>
          </form>
        </div>
      )}

      <div className="section" style={{ marginTop: 16 }}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13 }}>
          Salidas de bodega
        </div>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
          <div style={{ position: 'relative', maxWidth: 420 }}>
            <input
              className="input"
              placeholder="Buscar por insumo u operario…"
              value={busqueda}
              onChange={e => setBusqueda(e.target.value)}
              style={{ paddingLeft: 32 }}
            />
            <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
              <Icon.Search />
            </span>
          </div>
        </div>
        {loading && items.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
        ) : loadError ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--danger, #c0392b)', fontSize: 13 }}>
            ✗ {loadError}
            <div style={{ marginTop: 8 }}>
              <button className="btn sm" onClick={() => load(1, busquedaDeb)}>Reintentar</button>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>
            {busquedaDeb.trim() ? `Sin resultados para «${busquedaDeb.trim()}»` : 'Todavía no hay salidas registradas.'}
          </div>
        ) : (
          <div className="table-scroll">
            <table style={{ width: '100%', minWidth: 620, borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', fontSize: 12, color: 'var(--ink-3)' }}>
                  <th style={th}>Fecha y hora</th>
                  <th style={th}>Insumo</th>
                  <th style={th}>Cantidad</th>
                  <th style={th}>Operario</th>
                </tr>
              </thead>
              <tbody>
                {items.map((s, idx) => (
                  <tr key={s.id} style={{ borderBottom: '1px solid var(--line)', background: idx % 2 ? 'var(--surface-2)' : 'var(--surface)' }}>
                    <td style={{ ...td, fontSize: 12, color: 'var(--ink-2)', whiteSpace: 'nowrap' }}>{fmtFechaHora(s.fecha_hora)}</td>
                    <td style={{ ...td, whiteSpace: 'pre-wrap' }}>{s.descripcion}</td>
                    <td style={{ ...td, fontWeight: 600, whiteSpace: 'nowrap' }}>{s.cantidad}</td>
                    <td style={{ ...td, fontSize: 12, color: 'var(--ink-2)' }}>{s.operador_nombre || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!loadError && (
          <ScrollInfinito shown={items.length} page={page} count={count} loading={loading} onPage={setPage} noun="salidas" />
        )}
      </div>
    </>
  )
}
