import { useState, useEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { puedeCorregirRegistros, puedeRemisionesGenerales } from '../lib/accesoProduccion'
import { ProgressBar, REMISION_STATUS_DEFS, SaveStatus } from '../components/core'
import { Icon } from '../components/Icons'
import { useAutosave } from '../hooks/useAutosave'
import {
  FormatosCuchillasHistory, FormatoCuchillasForm, ModeloViewer,
  NuevaTareaTroquelModal, EstadoFormatoBadge, FormatoCuchillasDetalle,
} from '../components/Troquel'
import DetalleSheet from '../components/DetalleSheet'
import {
  getOrdenesTodas, deleteOrden, getFormatosCuchillas, getFormatosCuchillasPagina, getOrdenesPendientes,
  getOrdenProduccion, getTroquelModelo,
  updateFormatoCuchillas, cancelarEnvioFormato,
  getRemisionablesOperador, descartarRemisionableOperador, generarRemisionConPdf, pdfRemisionOperadorConsolidada,
  getRemisionesGeneradasOperadorPagina, devolverRemisionOperador,
  getRemisionesSolicitadas, setTroquelClientePrioridades,
  getClientes, editarCamposOrden,
} from '../api'
import { useSyncPolling } from '../lib/useSyncPolling'
import { useDragOrder } from '../hooks/useDragOrder'
import { exactClientMatch } from '../lib/clienteDedup'
import { saveBlob } from '../lib/download'
import ScrollInfinito from '../components/ScrollInfinito'
import RemisionPreviewModal from '../components/RemisionPreview'
import InventarioSalidas from '../components/InventarioSalidas'
import { confirmar } from '../context/ConfirmContext'
import OrdenCambiosPanel from '../components/OrdenCambios'

const asList = (data) => (Array.isArray(data) ? data : (data?.results || []))


// Valor con retardo, para no consultar el servidor en cada tecla.
function useDebounced(value, ms = 350) {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

// Fecha de subida al sistema formateada + color según antigüedad sin registrar
// el formato de cuchillas: neutro (0-1 días), ámbar (1-2 días), rojo (3+ días).
function fmtSubida(s) {
  if (!s) return { txt: 'Sin fecha', color: 'var(--ink-3)' }
  const d = new Date(s)
  const today = new Date()
  const diff = Math.floor((today - d) / 86400000)
  const txt = d.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' })
  let color = 'var(--ink-2)'
  if (diff >= 3) color = 'var(--danger, #c0392b)'
  else if (diff >= 1) color = 'var(--warn, #e0a800)'
  return { txt, color }
}

// Fecha (o fecha+hora ISO) en formato corto local
function fmtFechaCorta(s) {
  if (!s) return '—'
  const d = new Date(s.length <= 10 ? s + 'T00:00:00' : s)
  if (isNaN(d)) return '—'
  return d.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' })
}

// Búsqueda sin distinguir mayúsculas ni tildes
const norm = (s) => (s || '').toString().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')

// Orden FIFO por fecha de subida al sistema ascendente (la más antigua primero)
const byCreado = (a, b) => {
  if (!a.creado && !b.creado) return 0
  if (!a.creado) return 1
  if (!b.creado) return -1
  return a.creado < b.creado ? -1 : (a.creado > b.creado ? 1 : 0)
}

// Manija de arrastre: recibe tal cual lo que devuelve drag.handleProps(op).
function DragHandle({ style, className, ...props }) {
  return (
    <span {...props} className={`troquel-drag-handle${className ? ` ${className}` : ''}`} style={{ ...style, display: 'inline-flex', color: 'var(--ink-3)' }}>
      <Icon.Drag />
    </span>
  )
}

function Section({ title, children, style, actions }) {
  return (
    <div className="section" style={{ marginTop: 16, ...style }}>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <span>{title}</span>
        {actions}
      </div>
      {children}
    </div>
  )
}

// ─────────────── Confirmación de remisión (Operador) ───────────────
// ─────────────── Vista Admin ───────────────

// ─────────────── Historial Admin (por días) ───────────────

const fmtDiaHistorial = (iso) => {
  const d = new Date(iso)
  const hoy = new Date()
  const ayer = new Date(); ayer.setDate(hoy.getDate() - 1)
  const mismo = (a, b) => a.toDateString() === b.toDateString()
  const largo = d.toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  if (mismo(d, hoy)) return `Hoy · ${largo}`
  if (mismo(d, ayer)) return `Ayer · ${largo}`
  return largo.charAt(0).toUpperCase() + largo.slice(1)
}
const fmtHoraHistorial = (iso) =>
  new Date(iso).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true })

// Everything the workers logged in Troqueles, newest first, grouped by day.
// Each row: client, reference, who did it and at what time; click to see all
// the technical points of that formato.
function AdminHistorial() {
  const [items, setItems] = useState([])
  const [page, setPage] = useState(1)
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [busqueda, setBusqueda] = useState('')
  const [abierto, setAbierto] = useState(null)
  const busquedaDeb = useDebounced(busqueda)
  const req = useRef(0)

  useEffect(() => { setPage(1) }, [busquedaDeb])

  useEffect(() => {
    const r = ++req.current
    setLoading(true)
    setError(null)
    if (page === 1) setItems([])
    getFormatosCuchillasPagina(page, busquedaDeb)
      .then(d => {
        if (r !== req.current) return
        setItems(prev => (page > 1 ? [...prev, ...asList(d)] : asList(d)))
        setCount(d?.count ?? asList(d).length)
      })
      .catch(e => { if (r === req.current) { setItems([]); setCount(0); setError(e?.message || 'No se pudo cargar el historial') } })
      .finally(() => { if (r === req.current) setLoading(false) })
  }, [page, busquedaDeb])

  const abiertoF = items.find(f => f.id === abierto) || null

  const dias = useMemo(() => {
    const grupos = []
    for (const f of items) {
      const key = new Date(f.fecha_hora).toDateString()
      const last = grupos[grupos.length - 1]
      if (last && last.key === key) last.items.push(f)
      else grupos.push({ key, fecha: f.fecha_hora, items: [f] })
    }
    return grupos
  }, [items])

  const th = { padding: '8px 12px', textAlign: 'left', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--ink-3)', background: 'var(--surface-2)', whiteSpace: 'nowrap' }

  return (
    <Section title="Historial de troqueles por día">
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
        <div style={{ position: 'relative', maxWidth: 420 }}>
          <input
            className="input"
            placeholder="Buscar por OP, cliente, referencia…"
            value={busqueda}
            onChange={e => setBusqueda(e.target.value)}
            style={{ paddingLeft: 32 }}
          />
          <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
            <Icon.Search />
          </span>
        </div>
      </div>
      {error && <div style={{ padding: 16, color: 'var(--danger, #c0392b)', fontSize: 13 }}>✗ {error}</div>}
      {loading && items.length === 0 ? (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
      ) : !error && items.length === 0 ? (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>
          {busquedaDeb.trim() ? `Sin resultados para «${busquedaDeb.trim()}»` : 'Aún no hay registros de troqueles.'}
        </div>
      ) : dias.map(dia => (
        <div key={dia.key}>
          <div style={{ padding: '10px 16px', background: 'var(--surface-2)', borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <span>{fmtDiaHistorial(dia.fecha)}</span>
            <span style={{ color: 'var(--ink-3)', fontWeight: 500 }}>{dia.items.length} {dia.items.length === 1 ? 'registro' : 'registros'}</span>
          </div>
          <div className="table-scroll trabajos-table">
            <table style={{ width: '100%', minWidth: 760, borderCollapse: 'collapse' }}>
              <thead>
                <tr>{['Hora', 'Cliente', 'Referencia', 'OP #', 'Hecho por', 'Estado', ''].map((h, i) => <th key={i} style={th}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {dia.items.map(f => (
                  <FilaHistorial key={f.id} f={f} onOpen={() => setAbierto(f.id)} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="trabajos-cards">
            {dia.items.map(f => <TarjetaHistorial key={f.id} f={f} onOpen={() => setAbierto(f.id)} />)}
          </div>
        </div>
      ))}
      <ScrollInfinito shown={items.length} page={page} count={count} loading={loading} onPage={setPage} noun="registros" />
      {abiertoF && (
        <DetalleSheet
          title={`Formato de cuchillas · ${abiertoF.orden_numero || ''}`}
          subtitle={`${abiertoF.cliente_nombre || '—'} · ${fmtDiaHistorial(abiertoF.fecha_hora)}, ${fmtHoraHistorial(abiertoF.fecha_hora)}`}
          onClose={() => setAbierto(null)}
        >
          <FormatoCuchillasDetalle f={abiertoF} />
        </DetalleSheet>
      )}
    </Section>
  )
}

function FilaHistorial({ f, onOpen }) {
  const td = { padding: '9px 12px', fontSize: 12 }
  return (
    <tr className="trabajos-row" onClick={onOpen} style={{ borderBottom: '1px solid var(--line)' }} title="Clic para ver todo el detalle">
      <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, whiteSpace: 'nowrap' }}>{fmtHoraHistorial(f.fecha_hora)}</td>
      <td style={{ ...td, fontWeight: 650 }}>{f.cliente_nombre || '—'}</td>
      <td style={{ ...td, color: 'var(--ink-2)' }}>{f.referencia || '—'}</td>
      <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontWeight: 700 }}>{f.orden_numero || '—'}</td>
      <td style={{ ...td, fontWeight: 600 }}>{f.operador_username || '—'}</td>
      <td style={td}><EstadoFormatoBadge estado={f.estado} /></td>
      <td style={{ ...td, textAlign: 'right', color: 'var(--ink-3)' }}>›</td>
    </tr>
  )
}

// Same row as a card, for phones (.trabajos-cards).
function TarjetaHistorial({ f, onOpen }) {
  return (
    <button type="button" className="trabajo-card" onClick={onOpen}>
      <div className="tipo-row">
        <EstadoFormatoBadge estado={f.estado} />
        <span className="op">{f.orden_numero || '—'}</span>
      </div>
      <div className="cliente">{f.cliente_nombre || '—'}</div>
      <div className="ref">{f.referencia || 'Sin referencia'}</div>
      <div className="foot">
        <span className="cant">{fmtHoraHistorial(f.fecha_hora)}</span>
        {f.operador_username && <span>· {f.operador_username}</span>}
        <span className="chev">›</span>
      </div>
    </button>
  )
}


function AdminTroqueles() {
  const navigate = useNavigate()
  const [ordenes, setOrdenes] = useState([])
  const [loading, setLoading] = useState(true)
  const [showNueva, setShowNueva] = useState(false)      // modal Nueva tarea de troquel
  const [solicitudes, setSolicitudes] = useState([])     // envíos de remisión bloqueados por falta de precios
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [adminTab, setAdminTab] = useState('cola')       // 'cola' | 'historial' | 'inventario'
  const [busqueda, setBusqueda] = useState('')           // filtro de la cola del operador
  const [prioridadError, setPrioridadError] = useState(null)
  const [reordenandoCliente, setReordenandoCliente] = useState(false)
  const [guardandoOrden, setGuardandoOrden] = useState(false)
  const [undoOrden, setUndoOrden] = useState(null)
  const [clientesContraidos, setClientesContraidos] = useState(() => new Set())
  const contraidosAntesDeArrastrar = useRef(null)

  const loadSolicitudes = () =>
    getRemisionesSolicitadas()
      .then(d => setSolicitudes(asList(d)))
      .catch(() => setSolicitudes([]))

  useEffect(() => { loadSolicitudes() }, [])
  useSyncPolling({
    ordenes: () => (reordenandoCliente || guardandoOrden) ? Promise.resolve() : loadOrdenes(true),
    remisiones_solicitadas: loadSolicitudes,
  })

  const loadOrdenes = (silent = false) => {
    if (!silent) setLoading(true)
    return getOrdenesTodas('?proceso=troquel')
      .then(d => {
        const list = asList(d).sort(byCreado)
        setOrdenes(list)
        return list
      })
      .catch(() => [])
      .finally(() => setLoading(false))
  }

  useEffect(() => { loadOrdenes() }, [])

  const abrirGestion = (ord) => navigate(`/produccion/troqueles/${ord.id}`)

  const handleDelete = (e, ord) => {
    e.stopPropagation()
    if (confirmDelete === ord.id) {
      setOrdenes(prev => prev.filter(o => o.id !== ord.id))
      setConfirmDelete(null)
      deleteOrden(ord.id).catch(() => {
        setOrdenes(prev => [ord, ...prev].sort(byCreado))
      })
    } else {
      setConfirmDelete(ord.id)
    }
  }

  // Cola base: el backend persiste las prioridades de las OPs como bloques de
  // cliente. La prioridad manual manda; lo que nunca se haya priorizado sigue
  // por antigüedad al final.
  const ordenesEnCola = useMemo(() => (
    [...ordenes].sort((a, b) => {
      const pa = a.prioridad_troquel ?? Infinity
      const pb = b.prioridad_troquel ?? Infinity
      return pa !== pb ? pa - pb : byCreado(a, b)
    })
  ), [ordenes])

  const filtrando = !!busqueda.trim()
  // Un cliente es una sola unidad de prioridad. Sus tareas se muestran FIFO,
  // independiente de un orden viejo que las hubiera dejado intercaladas.
  const agruparPorCliente = (lista) => {
    const grupos = new Map()
    for (const orden of lista) {
      const key = orden.cliente
      if (!grupos.has(key)) grupos.set(key, { id: key, nombre: orden.cliente_nombre || 'Sin cliente', ordenes: [] })
      grupos.get(key).ordenes.push(orden)
    }
    return [...grupos.values()].map(g => ({ ...g, ordenes: [...g.ordenes].sort(byCreado) }))
  }

  const clientesEnCola = useMemo(() => agruparPorCliente(ordenesEnCola), [ordenesEnCola])
  const ordenesFiltradas = useMemo(() => {
    const t = norm(busqueda.trim())
    if (!t) return ordenesEnCola
    return ordenesEnCola.filter(o => [o.numero, o.cliente_nombre, o.referencia].some(v => norm(v).includes(t)))
  }, [ordenesEnCola, busqueda])

  const clientesFiltrados = useMemo(() => agruparPorCliente(ordenesFiltradas), [ordenesFiltradas])

  // Reordena clientes completos y persiste la numeración plana que consume el
  // Operador. El backend valida que no falte ningún cliente activo.
  const reordenarClientes = (nuevosClientes, { previous = clientesEnCola, showUndo = true, movedId = null } = {}) => {
    const snapshot = ordenes
    const prioridadPorId = new Map(nuevosClientes.flatMap(g => g.ordenes).map((o, i) => [o.id, i + 1]))
    setOrdenes(prev => prev.map(o => (
      prioridadPorId.has(o.id) ? { ...o, prioridad_troquel: prioridadPorId.get(o.id) } : o
    )))
    setPrioridadError(null)
    setGuardandoOrden(true)
    return setTroquelClientePrioridades(nuevosClientes.map(g => g.id))
      .then(() => {
        if (!showUndo) return
        const movido = movedId != null
          ? nuevosClientes.find(g => String(g.id) === String(movedId))
          : nuevosClientes.find((g, index) => previous[index]?.id !== g.id)
        if (movido) setUndoOrden({ nombre: movido.nombre, posicion: nuevosClientes.indexOf(movido) + 1, previous })
      })
      .catch(() => {
        setOrdenes(snapshot)
        setPrioridadError('No se pudo guardar el orden. Intenta de nuevo.')
      })
      .finally(() => setGuardandoOrden(false))
  }

  useEffect(() => {
    if (!undoOrden) return undefined
    const timer = window.setTimeout(() => setUndoOrden(null), 5000)
    return () => window.clearTimeout(timer)
  }, [undoOrden])

  // Descarta el orden manual a nivel de cliente: gana la tarea más antigua de
  // cada grupo y dentro de él siempre se mantiene FIFO.
  const ordenarPorAntiguedad = () => reordenarClientes(
    [...clientesEnCola].sort((a, b) => byCreado(a.ordenes[0], b.ordenes[0]))
  )

  // Con búsqueda activa se ve solo un pedazo de la cola: reordenar ahí
  // renumeraría mal las OPs escondidas, así que el arrastre se apaga.
  const drag = useDragOrder(clientesFiltrados, reordenarClientes, {
    disabled: filtrando,
    // El gesto tiene dos fases: primero se compacta la cola; tras la breve
    // pulsación sostenida el hook empieza a calcular destinos sobre esa
    // geometría ya estable.
    activationDelay: 260,
    onDragPending: (pending) => {
      if (pending) {
        contraidosAntesDeArrastrar.current = clientesContraidos
        setClientesContraidos(new Set(clientesFiltrados.map(g => g.id)))
      } else if (contraidosAntesDeArrastrar.current) {
        setClientesContraidos(contraidosAntesDeArrastrar.current)
        contraidosAntesDeArrastrar.current = null
      }
    },
    onDragStateChange: (dragging) => {
      setReordenandoCliente(dragging)
      if (!dragging && contraidosAntesDeArrastrar.current) {
        setClientesContraidos(contraidosAntesDeArrastrar.current)
        contraidosAntesDeArrastrar.current = null
      }
    },
  })
  const deshacerOrden = () => {
    if (!undoOrden) return
    const anterior = undoOrden.previous
    setUndoOrden(null)
    reordenarClientes(anterior, { previous: clientesEnCola, showUndo: false })
  }
  const clienteArrastrado = drag.items.find(g => String(g.id) === String(drag.dragId))
  const alternarCliente = (clienteId) => setClientesContraidos(prev => {
    const siguiente = new Set(prev)
    if (siguiente.has(clienteId)) siguiente.delete(clienteId)
    else siguiente.add(clienteId)
    return siguiente
  })

  // Los precios del troquel se ponen sobre la remisión, no en la OP.
  const irAPrecios = (s) => navigate(`/remisiones/${s.remision_id}`)

  return (
    <div onClick={() => setConfirmDelete(null)}>
      <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <button className={`btn sm${adminTab === 'cola' ? ' primary' : ''}`} onClick={() => setAdminTab('cola')}>Cola del Operador</button>
        <button className={`btn sm${adminTab === 'historial' ? ' primary' : ''}`} onClick={() => setAdminTab('historial')}>Historial</button>
        <button className={`btn sm${adminTab === 'inventario' ? ' primary' : ''}`} onClick={() => setAdminTab('inventario')}>Inventario</button>
      </div>
      {adminTab === 'historial' && <div style={{ marginTop: 16 }}><AdminHistorial /></div>}
      {adminTab === 'inventario' && <InventarioSalidas puedeRegistrar={false} />}
      {adminTab === 'cola' && <>
      {solicitudes.length > 0 && (
        <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--danger-soft, #fdecea)', border: '1px solid var(--danger, #c0392b)', fontSize: 13, color: 'var(--ink-2)' }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>
            🔔 Remisiones esperando precios de troquel ({solicitudes.length})
          </div>
          {solicitudes.map(s => (
            <div key={s.id} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, padding: '6px 0', borderTop: '1px solid var(--danger, #c0392b22)' }}>
              <span style={{ flex: 1, minWidth: 220 }}>
                El operador {s.solicitada_por && <strong>{s.solicitada_por}</strong>} solicitó enviar la remisión de{' '}
                <strong style={{ fontFamily: 'JetBrains Mono, monospace' }}>{s.numero}</strong>
                {s.cliente_nombre && <> ({s.cliente_nombre})</>} — faltan los precios del troquel.
              </span>
              {s.remision_id ? (
                <button className="btn sm primary" onClick={() => irAPrecios(s)}>Poner precios en la remisión</button>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                  Aún sin remisión — se crea al terminar la OP
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      <Section
        title={`Cola del Operador${ordenesEnCola.length ? ` (${ordenesEnCola.length})` : ''}`}
        actions={<button className="btn sm primary" onClick={() => setShowNueva(true)}>+ Nueva tarea de troquel</button>}
      >
        <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 12, color: 'var(--ink-3)' }}>
          La prioridad se define por cliente: el grupo #1 se trabaja primero y sus troqueles se mantienen en orden de subida (FIFO).
          {filtrando
            ? ' Limpia la búsqueda para poder reordenar la cola.'
            : ' Mantén y arrastra la manija de un cliente para cambiar su puesto en la cola.'}
        </div>
        {prioridadError && (
          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 12, color: 'var(--danger, #c0392b)' }}>
            ✗ {prioridadError}
          </div>
        )}
        {clientesEnCola.length > 1 && (
          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <button className="btn sm" onClick={ordenarPorAntiguedad} title="Descarta el orden manual y vuelve a ordenar por fecha de subida">
              Ordenar clientes por antigüedad
            </button>
          </div>
        )}
        {loading ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
        ) : ordenesEnCola.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>No hay OPs con troquel activo</div>
        ) : (
          <>
          <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
            <div style={{ position: 'relative', maxWidth: 420 }}>
              <input
                className="input"
                placeholder="Buscar por número, cliente, referencia…"
                value={busqueda}
                onChange={e => setBusqueda(e.target.value)}
                style={{ paddingLeft: 32 }}
              />
              <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
                <Icon.Search />
              </span>
            </div>
          </div>
          {ordenesFiltradas.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Sin resultados para «{busqueda.trim()}»</div>
          ) : (
          <>
            <div className="troquel-client-queue" data-drag-list>
            {drag.items.map((grupo, idx) => {
              const dr = drag.rowProps(grupo)
              const contraido = clientesContraidos.has(grupo.id)
              return (
                <div key={grupo.id} {...dr} className="troquel-client-group" style={dr.style}>
                  <div className="troquel-client-header">
                    {!filtrando && <DragHandle {...drag.handleProps(grupo)} />}
                    <div className="troquel-client-rank">{idx + 1}</div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 750 }}>{grupo.nombre}</div>
                      <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>
                        {grupo.ordenes.length} {grupo.ordenes.length === 1 ? 'troquel pendiente' : 'troqueles pendientes'} · FIFO por subida
                      </div>
                    </div>
                    <span className="troquel-client-priority">Prioridad #{idx + 1}</span>
                    <button
                      className="troquel-client-toggle"
                      type="button"
                      onClick={(e) => { e.stopPropagation(); alternarCliente(grupo.id) }}
                      aria-expanded={!contraido}
                      title={contraido ? 'Mostrar tareas de este cliente' : 'Ocultar tareas de este cliente'}
                    >
                      <Icon.Chev style={{ transform: contraido ? 'rotate(0deg)' : 'rotate(90deg)' }} />
                      <span>{contraido ? 'Mostrar' : 'Ocultar'}</span>
                    </button>
                  </div>
                  <div className={'troquel-client-tasks-wrap' + (contraido ? ' is-collapsed' : '')}>
                    <div className="table-scroll">
                      <table className="troquel-client-tasks">
                      <thead><tr>{['OP #', 'Subida', 'Referencia', 'Progreso', ''].map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
                      <tbody>{grupo.ordenes.map(ord => {
                        const sub = fmtSubida(ord.creado)
                        return <tr key={ord.id} onClick={() => abrirGestion(ord)}>
                          <td className="op-number">{ord.numero}</td>
                          <td style={{ color: sub.color, fontWeight: 600 }}>{sub.txt}</td>
                          <td className="op-reference">{ord.referencia}</td>
                          <td>{ord.progreso ? <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ProgressBar pct={ord.progreso.porcentaje} /><span className="op-progress">{ord.progreso.completados}/{ord.progreso.total}</span></div> : '—'}</td>
                          <td onClick={e => e.stopPropagation()}><button className={'btn sm' + (confirmDelete === ord.id ? ' danger' : '')} onClick={e => handleDelete(e, ord)}>{confirmDelete === ord.id ? '¿Eliminar?' : 'Eliminar'}</button></td>
                        </tr>
                      })}</tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )
            })}
            </div>
            {drag.dragging && clienteArrastrado && drag.pointer && (
              <div className="troquel-drag-ghost" style={{ left: drag.pointer.x + 16, top: drag.pointer.y + 16 }}>
                <Icon.Drag /> <strong>{clienteArrastrado.nombre}</strong><span>{clienteArrastrado.ordenes.length} troquel(es)</span>
              </div>
            )}
            {undoOrden && (
              <div className="troquel-order-snackbar" role="status">
                <span>{undoOrden.nombre} movido a posición {undoOrden.posicion}</span>
                <button type="button" onClick={deshacerOrden}>DESHACER</button>
              </div>
            )}
          </>
          )}
          </>
        )}
      </Section>

      </>}

      {showNueva && (
        <NuevaTareaTroquelModal
          onClose={() => setShowNueva(false)}
          onCreated={(orden) => {
            setShowNueva(false)
            abrirGestion(orden)
          }}
        />
      )}
    </div>
  )
}

// ─────────────── Vista Operador ───────────────

// El Operador puede corregir referencia / fecha de entrega / cliente de la OP.
// Cada cambio queda auditado server-side (quién / cuándo). El cliente se bloquea
// cuando la OP proviene de una cotización (coherente con el backend).
function OperadorOpDatos({ orden, onSaved }) {
  const locked = !!orden.desde_cotizacion
  const [referencia, setReferencia] = useState(orden.referencia || '')
  const [clienteId, setClienteId] = useState(orden.cliente || null)
  const [clienteNombre, setClienteNombre] = useState(orden.cliente_nombre || '')
  const [suggestions, setSuggestions] = useState([])
  const [showSugg, setShowSugg] = useState(false)
  const searchVersion = useRef(0)

  useEffect(() => {
    searchVersion.current += 1
    setReferencia(orden.referencia || '')
    setClienteId(orden.cliente || null)
    setClienteNombre(orden.cliente_nombre || '')
    setSuggestions([]); setShowSugg(false)
  }, [orden.id])

  const buscarClientes = (q) => {
    setClienteNombre(q)
    setClienteId(null)   // sin sugerencia elegida no hay cliente válido
    const version = ++searchVersion.current
    if (!q || q.trim().length < 2) { setSuggestions([]); setShowSugg(false); return }
    getClientes(q)
      .then(d => {
        if (version !== searchVersion.current) return
        const list = asList(d)
        const exact = exactClientMatch(q, list)
        if (exact) { elegirCliente(exact); return }
        setSuggestions(list); setShowSugg(list.length > 0)
      })
      .catch(() => { if (version === searchVersion.current) { setSuggestions([]); setShowSugg(false) } })
  }

  const elegirCliente = (c) => {
    searchVersion.current += 1
    setClienteId(c.id); setClienteNombre(c.nombre); setShowSugg(false)
  }

  const { status: saveStatus, retry: retrySave } = useAutosave(
    { referencia, clienteId },
    (v) => {
      const payload = { referencia: v.referencia.trim() }
      if (!locked) payload.cliente = v.clienteId
      return editarCamposOrden(orden.id, payload).then(full => { onSaved && onSaved(full) })
    },
    { enabled: false, isValid: (v) => locked || !!v.clienteId }
  )
  const needsClienteSelection = !locked && !clienteId && clienteNombre.trim().length > 0

  const lbl = { fontSize: 11, fontWeight: 700, color: 'var(--ink-3)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }
  return (
    <div style={{ marginTop: 16, overflow: 'visible' }} className="section">
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13, display: 'flex', alignItems: 'center', gap: 12 }}>
        <span><span style={{ fontFamily: 'JetBrains Mono, monospace' }}>{orden.numero}</span> — Datos de la OP</span>
        <span style={{ marginLeft: 'auto', fontWeight: 400, color: 'var(--ink-3)' }} title="Unidades del producto en la OP — no es la cantidad de troqueles">Uds. OP: {orden.cantidad}</span>
      </div>
      <div style={{ padding: 16, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>
        <div style={{ flex: '1 1 220px', minWidth: 200 }}>
          <div style={lbl}>Cliente{locked && ' (bloqueado — OP de cotización)'}</div>
          <div style={{ position: 'relative' }}>
            <input
              className="input"
              style={{ width: '100%' }}
              placeholder="Buscar cliente…"
              value={clienteNombre}
              disabled={locked}
              onChange={e => buscarClientes(e.target.value)}
              onBlur={() => setTimeout(() => setShowSugg(false), 150)}
              onFocus={() => suggestions.length > 0 && setShowSugg(true)}
            />
            {showSugg && (
              <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200, background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', marginTop: 2, maxHeight: 240, overflowY: 'auto' }}>
                {suggestions.map(c => (
                  <div
                    key={c.id}
                    onMouseDown={() => elegirCliente(c)}
                    style={{ padding: '9px 12px', cursor: 'pointer', fontSize: 13 }}
                    onMouseEnter={e => e.currentTarget.style.background = 'var(--surface-2)'}
                    onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                  >{c.nombre}</div>
                ))}
              </div>
            )}
          </div>
        </div>
        <div style={{ flex: '1 1 220px', minWidth: 200 }}>
          <div style={lbl}>Referencia</div>
          <input className="input" style={{ width: '100%' }} value={referencia} onChange={e => setReferencia(e.target.value)} />
        </div>
        <div style={{ flex: '0 0 auto' }}>
          <div style={lbl}>Fecha de subida</div>
          <div style={{ padding: '9px 0', fontSize: 13, color: 'var(--ink-2)' }}>{fmtFechaCorta(orden.creado)}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {needsClienteSelection
            ? <span style={{ fontSize: 12, color: 'var(--danger, #c0392b)' }}>Selecciona un cliente de la lista</span>
            : (
              <>
                <button className="btn sm" onClick={retrySave} disabled={saveStatus === 'saving'}>Guardar</button>
                <SaveStatus status={saveStatus} onRetry={retrySave} style={{ fontSize: 12 }} />
              </>
            )}
        </div>
      </div>
    </div>
  )
}

function OperadorTroqueles() {
  const { user } = useAuth()
  // Retirar un formato ya enviado (cancelar envío / devolver / desbloquear) es
  // corregir un envío: solo el jefe de producción o el Admin.
  const corrige = puedeCorregirRegistros(user)
  const esGeneral = puedeRemisionesGenerales(user)  // última revisión antes de remisionar
  const navigate = useNavigate()
  const [tab, setTab] = useState('pendientes')
  const [showNueva, setShowNueva] = useState(false)   // modal Nueva tarea de troquel
  const [lista, setLista] = useState([])
  const [busqueda, setBusqueda] = useState('')
  const [loadingLista, setLoadingLista] = useState(true)
  const [orden, setOrden] = useState(null)
  const [opening, setOpening] = useState(false)
  const [formatos, setFormatos] = useState([])
  const [loadingFormatos, setLoadingFormatos] = useState(false)
  const [cancelando, setCancelando] = useState(false)
  const [cancelError, setCancelError] = useState(null)
  // Desbloqueo inline desde el historial: formato en curso + error, para poder
  // editar un formato aprobado sin salir de la tabla del historial.
  const [histUnlockBusy, setHistUnlockBusy] = useState(null)
  const [histUnlockError, setHistUnlockError] = useState(null)
  // Historial: formatos de cuchillas (todas las OPs / operadores) y remisiones generadas
  const [histTab, setHistTab] = useState('formatos')  // 'formatos' | 'remisiones'
  const [historial, setHistorial] = useState([])
  const [loadingHistorial, setLoadingHistorial] = useState(false)
  const [editHist, setEditHist] = useState(null)
  const [busquedaHist, setBusquedaHist] = useState('')
  const [histPage, setHistPage] = useState(1)
  const [histCount, setHistCount] = useState(0)
  const histReq = useRef(0)  // descarta respuestas viejas (cambio de página/búsqueda)
  const [histRem, setHistRem] = useState([])
  const [loadingHistRem, setLoadingHistRem] = useState(false)
  const [busquedaHistRem, setBusquedaHistRem] = useState('')
  const [histRemPage, setHistRemPage] = useState(1)
  const [histRemCount, setHistRemCount] = useState(0)
  const histRemReq = useRef(0)
  const [histRemBusy, setHistRemBusy] = useState(null)   // id de remisión en PDF/devolución
  const [histRemError, setHistRemError] = useState(null)
  const [loadHistRemError, setLoadHistRemError] = useState(null)  // fallo al cargar el historial
  // Tab de remisiones del Operador (consolidar varias OP de un cliente en un PDF)
  const [remisionables, setRemisionables] = useState([])
  const [loadingRem, setLoadingRem] = useState(false)
  const [loadRemError, setLoadRemError] = useState(null)  // fallo al cargar la cola
  const [avisoCliente, setAvisoCliente] = useState(null)  // intento de mezclar clientes
  const [busquedaRem, setBusquedaRem] = useState('')
  const [selRem, setSelRem] = useState([])          // ids de OP seleccionadas
  const [selCliente, setSelCliente] = useState(null) // cliente_id de la selección
  const [genBusy, setGenBusy] = useState(false)
  const [genError, setGenError] = useState(null)
  const [genOk, setGenOk] = useState(null)          // número de la última remisión generada
  const [genSinPdf, setGenSinPdf] = useState(null)  // generada, pero el PDF no se descargó
  const [confirmGen, setConfirmGen] = useState(false) // modal previo a generar
  const [previewOp, setPreviewOp] = useState(null)     // OP en vista previa (solo lectura del PDF)
  const [editFormatoRem, setEditFormatoRem] = useState(null) // { op, formato } en revisión final
  const [abriendoFormato, setAbriendoFormato] = useState(null) // id de OP cargando su formato

  const loadLista = (silent = false) => {
    if (!silent) setLoadingLista(true)
    getOrdenesPendientes('troquel')
      .then(d => setLista(asList(d)))
      .catch(() => setLista([]))
      .finally(() => setLoadingLista(false))
  }

  useEffect(() => { loadLista() }, [])

  const busquedaHistDeb = useDebounced(busquedaHist)
  const busquedaHistRemDeb = useDebounced(busquedaHistRem)

  // Una sola página (50) por consulta; la búsqueda se hace en el servidor.
  const loadHistorial = (page = 1, search = busquedaHistDeb) => {
    if (page === 1 && histPage !== 1) { setHistPage(1); return }
    const req = ++histReq.current
    if (page === 1) setHistorial([])
    setLoadingHistorial(true)
    getFormatosCuchillasPagina(page, search)
      .then(d => {
        if (req !== histReq.current) return
        setHistorial(prev => (page > 1 ? [...prev, ...asList(d)] : asList(d)))
        setHistCount(d?.count ?? asList(d).length)
      })
      .catch(() => { if (req === histReq.current) { setHistorial([]); setHistCount(0) } })
      .finally(() => { if (req === histReq.current) setLoadingHistorial(false) })
  }

  const loadHistRem = (page = 1, search = busquedaHistRemDeb) => {
    if (page === 1 && histRemPage !== 1) { setHistRemPage(1); return }
    const req = ++histRemReq.current
    setLoadingHistRem(true)
    setLoadHistRemError(null)
    if (page === 1) setHistRem([])
    getRemisionesGeneradasOperadorPagina(page, search)
      .then(d => {
        if (req !== histRemReq.current) return
        setHistRem(prev => (page > 1 ? [...prev, ...asList(d)] : asList(d)))
        setHistRemCount(d?.count ?? asList(d).length)
      })
      .catch(e => {
        if (req !== histRemReq.current) return
        setHistRem([]); setHistRemCount(0)
        setLoadHistRemError(e?.message || 'No se pudo cargar el historial')
      })
      .finally(() => { if (req === histRemReq.current) setLoadingHistRem(false) })
  }

  // Al cambiar la búsqueda se vuelve a la página 1.
  useEffect(() => { setHistPage(1) }, [busquedaHistDeb])
  useEffect(() => { setHistRemPage(1) }, [busquedaHistRemDeb])

  useEffect(() => {
    if (tab !== 'historial' || histTab !== 'formatos') return
    loadHistorial(histPage, busquedaHistDeb)
  }, [tab, histTab, histPage, busquedaHistDeb])

  useEffect(() => {
    if (tab !== 'historial' || histTab !== 'remisiones') return
    loadHistRem(histRemPage, busquedaHistRemDeb)
  }, [tab, histTab, histRemPage, busquedaHistRemDeb])

  // Un fallo acá no puede verse igual que una cola vacía: mostrar "No hay
  // troqueles pendientes de remisión" cuando en realidad el backend falló es
  // lo que hace que un problema de permisos o de red se lea como "el troquel
  // que envié no llegó".
  const loadRemisionables = () => {
    setLoadingRem(true)
    setLoadRemError(null)
    getRemisionablesOperador()
      .then(d => setRemisionables(asList(d)))
      .catch(e => { setRemisionables([]); setLoadRemError(e?.message || 'No se pudo cargar la cola de remisiones') })
      .finally(() => setLoadingRem(false))
  }

  useEffect(() => { if (tab === 'remisiones') loadRemisionables() }, [tab])

  // Tiempo real: refrescar la lista de pendientes solo cuando se está viendo
  useSyncPolling({ ordenes: () => loadLista(true) }, { enabled: !orden && tab === 'pendientes' })

  // Remisionables filtradas por búsqueda y agrupadas por cliente
  const remisionablesFiltradas = useMemo(() => {
    const t = norm(busquedaRem.trim())
    if (!t) return remisionables
    return remisionables.filter(op => [op.numero, op.cliente_nombre, op.referencia].some(v => norm(v).includes(t)))
  }, [remisionables, busquedaRem])

  const gruposRem = useMemo(() => {
    const map = new Map()
    for (const op of remisionablesFiltradas) {
      const key = op.cliente_id
      if (!map.has(key)) map.set(key, { cliente_id: key, cliente_nombre: op.cliente_nombre, ops: [] })
      map.get(key).ops.push(op)
    }
    return [...map.values()]
  }, [remisionablesFiltradas])

  // Una remisión es de un solo cliente. Al marcar una OP de otro cliente NO se
  // reinicia la selección en silencio (así se perdían troqueles ya marcados sin
  // que el operador lo notara): se avisa y el cambio de cliente queda como una
  // acción aparte.
  const toggleRem = (op) => {
    setGenError(null)
    if (selCliente !== null && op.cliente_id !== selCliente) {
      setAvisoCliente(op)
      return
    }
    setAvisoCliente(null)
    setSelCliente(op.cliente_id)
    setSelRem(prev => {
      const next = prev.includes(op.id) ? prev.filter(x => x !== op.id) : [...prev, op.id]
      if (next.length === 0) setSelCliente(null)
      return next
    })
  }

  // Cambio de cliente pedido a propósito desde el aviso.
  const cambiarClienteSeleccion = (op) => {
    setAvisoCliente(null)
    setSelCliente(op.cliente_id)
    setSelRem([op.id])
  }

  // No borra nada: solo saca la OP de esta cola. Sigue intacta y a cargo del
  // Admin de ahí en adelante.
  const [descartandoRem, setDescartandoRem] = useState(null)

  // Devolver para corregir: cancela el envío del formato (→ borrador), lo que
  // borra su remisión pendiente y devuelve la OP a la cola de troqueles; luego
  // abre la OP para editar el formato de una vez.
  const [devolviendoRem, setDevolviendoRem] = useState(null)
  const devolverRem = async (op) => {
    if (!(await confirmar({
      title: `¿Devolver ${op.numero} para corregir su formato de cuchillas?`,
      message: 'Sale de remisiones y vuelve a la cola de troqueles como borrador. Cuando la reenvíes, volverá a aparecer aquí.',
      confirmLabel: 'Devolver',
    }))) return
    setDevolviendoRem(op.id)
    setGenError(null)
    try {
      await cancelarEnvioFormato(op.formato_id)
      setSelRem(prev => {
        const next = prev.filter(id => id !== op.id)
        if (next.length === 0) setSelCliente(null)
        return next
      })
      loadRemisionables()
      abrir(op)
    } catch (e) {
      setGenError(e?.message || 'No se pudo devolver la OP')
    } finally {
      setDevolviendoRem(null)
    }
  }

  const descartarRem = async (op) => {
    if (!(await confirmar({
      title: `¿Descartar ${op.numero}?`,
      message: 'Esto NO genera la remisión ni la envía a nadie: solo la quita de tu lista y ya no podrás remisionarla desde aquí.\n\nPara remisionarla, cancela, marca su casilla y usa «Generar remisión».',
      confirmLabel: 'Descartar',
      danger: true,
    }))) return
    setDescartandoRem(op.id)
    setGenError(null)
    try {
      await descartarRemisionableOperador(op.id)
      setSelRem(prev => prev.filter(id => id !== op.id))
      loadRemisionables()
    } catch (e) {
      setGenError(e?.message || 'No se pudo descartar')
    } finally {
      setDescartandoRem(null)
    }
  }

  // Descarga el PDF de una remisión ya creada (al generarla y al re-descargarla
  // desde el historial).
  const descargarPdfRemision = async (remisionId) => {
    const r = await pdfRemisionOperadorConsolidada(remisionId)
    if (!r.ok) {
      const body = await r.json().catch(() => null)
      throw new Error(body?.error || `HTTP ${r.status}`)
    }
    const nombre = (r.headers.get('Content-Disposition') || '').match(/filename="(.+?)"/)?.[1]
    const blob = await r.blob()
    saveBlob(blob, nombre || 'Remision.pdf')
  }

  const generarRemision = async (datos) => {
    if (!selRem.length) return
    setGenBusy(true)
    setGenError(null)
    setGenOk(null)
    setGenSinPdf(null)
    try {
      // The REM- number exists only once the PDF does: if the PDF fails the
      // remisión goes back to the queue and this throws.
      const { numero, blob, filename } = await generarRemisionConPdf(selRem, datos)
      setSelRem([]); setSelCliente(null); setAvisoCliente(null)
      setConfirmGen(false)
      setGenOk(numero)
      loadRemisionables()
      saveBlob(blob, filename)
    } catch (e) {
      loadRemisionables()
      setGenError(e.message || 'No se pudo generar la remisión')
    } finally {
      setGenBusy(false)
    }
  }

  const rehacerPdfRemision = async (rem) => {
    setHistRemBusy(rem.id)
    setHistRemError(null)
    try {
      await descargarPdfRemision(rem.id)
    } catch (e) {
      setHistRemError(e?.message || 'No se pudo generar el PDF')
    } finally {
      setHistRemBusy(null)
    }
  }

  const devolverRemision = async (rem) => {
    if (!(await confirmar({
      title: `¿Devolver las OPs de ${rem.numero} a la cola de remisiones?`,
      message: 'Podrás volver a generarla.',
      confirmLabel: 'Devolver',
    }))) return
    setHistRemBusy(rem.id)
    setHistRemError(null)
    try {
      await devolverRemisionOperador(rem.id)
      loadHistRem()
      loadRemisionables()
    } catch (e) {
      setHistRemError(e?.message || 'No se pudo devolver la remisión')
    } finally {
      setHistRemBusy(null)
    }
  }

  const filtrandoLista = !!busqueda.trim()
  const listaFiltrada = useMemo(() => {
    const t = norm(busqueda.trim())
    if (!t) return lista
    return lista.filter(op => [op.numero, op.cliente_nombre, op.referencia].some(v => norm(v).includes(t)))
  }, [lista, busqueda])


  // Recarga el historial de cambios de la OP abierta tras cada guardado.
  const [cambiosKey, setCambiosKey] = useState(0)
  const refrescarCambios = () => setCambiosKey(k => k + 1)

  const loadFormatos = (ordenId) => {
    setLoadingFormatos(true)
    getFormatosCuchillas(ordenId)
      .then(d => setFormatos(asList(d)))
      .catch(() => setFormatos([]))
      .finally(() => { setLoadingFormatos(false); refrescarCambios() })
  }

  const abrir = (op) => {
    setOpening(true)
    setCancelError(null)
    getOrdenProduccion(op.id)
      .then(full => { setOrden(full); loadFormatos(full.id) })
      .catch(() => {})
      .finally(() => setOpening(false))
  }

  const esMio = (f) => !!user?.username && f?.operador_username === user.username

  // Cancelar el envío del formato para volver a editarlo (→ borrador). Deshace el
  // cierre del troquel y borra su remisión; si el Admin ya liquidó (409), se
  // muestra el motivo y se refresca el estado real.
  const cancelarEnvio = async (formatoId) => {
    if (!(await confirmar({ title: '¿Cancelar el envío del formato para volver a editarlo?', confirmLabel: 'Cancelar envío', cancelLabel: 'No' }))) return
    setCancelando(true)
    setCancelError(null)
    cancelarEnvioFormato(formatoId)
      .catch(e => setCancelError(e?.message || 'No se pudo cancelar el envío'))
      .finally(() => {
        setCancelando(false)
        loadFormatos(orden.id)
      })
  }

  // Desbloquear un formato aprobado directamente desde el historial: cancela su
  // envío (saca la remisión, vuelve a borrador) y abre el editor de una vez con
  // el formato ya actualizado que devuelve el servidor.
  const desbloquearYEditar = (f) => {
    setHistUnlockBusy(f.id)
    setHistUnlockError(null)
    cancelarEnvioFormato(f.id)
      .then(updated => { setEditHist(updated); loadHistorial() })
      .catch(e => setHistUnlockError(e?.message || 'No se pudo desbloquear el formato'))
      .finally(() => setHistUnlockBusy(null))
  }

  // Última revisión (General / jefe / Admin): abre el formato ya enviado de la OP
  // para corregirlo sin devolverlo a la cola; la OP sigue lista para remisionar.
  const abrirFormatoRem = async (op) => {
    setAbriendoFormato(op.id)
    setGenError(null)
    try {
      const fs = asList(await getFormatosCuchillas(op.id))
      const formato = fs.find(f => f.id === op.formato_id) || fs[0]
      if (!formato) throw new Error('No se encontró el formato de cuchillas de esta OP')
      setEditFormatoRem({ op, formato })
    } catch (e) {
      setGenError(e?.message || 'No se pudo abrir el formato de cuchillas')
    } finally {
      setAbriendoFormato(null)
    }
  }

  const volver = () => { setOrden(null); setFormatos([]); loadLista() }

  if (!orden) {
    const puedeEditar = (f) => f.estado !== 'aprobado' && esMio(f)
    const puedeDesbloquear = (f) => f.estado === 'aprobado' && corrige
    return (
      <>
        <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
          <button className={`btn sm${tab === 'pendientes' ? ' primary' : ''}`} onClick={() => { setTab('pendientes'); setEditHist(null) }}>Pendientes</button>
          <button className={`btn sm${tab === 'remisiones' ? ' primary' : ''}`} onClick={() => { setTab('remisiones'); setEditHist(null) }}>Remisiones</button>
          <button className={`btn sm${tab === 'historial' ? ' primary' : ''}`} onClick={() => setTab('historial')}>Historial</button>
          <button className={`btn sm${tab === 'inventario' ? ' primary' : ''}`} onClick={() => { setTab('inventario'); setEditHist(null) }}>Inventario</button>
        </div>

        {tab === 'inventario' && <InventarioSalidas />}

        {tab === 'historial' && editHist && (
          <>
            <button className="btn" style={{ marginTop: 16 }} onClick={() => setEditHist(null)}><Icon.ArrowLeft /> Volver al historial</button>
            {editHist.estado === 'pendiente' && (
              <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--warn-soft, #fef6e7)', border: '1px solid var(--warn, #e0a800)', fontSize: 13, color: 'var(--ink-2)' }}>
                ⏳ Este formato sigue <strong>pendiente de aprobación</strong>; al guardar los cambios seguirá en la cola del administrador.
              </div>
            )}
            <Section title={`Editar formato — OP ${editHist.orden_numero || ''}${editHist.cliente_nombre ? ` · ${editHist.cliente_nombre}` : ''}`}>
              <FormatoCuchillasForm
                resubmit
                formato={editHist}
                ordenId={editHist.orden}
                onCreated={() => { setEditHist(null); loadHistorial() }}
                onDraftSaved={refrescarCambios}
              />
            </Section>
            <OrdenCambiosPanel ordenId={editHist.orden} refreshKey={cambiosKey} />
          </>
        )}

        {tab === 'historial' && !editHist && (
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <button className={`btn sm${histTab === 'formatos' ? ' primary' : ''}`} onClick={() => setHistTab('formatos')}>Formatos</button>
            <button className={`btn sm${histTab === 'remisiones' ? ' primary' : ''}`} onClick={() => setHistTab('remisiones')}>Remisiones</button>
          </div>
        )}

        {tab === 'historial' && !editHist && histTab === 'remisiones' && (
          <Section title="Remisiones generadas">
            <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 12, color: 'var(--ink-3)' }}>
              Cada remisión que generas sale de la cola y queda aquí. Puedes volver a descargar su PDF, o devolverla para rehacerla mientras el administrador no la haya liquidado.
            </div>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
              <div style={{ position: 'relative', maxWidth: 420 }}>
                <input
                  className="input"
                  placeholder="Buscar por remisión, cliente, OP, referencia…"
                  value={busquedaHistRem}
                  onChange={e => setBusquedaHistRem(e.target.value)}
                  style={{ paddingLeft: 32 }}
                />
                <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
                  <Icon.Search />
                </span>
              </div>
              {histRemError && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--danger, #c0392b)' }}>✗ {histRemError}</div>}
            </div>
            {loadingHistRem && histRem.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
            ) : loadHistRemError ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--danger, #c0392b)', fontSize: 13 }}>
                ✗ {loadHistRemError}
                <div style={{ marginTop: 8 }}>
                  <button className="btn sm" onClick={() => loadHistRem()}>Reintentar</button>
                </div>
              </div>
            ) : histRem.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>
                {busquedaHistRem.trim() ? `Sin resultados para «${busquedaHistRem.trim()}»` : 'Todavía no has generado remisiones.'}
              </div>
            ) : (
              <div className="table-scroll">
              <table style={{ width: '100%', minWidth: 820, borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', fontSize: 12, color: 'var(--ink-3)' }}>
                    <th style={{ padding: '8px 12px' }}>Remisión</th>
                    <th style={{ padding: '8px 12px' }}>Fecha</th>
                    <th style={{ padding: '8px 12px' }}>Cliente</th>
                    <th style={{ padding: '8px 12px' }}>Troqueles</th>
                    <th style={{ padding: '8px 12px' }}>Generada por</th>
                    <th style={{ padding: '8px 12px' }}>Estado</th>
                    <th style={{ padding: '8px 12px' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {histRem.map((rem, idx) => {
                    const def = REMISION_STATUS_DEFS.find(s => s.id === rem.estado)
                    const busy = histRemBusy === rem.id
                    return (
                      <tr key={rem.id} style={{ borderBottom: '1px solid var(--line)', background: idx % 2 ? 'var(--surface-2)' : 'var(--surface)' }}>
                        <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 13 }}>{rem.numero}</td>
                        <td style={{ padding: '10px 12px', fontSize: 12, color: 'var(--ink-2)' }}>{fmtFechaCorta(rem.generada_en || rem.fecha)}</td>
                        <td style={{ padding: '10px 12px', fontWeight: 600 }}>{rem.cliente_nombre || '—'}</td>
                        <td style={{ padding: '10px 12px', fontSize: 12, color: 'var(--ink-2)' }}>
                          {(rem.ops || []).map(op => (
                            <div key={op.numero}>
                              <span style={{ fontFamily: 'JetBrains Mono, monospace' }}>{op.numero}</span>
                              {op.referencia ? ` · ${op.referencia}` : ''}
                            </div>
                          ))}
                        </td>
                        <td style={{ padding: '10px 12px', fontSize: 12, color: 'var(--ink-2)' }}>{rem.generada_por_username || '—'}</td>
                        <td style={{ padding: '10px 12px' }}>
                          {def && <span className={'badge ' + def.cls}><span className="dot"></span>{def.label}</span>}
                        </td>
                        <td style={{ padding: '10px 12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button className="btn sm" disabled={busy} onClick={() => rehacerPdfRemision(rem)}>PDF</button>
                          {rem.estado === 'pendiente' && (
                            <button className="btn sm" style={{ marginLeft: 6 }} disabled={busy} onClick={() => devolverRemision(rem)}>Devolver</button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              </div>
            )}
            {!loadHistRemError && (
              <ScrollInfinito shown={histRem.length} page={histRemPage} count={histRemCount} loading={loadingHistRem} onPage={setHistRemPage} noun="remisiones" />
            )}
          </Section>
        )}

        {tab === 'historial' && !editHist && histTab === 'formatos' && (
          <Section title="Historial de formatos de cuchillas">
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
              <div style={{ position: 'relative', maxWidth: 420 }}>
                <input
                  className="input"
                  placeholder="Buscar por OP, cliente, referencia…"
                  value={busquedaHist}
                  onChange={e => setBusquedaHist(e.target.value)}
                  style={{ paddingLeft: 32 }}
                />
                <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
                  <Icon.Search />
                </span>
              </div>
            </div>
            {histUnlockError && (
              <div style={{ margin: '0 16px 12px', fontSize: 12, color: 'var(--danger, #c0392b)' }}>{histUnlockError}</div>
            )}
            {!loadingHistorial && historial.length === 0 && busquedaHistDeb.trim() ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Sin resultados para «{busquedaHistDeb.trim()}»</div>
            ) : (
              <FormatosCuchillasHistory
                formatos={historial}
                loading={loadingHistorial && historial.length === 0}
                compact
                onEdit={setEditHist}
                canEdit={puedeEditar}
                onUnlock={desbloquearYEditar}
                canUnlock={puedeDesbloquear}
                unlockBusyId={histUnlockBusy}
              />
            )}
            <ScrollInfinito shown={historial.length} page={histPage} count={histCount} loading={loadingHistorial} onPage={setHistPage} noun="formatos" />
          </Section>
        )}

        {tab === 'pendientes' && (
          <Section
            title="Troqueles del día — selecciona una OP"
            actions={
              <button className="btn sm primary" onClick={() => setShowNueva(true)}>
                + Nueva tarea de troquel
              </button>
            }
          >
            {!loadingLista && lista.length > 0 && (
              <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 12, color: 'var(--ink-3)' }}>
                Orden de la cola: lo define el administrador.
              </div>
            )}
            {loadingLista ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
            ) : lista.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>No hay troqueles pendientes 🎉</div>
            ) : (
              <>
              <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
                <div style={{ position: 'relative', maxWidth: 420 }}>
                  <input
                    className="input"
                    placeholder="Buscar por número, cliente, referencia…"
                    value={busqueda}
                    onChange={e => setBusqueda(e.target.value)}
                    style={{ paddingLeft: 32 }}
                  />
                  <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
                    <Icon.Search />
                  </span>
                </div>
              </div>
              {listaFiltrada.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Sin resultados para «{busqueda.trim()}»</div>
              ) : (
              <div className="table-scroll">
              <table style={{ width: '100%', minWidth: 760, borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--line)' }}>
                    {['#', 'OP #', 'Subida', 'Cliente', 'Referencia', ''].map((h, i) => (
                      <th key={i} style={{ padding: '10px 12px', textAlign: 'left', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--ink-3)', background: 'var(--surface-2)' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {listaFiltrada.map((op, idx) => {
                    const sub = fmtSubida(op.creado)
                    const devuelto = op.formato_estado === 'devuelto'
                    return (
                      <tr key={op.id}
                        style={{
                          borderBottom: '1px solid var(--line)',
                          background: devuelto ? 'var(--danger-soft, #fdecea)' : (idx % 2 ? 'var(--surface-2)' : 'var(--surface)'),
                          borderLeft: devuelto ? '3px solid var(--danger, #c0392b)' : '3px solid transparent',
                          cursor: 'pointer',
                        }}
                        onClick={() => !opening && abrir(op)}>
                        <td style={{ padding: '12px', fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 13, color: 'var(--ink-3)', width: 40 }}>{idx + 1}</td>
                        <td style={{ padding: '12px', fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 13 }}>
                          <span title={devuelto ? op.formato_devolucion_motivo : undefined} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            {op.numero}
                            {devuelto && <EstadoFormatoBadge estado="devuelto" />}
                          </span>
                        </td>
                        <td style={{ padding: '12px', fontSize: 12, fontWeight: 600, color: sub.color }}>{sub.txt}</td>
                        <td style={{ padding: '12px', fontWeight: 600 }}>{op.cliente_nombre || '—'}</td>
                        <td style={{ padding: '12px', color: 'var(--ink-2)' }}>{op.referencia}</td>
                        <td style={{ padding: '12px' }}>
                          <button className="btn sm primary" disabled={opening} onClick={e => { e.stopPropagation(); abrir(op) }}>Abrir</button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              </div>
              )}
              </>
            )}
          </Section>
        )}

        {tab === 'remisiones' && editFormatoRem && (
          <>
            <button className="btn" style={{ marginTop: 16 }} onClick={() => { setEditFormatoRem(null); loadRemisionables() }}>
              <Icon.ArrowLeft /> Volver a remisiones
            </button>
            <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--accent-soft, #eef4fd)', border: '1px solid var(--line)', fontSize: 13, color: 'var(--ink-2)' }}>
              🔎 Revisión final: corrige lo que se haya registrado mal. Pulsa <strong>Guardar</strong> y vuelve a remisiones; la OP sigue lista para remisionar y el cambio queda a tu nombre.
            </div>
            <Section title={`Revisar formato de cuchillas — ${editFormatoRem.op.numero}${editFormatoRem.op.cliente_nombre ? ` · ${editFormatoRem.op.cliente_nombre}` : ''}`}>
              <FormatoCuchillasForm
                formato={editFormatoRem.formato}
                ordenId={editFormatoRem.op.id}
                onUpdated={() => { loadRemisionables(); refrescarCambios() }}
                onCancel={() => { setEditFormatoRem(null); loadRemisionables() }}
              />
            </Section>
            <OrdenCambiosPanel ordenId={editFormatoRem.op.id} refreshKey={cambiosKey} />
          </>
        )}
        {tab === 'remisiones' && !editFormatoRem && (
          <div style={{ marginBottom: 12, padding: '10px 14px', borderRadius: 8, background: 'var(--accent-soft, #eef4fd)', border: '1px solid var(--line)', fontSize: 13, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
            <span>Ahora puedes remisionar <strong>troqueles y producción juntos</strong>, con vista previa del PDF, en la página central de Remisiones.</span>
            <button className="btn sm primary" onClick={() => navigate('/produccion/remisiones')}>Ir a Remisiones</button>
          </div>
        )}
        {tab === 'remisiones' && !editFormatoRem && (
          <Section
            title="Remisiones — selecciona troqueles de un cliente"
            actions={
              <button
                className="btn sm primary"
                disabled={genBusy || !selRem.length}
                onClick={() => { setGenError(null); setGenOk(null); setGenSinPdf(null); setConfirmGen(true) }}
              >
                {genBusy ? 'Generando…' : selRem.length ? `Generar remisión (${selRem.length})` : 'Generar remisión — marca una OP'}
              </button>
            }
          >
            <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', fontSize: 12, color: 'var(--ink-3)' }}>
              Marca varios troqueles del <strong>mismo cliente</strong> para reunirlos en una sola remisión. El PDF muestra el consumo en cm y la firma del cliente (sin precios, salvo que el administrador los habilite). Al generarla, esos troqueles salen de esta lista y quedan en <strong>Historial › Remisiones</strong>.
            </div>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
              <div style={{ position: 'relative', maxWidth: 420 }}>
                <input
                  className="input"
                  placeholder="Buscar por número, cliente, referencia…"
                  value={busquedaRem}
                  onChange={e => setBusquedaRem(e.target.value)}
                  style={{ paddingLeft: 32 }}
                />
                <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }}>
                  <Icon.Search />
                </span>
              </div>
              {genError && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--danger, #c0392b)' }}>✗ {genError}</div>}
              {avisoCliente && (
                <div style={{
                  marginTop: 8, fontSize: 12, padding: '8px 10px', borderRadius: 6,
                  border: '1px solid var(--warn, #b7791f)', color: 'var(--ink-2)',
                  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8,
                }}>
                  <span>
                    Una remisión es de un solo cliente. Tienes {selRem.length} troquel(es) de{' '}
                    <strong>{gruposRem.find(g => g.cliente_id === selCliente)?.cliente_nombre || '—'}</strong>{' '}
                    seleccionados; <strong>{avisoCliente.numero}</strong> es de{' '}
                    <strong>{avisoCliente.cliente_nombre}</strong>.
                  </span>
                  <button className="btn sm" onClick={() => cambiarClienteSeleccion(avisoCliente)}>
                    Cambiar a {avisoCliente.cliente_nombre}
                  </button>
                  <button className="btn sm" onClick={() => setAvisoCliente(null)}>Seguir con la selección</button>
                </div>
              )}
              {genOk && (
                <div style={{ marginTop: 8, fontSize: 12, color: genSinPdf ? 'var(--danger, #c0392b)' : 'var(--ok, #2e7d32)' }}>
                  {genSinPdf
                    ? <>Remisión <strong>{genOk}</strong> generada, pero el PDF no se descargó ({genSinPdf}). Descárgalo desde Historial ·{' '}</>
                    : <>✓ Remisión <strong>{genOk}</strong> generada ·{' '}</>}
                  <button className="btn sm" style={{ padding: '2px 8px' }} onClick={() => { setGenOk(null); setGenSinPdf(null); setTab('historial'); setHistTab('remisiones') }}>
                    Ver en Historial
                  </button>
                </div>
              )}
            </div>
            {loadingRem ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
            ) : loadRemError ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--danger, #c0392b)', fontSize: 13 }}>
                ✗ {loadRemError}
                <div style={{ marginTop: 8 }}>
                  <button className="btn sm" onClick={loadRemisionables}>Reintentar</button>
                </div>
              </div>
            ) : gruposRem.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>
                {busquedaRem.trim() ? `Sin resultados para «${busquedaRem.trim()}»` : 'No hay troqueles pendientes de remisión.'}
              </div>
            ) : (
              gruposRem.map(g => {
                const bloqueado = selCliente !== null && g.cliente_id !== selCliente
                return (
                  <div key={g.cliente_id} style={{ opacity: bloqueado ? 0.45 : 1 }}>
                    <div style={{ padding: '8px 16px', background: 'var(--surface-2)', borderBottom: '1px solid var(--line)', fontWeight: 700, fontSize: 13, display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span>{g.cliente_nombre || '—'}</span>
                      {bloqueado && (
                        <span style={{ fontWeight: 400, fontSize: 11, color: 'var(--ink-3)' }}>
                          · otro cliente, no entra en esta remisión
                        </span>
                      )}
                    </div>
                    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                      <tbody>
                        {g.ops.map((op, idx) => {
                          const checked = selRem.includes(op.id)
                          return (
                            <tr key={op.id}
                              style={{ borderBottom: '1px solid var(--line)', background: idx % 2 ? 'var(--surface-2)' : 'var(--surface)', cursor: bloqueado ? 'not-allowed' : 'pointer' }}
                              title={bloqueado ? `${op.cliente_nombre} es otro cliente: vacía la selección para remisionarlo` : undefined}
                              onClick={() => toggleRem(op)}>
                              <td style={{ padding: '10px 12px', width: 36 }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  style={bloqueado ? { cursor: 'not-allowed' } : undefined}
                                  onChange={() => toggleRem(op)}
                                  onClick={e => e.stopPropagation()}
                                />
                              </td>
                              <td style={{ padding: '10px 12px', width: 90, fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 13 }}>{op.numero}</td>
                              <td style={{ padding: '10px 12px', color: 'var(--ink-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{op.referencia}</td>
                              <td style={{ padding: '10px 12px', width: 70, fontFamily: 'JetBrains Mono, monospace', color: 'var(--ink-2)' }} title="Unidades del producto en la OP — no es la cantidad de troqueles (siempre es 1 por tarea)">{op.cantidad} uds</td>
                              <td style={{ padding: '10px 12px', width: esGeneral ? 360 : 280, textAlign: 'right', whiteSpace: 'nowrap' }} onClick={e => e.stopPropagation()}>
                                <button
                                  className="btn sm"
                                  style={{ marginRight: 6 }}
                                  onClick={() => setPreviewOp(op)}
                                  title="Ver cómo quedará la remisión de esta OP (PDF) antes de generarla"
                                >
                                  Vista previa
                                </button>
                                {op.formato_id && esGeneral && (
                                  <button
                                    className="btn sm primary"
                                    style={{ marginRight: 6 }}
                                    disabled={abriendoFormato === op.id}
                                    onClick={() => abrirFormatoRem(op)}
                                    title="Última revisión: corregir el formato de cuchillas de esta OP sin sacarla de remisiones"
                                  >
                                    {abriendoFormato === op.id ? 'Abriendo…' : 'Editar formato'}
                                  </button>
                                )}
                                {op.formato_id && corrige && (
                                  <button
                                    className="btn sm"
                                    style={{ marginRight: 6 }}
                                    disabled={devolviendoRem === op.id}
                                    onClick={() => devolverRem(op)}
                                    title="Sacarla de remisiones y volver a abrir su formato de cuchillas para corregirlo"
                                  >
                                    {devolviendoRem === op.id ? 'Devolviendo…' : 'Devolver'}
                                  </button>
                                )}
                                {/* Deliberately a quiet text link, not a button: as the row's only
                                    button it read as "send to remisión" and jobs got discarded by
                                    mistake (OP-1619 / OP-1621 in prod). */}
                                <button
                                  className="btn sm ghost"
                                  style={{ color: 'var(--ink-3)', textDecoration: 'underline', fontWeight: 400 }}
                                  disabled={descartandoRem === op.id}
                                  onClick={() => descartarRem(op)}
                                  title="Quitarla de tu lista sin remisionarla (no genera ni envía nada)"
                                >
                                  Descartar
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              })
            )}
          </Section>
        )}

        {showNueva && (
          <NuevaTareaTroquelModal
            onClose={() => setShowNueva(false)}
            onCreated={(orden) => {
              setShowNueva(false)
              loadLista()
              abrir(orden)
            }}
          />
        )}

        {previewOp && (
          <RemisionPreviewModal
            ordenIds={[previewOp.id]}
            title="Vista previa"
            subtitle={`${previewOp.numero} · ${previewOp.cliente_nombre || ''}`}
            onEdited={loadRemisionables}
            onClose={() => setPreviewOp(null)}
          />
        )}

        {confirmGen && (
          <RemisionPreviewModal
            ordenIds={selRem}
            subtitle={`${remisionables.find(op => op.cliente_id === selCliente)?.cliente_nombre || ''} · ${selRem.length} ${selRem.length === 1 ? 'troquel' : 'troqueles'}`}
            busy={genBusy}
            error={genError}
            onEdited={loadRemisionables}
            onClose={() => { if (!genBusy) { setConfirmGen(false); setGenError(null) } }}
            onConfirm={generarRemision}
          />
        )}
      </>
    )
  }

  return (
    <>
      <button className="btn" style={{ marginBottom: 4 }} onClick={volver}><Icon.ArrowLeft /> Volver a la lista</button>
      {orden && (
        <>
          <OperadorOpDatos orden={orden} onSaved={o => { setOrden(o); refrescarCambios() }} />

          <Section title="Modelo del troquel">
            <ModeloViewer modelo={orden.troquel_modelo} />
          </Section>

          {!loadingFormatos && formatos.length === 0 && (
            <Section title="Formato de cuchillas">
              <FormatoCuchillasForm
                ordenId={orden.id}
                onCreated={() => loadFormatos(orden.id)}
                onDraftSaved={() => loadFormatos(orden.id)}
              />
            </Section>
          )}

          {formatos.length > 0 && formatos[0].estado === 'pendiente' && (
            <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--warn-soft, #fef6e7)', border: '1px solid var(--warn, #e0a800)', fontSize: 13, color: 'var(--ink-2)' }}>
              <div>
                ⏳ El formato de cuchillas fue enviado y está <strong>esperando revisión del administrador</strong>.
                {corrige ? ' Si necesitas corregirlo, cancela el envío para volver a editarlo.' : ' Si necesitas un cambio, pídeselo al jefe de producción.'}
              </div>
              {corrige && <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                <button className="btn sm" disabled={cancelando} onClick={() => cancelarEnvio(formatos[0].id)}>
                  {cancelando ? 'Cancelando…' : 'Cancelar envío'}
                </button>
                {cancelError && <span style={{ fontSize: 12, color: 'var(--danger, #c0392b)' }}>{cancelError}</span>}
              </div>}
            </div>
          )}

          {formatos.length > 0 && formatos[0].estado === 'borrador' && (
            <>
              <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--surface-2, #f2f2f2)', border: '1px solid var(--line)', fontSize: 13, color: 'var(--ink-2)' }}>
                ✏️ Formato guardado como <strong>borrador</strong> — el administrador no lo verá hasta que lo envíes.
              </div>
              <Section title="Editar y enviar formato de cuchillas">
                <FormatoCuchillasForm
                  resubmit
                  formato={formatos[0]}
                  ordenId={orden.id}
                  onCreated={() => loadFormatos(orden.id)}
                  onDraftSaved={() => loadFormatos(orden.id)}
                />
              </Section>
            </>
          )}

          {formatos.length > 0 && formatos[0].estado === 'devuelto' && (
            <>
              <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--danger-soft, #fdecea)', border: '1px solid var(--danger, #c0392b)', fontSize: 13, color: 'var(--ink-2)' }}>
                ↩ El administrador <strong>devolvió</strong> el formato de cuchillas.
                {formatos[0].devolucion_motivo && <> Motivo: <strong>{formatos[0].devolucion_motivo}</strong>.</>}
                {' '}Corrige los datos y reenvíalo.
              </div>
              <Section title="Corregir y reenviar formato de cuchillas">
                <FormatoCuchillasForm
                  resubmit
                  formato={formatos[0]}
                  ordenId={orden.id}
                  onCreated={() => loadFormatos(orden.id)}
                  onDraftSaved={() => loadFormatos(orden.id)}
                />
              </Section>
            </>
          )}

          {formatos.length > 0 && formatos[0].estado === 'aprobado' && (
            <div style={{ marginTop: 16, padding: '12px 16px', borderRadius: 8, background: 'var(--warn-soft, #fef6e7)', border: '1px solid var(--warn, #e0a800)', fontSize: 13, color: 'var(--ink-2)' }}>
              <div>
                ✅ El formato de cuchillas quedó <strong>registrado</strong> y el troquel está terminado.
                {corrige
                  ? ' Si hay un error, cancela el envío para volver a editarlo; una vez el administrador liquide la remisión ya no se puede.'
                  : ' Si necesitas un cambio, pídeselo al jefe de producción.'}
              </div>
              {corrige && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                  <button className="btn sm" disabled={cancelando} onClick={() => cancelarEnvio(formatos[0].id)}>
                    {cancelando ? 'Cancelando…' : 'Cancelar envío y corregir'}
                  </button>
                  {cancelError && <span style={{ fontSize: 12, color: 'var(--danger, #c0392b)' }}>{cancelError}</span>}
                </div>
              )}
            </div>
          )}

          <Section title="Formato registrado en esta OP">
            <FormatosCuchillasHistory formatos={formatos} loading={loadingFormatos} />
          </Section>

          <OrdenCambiosPanel ordenId={orden.id} refreshKey={cambiosKey} />
        </>
      )}
    </>
  )
}

// ─────────────── Página ───────────────

export default function Troqueles() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand"><div className="mod">Troqueles</div></div>
        <div className="topbar-right">
          <button className="btn" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/produccion'))}><Icon.ArrowLeft /> Volver</button>
        </div>
      </div>

      <div style={{ maxWidth: 1200, margin: '0 auto', padding: 'clamp(12px, 4vw, 28px) clamp(12px, 4vw, 24px)', width: '100%' }}>
        {isAdmin ? <AdminTroqueles /> : <OperadorTroqueles />}
      </div>
    </div>
  )
}
