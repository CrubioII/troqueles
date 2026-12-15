import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Icon } from './Icons'
import { fmtNum } from './core'
import { getSeguimientoProduccion } from '../api'
import { useSyncPolling } from '../lib/useSyncPolling'

// Cotizaciones › Producción: how each quote turned into a PO is going on the
// floor. Read-only, for the commercial: per process done / in turn / waiting,
// the quantity each station recorded and the remisión once issued. No station
// technical data, no money (backend: back/cotizaciones/seguimiento.py).

const FILTROS = [
  { id: 'en_curso', label: 'En producción' },
  { id: 'terminadas', label: 'Terminadas' },
  { id: 'todas', label: 'Todas' },
]

const ESTADO_OP = {
  sin_iniciar: { label: 'Sin iniciar', cls: 'draft' },
  en_produccion: { label: 'En producción', cls: 'sent' },
  terminada: { label: 'Terminada', cls: 'approved' },
  remisionada: { label: 'Remisionada', cls: 'op-remisionada' },
}

const fmtFecha = (str, conHora = false) => {
  if (!str) return '—'
  const d = new Date(str.length === 10 ? str + 'T00:00:00' : str)
  return d.toLocaleString('es-CO', conHora
    ? { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' })
}

// Days left to the promised date (negative = late). null without a date.
function diasParaEntrega(fecha) {
  if (!fecha) return null
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0)
  const f = new Date(fecha + 'T00:00:00')
  return Math.round((f - hoy) / 86400000)
}

function Entrega({ op }) {
  const dias = diasParaEntrega(op.fecha_entrega)
  const terminada = op.estado === 'terminada' || op.estado === 'remisionada'
  let texto = 'Sin fecha'
  let color = 'var(--ink)'
  if (dias !== null) {
    texto = fmtFecha(op.fecha_entrega)
    if (!terminada) {
      if (dias < 0) { texto += ` · atrasada ${-dias} ${-dias === 1 ? 'día' : 'días'}`; color = 'var(--danger)' }
      else if (dias === 0) { texto += ' · vence hoy'; color = 'var(--warn)' }
      else if (dias <= 2) { texto += ` · faltan ${dias} ${dias === 1 ? 'día' : 'días'}`; color = 'var(--warn)' }
      else { texto += ` · faltan ${dias} días` }
    }
  }
  return (
    <span style={{ color, fontWeight: dias !== null && dias <= 2 && !terminada ? 600 : 400 }}>
      {texto}
    </span>
  )
}

// Short only when it falls below what the sobrante margin covers (same rule
// the stations use); otherwise the number stays neutral.
const esCorto = (reg, op) => reg.cantidad_realizada < (op.cantidad || 0) - (op.sobrante || 0)

// One card per process. Done: check + quantity + date (the "done" word is
// implied by the check). Open: what it's waiting on.
function Paso({ p, op }) {
  const hecho = p.estado === 'completado'
  const enProceso = p.estado === 'en_turno'
  const estilo = hecho
    ? { bg: 'var(--ok-soft)', border: '#B5DEC4', fg: 'var(--ok)' }
    : enProceso
      ? { bg: 'var(--warn-soft)', border: '#EBD39C', fg: 'var(--warn)' }
      : { bg: 'var(--surface)', border: 'var(--line-strong)', fg: 'var(--ink-3)' }
  const reg = p.registro
  const fecha = reg?.fecha_hora || p.completado_en
  const texto = enProceso ? (p.en_cadena ? `En proceso · ${p.estacion}` : 'En proceso') : 'Pendiente'
  return (
    <div style={{
      flex: '1 1 130px', minWidth: 120, maxWidth: 200,
      border: `1px solid ${estilo.border}`, background: estilo.bg,
      borderRadius: 8, padding: '8px 10px',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
        <span style={{
          width: 16, height: 16, borderRadius: 999, flexShrink: 0,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          background: hecho ? 'var(--ok)' : 'transparent',
          border: hecho ? 'none' : `1.5px solid ${estilo.fg}`,
          color: '#fff',
        }}>
          {hecho && <Icon.Check width="10" height="10" />}
        </span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.label}</span>
      </div>
      {hecho ? (
        <>
          {reg && (
            <div style={{ marginTop: 6 }}>
              <span className="mono" style={{ fontSize: 15, fontWeight: 700, color: esCorto(reg, op) ? 'var(--danger)' : 'var(--ink)' }}>
                {fmtNum(reg.cantidad_realizada)}
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}> / {fmtNum(op.cantidad)}</span>
            </div>
          )}
          {fecha && (
            <div style={{ fontSize: 11, color: 'var(--ink-3)', marginTop: 2 }}>{fmtFecha(fecha, true)}</div>
          )}
        </>
      ) : (
        <div style={{ fontSize: 11.5, color: estilo.fg, marginTop: 6, fontWeight: 500 }}>{texto}</div>
      )}
    </div>
  )
}

// The expanded part: one readable summary line, then a card per process.
function DetalleSeguimiento({ op }) {
  const dato = (label, valor) => (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
      <span style={{ fontSize: 11, color: 'var(--ink-3)', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>{label}</span>
      <span style={{ fontSize: 13, color: 'var(--ink)' }}>{valor}</span>
    </span>
  )
  return (
    <div>
      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'baseline', marginBottom: 12 }}>
        {dato('Entrega', <Entrega op={op} />)}
        {dato('Pedido', <>
          <b className="mono">{fmtNum(op.cantidad)}</b>
          {op.sobrante > 0 && <span style={{ color: 'var(--ink-2)' }}> + {fmtNum(op.sobrante)} de sobrante</span>}
        </>)}
        {op.remision && dato('Remisión', <b className="mono">{op.remision.numero}</b>)}
      </div>

      {op.procesos.length === 0 ? (
        <div style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>Esta OP no tiene procesos de producción activos.</div>
      ) : (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {op.procesos.map(p => <Paso key={p.proceso_id} p={p} op={op} />)}
        </div>
      )}
    </div>
  )
}

function EstadoBadge({ op }) {
  const est = ESTADO_OP[op.estado] || ESTADO_OP.sin_iniciar
  return <span className={'badge ' + est.cls}><span className="dot"></span>{est.label}</span>
}

const COLS = 'minmax(80px, 0.8fr) minmax(80px, 0.8fr) minmax(120px, 1.6fr) minmax(100px, 1fr) minmax(140px, 2fr) 120px 20px'

// One row of the list: closed it's just the identifying data; a click opens
// the detail underneath.
function FilaSeguimiento({ op, abierta, onToggle, onAbrirCotizacion }) {
  return (
    // Open, the row and its detail share one tinted block with an accent edge,
    // so the detail can't be mistaken for part of the next row.
    <div style={{
      borderBottom: '1px solid var(--border)',
      background: abierta ? 'var(--surface-2)' : 'transparent',
      boxShadow: abierta ? 'inset 3px 0 0 var(--accent)' : 'none',
    }}>
      <div role="button" tabIndex={0} aria-expanded={abierta}
        onClick={onToggle}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
        className="seg-fila"
        style={{
          display: 'grid', gridTemplateColumns: COLS, gap: 12, alignItems: 'center',
          padding: '12px 16px', cursor: 'pointer', fontSize: 13,
        }}>
        <span className="mono" style={{ fontWeight: 600, fontSize: 12, color: 'var(--ink)' }}>{op.numero}</span>
        <span>
          {op.cotizacion_numero && (
            <button type="button" className="mono" title="Abrir cotización"
              onClick={e => { e.stopPropagation(); onAbrirCotizacion(op.cotizacion) }}
              style={{ fontSize: 12, color: 'var(--accent)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontWeight: 600 }}>
              {op.cotizacion_numero}
            </button>
          )}
        </span>
        <span style={{ fontWeight: 500, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{op.cliente_nombre}</span>
        <span style={{ color: 'var(--ink-3)', fontSize: 12, whiteSpace: 'nowrap' }}>{fmtFecha(op.fecha)}</span>
        <span style={{ color: 'var(--ink-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{op.referencia}</span>
        <span style={{ textAlign: 'center' }}><EstadoBadge op={op} /></span>
        <Icon.Chev style={{ color: 'var(--ink-3)', transform: abierta ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
      </div>
      {abierta && (
        <div style={{ padding: '4px 16px 16px' }}>
          <DetalleSeguimiento op={op} />
        </div>
      )}
    </div>
  )
}

export default function SeguimientoProduccion() {
  const navigate = useNavigate()
  const [filtro, setFiltro] = useState('en_curso')
  const [search, setSearch] = useState('')
  const [filas, setFilas] = useState([])
  const [count, setCount] = useState(0)
  const [next, setNext] = useState(null)
  const [loading, setLoading] = useState(true)
  const [cargandoMas, setCargandoMas] = useState(false)
  // Polling reloads page 1 only: pause it once the user pulled more pages.
  const [masCargadas, setMasCargadas] = useState(false)
  const [error, setError] = useState(null)
  // Rows the user opened; kept across silent reloads so polling doesn't fold them.
  const [abiertas, setAbiertas] = useState(() => new Set())
  const toggleAbierta = (id) => setAbiertas(prev => {
    const n = new Set(prev)
    if (n.has(id)) n.delete(id); else n.add(id)
    return n
  })
  const debounceRef = useRef(null)
  const paramsRef = useRef({ filtro: 'en_curso', search: '' })

  const buildQuery = ({ filtro: f, search: s }) => {
    const parts = [`estado=${f}`]
    if (s) parts.push(`search=${encodeURIComponent(s)}`)
    return '?' + parts.join('&')
  }

  // Silent reload keeps what's on screen (polling) — only the first load or a
  // filter change shows the skeleton.
  const load = (p, { silencioso = false } = {}) => {
    paramsRef.current = p
    if (!silencioso) { setLoading(true); setMasCargadas(false) }
    setError(null)
    getSeguimientoProduccion(buildQuery(p))
      .then(data => {
        if (paramsRef.current !== p) return
        const rows = Array.isArray(data) ? data : (data.results || [])
        setFilas(rows)
        setCount(Array.isArray(data) ? data.length : (data.count || 0))
        setNext(Array.isArray(data) ? null : (data.next || null))
      })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))
  }

  useEffect(() => { load(paramsRef.current) }, [])

  useSyncPolling({
    registros_proceso: () => load(paramsRef.current, { silencioso: true }),
    ordenes: () => load(paramsRef.current, { silencioso: true }),
  }, { enabled: !masCargadas })

  const cambiarFiltro = (f) => {
    setFiltro(f)
    load({ ...paramsRef.current, filtro: f })
  }

  const buscar = (v) => {
    setSearch(v)
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => load({ ...paramsRef.current, search: v }), 350)
  }

  const cargarMas = () => {
    if (!next) return
    setCargandoMas(true)
    const rel = next.replace(/^https?:\/\/[^/]+/, '').replace(/^\/api\/cotizaciones\/seguimiento\//, '')
    getSeguimientoProduccion(rel)
      .then(data => {
        setMasCargadas(true)
        setFilas(prev => [...prev, ...(data.results || [])])
        setNext(data.next || null)
      })
      .catch(e => setError(e.message))
      .finally(() => setCargandoMas(false))
  }

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: 'var(--ink)' }}>Seguimiento de producción</h1>
        <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>
          {loading ? '\u00a0' : `${count} ${count === 1 ? 'orden' : 'órdenes'}`}
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <div className="input-affix" style={{ flex: '1 1 200px', minWidth: 0 }}>
          <input className="input" style={{ paddingLeft: 34 }}
            placeholder="Buscar por OP, cotización, cliente, referencia…"
            value={search} onChange={e => buscar(e.target.value)} />
          <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)', pointerEvents: 'none' }}>
            <Icon.Search />
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {FILTROS.map(f => (
            <button key={f.id} type="button" className={'chip-toggle' + (filtro === f.id ? ' active' : '')}
              onClick={() => cambiarFiltro(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="note" style={{ marginBottom: 16, color: 'var(--danger)' }}>
          <Icon.Info /> No se pudo cargar el seguimiento: {error}
        </div>
      )}

      {loading ? (
        [1, 2, 3].map(i => (
          <div key={i} style={{ height: 44, marginBottom: 2, background: 'var(--surface-2)', borderRadius: 8, animation: 'pulse 1.4s ease-in-out infinite' }} />
        ))
      ) : filas.length === 0 ? (
        <div className="section open" style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--ink-3)' }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Nada por aquí</div>
          <div style={{ fontSize: 12 }}>
            {search ? 'Ninguna OP coincide con la búsqueda.'
              : filtro === 'en_curso' ? 'No hay cotizaciones convertidas en OP pendientes de producción.'
              : 'Aún no hay OPs en este filtro.'}
          </div>
        </div>
      ) : (
        <>
          <div className="section open" style={{ padding: 0, overflow: 'hidden' }}>
            <div className="table-scroll">
              <div style={{ minWidth: 760 }}>
                <div style={{
                  display: 'grid', gridTemplateColumns: COLS, gap: 12, padding: '10px 16px',
                  background: 'var(--surface-2)', borderBottom: '1px solid var(--border)',
                  fontWeight: 600, fontSize: 11, color: 'var(--ink-3)', textTransform: 'uppercase', letterSpacing: '0.05em',
                }}>
                  <span>OP</span><span>Cotización</span><span>Cliente</span><span>En producción</span><span>Referencia</span>
                  <span style={{ textAlign: 'center' }}>Estado</span><span />
                </div>
                {filas.map(op => (
                  <FilaSeguimiento key={op.id} op={op} abierta={abiertas.has(op.id)}
                    onToggle={() => toggleAbierta(op.id)}
                    onAbrirCotizacion={id => navigate(`/cotizaciones/${id}`)} />
                ))}
              </div>
            </div>
          </div>
          {next && (
            <div style={{ textAlign: 'center', marginTop: 12 }}>
              <button className="btn" disabled={cargandoMas} onClick={cargarMas}>
                {cargandoMas ? 'Cargando…' : 'Cargar más'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
