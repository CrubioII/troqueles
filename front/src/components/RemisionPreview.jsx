import { useState, useEffect, useCallback, useRef } from 'react'
import { previsualizarRemisionOperador, editarDesdeRemision } from '../api'

// Remisión preview shared by every place a remisión is generated (Producción ›
// Remisiones, Troqueles › Remisiones, a finished direct OP). It draws the page
// the way pdf_remision_operador.html prints it — same layout, sizes and
// texts.
//
// Editing: whoever handles general remissions (General / jefe / Admin —
// `puede_editar` from the backend) can correct what is wrong on the page. Each
// correction is written to the record the line comes from (die form, station
// record, OP) through POST editar_desde_remision, audited (who/when/before/
// after), and the page reloads from the server: what you see is always what
// the system holds. The printed observation, address and city belong to the
// remisión itself and travel with "Generar" (`datos`).

const PAPER_CSS = `
.rem-desk { background: #e9e6e2; padding: 18px; overflow: auto; border-radius: 10px; }
.rem-page { width: 794px; min-height: 1123px; margin: 0 auto; background: #fff; padding: 53px 60px;
  box-shadow: 0 2px 14px rgba(0,0,0,.18); position: relative;
  font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #1B1816; line-height: 1.4; }
.rem-page * { box-sizing: border-box; }
.rem-page .doc { border: 1px solid #e0e0e0; border-top: 4px solid #E8945A; }
.rem-page .doc-header { display: flex; justify-content: space-between; align-items: flex-start; padding: 14px 18px 12px; border-bottom: 1px solid #e8e8e8; }
.rem-page .company-name { font-size: 16px; font-weight: 900; letter-spacing: -0.02em; }
.rem-page .company-details { font-size: 9px; color: #777; line-height: 1.5; margin-top: 3px; }
.rem-page .brand { text-align: right; }
.rem-page .brand img { height: 30px; width: auto; display: block; margin-left: auto; }
.rem-page .doc-title { font-size: 18px; font-weight: 900; text-transform: uppercase; letter-spacing: -0.03em; }
.rem-page .doc-meta { font-size: 10px; color: #888; font-family: monospace; margin-top: 2px; }
.rem-page .client-section { padding: 12px 18px; background: #f7f7f7; border-bottom: 1px solid #e8e8e8; }
.rem-page .sec-label { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #aaa; margin-bottom: 4px; }
.rem-page .client-name { font-size: 15px; font-weight: 700; margin-bottom: 5px; }
.rem-page .client-details { display: flex; flex-wrap: wrap; align-items: baseline; }
.rem-page .client-detail-item { font-size: 10px; color: #666; margin-right: 18px; margin-bottom: 2px; }
.rem-page .client-detail-item strong { color: #444; font-weight: 600; }
.rem-page .meta-strip { display: flex; border-bottom: 1px solid #e8e8e8; }
.rem-page .meta-cell { flex: 1; padding: 9px 18px; border-right: 1px solid #e8e8e8; }
.rem-page .meta-cell:last-child { border-right: none; }
.rem-page .meta-lbl { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #aaa; display: block; margin-bottom: 2px; }
.rem-page .meta-val { font-size: 11px; font-weight: 600; }
.rem-page .troquel { border-bottom: 1px solid #e8e8e8; }
.rem-page .troquel-head { display: flex; justify-content: space-between; align-items: baseline; padding: 10px 18px 6px; gap: 12px; }
.rem-page .troquel-ref { font-size: 12px; font-weight: 700; }
.rem-page .troquel-op { font-size: 10px; color: #E8945A; font-family: monospace; font-weight: 700; }
.rem-page .troquel-qty { font-size: 10px; color: #666; flex-shrink: 0; }
.rem-page .troquel-qty strong { color: #1B1816; }
.rem-page table.consumos { width: 100%; border-collapse: collapse; }
.rem-page table.consumos thead th { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; color: #aaa; text-align: left; padding: 6px 18px; background: #fafafa; border-top: 1px solid #f0f0f0; border-bottom: 1px solid #e8e8e8; }
.rem-page table.consumos tbody td { font-size: 11px; padding: 6px 18px; border-bottom: 1px solid #f0f0f0; vertical-align: top; }
.rem-page table.consumos .col-detalle { color: #666; }
.rem-page table.consumos .col-cant { width: 150px; text-align: right; font-family: monospace; }
.rem-page table.consumos td.process-name { font-size: 13px; font-weight: 700; width: 160px; }
.rem-page .no-consumo { padding: 8px 18px; font-size: 10px; color: #aaa; font-style: italic; }
.rem-page .troquel-nota { padding: 7px 18px 9px; background: #fcfaf8; }
.rem-page .troquel-nota-lbl { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #b08a6a; margin-bottom: 2px; }
.rem-page .troquel-nota-text { font-size: 10px; color: #555; line-height: 1.5; white-space: pre-wrap; }
.rem-page .process-note { margin-top: 4px; color: #555; white-space: pre-wrap; line-height: 1.5; }
.rem-page .process-note strong { color: #777; font-size: 9px; }
.rem-page .complementary-section { padding: 11px 18px 12px; border-top: 1px solid #e8e8e8; }
.rem-page .complementary-title { font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #777; margin-bottom: 5px; }
.rem-page .complementary-list { margin: 0 0 0 16px; padding: 0; font-size: 12px; font-weight: 700; line-height: 1.6; }
.rem-page .complementary-op { margin-left: 7px; color: #888; font: 9px monospace; }
.rem-page .nota-section { padding: 10px 18px; background: #fff8f3; border-top: 1px solid #e8e8e8; }
.rem-page .nota-lbl { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #E8945A; margin-bottom: 3px; }
.rem-page .nota-text { font-size: 10px; color: #555; line-height: 1.6; white-space: pre-wrap; }
.rem-page .signatures { display: flex; gap: 40px; padding: 34px 18px 14px; border-top: 1px solid #e8e8e8; }
.rem-page .sig-col { flex: 1; }
.rem-page .sig-line { border-top: 1px solid #1B1816; padding-top: 4px; }
.rem-page .sig-title { font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #888; }
.rem-page .sig-fields { font-size: 9px; color: #666; margin-top: 4px; line-height: 1.8; }
.rem-page .sig-brand { color: #E8945A; font-weight: 700; }
.rem-page .stamp { position: absolute; top: 42%; left: 0; right: 0; text-align: center; pointer-events: none;
  font-size: 64px; font-weight: 900; letter-spacing: .08em; color: rgba(232,148,90,.13); transform: rotate(-28deg); }
/* Editable bits: invisible on the page until edit mode, then clearly marked. */
.rem-page .ed { font: inherit; color: inherit; background: #fffbe6; border: 0; border-bottom: 1px dashed #d4a017;
  padding: 0 3px; border-radius: 2px; outline: none; min-width: 2ch; }
.rem-page .ed:focus { background: #fff3c4; border-bottom-style: solid; }
.rem-page .ed.err { background: #fde8e8; border-bottom-color: #c0392b; }
.rem-page .ed.saving { opacity: .55; }
.rem-page textarea.ed { width: 100%; resize: vertical; display: block; line-height: 1.5; }
.rem-page .ed-hint { font-size: 9px; color: #b08a6a; font-family: Arial, sans-serif; }
.rem-page .add-note { display: block; width: 100%; text-align: left; border: 1px dashed #E8945A; background: #fff8f3; color: #b0703d;
  font: 600 10px Arial, sans-serif; padding: 7px 10px; border-radius: 4px; cursor: pointer; }
`

const asNumber = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

// Django's es-co default date format ("7 de diciembre de 2026").
function fmtFechaPdf(s) {
  if (!s) return ''
  const d = new Date(s.length === 10 ? `${s}T00:00:00` : s)
  if (Number.isNaN(d.getTime())) return s
  // Django capitalizes the month ("11 de Septiembre de 2026").
  return d.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' })
    .replace(/ de ([a-zñ])/, (_, c) => ` de ${c.toUpperCase()}`)
}

function fmtFechaHora(s) {
  if (!s) return ''
  return new Date(s).toLocaleString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

// One inline field: commits on blur / Enter (Ctrl+Enter in multi-line),
// Escape reverts. `onSave` returns a promise; while it runs the field dims.
function Ed({ value, onSave, numeric, multiline, width, placeholder, autoFocus }) {
  const [v, setV] = useState(value ?? '')
  const [state, setState] = useState('idle') // idle | saving | err
  const original = useRef(value ?? '')
  useEffect(() => { setV(value ?? ''); original.current = value ?? '' }, [value])

  const commit = async () => {
    const changed = numeric ? asNumber(v) !== asNumber(original.current) : String(v).trim() !== String(original.current).trim()
    if (!changed) { setV(original.current); return }
    if (numeric && (asNumber(v) === null || asNumber(v) < 0)) { setState('err'); return }
    setState('saving')
    try {
      await onSave(numeric ? asNumber(v) : String(v).trim())
      setState('idle')
    } catch {
      setState('err')
    }
  }
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { setV(original.current); setState('idle'); e.currentTarget.blur() }
    if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.blur() }
  }
  const props = {
    className: `ed ${state === 'err' ? 'err' : ''} ${state === 'saving' ? 'saving' : ''}`,
    value: v, placeholder, autoFocus,
    disabled: state === 'saving',
    onChange: (e) => { setV(e.target.value); if (state === 'err') setState('idle') },
    onBlur: commit, onKeyDown,
  }
  if (multiline) return <textarea rows={2} {...props} />
  return (
    <input {...props} inputMode={numeric ? 'decimal' : undefined}
      style={{ width: width || `${Math.max(String(v).length, v ? 3 : (placeholder || '').length) + 2}ch`, textAlign: numeric ? 'right' : 'left' }} />
  )
}

// The page itself. `edit` turns the corrections on (onEdit(opId, cambios));
// `datos` / `onDatos` are the remisión's own fields (null = not generating:
// nothing to type there).
export function RemisionPaper({ data, edit = false, onEdit, datos, onDatos }) {
  const { troqueles = [], procesos = [], complementary_processes: extras = [], complementarios = [] } = data
  const editOp = (opId) => edit && data.ops.find(o => o.id === opId)?.editable
  const [abrirObs, setAbrirObs] = useState(false)
  const nombre = datos ? datos.nombre_impreso : data.cliente.nombre
  const nit = datos ? datos.nit_impreso : data.cliente.nit
  const telefono = datos ? datos.telefono_impreso : data.cliente.telefono
  const direccion = datos ? datos.direccion : data.direccion
  const ciudad = datos ? datos.ciudad : data.ciudad
  const observacion = datos ? datos.observacion_impresa : data.observacion_impresa
  const setDato = (k) => (v) => {
    if (k === 'nombre_impreso' && !v) return Promise.reject(new Error('El nombre no puede quedar vacío'))
    onDatos({ ...datos, [k]: v })
    return Promise.resolve()
  }
  const varios = extras.length > 1

  return (
    <div className="rem-page">
      <style>{PAPER_CSS}</style>
      <div className="stamp">VISTA PREVIA</div>
      <div className="doc">
        <div className="doc-header">
          <div>
            <div className="company-name">TROQUELES INK SAS</div>
            <div className="company-details">
              NIT 901.614.931-6<br />Cra. 4 #19-01, COMUNA 3, Cali, Valle del Cauca<br />contabilidad@troquelesink.com
            </div>
          </div>
          <div className="brand">
            {data.logo_uri && <img src={data.logo_uri} alt="Troqueles INK" />}
            <div className="doc-title">Remisión</div>
            <div className="doc-meta">{data.numero_estimado}</div>
          </div>
        </div>

        <div className="client-section">
          <div className="sec-label">Señores</div>
          <div className="client-name">
            {datos && edit ? <Ed value={nombre} width="90%" onSave={setDato('nombre_impreso')} placeholder="nombre del cliente" /> : nombre}
          </div>
          {edit && !datos && (
            <div className="ed-hint" style={{ marginBottom: 4 }}>
              Nombre, NIT, teléfono, dirección, ciudad y la observación se editan al generar: marca la OP y usa «Revisar y generar remisión».
            </div>
          )}
          <div className="client-details">
            {datos && edit
              ? <span className="client-detail-item"><strong>NIT</strong> <Ed value={nit} onSave={setDato('nit_impreso')} placeholder="NIT" /></span>
              : nit && <span className="client-detail-item"><strong>NIT</strong> {nit}</span>}
            {datos && edit
              ? <span className="client-detail-item"><strong>Dirección</strong> <Ed value={direccion} onSave={setDato('direccion')} placeholder="dirección" /></span>
              : direccion && <span className="client-detail-item"><strong>Dirección</strong> {direccion}</span>}
            {datos && edit
              ? <span className="client-detail-item"><strong>Tel.</strong> <Ed value={telefono} onSave={setDato('telefono_impreso')} placeholder="teléfono" /></span>
              : telefono && <span className="client-detail-item"><strong>Tel.</strong> {telefono}</span>}
            {datos && edit
              ? <span className="client-detail-item"><strong>Ciudad</strong> <Ed value={ciudad} onSave={setDato('ciudad')} placeholder="ciudad" /></span>
              : ciudad && <span className="client-detail-item"><strong>Ciudad</strong> {ciudad}</span>}
          </div>
        </div>

        <div className="meta-strip">
          <div className="meta-cell"><span className="meta-lbl">Fecha de elaboración</span><span className="meta-val">{fmtFechaPdf(data.fecha)}</span></div>
          {troqueles.length > 0 && <div className="meta-cell"><span className="meta-lbl">Troqueles</span><span className="meta-val">{troqueles.length}</span></div>}
        </div>

        {troqueles.map(t => {
          const ed = editOp(t.op_id) && t.formato_id
          const save = (cambio) => onEdit(t.op_id, [{ formato_id: t.formato_id, ...cambio }])
          return (
            <div className="troquel" key={`t-${t.op_id}`}>
              <div className="troquel-head">
                <div>
                  <span className="troquel-ref">
                    {editOp(t.op_id)
                      ? <Ed value={t.referencia} onSave={v => onEdit(t.op_id, [{ tipo: 'op', campo: 'referencia', valor: v }])} />
                      : (t.referencia || 'Troquel')}
                  </span>
                  &nbsp;<span className="troquel-op">{t.op_numero}</span>
                </div>
                <div className="troquel-qty"><strong>Cantidad entregada:</strong> {t.cantidad}</div>
              </div>
              {t.consumos?.length ? (
                <table className="consumos">
                  <thead><tr><th>Elemento</th><th>Detalle</th><th className="col-cant" style={{ textAlign: 'right' }}>Consumo</th></tr></thead>
                  <tbody>
                    {t.consumos.map((c, i) => (
                      <tr key={c.key || i}>
                        <td>
                          {ed ? <Ed value={c.concepto} width="100%" onSave={v => save({ tipo: 'texto_consumo', key: c.key, campo: 'concepto', valor: v })} /> : c.concepto}
                        </td>
                        <td className="col-detalle">
                          {ed ? <Ed value={c.detalle} width="100%" placeholder="sin detalle" onSave={v => save({ tipo: 'texto_consumo', key: c.key, campo: 'detalle', valor: v })} /> : c.detalle}
                        </td>
                        <td className="col-cant">
                          {!ed || c.key === 'gan' ? <>{c.cantidad} {c.unidad}</>
                            : c.key === 'cuchilla' ? (
                              <>
                                <Ed numeric value={t.cuchilla_cm} onSave={v => save({ tipo: 'consumo', key: 'cuchilla', valor: v })} /> cm
                                <div className="ed-hint">+ desperdicio <Ed numeric value={t.desperdicio_cm} onSave={v => save({ tipo: 'desperdicio', valor: v })} /> cm</div>
                                <div className="ed-hint">se imprime: {c.cantidad} cm</div>
                              </>
                            ) : <><Ed numeric value={c.valor} onSave={v => save({ tipo: 'consumo', key: c.key, valor: v })} /> {c.unidad}</>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <div className="no-consumo">Sin formato de cuchillas registrado.</div>}
              {ed ? (
                <div className="troquel-nota">
                  <div className="troquel-nota-lbl">Observaciones del troquel</div>
                  <Ed multiline value={t.observaciones} placeholder="Sin observaciones (no se imprime)" onSave={v => save({ tipo: 'troquel_observaciones', valor: v })} />
                </div>
              ) : t.observaciones && (
                <div className="troquel-nota">
                  <div className="troquel-nota-lbl">Observaciones del troquel</div>
                  <div className="troquel-nota-text">{t.observaciones}</div>
                </div>
              )}
            </div>
          )
        })}

        {procesos.map(p => {
          const ed = editOp(p.op_id)
          return (
            <div className="troquel" key={`p-${p.op_id}`}>
              <div className="troquel-head">
                <div>
                  <span className="troquel-ref">
                    {ed ? <Ed value={p.referencia} onSave={v => onEdit(p.op_id, [{ tipo: 'op', campo: 'referencia', valor: v }])} /> : (p.referencia || 'Producción')}
                  </span>
                  &nbsp;<span className="troquel-op">{p.op_numero}</span>
                </div>
                <div className="troquel-qty">
                  <strong>Cantidad entregada:</strong>{' '}
                  {ed ? (
                    <Ed numeric value={p.cantidad_entregada_valor} onSave={v => onEdit(p.op_id, [
                      p.entrega_registro_id
                        ? { tipo: 'registro', registro_id: p.entrega_registro_id, campo: 'cantidad_realizada', valor: v }
                        : { tipo: 'op', campo: 'cantidad', valor: v },
                    ])} />
                  ) : p.cantidad_entregada}
                </div>
              </div>
              <table className="consumos">
                <thead><tr><th>Proceso</th><th>Detalle</th></tr></thead>
                <tbody>
                  {p.items.map((it, i) => (
                    <tr key={i}>
                      <td className="process-name">
                        {ed && it.registro_id
                          ? <Ed value={it.proceso_label} width="100%" onSave={v => onEdit(p.op_id, [{ tipo: 'texto_registro', registro_id: it.registro_id, campo: 'proceso', valor: v }])} />
                          : it.proceso_label}
                      </td>
                      <td className="col-detalle">
                        {ed && it.registro_id
                          ? <Ed multiline value={(it.detalle || []).join('\n')} placeholder="sin detalle (una línea por renglón)"
                              onSave={v => onEdit(p.op_id, [{ tipo: 'texto_registro', registro_id: it.registro_id, campo: 'detalle', valor: v }])} />
                          : (it.detalle || []).map((line, j) => <div key={j}>{line}</div>)}
                        {ed && it.registro_id ? (
                          <div className="process-note">
                            <strong>Observaciones:</strong>
                            <Ed multiline value={it.observaciones} placeholder="Sin observaciones (no se imprime)"
                              onSave={v => onEdit(p.op_id, [{ tipo: 'registro', registro_id: it.registro_id, campo: 'observaciones', valor: v }])} />
                          </div>
                        ) : it.observaciones && <div className="process-note"><strong>Observaciones:</strong> {it.observaciones}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        })}

        {extras.length > 0 && (
          <div className="complementary-section">
            <div className="complementary-title">Procesos complementarios</div>
            <ul className="complementary-list">
              {complementarios.flatMap(g => g.items.map(item => (
                <li key={`${g.op_id}-${item.proceso_id}`}>
                  {editOp(g.op_id)
                    ? <Ed value={item.descripcion} width="70%" onSave={v => onEdit(g.op_id, [{ tipo: 'complementario', proceso_id: item.proceso_id, valor: v }])} />
                    : item.descripcion.charAt(0).toUpperCase() + item.descripcion.slice(1)}
                  {varios && <span className="complementary-op">{g.op_numero}</span>}
                </li>
              )))}
            </ul>
          </div>
        )}

        {datos ? (
          observacion || abrirObs ? (
            <div className="nota-section">
              <div className="nota-lbl">Observaciones</div>
              <Ed multiline autoFocus={abrirObs && !observacion} value={observacion}
                placeholder="Escribe la observación que se imprimirá en la remisión"
                onSave={v => { if (!v) setAbrirObs(false); return setDato('observacion_impresa')(v) }} />
            </div>
          ) : (
            <div style={{ padding: '10px 18px', borderTop: '1px solid #e8e8e8' }}>
              <button type="button" className="add-note" onClick={() => setAbrirObs(true)}>
                + Agregar observación (se imprime en la remisión)
              </button>
            </div>
          )
        ) : observacion && (
          <div className="nota-section">
            <div className="nota-lbl">Observaciones</div>
            <div className="nota-text">{observacion}</div>
          </div>
        )}

        <div className="signatures">
          <div className="sig-col"><div className="sig-line">
            <div className="sig-title">Entregado por</div>
            <div className="sig-fields"><span className="sig-brand">Troqueles ink</span></div>
          </div></div>
          <div className="sig-col"><div className="sig-line">
            <div className="sig-title">Recibido conforme</div>
            <div className="sig-fields">Nombre: ______________________<br />C.C. / NIT: ___________________</div>
          </div></div>
        </div>
      </div>
    </div>
  )
}

export function usePreview(ids) {
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const key = ids.join(',')
  const vivo = useRef(true)
  const load = useCallback((silent = false) => {
    if (!silent) setState({ loading: true, data: null, error: null })
    return previsualizarRemisionOperador(key.split(',').map(Number))
      .then(data => { if (vivo.current) setState({ loading: false, data, error: null }) })
      .catch(e => { if (vivo.current) setState(s => ({ loading: false, data: silent ? s.data : null, error: e?.message || 'No se pudo armar la vista previa' })) })
  }, [key])
  useEffect(() => { vivo.current = true; load(); return () => { vivo.current = false } }, [load])
  return { ...state, reload: load }
}

function CambiosLog({ cambios }) {
  if (!cambios?.length) return null
  return (
    <details style={{ marginTop: 12, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer', fontWeight: 700 }}>Correcciones hechas desde la remisión ({cambios.length})</summary>
      <div className="table-scroll" style={{ marginTop: 6 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
          <thead><tr>{['Fecha', 'Usuario', 'OP', 'Dato', 'Antes', 'Después'].map(h => (
            <th key={h} style={{ textAlign: 'left', padding: '6px 8px', fontSize: 11, color: 'var(--ink-3)', borderBottom: '1px solid var(--line)' }}>{h}</th>
          ))}</tr></thead>
          <tbody>
            {cambios.map(c => (
              <tr key={c.id}>
                <td style={{ padding: '6px 8px', whiteSpace: 'nowrap', fontFamily: 'JetBrains Mono, monospace', fontSize: 11 }}>{fmtFechaHora(c.fecha_hora)}</td>
                <td style={{ padding: '6px 8px', fontWeight: 600 }}>{c.usuario_username || '—'}</td>
                <td style={{ padding: '6px 8px' }} className="mono">{c.orden_numero}</td>
                <td style={{ padding: '6px 8px' }}>{c.campo}</td>
                <td style={{ padding: '6px 8px', color: 'var(--ink-3)' }}>{c.valor_anterior || '—'}</td>
                <td style={{ padding: '6px 8px', fontWeight: 600 }}>{c.valor_nuevo || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

// Toolbar + page (or the exact PDF) + corrections log. `datos`/`onDatos`
// only when this preview leads to generating the remisión.
export function RemisionPreview({ ordenIds, datos = null, onDatos, onLoaded, onEdited }) {
  const preview = usePreview(ordenIds)
  const [edit, setEdit] = useState(false)
  const [aviso, setAviso] = useState(null)
  const d = preview.data

  useEffect(() => { if (d) onLoaded?.(d) }, [d]) // eslint-disable-line react-hooks/exhaustive-deps

  const onEdit = async (opId, cambios) => {
    try {
      const r = await editarDesdeRemision(opId, cambios)
      const c = r.cambios?.[0]
      setAviso(c ? { ok: true, texto: `Guardado en ${c.orden_numero}: ${c.campo} · ${c.valor_anterior || '—'} → ${c.valor_nuevo || '—'}` } : null)
      await preview.reload(true)
      onEdited?.()
    } catch (e) {
      setAviso({ ok: false, texto: e?.message || 'No se pudo guardar el cambio' })
      throw e
    }
  }

  if (preview.loading) return <div style={{ padding: 16, color: 'var(--ink-3)' }}>Armando la vista previa…</div>
  if (!d) return <div style={{ padding: 16, color: 'var(--danger, #c0392b)', fontSize: 13 }}>✗ {preview.error}</div>

  const puedeEditar = d.puede_editar && d.ops.some(o => o.editable)
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
        {puedeEditar && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={edit} onChange={e => setEdit(e.target.checked)} />
            Corregir datos
          </label>
        )}
        <span style={{ fontSize: 12, color: 'var(--ink-3)', marginLeft: 'auto' }}>
          {edit ? 'Lo que corrijas se guarda en la OP (formato de cuchillas / registro de la estación) con tu usuario.'
            : 'Así se imprimirá la remisión.'}
        </span>
      </div>
      {aviso && (
        <div style={{ fontSize: 12, marginBottom: 8, padding: '6px 10px', borderRadius: 6, background: aviso.ok ? '#DCEFE3' : '#fde8e8', color: aviso.ok ? '#1F5C41' : '#c0392b' }}>
          {aviso.ok ? '✓' : '✗'} {aviso.texto}
        </div>
      )}
      {preview.error && <div style={{ fontSize: 12, color: 'var(--danger, #c0392b)', marginBottom: 8 }}>✗ {preview.error}</div>}
      <div className="rem-desk">
        <RemisionPaper data={d} edit={edit} onEdit={onEdit} datos={datos} onDatos={onDatos} />
      </div>
      <CambiosLog cambios={d.cambios} />
    </>
  )
}

function Modal({ children, onClose, maxWidth }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', borderRadius: 12, maxWidth, width: '100%', maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 8px 32px rgba(0,0,0,0.3)' }}>
        {children}
      </div>
    </div>
  )
}

// Review step before generating: the remisión as it will print, editable, and
// "Generar" sends the printed observation / address with it
// (onConfirm(datos)). Without onConfirm it is a read-only(ish) look.
export default function RemisionPreviewModal({
  ordenIds, title = 'Revisión antes de generar', subtitle, onClose, onConfirm,
  busy = false, error = null, confirmLabel = 'Generar remisión y descargar PDF', note, onEdited,
}) {
  const [datos, setDatos] = useState(null)
  const datosRef = useRef(null)
  datosRef.current = datos
  const [numero, setNumero] = useState(null)
  const cerrar = () => { if (!busy) onClose() }
  const onLoaded = useCallback((d) => {
    setNumero(d.numero_estimado)
    setDatos(prev => prev || {
      observacion_impresa: d.observacion_impresa || '', direccion: d.direccion || '', ciudad: d.ciudad || '',
      nombre_impreso: d.cliente.nombre || '', nit_impreso: d.cliente.nit || '', telefono_impreso: d.cliente.telefono || '',
    })
  }, [])
  return (
    <Modal onClose={cerrar} maxWidth={920}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>
            {numero ? <>Remisión <span className="mono">{numero}</span> · {title.toLowerCase()}</> : title}
          </div>
          {subtitle && <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>{subtitle}</div>}
        </div>
        <button className="btn sm" onClick={cerrar}>Cerrar</button>
      </div>
      <div style={{ overflow: 'auto', padding: 16 }}>
        <RemisionPreview ordenIds={ordenIds} datos={onConfirm ? (datos || {}) : null} onDatos={setDatos} onLoaded={onLoaded} onEdited={onEdited} />
        {note && <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 12 }}>{note}</div>}
      </div>
      {onConfirm && (
        <div style={{ padding: '12px 16px', borderTop: '1px solid var(--line)', display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', alignItems: 'center' }}>
          {error && <span style={{ fontSize: 12, color: 'var(--danger, #c0392b)', marginRight: 'auto' }}>✗ {error}</span>}
          <button className="btn sm" disabled={busy} onClick={cerrar}>Cancelar</button>
          <button className="btn sm primary" disabled={busy || !datos} onClick={() => {
            // A field still focused commits on blur; let it land first.
            document.activeElement?.blur?.()
            setTimeout(() => onConfirm(datosRef.current || {}), 0)
          }}>
            {busy ? 'Generando…' : confirmLabel}
          </button>
        </div>
      )}
    </Modal>
  )
}
