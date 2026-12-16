import { useState, useMemo, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { Icon } from '../components/Icons'
import { fmtCOP, fmtNum, CONDICIONES_PAGO, Section } from '../components/core'
import { SectionGenerales, SectionPapel, SectionProcesos, SectionCondiciones, SectionAcciones } from '../components/sections'
import LiquidationPanel from '../components/LiquidationPanel'
import { useAutosave } from '../hooks/useAutosave'
import { confirmar } from '../context/ConfirmContext'
import { getCotizacion, getSiguienteNumeroCotizacion, getPapeles, createCotizacion, updateCotizacion, cambiarEstado, updateCliente, deleteCotizacion, crearOpDesdeCotizacion } from '../api'
import { crearClienteConGuard } from '../lib/clienteDedup'
import { isValidEmail } from '../lib/validation'
import { useAuth } from '../context/AuthContext'
import { puedeCotizar, puedeRemisionesGenerales } from '../lib/accesoProduccion'
import { buildDefaultProcesos, buildBlankState, docToState, stateToDoc, seedProcesosFromApi, computeCalc } from '../lib/opQuoteShared'

// Las cotizaciones siempre son para cliente final: el cliente terciario solo
// existe en las OP que arman los operadores de planta / troqueles.
// Cotizaciones abiertas en esta sesión (pestañas): se guardan en sessionStorage
// para que al salir de la pantalla (p. ej. a "Enviar al cliente") y volver,
// sigan todas ahí. Solo ids: lo que no está guardado aún no tiene id.
const SESION_KEY = 'cotizaciones.sesion'
const leerSesion = () => {
  try {
    const ids = JSON.parse(sessionStorage.getItem(SESION_KEY) || '[]')
    return Array.isArray(ids) ? ids.filter(n => Number.isInteger(n)) : []
  } catch { return [] }
}

const apiToState = (cot, papelCatalog) => ({ ...docToState(cot, papelCatalog, 'cot'), tipoCliente: 'final' })
const stateToApi = (d, procesos) => stateToDoc({ ...d, tipoCliente: 'final' }, procesos, 'cot')
const emailErrorMessage = 'El correo necesita un dominio completo, por ejemplo nombre@empresa.com. Corrígelo o deja el campo vacío.'
const clientFields = (cot) => ({
  cliente: cot.cliente_nombre || '',
  clienteId: cot.cliente || null,
  clienteEmail: cot.cliente_email || '',
  clienteTelefono: cot.cliente_telefono || '',
  clienteNit: cot.cliente_nit || '',
  tipoCliente: 'final',
})

export default function CotizacionEdit() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()
  const puedeEditar = puedeCotizar(user)
  const isNew = id === 'nuevo'

  const [d, setData] = useState(() => buildBlankState('cot'))
  const [procesos, setProcesos] = useState(buildDefaultProcesos)
  const [originalEstado, setOriginalEstado] = useState('borrador')
  const [papelCatalog, setPapelCatalog] = useState([])
  const [open, setOpen] = useState({ s1: true, s2: true, s3: true, s5: true, s6: true })
  const [loading, setLoading] = useState(!isNew)
  const [saveError, setSaveError] = useState(null)
  const [sending, setSending] = useState(false)
  const [creatingOp, setCreatingOp] = useState(false)
  const [ordenId, setOrdenId] = useState(null)
  const [empezandoNueva, setEmpezandoNueva] = useState(false)
  const [tabs, setTabs] = useState(() => [{ key: 0, id: isNew ? null : Number(id), data: null }])
  const [activeTab, setActiveTab] = useState(0)

  const set = (patch) => {
    if (Object.prototype.hasOwnProperty.call(patch, 'clienteEmail') ||
        Object.prototype.hasOwnProperty.call(patch, 'cliente')) setSaveError(null)
    setData(prev => ({ ...prev, ...patch }))
  }
  const setProc = (pid, patch) => setProcesos(prev => ({ ...prev, [pid]: { ...prev[pid], ...patch } }))
  // Varios procesos "Otros": otros_1, otros_2… además del "otros" base.
  const addOtherProcess = () => setProcesos(prev => {
    const ids = Object.keys(prev).filter(k => /^otros_\d+$/.test(k)).map(k => Number(k.slice(6)))
    const pid = `otros_${Math.max(0, ...ids) + 1}`
    return { ...prev, [pid]: { ...buildDefaultProcesos().otros, active: true, descripcion: '' } }
  })
  const removeOtherProcess = (pid) => setProcesos(prev => {
    const next = { ...prev }
    delete next[pid]
    return next
  })
  const toggle = (k) => setOpen(o => ({ ...o, [k]: !o[k] }))

  // Consecutivo de una cotización aún sin guardar: vista previa del número que
  // asignará el servidor al primer guardado (no se reserva).
  const previsualizarNumero = (tabKey) => {
    getSiguienteNumeroCotizacion()
      .then(({ numero }) => {
        if (!numero) return
        setData(prev => (prev.id ? prev : { ...prev, numero }))
        setTabs(prev => prev.map(tab => (tab.key === tabKey && !tab.id && tab.data
          ? { ...tab, data: { ...tab.data, numero } } : tab)))
      })
      .catch(() => {})
  }

  // Load papers + cotización (if editing). Si la cotización pertenece a la
  // sesión guardada, se restauran también las demás pestañas.
  useEffect(() => {
    const sesion = leerSesion()
    const ids = !isNew && sesion.includes(Number(id)) ? sesion : (isNew ? [] : [Number(id)])
    const tasks = [getPapeles(), Promise.all(ids.map(cid => getCotizacion(cid).catch(() => null)))]

    Promise.all(tasks)
      .then(([papeles, cots]) => {
        setPapelCatalog(papeles.results || papeles)
        const catalog = papeles.results || papeles
        const loadedTabs = cots.filter(Boolean).map((cot, key) => ({
          key, id: cot.id, data: apiToState(cot, catalog),
          procesos: cot.procesos?.length ? seedProcesosFromApi(cot.procesos) : buildDefaultProcesos(),
          originalEstado: cot.estado || 'borrador', ordenId: cot.orden_id || null,
        }))
        const actual = loadedTabs.find(tab => tab.id === Number(id))

        if (actual) {
          setData(actual.data)
          setOriginalEstado(actual.originalEstado)
          setOrdenId(actual.ordenId)
          setProcesos(actual.procesos)
          setTabs(loadedTabs)
          setActiveTab(actual.key)
        } else if (isNew) {
          previsualizarNumero(0)
          // For new cotización: default to first paper in catalog
          const catalog = papeles.results || papeles
          if (catalog.length > 0) {
            const first = catalog[0]
            set({ papelId: String(first.id), precioPliego: parseFloat(first.precio) })
          }
        }
      })
      .catch(console.error)
      .finally(() => setLoading(false))
  }, [id])

  useEffect(() => {
    if (loading) return
    const ids = tabs.map(tab => (tab.key === activeTab ? d.id : tab.id)).filter(Boolean)
    sessionStorage.setItem(SESION_KEY, JSON.stringify(Array.from(new Set(ids))))
  }, [tabs, activeTab, d.id, loading])

  // ============ Calculations ============
  const calc = useMemo(() => computeCalc(d, procesos), [d, procesos])
  const isConvertida = (originalEstado || d.estado) === 'convertida'
  const emailError = isValidEmail(d.clienteEmail) ? '' : emailErrorMessage

  // ============ Save handlers ============
  const save = async (estadoOverride = null) => {
    setSaveError(null)
    try {
      if (emailError) throw new Error(emailError)
      if (d.papelId === 'manual' && !(d.papelManualNombre || '').trim()) {
        const campo = document.getElementById('papel-manual-nombre')
        if (campo) { campo.scrollIntoView({ behavior: 'smooth', block: 'center' }); campo.focus({ preventScroll: true }) }
        throw new Error('Falta el nombre del papel. En la calculadora de papel elegiste “+ Otro papel”: escribe cuál es en “Tipo de papel”, o elige un papel de la lista.')
      }
      let clienteId = d.clienteId
      if (!clienteId) {
        if (!d.cliente.trim()) throw new Error('El campo Cliente es obligatorio')
        const newCliente = await crearClienteConGuard({
          nombre: d.cliente.trim(),
          tipo: d.tipoCliente,
          email: d.clienteEmail || '',
          telefono: d.clienteTelefono || '',
          nit: d.clienteNit || '',
        })
        clienteId = newCliente.id
        set({ cliente: newCliente.nombre, clienteId: newCliente.id,
          clienteEmail: d.clienteEmail || newCliente.email || '', clienteTelefono: d.clienteTelefono || newCliente.telefono || '', clienteNit: d.clienteNit || newCliente.nit || '' })
      } else {
        await updateCliente(clienteId, {
          email: d.clienteEmail || '',
          telefono: d.clienteTelefono || '',
          nit: d.clienteNit || '',
        })
      }

      const payload = stateToApi({ ...d, clienteId }, procesos)
      if (estadoOverride) payload.estado = estadoOverride
      // Persist effective prices so DC import always has values
      if (payload.valor_unitario_override == null && calc.valorUnitario > 0)
        payload.valor_unitario_override = Math.round(calc.valorUnitario)
      if (payload.valor_total_override == null && calc.valorTotal > 0)
        payload.valor_total_override = Math.round(calc.valorTotal)

      let result
      if (!d.id) {
        result = await createCotizacion(payload)
        // Update URL to reflect new id without full navigation
        window.history.replaceState(null, '', `/cotizaciones/${result.id}`)
      } else {
        result = await updateCotizacion(d.id, payload)
      }

      // Refresh state from response
      setData(prev => ({
        ...prev,
        id: result.id,
        numero: result.numero || prev.numero,
        estado: result.estado || prev.estado,
      }))
      setOriginalEstado(result.estado || 'borrador')
      return result
    } catch (e) {
      setSaveError(e.message)
      throw e
    }
  }

  const { status: saveStatus, retry: retrySave, flush: flushSave, markPristine, dirty } = useAutosave(
    useMemo(() => {
      const { id, numero, ...dComparable } = d
      return { d: dComparable, procesos }
    }, [d, procesos]),
    () => save(),
    { enabled: false, isValid: () => !isConvertida && !!d.cliente.trim() && !!d.referencia.trim() }
  )

  useEffect(() => {
    if (!loading) markPristine()
  }, [loading, activeTab, markPristine])

  const handleDelete = () => {
    navigate('/cotizaciones')
    deleteCotizacion(d.id).catch(() => {})
  }

  const saveCurrentTab = async () => {
    if (isConvertida) {
      setTabs(prev => prev.map(tab => tab.key === activeTab
        ? { ...tab, id: d.id, data: d, procesos, originalEstado, ordenId }
        : tab))
      return null
    }
    if (!d.cliente.trim() || !d.referencia.trim()) {
      const message = 'Completa Cliente y Referencia y guarda la cotización antes de abrir otra.'
      setSaveError(message)
      throw new Error(message)
    }
    const saved = await save()
    const savedData = { ...d, ...clientFields(saved), id: saved.id,
      numero: saved.numero || d.numero, estado: saved.estado || d.estado }
    setTabs(prev => prev.map(tab => tab.key === activeTab
      ? { ...tab, id: saved.id, data: savedData, procesos,
          originalEstado: saved.estado || 'borrador', ordenId }
      : tab))
    return saved
  }

  const activateTab = (tab) => {
    setData(tab.data)
    setProcesos(tab.procesos)
    setOriginalEstado(tab.originalEstado || 'borrador')
    setOrdenId(tab.ordenId || null)
    setSaveError(null)
    setActiveTab(tab.key)
    window.history.replaceState(null, '', tab.id ? `/cotizaciones/${tab.id}` : '/cotizaciones/nuevo')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const handleSelectTab = async (key) => {
    if (key === activeTab || empezandoNueva) return
    setEmpezandoNueva(true)
    try {
      await saveCurrentTab()
      const tab = tabs.find(item => item.key === key)
      if (tab) activateTab(tab)
    } catch {
      // saveCurrentTab displays the error and keeps the current quote visible.
    } finally {
      setEmpezandoNueva(false)
    }
  }

  // Quitar una cotización de la sesión (no la borra: si está guardada sigue en
  // el listado de Cotizaciones). Las pestañas que no están en pantalla ya se
  // guardaron al cambiar de pestaña; la actual puede tener cambios sin guardar.
  const handleQuitarTab = async (key) => {
    if (tabs.length < 2 || empezandoNueva) return
    if (key === activeTab) {
      if (!d.id || dirty) {
        const ok = await confirmar({
          title: `¿Quitar ${d.id ? d.numero : 'esta cotización'} de la sesión?`,
          message: d.id
            ? 'Los cambios sin guardar se pierden. La cotización sigue en el listado de Cotizaciones.'
            : 'Esta cotización no se ha guardado: se pierde por completo.',
          confirmLabel: 'Quitar',
          danger: true,
        })
        if (!ok) return
      }
      const idx = tabs.findIndex(tab => tab.key === key)
      const vecina = tabs[idx + 1] || tabs[idx - 1]
      setTabs(prev => prev.filter(tab => tab.key !== key))
      activateTab(vecina)
      return
    }
    setTabs(prev => prev.filter(tab => tab.key !== key))
  }

  const handleNuevaCotizacion = async () => {
    if (empezandoNueva) return
    setEmpezandoNueva(true)
    try {
      const saved = await saveCurrentTab()
      const blank = buildBlankState('cot')
      const firstPaper = papelCatalog[0]
      const nextData = {
        ...blank,
        ...(firstPaper ? { papelId: String(firstPaper.id), precioPliego: parseFloat(firstPaper.precio) } : {}),
        ...(saved ? clientFields(saved) : {
          cliente: d.cliente, clienteId: d.clienteId, clienteEmail: d.clienteEmail,
          clienteTelefono: d.clienteTelefono, clienteNit: d.clienteNit, tipoCliente: 'final',
        }),
      }
      const nextProcesos = buildDefaultProcesos()
      const key = Math.max(...tabs.map(tab => tab.key)) + 1
      setTabs(prev => [...prev, { key, id: null, data: nextData, procesos: nextProcesos,
        originalEstado: 'borrador', ordenId: null }])
      activateTab({ key, id: null, data: nextData, procesos: nextProcesos })
      previsualizarNumero(key)
    } catch {
      // Keep the current quote open so its unsaved edits are not lost.
    } finally {
      setEmpezandoNueva(false)
    }
  }

  // Duplicar: guarda la actual y abre una copia exacta como cotización nueva e
  // independiente (su propio número al guardarse). Sirve para cotizar la misma
  // pieza con otro papel u otro proceso y comparar precios.
  const handleDuplicar = async () => {
    if (empezandoNueva) return
    setEmpezandoNueva(true)
    try {
      const saved = await saveCurrentTab()
      const blank = buildBlankState('cot')
      const nextData = {
        ...d,
        ...(saved ? clientFields(saved) : {}),
        id: null,
        numero: blank.numero,
        fecha: blank.fecha,
        estado: 'borrador',
        // Precios sin fijar: la copia recalcula al cambiar papel o procesos.
        valorUnitarioOverride: null,
        valorTotalOverride: null,
        totalCostosOverride: null,
        subtotalOverride: null,
      }
      const nextProcesos = structuredClone(procesos)
      const key = Math.max(...tabs.map(tab => tab.key)) + 1
      setTabs(prev => [...prev, { key, id: null, data: nextData, procesos: nextProcesos,
        originalEstado: 'borrador', ordenId: null }])
      activateTab({ key, id: null, data: nextData, procesos: nextProcesos })
      previsualizarNumero(key)
    } catch {
      // Keep the current quote open so its unsaved edits are not lost.
    } finally {
      setEmpezandoNueva(false)
    }
  }

  const handleSaveAndSend = async () => {
    setSending(true)
    try {
      await flushSave()
      const saved = await save()
      const sessionIds = Array.from(new Set(
        tabs.map(tab => (tab.key === activeTab ? saved.id : tab.id)).filter(Boolean)
      ))
      if (sessionIds.length > 1) {
        navigate(`/documentos/nuevo?cotizaciones=${sessionIds.join(',')}`)
      } else {
        const vu = Math.round(calc.valorUnitario || 0)
        const vt = Math.round(calc.valorTotal || 0)
        navigate(`/documentos/nuevo?cotizacion=${saved.id}&vu=${vu}&vt=${vt}`)
      }
    } catch (e) {
      // el error ya quedó reflejado en saveError vía save()
    } finally {
      setSending(false)
    }
  }

  // Convierte la COT aprobada en OP (backend copia campos + marca convertida)
  const handleCrearOp = async () => {
    if (!d.id || creatingOp) return
    setCreatingOp(true)
    setSaveError(null)
    try {
      const op = await crearOpDesdeCotizacion(d.id, {
        valor_unitario: Math.round(calc.valorUnitario || 0),
        valor_total: Math.round(calc.valorTotal || 0),
        total_costos: Math.round(calc.totalCostosOP || 0),
        costo_papel: Math.round(calc.costoPapel || 0),
      })
      navigate(`/ordenes/${op.id}`)
    } catch (e) {
      setSaveError(e.message)
    } finally {
      setCreatingOp(false)
    }
  }

  const condicionLabel = (() => {
    if (d.condicionPago === 'custom') return d.condicionCustom || 'Personalizado'
    return CONDICIONES_PAGO.find(x => x.id === d.condicionPago)?.lbl
  })()

  if (loading) {
    return (
      <div className="app">
        <div className="topbar">
          <div className="brand">
            <div className="mod">Cotizaciones</div>
          </div>
        </div>
        <div style={{ padding: 48, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando cotización…</div>
      </div>
    )
  }

  return (
    <div className="app">
      {/* Topbar + pestañas de la sesión: bajan juntas al hacer scroll */}
      <div className="page-header-sticky">
      <div className="topbar">
        <div className="brand">
          <button
            className="btn"
            style={{ padding: '2px 8px', fontSize: 12, gap: 4 }}
            onClick={() => navigate('/cotizaciones')}
          >
            <Icon.ArrowLeft /> Cotizaciones
          </button>
          <span className="div">/</span>
          <div className="mod mono" title={d.id ? undefined : 'Número provisional: se confirma al guardar'}>
            {d.numero}
            {!d.id && <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--ink-3)', marginLeft: 6 }}>(provisional)</span>}
          </div>
        </div>
        <div className="topbar-right">
          <button
            className="btn accent"
            style={{ padding: '2px 10px', fontSize: 12 }}
            disabled={empezandoNueva || saveStatus === 'saving'}
            onClick={handleNuevaCotizacion}
            title="Guarda esta cotización y abre otra para el mismo cliente"
          >
            {empezandoNueva ? 'Guardando…' : '+ Nueva cotización'}
          </button>
          <button
            className="btn"
            style={{ padding: '2px 10px', fontSize: 12 }}
            disabled={empezandoNueva || saveStatus === 'saving'}
            onClick={handleDuplicar}
            title="Guarda esta cotización y abre una copia igual como cotización nueva"
          >
            Duplicar
          </button>
          {saveError && (
            <span role="alert" style={{ color: 'var(--danger, #c0392b)', fontSize: 12 }}>
              No se guardó: {saveError}
            </span>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto',
        padding: '8px 20px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
        <span className="muted" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>Cotizaciones de esta sesión</span>
        {tabs.map(tab => {
          const current = tab.key === activeTab
          const quote = current ? d : tab.data
          return (
            <span key={tab.key} className="session-tab">
            <button
              type="button"
              className="btn"
              onClick={() => handleSelectTab(tab.key)}
              disabled={empezandoNueva || saveStatus === 'saving'}
              aria-current={current ? 'page' : undefined}
              style={{ whiteSpace: 'nowrap', fontSize: 11, padding: '5px 9px',
                borderColor: current ? 'var(--accent)' : 'var(--border)',
                color: current ? 'var(--accent)' : 'var(--ink)',
                fontWeight: current ? 700 : 400 }}
            >
              {quote?.id || (quote?.numero && !quote.numero.includes('?')) ? quote.numero : `Nueva ${tab.key + 1}`}
              {quote?.referencia ? ` · ${quote.referencia.slice(0, 28)}` : ''}
            </button>
            {tabs.length > 1 && (
              <button type="button" className="session-tab-close" title="Quitar de la sesión"
                aria-label="Quitar de la sesión"
                disabled={empezandoNueva || saveStatus === 'saving'}
                onClick={() => handleQuitarTab(tab.key)}>×</button>
            )}
            </span>
          )
        })}
      </div>
      </div>

      {/* Phase stepper */}
      <div className="stepper">
        <div className="step active">
          <div className="num">1</div>
          <div>Cotización <span className="sub">· en edición</span></div>
        </div>
        <div className={'step' + (d.estado === 'aprobada' || d.estado === 'convertida' ? '' : ' disabled')}>
          <div className="num">2</div>
          <div>
            Producción
            {d.estado === 'aprobada' && puedeEditar && (
              <button
                className="btn accent"
                style={{ marginLeft: 12, fontSize: 11, padding: '2px 10px' }}
                disabled={creatingOp}
                onClick={handleCrearOp}
              >
                {creatingOp ? 'Creando…' : '+ Crear OP'}
              </button>
            )}
            {d.estado === 'convertida' && (
              <span className="sub" style={{ marginLeft: 8 }}>
                · OP creada
                {ordenId && puedeRemisionesGenerales(user) && (
                  <button
                    className="btn"
                    style={{ marginLeft: 8, fontSize: 11, padding: '2px 10px' }}
                    onClick={() => navigate(`/ordenes/${ordenId}`)}
                  >
                    Ver OP →
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
        <div className="step disabled">
          <div className="num">3</div>
          <div>Remisión <span className="sub">· al cierre de la OP</span></div>
        </div>
      </div>

      {/* Workspace */}
      <div className="workspace">
        <div className="column-main">
          <Section
            num="1" title="Datos generales"
            desc="Información básica de la cotización"
            open={open.s1} onToggle={() => toggle('s1')}
            summary={!open.s1 && <>
              <span>Cliente:</span> <span className="v">{d.cliente || '—'}</span>
              <span>· Cantidad:</span> <span className="v mono">{fmtNum(d.cantidad)}</span>
            </>}
          >
            <SectionGenerales d={d} set={set} emailError={emailError} showTipoCliente={false} />
          </Section>

          <Section
            num="2" title="Calculadora de papel y pliegos"
            desc="Cuántos pliegos necesitas comprar"
            open={open.s2} onToggle={() => toggle('s2')}
            summary={!open.s2 && <>
              <span>Pliegos:</span> <span className="v mono">{calc.pliegosNecesarios}</span>
              <span>· Costo papel:</span> <span className="v mono">{fmtCOP(calc.costoPapel)}</span>
            </>}
          >
            <SectionPapel d={d} set={set} calc={calc} papelCatalog={papelCatalog} />
          </Section>

          <Section
            num="3" title="Procesos de producción"
            desc="Marca los procesos que requiere esta orden"
            open={open.s3} onToggle={() => toggle('s3')}
            summary={!open.s3 && <>
              <span>Procesos activos:</span> <span className="v">{calc.procRows.length}</span>
              <span>· Costo procesos:</span> <span className="v mono">{fmtCOP(calc.totalProcesos)}</span>
            </>}
          >
            <SectionProcesos procesos={procesos} setProc={setProc} autoValues={calc.autoValues} cantidadProduccion={calc.cantidadProduccion} allowMultipleOtros onAddOther={addOtherProcess} onRemoveOther={removeOtherProcess} />
            <div className="note" style={{ marginTop: 14 }}>
              <Icon.Info />
              <span>Los procesos marcados aquí se convertirán automáticamente en las tareas activas de la Orden de Producción al confirmar la cotización.</span>
            </div>
          </Section>

          <Section
            num="4" title="Observaciones y notas"
            desc="Texto libre al pie de la cotización"
            open={true} locked={true}
          >
            <div className="obs-card">
              <label className="field-label" style={{ marginBottom: 6 }}>Observaciones de la cotización</label>
              <textarea
                className="textarea"
                placeholder="Notas internas, condiciones especiales, requerimientos del cliente, etc."
                value={d.observaciones}
                onChange={e => set({ observaciones: e.target.value })}
              />
            </div>
          </Section>

          <Section
            num="5" title="Condiciones comerciales"
            desc="Cómo se pacta el pago con el cliente"
            open={open.s5} onToggle={() => toggle('s5')}
            summary={!open.s5 && <><span>Pago:</span> <span className="v">{condicionLabel}</span></>}
          >
            <SectionCondiciones d={d} set={set} />
          </Section>

          <Section
            num="6" title="Acciones"
            desc="Guardar cambios o enviar al cliente"
            open={open.s6} onToggle={() => toggle('s6')}
          >
            <SectionAcciones
              d={d} calc={calc}
              saveStatus={saveStatus} onRetrySave={retrySave} sending={sending}
              originalEstado={originalEstado}
              onDelete={handleDelete}
              onSaveAndSend={handleSaveAndSend}
            />
          </Section>
        </div>

        {/* Sticky right column — Liquidación (admin only) */}
        {puedeEditar && (
          <div className="column-side">
            <LiquidationPanel
                d={d} set={set} calc={calc} procesos={procesos}
                saveStatus={saveStatus} onRetrySave={retrySave} sending={sending}
                saveError={saveError}
                originalEstado={originalEstado}
                onSaveAndSend={handleSaveAndSend}
              />
          </div>
        )}
      </div>
    </div>
  )
}
