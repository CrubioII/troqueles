import { useState, useEffect, useMemo } from 'react'
import {
  fmtNum, NumField, ChipToggle,
  ESTACIONES_CONFIG, TAMANOS_REGISTRO, TIPOS_LAMINADO_REGISTRO, TIPOS_METALIZADO_REGISTRO, TIPOS_TRABAJO_REGISTRO,
  PROCESO_LABELS, procesosPosteriores,
} from './core'
import { createRegistroProceso, createRegistroLibre, anularRegistroProceso, updateRegistroProceso } from '../api'
import { useAuth } from '../context/AuthContext'
import { puedeCorregirRegistros } from '../lib/accesoProduccion'
import GroupedIntegerInput from './GroupedIntegerInput'
import ClientePicker from './ClientePicker'
import DetalleSheet, { DetalleGrupo, DetalleItem } from './DetalleSheet'

const fmtFecha = (iso) => new Date(iso).toLocaleString('es-CO', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
})

// ────────── helpers de presentación (mismo idioma que Troquel.jsx) ──────────

function Field({ label, children, full, w }) {
  const flex = full ? '1 1 100%' : (w ? '0 0 auto' : '1 1 160px')
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, flex, width: w, minWidth: 0 }}>
      {label ? <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-3)', whiteSpace: 'nowrap' }}>{label}</span> : null}
      {children}
    </label>
  )
}

function FieldGroup({ title, children }) {
  return (
    <fieldset style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '6px 12px 10px', margin: 0, display: 'flex', flexWrap: 'wrap', gap: 10, rowGap: 8, minInlineSize: 0, maxWidth: '100%' }}>
      <legend style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-3)', padding: '0 4px' }}>{title}</legend>
      {children}
    </fieldset>
  )
}

const EMPTY = {
  cantidad_realizada: 0,
  tamano: '', tamano_otro: '',
  tiro_active: false, tiro_colores_num: 0, tiro_colores_desc: '',
  retiro_active: false, retiro_colores_num: 0, retiro_colores_desc: '',
  tipo_laminado: '', tipo_metalizado: '', tipo_metalizado_otro: '',
  tipo_trabajo: '', tipo_trabajo_otro: '',
  material: '',
  observaciones: '',
}

// ────────── Formulario de registro de una máquina ──────────
//
// Un solo formulario para las cuatro estaciones: `cfg.campos` decide qué bloques
// se pintan. La cantidad realizada es común a todas.
//
// `orden` es la fila que devuelve la cola (?estacion=), con cantidad_esperada y
// estacion_procesos ya calculados por el backend.
//
// `libre`: free record with no OP (the Admin never loaded the job). The worker
// also gives client + reference, and on submit is asked whether the job still
// has processes ahead; the backend creates the OP (see RegistroProcesoViewSet.libre).
export function RegistroProcesoForm({ estacion, orden, onCreated, libre = false }) {
  const cfg = ESTACIONES_CONFIG[estacion]
  const estacionProcesos = orden?.estacion_procesos
  const pendientes = useMemo(
    () => (libre
      ? cfg.procesos.map(p => ({ proceso_id: p, label: PROCESO_LABELS[p] || p }))
      : (estacionProcesos || []).filter(p => !p.completado)),
    [libre, cfg, estacionProcesos],
  )
  const posteriores = useMemo(() => (libre ? procesosPosteriores(estacion) : []), [libre, estacion])

  const [form, setForm] = useState(EMPTY)
  const [procesoId, setProcesoId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  // Confirmación de faltante: guarda lo esperado que reportó el servidor, para
  // que el aviso diga la cifra correcta aunque el front tuviera datos viejos.
  const [confirmando, setConfirmando] = useState(null)
  // Free record only: client, reference and the "any extra process?" step.
  const [cliente, setCliente] = useState(null)
  const [referencia, setReferencia] = useState('')
  const [clienteKey, setClienteKey] = useState(0)   // remounts the picker to clear it
  const [preguntando, setPreguntando] = useState(false)
  const [adicionales, setAdicionales] = useState([])

  // Al cambiar de OP se limpia todo y se preselecciona el único proceso pendiente.
  useEffect(() => {
    setForm(EMPTY)
    setError(null)
    setConfirmando(null)
    setProcesoId(pendientes.length === 1 ? pendientes[0].proceso_id : '')
  }, [orden?.id, pendientes])

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const esperada = Number(orden?.cantidad_esperada || 0)
  const requerida = Number(orden?.cantidad || 0)
  // El sobrante es margen de error que la empresa asume: solo por debajo de
  // (requerida - margen) se pide confirmación y se avisa al Admin.
  const margen = Number(orden?.sobrante || 0)

  // One UV pass per order: picking a UV drops any other UV already picked.
  const UV = ESTACIONES_CONFIG.barnizadora.procesos
  const toggleAdicional = (id) =>
    setAdicionales(a => (a.includes(id)
      ? a.filter(x => x !== id)
      : [...a.filter(x => !(UV.includes(id) && UV.includes(x))), id]))

  const enviar = async (confirmarFaltante, procesosAdicionales = []) => {
    setSaving(true)
    setError(null)
    try {
      const data = libre
        ? await createRegistroLibre({
          cliente: cliente.id,
          referencia: referencia.trim(),
          estacion,
          proceso_id: procesoId,
          ...form,
          procesos_adicionales: procesosAdicionales,
        })
        : await createRegistroProceso({
          orden: orden.id,
          estacion,
          proceso_id: procesoId,
          ...form,
          confirmar_faltante: !!confirmarFaltante,
        })
      setConfirmando(null)
      setForm(EMPTY)
      if (libre) {
        setPreguntando(false)
        setAdicionales([])
        setCliente(null)
        setReferencia('')
        setClienteKey(k => k + 1)
        if (pendientes.length !== 1) setProcesoId('')
      }
      onCreated && onCreated(data)
    } catch (e) {
      if (e.code === 'cantidad_faltante') {
        // Red de seguridad: el servidor detectó el faltante que el front no vio.
        setConfirmando({ esperada: e.cantidad_requerida ?? requerida, realizada: form.cantidad_realizada })
      } else {
        setError(e.message)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (libre) {
      if (!cliente) { setError('Selecciona el cliente de la lista de clientes registrados.'); return }
      if (!referencia.trim()) { setError('Indica la referencia del trabajo.'); return }
    }
    if (!procesoId) { setError('Selecciona qué proceso estás registrando.'); return }
    const realizada = Number(form.cantidad_realizada || 0)
    if (!realizada) { setError('Indica la cantidad realizada.'); return }

    if (cfg.campos.includes('tamano') && form.tamano === 'otro' && !form.tamano_otro.trim()) {
      setError('Describe el tamaño del papel.'); return
    }

    // Tiro/retiro: el único par de campos opcional, pero no ambos vacíos —
    // al menos uno tiene que quedar marcado (impresión o laminado, según la
    // estación). Si queda marcado, sus subcampos (colores) sí son obligatorios.
    if (cfg.campos.includes('colores') || cfg.campos.includes('lado')) {
      if (!form.tiro_active && !form.retiro_active) {
        setError('Indica tiro, retiro o ambos.')
        return
      }
    }

    if (cfg.campos.includes('colores')) {
      for (const key of ['tiro', 'retiro']) {
        if (!form[`${key}_active`]) continue
        const nombre = key === 'tiro' ? 'tiro' : 'retiro'
        if (!Number(form[`${key}_colores_num`])) { setError(`Indica el número de colores del ${nombre}.`); return }
        if (!form[`${key}_colores_desc`].trim()) { setError(`Indica qué colores se usaron en el ${nombre}.`); return }
      }
    }

    if (cfg.campos.includes('laminado')) {
      if (!form.tipo_laminado) { setError('Selecciona el tipo de laminado.'); return }
      if (form.tipo_laminado === 'metalizado') {
        if (!form.tipo_metalizado) { setError('Selecciona el color del metalizado.'); return }
        if (form.tipo_metalizado === 'otros' && !form.tipo_metalizado_otro.trim()) {
          setError('Especifica el color del metalizado.'); return
        }
      }
    }

    if (cfg.campos.includes('tipoTrabajo')) {
      if (!form.tipo_trabajo) { setError('Selecciona el tipo de trabajo.'); return }
      if (form.tipo_trabajo === 'otro' && !form.tipo_trabajo_otro.trim()) {
        setError('Especifica el tipo de trabajo.'); return
      }
    }

    if (libre) {
      // Last step: ask whether the job still goes through other machines.
      setAdicionales([])
      setPreguntando(posteriores.length > 0)
      if (!posteriores.length) enviar(false)
      return
    }

    if (requerida && realizada < (requerida - margen)) {
      setConfirmando({ esperada: requerida, realizada })
      return
    }
    enviar(false)
  }

  return (
    <form className="section" onSubmit={handleSubmit} style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {libre && (
        <FieldGroup title="Trabajo">
          <div style={{ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-3)' }}>Cliente *</span>
            <ClientePicker key={clienteKey} value={cliente} onChange={setCliente} />
          </div>
          <Field label="Referencia *">
            <input
              className="input"
              placeholder="Ej. Caja plegadiza 12x8"
              value={referencia}
              onChange={e => setReferencia(e.target.value)}
            />
          </Field>
        </FieldGroup>
      )}

      {/* Qué proceso se cierra — la estación cubre varios (Barnizadora): con uno
          solo pendiente se muestra fijo, con varios se elige entre ellos. */}
      {cfg.multiproceso && pendientes.length > 0 && (
        <FieldGroup title="¿Qué se barnizó?">
          {pendientes.length > 1 ? (
            pendientes.map(p => (
              <ChipToggle
                key={p.proceso_id}
                active={procesoId === p.proceso_id}
                onClick={() => setProcesoId(p.proceso_id)}
              >
                {p.label}
              </ChipToggle>
            ))
          ) : (
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink-1)' }}>{pendientes[0].label}</span>
          )}
        </FieldGroup>
      )}

      <FieldGroup title="Cantidad realizada">
        <Field label="Unidades que salieron" w={160}>
          <NumField
            step={1}
            value={form.cantidad_realizada}
            onChange={v => set('cantidad_realizada', v)}
            placeholder="0"
          />
        </Field>
        {!libre && (
          // Reference only, never a target: what actually came out of the
          // previous machine (or the OP quantity at the first one). Output
          // always varies a little, so it's not framed as "expected".
          <span style={{ fontSize: 12, color: 'var(--ink-3)', alignSelf: 'flex-end', paddingBottom: 8 }}>
            {orden?.registro_previo ? (
              <>Salieron de {orden.registro_previo.estacion_label}:{' '}
                <strong style={{ color: 'var(--ink-2)' }}>{fmtNum(orden.registro_previo.cantidad_realizada)}</strong></>
            ) : (
              <>Cantidad de la OP: <strong style={{ color: 'var(--ink-2)' }}>{fmtNum(esperada)}</strong></>
            )}
            {' · referencia, puede variar'}
          </span>
        )}
      </FieldGroup>

      {cfg.campos.includes('tamano') && (
        <FieldGroup title="Tamaño del papel (opcional)">
          <Field label="Medida">
            <select className="input" value={form.tamano} onChange={e => set('tamano', e.target.value)}>
              <option value="">Seleccionar…</option>
              {TAMANOS_REGISTRO.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </Field>
          {form.tamano === 'otro' && (
            <Field label="¿Cuál?">
              <input
                className="input"
                placeholder="Describe el tamaño"
                value={form.tamano_otro}
                onChange={e => set('tamano_otro', e.target.value)}
              />
            </Field>
          )}
        </FieldGroup>
      )}

      {cfg.campos.includes('colores') && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>Marca tiro, retiro o ambos — no pueden quedar los dos sin marcar.</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {[
            { key: 'tiro', label: 'Tiro (frente)' },
            { key: 'retiro', label: 'Retiro (interior)' },
          ].map(({ key, label }) => (
            <div key={key} style={{ flex: '1 1 280px', minWidth: 0 }}>
              <FieldGroup title={label}>
                {/* Fuera de <Field>: un <button> dentro de un <label> pierde su
                    nombre accesible y el clic se reenvía al control etiquetado. */}
                <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 2 }}>
                  <ChipToggle
                    active={form[`${key}_active`]}
                    onClick={() => set(`${key}_active`, !form[`${key}_active`])}
                  >
                    {form[`${key}_active`] ? '✓ Impreso' : 'No impreso'}
                  </ChipToggle>
                </div>
                {form[`${key}_active`] && (
                  <>
                    <Field label="N.º de colores" w={110}>
                      <NumField
                        step={1}
                        value={form[`${key}_colores_num`]}
                        onChange={v => set(`${key}_colores_num`, v)}
                        placeholder="0"
                      />
                    </Field>
                    <Field label="¿Cuáles?">
                      <input
                        className="input"
                        placeholder="CMYK, pantone 485…"
                        value={form[`${key}_colores_desc`]}
                        onChange={e => set(`${key}_colores_desc`, e.target.value)}
                      />
                    </Field>
                  </>
                )}
              </FieldGroup>
            </div>
          ))}
          </div>
        </div>
      )}

      {cfg.campos.includes('laminado') && (
        <FieldGroup title="Laminado *">
          <Field label="Tipo realizado">
            <select className="input" value={form.tipo_laminado} onChange={e => set('tipo_laminado', e.target.value)}>
              <option value="">Seleccionar…</option>
              {TIPOS_LAMINADO_REGISTRO.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </Field>
          {/* Mate/brillante no tienen color; solo metalizado, y es un tono, no
              un número de tintas (eso es cosa de Impresora). */}
          {form.tipo_laminado === 'metalizado' && (
            <>
              <Field label="Color">
                <select className="input" value={form.tipo_metalizado} onChange={e => set('tipo_metalizado', e.target.value)}>
                  <option value="">Seleccionar…</option>
                  {TIPOS_METALIZADO_REGISTRO.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </Field>
              {form.tipo_metalizado === 'otros' && (
                <Field label="¿Cuál?">
                  <input
                    className="input"
                    placeholder="Ej. Holográfico, Azul…"
                    value={form.tipo_metalizado_otro}
                    onChange={e => set('tipo_metalizado_otro', e.target.value)}
                  />
                </Field>
              )}
            </>
          )}
        </FieldGroup>
      )}

      {cfg.campos.includes('tipoTrabajo') && (
        <FieldGroup title="Tipo de trabajo *">
          <Field label="Trabajo realizado">
            <select className="input" value={form.tipo_trabajo} onChange={e => set('tipo_trabajo', e.target.value)}>
              <option value="">Seleccionar…</option>
              {TIPOS_TRABAJO_REGISTRO.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </Field>
          {form.tipo_trabajo === 'otro' && (
            <Field label="¿Cuál?">
              <input
                className="input"
                placeholder="Describe el trabajo"
                value={form.tipo_trabajo_otro}
                onChange={e => set('tipo_trabajo_otro', e.target.value)}
              />
            </Field>
          )}
        </FieldGroup>
      )}

      {cfg.campos.includes('material') && (
        <FieldGroup title="Material (opcional)">
          <Field label="Tipo de material">
            <input
              className="input"
              placeholder="Ej. Acetato, cartulina, colaminado…"
              value={form.material}
              onChange={e => set('material', e.target.value)}
            />
          </Field>
        </FieldGroup>
      )}

      {cfg.campos.includes('lado') && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>Marca tiro, retiro o ambos — no pueden quedar los dos sin marcar.</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {[
            { key: 'tiro', label: 'Tiro (frente)' },
            { key: 'retiro', label: 'Retiro (interior)' },
          ].map(({ key, label }) => (
            <div key={key} style={{ flex: '1 1 280px', minWidth: 0 }}>
              <FieldGroup title={label}>
                <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 2 }}>
                  <ChipToggle
                    active={form[`${key}_active`]}
                    onClick={() => set(`${key}_active`, !form[`${key}_active`])}
                  >
                    {form[`${key}_active`] ? '✓ Laminado' : 'No laminado'}
                  </ChipToggle>
                </div>
              </FieldGroup>
            </div>
          ))}
          </div>
        </div>
      )}

      <Field label="Observaciones (opcional)" full>
        <textarea
          className="input"
          rows={2}
          style={{ resize: 'vertical', fontFamily: 'inherit' }}
          placeholder="Novedades del trabajo, si las hubo"
          value={form.observaciones}
          onChange={e => set('observaciones', e.target.value)}
        />
      </Field>

      {error && <div style={{ color: 'var(--danger, #c0392b)', fontSize: 12 }}>{error}</div>}

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button className="btn accent" type="submit" disabled={saving}>
          {saving ? 'Registrando…' : (libre ? 'Terminar tarea' : `Registrar en ${cfg.label}`)}
        </button>
      </div>

      {preguntando && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 9999,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
        }}>
          <div style={{ background: 'var(--surface)', borderRadius: 12, maxWidth: 480, width: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 24, boxShadow: '0 8px 32px rgba(0,0,0,0.3)' }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>
              ¿Esta actividad tiene algún proceso adicional?
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5, marginBottom: 14 }}>
              Marca lo que todavía le falta al trabajo. Pasará solo a la cola de esa máquina.
              Si no le falta nada, queda listo para que el jefe de producción haga la remisión.
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
              {posteriores.map(g => (
                <div key={g.estacion}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-3)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 4 }}>
                    {g.label}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {g.procesos.map(p => (
                      <ChipToggle key={p.id} active={adicionales.includes(p.id)} onClick={() => toggleAdicional(p.id)}>
                        {adicionales.includes(p.id) ? `✓ ${p.label}` : p.label}
                      </ChipToggle>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            {error && <div style={{ color: 'var(--danger, #c0392b)', fontSize: 12, marginBottom: 10 }}>{error}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn" type="button" onClick={() => setPreguntando(false)} disabled={saving}>
                Volver
              </button>
              {adicionales.length > 0 ? (
                <button className="btn primary" type="button" onClick={() => enviar(false, adicionales)} disabled={saving}>
                  {saving ? 'Registrando…' : `Registrar y enviar a ${adicionales.length === 1 ? 'ese proceso' : 'esos procesos'}`}
                </button>
              ) : (
                <button className="btn primary" type="button" onClick={() => enviar(false, [])} disabled={saving}>
                  {saving ? 'Registrando…' : 'No, terminar'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {confirmando && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 9999,
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
        }}>
          <div style={{ background: 'var(--surface)', borderRadius: 12, maxWidth: 440, width: '100%', padding: 24, boxShadow: '0 8px 32px rgba(0,0,0,0.3)' }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>
              ⚠ Faltan unidades
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.5, marginBottom: 18 }}>
              Registraste <strong>{fmtNum(confirmando.realizada)}</strong> de{' '}
              <strong>{fmtNum(confirmando.esperada)}</strong> unidades requeridas.
              ¿La cantidad es correcta? Si continúas, se le notificará al administrador
              que faltan unidades en <strong>{cfg.label}</strong>.
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn" type="button" onClick={() => setConfirmando(null)} disabled={saving}>
                Revisar
              </button>
              <button className="btn primary" type="button" onClick={() => enviar(true)} disabled={saving}>
                {saving ? 'Registrando…' : 'Sí, continuar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
  )
}

// ────────── Historial de registros ──────────
//
// `onAnulado`: si se pasa, la pantalla admite correcciones y se llama tras
// anular o editar un registro para recargar. Corregir lo enviado es solo del
// jefe de producción (y el Admin): al Operador normal no se le muestran los
// botones y el backend le responde 403.
export function RegistroProcesoHistory({ registros, loading, showOrden = true, onAnulado, showCosto = false, onCostoChange }) {
  const { user } = useAuth()
  const corrige = !!onAnulado && puedeCorregirRegistros(user)
  const [editando, setEditando] = useState(null)
  const [anulando, setAnulando] = useState(null)
  const [confirmAnular, setConfirmAnular] = useState(null)
  const [error, setError] = useState(null)
  const [montoDrafts, setMontoDrafts] = useState({})

  if (loading) {
    return <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
  }
  if (!registros.length) {
    return <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Sin registros todavía</div>
  }

  const anular = async (id) => {
    setAnulando(id)
    setError(null)
    try {
      await anularRegistroProceso(id)
      setConfirmAnular(null)
      onAnulado && onAnulado(id)
    } catch (e) {
      setError(e.message)
    } finally {
      setAnulando(null)
    }
  }

  const guardarMonto = (id) => {
    const raw = montoDrafts[id]
    if (raw === undefined) return
    const valor = raw === '' ? null : Number(raw)
    if (raw !== '' && Number.isNaN(valor)) return
    onCostoChange && onCostoChange(id, valor)
  }

  const headers = showCosto
    ? ['Proceso', 'Operador', 'Fecha / Hora', 'Cantidad', 'Monto']
    : [
        'Fecha / Hora',
        ...(showOrden ? ['OP #', 'Cliente'] : []),
        'Proceso', 'Cantidad', 'Tamaño', 'Detalle', 'Operador',
        ...(corrige ? [''] : []),
      ]

  const detalle = (r) => {
    const partes = []
    if (r.tipo_laminado) {
      // Laminado: tiro/retiro es solo el lado, nunca lleva número de tintas
      // (eso es cosa de Impresora, ver la rama de abajo).
      if (r.tiro_active) partes.push('Tiro')
      if (r.retiro_active) partes.push('Retiro')
      const tipoLabel = TIPOS_LAMINADO_REGISTRO.find(t => t.id === r.tipo_laminado)?.label || r.tipo_laminado
      if (r.tipo_laminado === 'metalizado' && r.tipo_metalizado) {
        const colorLabel = r.tipo_metalizado === 'otros'
          ? (r.tipo_metalizado_otro || 'Otros')
          : (TIPOS_METALIZADO_REGISTRO.find(t => t.id === r.tipo_metalizado)?.label || r.tipo_metalizado)
        partes.push(`${tipoLabel} (${colorLabel})`)
      } else {
        partes.push(tipoLabel)
      }
    } else {
      if (r.tiro_active) partes.push(`Tiro${r.tiro_colores_num ? ` ${r.tiro_colores_num}c` : ''}${r.tiro_colores_desc ? ` (${r.tiro_colores_desc})` : ''}`)
      if (r.retiro_active) partes.push(`Retiro${r.retiro_colores_num ? ` ${r.retiro_colores_num}c` : ''}${r.retiro_colores_desc ? ` (${r.retiro_colores_desc})` : ''}`)
    }
    if (r.tipo_trabajo) {
      partes.push(r.tipo_trabajo === 'otro' ? (r.tipo_trabajo_otro || 'Otro') : (r.tipo_trabajo_label || r.tipo_trabajo))
    }
    if (r.material) partes.push(`Material: ${r.material}`)
    if (r.observaciones) partes.push(r.observaciones)
    return partes.join(' · ') || '—'
  }

  return (
    <>
      {error && <div style={{ padding: '8px 12px', color: 'var(--danger, #c0392b)', fontSize: 12 }}>{error}</div>}
      <div className="table-scroll">
        <table style={{ width: '100%', minWidth: showOrden ? 860 : 640, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid var(--line)' }}>
              {headers.map((h, i) => (
                <th key={i} style={{
                  padding: '10px 12px', textAlign: 'left',
                  fontSize: 11, fontWeight: 700, textTransform: 'uppercase',
                  letterSpacing: '0.04em', color: 'var(--ink-3)', background: 'var(--surface-2)',
                }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {registros.map((r, idx) => (
              <tr key={r.id} style={{
                borderBottom: '1px solid var(--line)',
                background: idx % 2 === 0 ? 'var(--surface)' : 'var(--surface-2)',
              }}>
                {showCosto ? (
                  <>
                    <td style={{ padding: '10px 12px', color: 'var(--ink-2)' }}>{r.proceso_label}</td>
                    <td style={{ padding: '10px 12px', color: 'var(--ink-2)', fontSize: 12 }}>{r.operador_username || '—'}</td>
                    <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--ink-2)' }}>
                      {fmtFecha(r.fecha_hora)}
                    </td>
                    <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>
                      {fmtNum(r.cantidad_realizada)}
                      {r.faltante && (
                        <span title={`Esperadas: ${fmtNum(r.cantidad_esperada)}`} style={{
                          marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
                          background: 'var(--danger-soft, #fdecea)', color: 'var(--danger, #c0392b)',
                        }}>
                          −{fmtNum(r.cantidad_esperada - r.cantidad_realizada)}
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '6px 12px' }}>
                      <GroupedIntegerInput
                        className="input"
                        placeholder="—"
                        style={{ width: 110, fontSize: 12 }}
                        value={montoDrafts[r.id] ?? (r.monto_cobrado ?? '')}
                        onChange={value => setMontoDrafts(d => ({ ...d, [r.id]: value }))}
                        onBlur={() => guardarMonto(r.id)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } }}
                      />
                    </td>
                  </>
                ) : (
                  <>
                    <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--ink-2)' }}>
                      {fmtFecha(r.fecha_hora)}
                    </td>
                    {showOrden && (
                      <>
                        <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 12 }}>
                          {r.orden_numero}
                          {r.orden_origen === 'registro_libre' && (
                            <span title="Creada desde un registro libre en planta" style={{
                              marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999,
                              background: 'var(--warn-soft, #fef6e7)', color: 'var(--ink-2)', fontFamily: 'inherit',
                            }}>Libre</span>
                          )}
                        </td>
                        <td style={{ padding: '10px 12px', fontWeight: 600 }}>{r.orden_cliente}</td>
                      </>
                    )}
                    <td style={{ padding: '10px 12px', color: 'var(--ink-2)' }}>{r.proceso_label}</td>
                    <td style={{ padding: '10px 12px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>
                      {fmtNum(r.cantidad_realizada)}
                      {r.faltante && (
                        <span title={`Esperadas: ${fmtNum(r.cantidad_esperada)}`} style={{
                          marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
                          background: 'var(--danger-soft, #fdecea)', color: 'var(--danger, #c0392b)',
                        }}>
                          −{fmtNum(r.cantidad_esperada - r.cantidad_realizada)}
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '10px 12px', fontSize: 12, color: 'var(--ink-2)' }}>
                      {r.tamano === 'otro' ? (r.tamano_otro || 'Otro') : (r.tamano_label || '—')}
                    </td>
                    <td style={{ padding: '10px 12px', fontSize: 12, color: 'var(--ink-2)' }}>{detalle(r)}</td>
                    <td style={{ padding: '10px 12px', color: 'var(--ink-2)', fontSize: 12 }}>{r.operador_username || '—'}</td>
                    {corrige && (
                      <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 11, padding: '4px 8px', marginRight: 6 }}
                          onClick={() => { setError(null); setEditando(r) }}
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          className={'btn' + (confirmAnular === r.id ? ' danger' : '')}
                          style={{ fontSize: 11, padding: '4px 8px' }}
                          disabled={anulando === r.id}
                          onClick={() => (confirmAnular === r.id ? anular(r.id) : setConfirmAnular(r.id))}
                        >
                          {anulando === r.id ? '…' : (confirmAnular === r.id ? '¿Anular?' : 'Anular')}
                        </button>
                      </td>
                    )}
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editando && (
        <EditarRegistroModal
          registro={editando}
          onClose={() => setEditando(null)}
          onSaved={() => { setEditando(null); onAnulado && onAnulado(editando.id) }}
        />
      )}
    </>
  )
}

// ────────── Trabajos registrados (lista principal de Troqueladora) ──────────
//
// Lo que se registró en la estación, una fila por trabajo: fecha y hora,
// cliente, referencia y tipo de trabajo. Tocar la fila abre el detalle con todo
// lo que escribió el Operador. Editar: el jefe/Admin cualquiera; el Operador
// solo los suyos de Troqueladora (roles.puede_editar_registro). Anular: solo
// jefe/Admin. En celular la tabla se vuelve tarjetas (.trabajos-cards).

const ESTACIONES_EDICION_PROPIA = ['troqueladora']

const tipoTrabajoTxt = (r) => (r.tipo_trabajo
  ? (r.tipo_trabajo === 'otro' ? (r.tipo_trabajo_otro || 'Otro') : (r.tipo_trabajo_label || r.tipo_trabajo))
  : '')
const tamanoTxt = (r) => (r.tamano === 'otro' ? (r.tamano_otro || 'Otro') : (r.tamano_label || ''))
const ladoTxt = (r, prefix, conColores) => {
  if (!r[`${prefix}_active`]) return ''
  if (!conColores) return 'Sí'
  const n = r[`${prefix}_colores_num`]
  const desc = r[`${prefix}_colores_desc`]
  return [n ? `${n} tinta${n === 1 ? '' : 's'}` : 'Sí', desc].filter(Boolean).join(' — ')
}
const laminadoTxt = (r) => {
  if (!r.tipo_laminado) return ''
  const tipo = TIPOS_LAMINADO_REGISTRO.find(t => t.id === r.tipo_laminado)?.label || r.tipo_laminado
  if (r.tipo_laminado !== 'metalizado' || !r.tipo_metalizado) return tipo
  const color = r.tipo_metalizado === 'otros'
    ? (r.tipo_metalizado_otro || 'Otros')
    : (TIPOS_METALIZADO_REGISTRO.find(t => t.id === r.tipo_metalizado)?.label || r.tipo_metalizado)
  return `${tipo} (${color})`
}

function puedeEditarRegistro(user, r) {
  if (puedeCorregirRegistros(user)) return true
  return !!user && r.operador_username === user.username && ESTACIONES_EDICION_PROPIA.includes(r.estacion)
}

// El dato que más importa en Troqueladora: qué trabajo se hizo.
function TipoTrabajoBadge({ r, small }) {
  const txt = tipoTrabajoTxt(r)
  return (
    <span className={'tipo-badge' + (small ? ' sm' : '') + (txt ? '' : ' vacio')}>
      {txt || 'Sin tipo de trabajo'}
    </span>
  )
}

function FaltanteTag({ r }) {
  if (!r.faltante) return null
  return (
    <span title={`Esperadas: ${fmtNum(r.cantidad_esperada)}`} style={{
      marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
      background: 'var(--danger-soft, #fdecea)', color: 'var(--danger, #c0392b)',
    }}>
      −{fmtNum(r.cantidad_esperada - r.cantidad_realizada)}
    </span>
  )
}

export function TrabajosRegistrados({ registros, loading, onCambio }) {
  const [abiertoId, setAbiertoId] = useState(null)
  const abierto = registros.find(r => r.id === abiertoId) || null

  if (loading) {
    return <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Cargando…</div>
  }
  if (!registros.length) {
    return <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-3)' }}>Sin trabajos registrados todavía</div>
  }

  const th = {
    padding: '10px 12px', textAlign: 'left', fontSize: 11, fontWeight: 700, textTransform: 'uppercase',
    letterSpacing: '0.04em', color: 'var(--ink-3)', background: 'var(--surface-2)', whiteSpace: 'nowrap',
  }
  const td = { padding: '10px 12px', fontSize: 13 }

  return (
    <>
      <div className="table-scroll trabajos-table">
        <table style={{ width: '100%', minWidth: 760, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid var(--line)' }}>
              {['Fecha / Hora', 'Cliente', 'Referencia', 'Tipo de trabajo', 'OP #', 'Cantidad', 'Operador', ''].map((h, i) => (
                <th key={i} style={th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {registros.map((r, idx) => (
              <tr
                key={r.id}
                className="trabajos-row"
                title="Clic para ver todo el detalle"
                onClick={() => setAbiertoId(r.id)}
                style={{ borderBottom: '1px solid var(--line)', background: idx % 2 === 0 ? 'var(--surface)' : 'var(--surface-2)' }}
              >
                <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--ink-2)', whiteSpace: 'nowrap' }}>{fmtFecha(r.fecha_hora)}</td>
                <td style={{ ...td, fontWeight: 650 }}>{r.orden_cliente || '—'}</td>
                <td style={{ ...td, color: 'var(--ink-2)' }}>{r.orden_referencia || '—'}</td>
                <td style={td}><TipoTrabajoBadge r={r} small /></td>
                <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, fontSize: 12, whiteSpace: 'nowrap' }}>{r.orden_numero}</td>
                <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontSize: 12, whiteSpace: 'nowrap' }}>
                  {fmtNum(r.cantidad_realizada)}<FaltanteTag r={r} />
                </td>
                <td style={{ ...td, fontSize: 12, color: 'var(--ink-2)' }}>{r.operador_username || '—'}</td>
                <td style={{ ...td, textAlign: 'right', color: 'var(--ink-3)' }}>›</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="trabajos-cards">
        {registros.map(r => (
          <button key={r.id} type="button" className="trabajo-card" onClick={() => setAbiertoId(r.id)}>
            <div className="tipo-row">
              <TipoTrabajoBadge r={r} />
              <span className="op">{r.orden_numero}</span>
            </div>
            <div className="cliente">{r.orden_cliente || '—'}</div>
            <div className="ref">{r.orden_referencia || 'Sin referencia'}</div>
            <div className="foot">
              <span>{fmtFecha(r.fecha_hora)}</span>
              <span className="cant">{fmtNum(r.cantidad_realizada)} und.<FaltanteTag r={r} /></span>
              {r.operador_username && <span>· {r.operador_username}</span>}
              <span className="chev">›</span>
            </div>
          </button>
        ))}
      </div>

      {abierto && (
        <RegistroDetalle
          registro={abierto}
          onClose={() => setAbiertoId(null)}
          onCambio={(cambio) => { if (cambio.anulado) setAbiertoId(null); onCambio && onCambio(cambio) }}
        />
      )}
    </>
  )
}

// Todo lo que escribió el Operador en un registro, en una vista única.
// `onCambio({ registro, anulado })`: tras editar (el detalle sigue abierto con
// los datos nuevos) o anular (el registro ya no está).
export function RegistroDetalle({ registro, onClose, onCambio }) {
  const { user } = useAuth()
  const [r, setR] = useState(registro)
  const [editando, setEditando] = useState(false)
  const [confirmAnular, setConfirmAnular] = useState(false)
  const [anulando, setAnulando] = useState(false)
  const [error, setError] = useState(null)
  useEffect(() => { setR(registro) }, [registro])

  const campos = ESTACIONES_CONFIG[r.estacion]?.campos || []
  const edita = puedeEditarRegistro(user, r)
  const anula = puedeCorregirRegistros(user)

  const anular = async () => {
    setAnulando(true)
    setError(null)
    try {
      await anularRegistroProceso(r.id)
      onCambio && onCambio({ registro: r, anulado: true })
    } catch (e) {
      setError(e.message)
      setAnulando(false)
    }
  }

  return (
    <>
      <DetalleSheet
        title={`${r.orden_numero} · ${r.estacion_label || r.proceso_label}`}
        subtitle={`Registrado por ${r.operador_username || '—'} el ${fmtFecha(r.fecha_hora)}`}
        onClose={editando ? () => {} : onClose}
        actions={(edita || anula) ? (
          <>
            {anula && (
              <button
                type="button"
                className={'btn' + (confirmAnular ? ' danger' : '')}
                disabled={anulando}
                onClick={() => (confirmAnular ? anular() : setConfirmAnular(true))}
              >
                {anulando ? 'Anulando…' : (confirmAnular ? '¿Seguro? Anular' : 'Anular')}
              </button>
            )}
            {edita && (
              <button type="button" className="btn primary" onClick={() => { setError(null); setEditando(true) }}>
                Editar
              </button>
            )}
          </>
        ) : null}
      >
        {error && <div style={{ marginBottom: 12, color: 'var(--danger, #c0392b)', fontSize: 13 }}>{error}</div>}

        <div className="detalle-hero">
          {campos.includes('tipoTrabajo') && (
            <>
              <div className="hero-label">Tipo de trabajo</div>
              <div className={'hero-tipo' + (tipoTrabajoTxt(r) ? '' : ' vacio')}>{tipoTrabajoTxt(r) || 'Sin registrar'}</div>
            </>
          )}
          <div className="hero-cliente">{r.orden_cliente || '—'}</div>
          <div className="hero-ref">{r.orden_referencia || 'Sin referencia'}</div>
          <div className="hero-stats">
            <div className="stat">
              <div className="n">{fmtNum(r.cantidad_realizada)}</div>
              <div className="l">Realizadas</div>
            </div>
            {r.cantidad_esperada != null && (
              <div className="stat">
                <div className="n muted">{fmtNum(r.cantidad_esperada)}</div>
                <div className="l">Esperadas</div>
              </div>
            )}
            {r.faltante && (
              <div className="stat falta">
                <div className="n">−{fmtNum(r.cantidad_esperada - r.cantidad_realizada)}</div>
                <div className="l">Faltante</div>
              </div>
            )}
          </div>
        </div>

        <DetalleGrupo title="Datos de la máquina">
          {campos.includes('tamano') && <DetalleItem k="Tamaño" v={tamanoTxt(r)} always />}
          {campos.includes('material') && <DetalleItem k="Material" v={r.material} always />}
          {campos.includes('colores') && <DetalleItem k="Tiro" v={ladoTxt(r, 'tiro', true) || 'No'} always />}
          {campos.includes('colores') && <DetalleItem k="Retiro" v={ladoTxt(r, 'retiro', true) || 'No'} always />}
          {campos.includes('lado') && <DetalleItem k="Tiro" v={ladoTxt(r, 'tiro', false) || 'No'} always />}
          {campos.includes('lado') && <DetalleItem k="Retiro" v={ladoTxt(r, 'retiro', false) || 'No'} always />}
          {campos.includes('laminado') && <DetalleItem k="Laminado" v={laminadoTxt(r)} always />}
        </DetalleGrupo>

        <DetalleGrupo title="Observaciones">
          <DetalleItem k="" v={r.observaciones} full always vacioTxt="El operador no dejó observaciones" />
        </DetalleGrupo>

        <DetalleGrupo title="Registro">
          <DetalleItem k="OP #" v={<>{r.orden_numero}{r.orden_origen === 'registro_libre' && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'var(--warn-soft, #fef6e7)', color: 'var(--ink-2)' }}>Registro libre</span>}</>} always />
          <DetalleItem k="Proceso" v={r.proceso_label} />
          <DetalleItem k="Fecha y hora" v={fmtFecha(r.fecha_hora)} always />
          <DetalleItem k="Operador" v={r.operador_username} always />
        </DetalleGrupo>
      </DetalleSheet>
      {editando && (
        <EditarRegistroModal
          registro={r}
          onClose={() => setEditando(false)}
          onSaved={(actualizado) => {
            setEditando(false)
            const nuevo = actualizado || r
            setR(nuevo)
            onCambio && onCambio({ registro: nuevo, anulado: false })
          }}
        />
      )}
    </>
  )
}

// ────────── Corrección de un registro ya enviado (jefe de producción) ──────────
//
// También el Operador sobre los suyos de Troqueladora (ver TrabajosRegistrados).
// Solo los datos de trabajo que tecleó el Operador; la OP, la estación y el
// proceso no se mueven (para eso: anular y volver a registrar).
function EditarRegistroModal({ registro, onClose, onSaved }) {
  const campos = ESTACIONES_CONFIG[registro.estacion]?.campos || []
  const [d, setD] = useState(() => {
    const base = {}
    for (const k of Object.keys(EMPTY)) base[k] = registro[k] ?? EMPTY[k]
    return base
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const set = (k) => (e) => {
    const v = e?.target ? (e.target.type === 'checkbox' ? e.target.checked : e.target.value) : e
    setD(prev => ({ ...prev, [k]: v }))
  }

  const guardar = async () => {
    const cantidad = Number(d.cantidad_realizada)
    if (!Number.isFinite(cantidad) || cantidad < 0) { setError('Cantidad inválida'); return }
    setSaving(true)
    setError(null)
    try {
      const actualizado = await updateRegistroProceso(registro.id, {
        ...d,
        cantidad_realizada: cantidad,
        tiro_colores_num: Number(d.tiro_colores_num) || 0,
        retiro_colores_num: Number(d.retiro_colores_num) || 0,
      })
      onSaved(actualizado)
    } catch (e) {
      setError(e.message || 'No se pudo guardar')
      setSaving(false)
    }
  }

  const select = (k, opts, placeholder = '—') => (
    <select className="input" value={d[k] || ''} onChange={set(k)}>
      <option value="">{placeholder}</option>
      {opts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  )
  const lado = (prefix, label, conColores) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, minWidth: 70 }}>
        <input type="checkbox" checked={!!d[`${prefix}_active`]} onChange={set(`${prefix}_active`)} /> {label}
      </label>
      {conColores && d[`${prefix}_active`] && (
        <>
          <input className="input" type="number" min="0" style={{ width: 70 }} value={d[`${prefix}_colores_num`]} onChange={set(`${prefix}_colores_num`)} title="Número de tintas" />
          <input className="input" style={{ flex: 1, minWidth: 120 }} placeholder="Tintas (desc.)" value={d[`${prefix}_colores_desc`]} onChange={set(`${prefix}_colores_desc`)} />
        </>
      )}
    </div>
  )

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 9999,
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
    }}>
      <div style={{ background: 'var(--surface)', borderRadius: 12, maxWidth: 520, width: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 24, boxShadow: '0 8px 32px rgba(0,0,0,0.3)' }}>
        <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Corregir registro</div>
        <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 16 }}>
          {registro.orden_numero} · {registro.proceso_label} · registrado por {registro.operador_username || '—'} el {fmtFecha(registro.fecha_hora)}
        </div>
        <div style={{ display: 'grid', gap: 12 }}>
          <Field label="Cantidad realizada">
            <GroupedIntegerInput className="input" value={d.cantidad_realizada} onChange={set('cantidad_realizada')} />
          </Field>
          {campos.includes('tamano') && (
            <Field label="Tamaño">
              {select('tamano', TAMANOS_REGISTRO)}
              {d.tamano === 'otro' && <input className="input" style={{ marginTop: 6 }} placeholder="¿Cuál?" value={d.tamano_otro} onChange={set('tamano_otro')} />}
            </Field>
          )}
          {campos.includes('colores') && (
            <Field label="Tintas">
              {lado('tiro', 'Tiro', true)}
              {lado('retiro', 'Retiro', true)}
            </Field>
          )}
          {campos.includes('laminado') && (
            <Field label="Laminado">
              {select('tipo_laminado', TIPOS_LAMINADO_REGISTRO)}
              {d.tipo_laminado === 'metalizado' && (
                <div style={{ marginTop: 6 }}>{select('tipo_metalizado', TIPOS_METALIZADO_REGISTRO, 'Color…')}</div>
              )}
              {d.tipo_laminado === 'metalizado' && d.tipo_metalizado === 'otros' && (
                <input className="input" style={{ marginTop: 6 }} placeholder="¿Cuál?" value={d.tipo_metalizado_otro} onChange={set('tipo_metalizado_otro')} />
              )}
            </Field>
          )}
          {campos.includes('lado') && (
            <Field label="Lado">
              {lado('tiro', 'Tiro', false)}
              {lado('retiro', 'Retiro', false)}
            </Field>
          )}
          {campos.includes('tipoTrabajo') && (
            <Field label="Tipo de trabajo">
              {select('tipo_trabajo', TIPOS_TRABAJO_REGISTRO)}
              {d.tipo_trabajo === 'otro' && <input className="input" style={{ marginTop: 6 }} placeholder="¿Cuál?" value={d.tipo_trabajo_otro} onChange={set('tipo_trabajo_otro')} />}
            </Field>
          )}
          {campos.includes('material') && (
            <Field label="Material">
              <input className="input" placeholder="Ej. Acetato, cartulina…" value={d.material} onChange={set('material')} />
            </Field>
          )}
          <Field label="Observaciones">
            <textarea className="input" rows={2} value={d.observaciones} onChange={set('observaciones')} />
          </Field>
        </div>
        {error && <div style={{ marginTop: 12, color: 'var(--danger, #c0392b)', fontSize: 12 }}>{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
          <button className="btn" type="button" onClick={onClose} disabled={saving}>Cancelar</button>
          <button className="btn primary" type="button" onClick={guardar} disabled={saving}>
            {saving ? 'Guardando…' : 'Guardar corrección'}
          </button>
        </div>
      </div>
    </div>
  )
}
