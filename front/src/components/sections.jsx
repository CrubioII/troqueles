import { Fragment, useState, useRef } from 'react'
import { Icon } from './Icons'
import { getClientes } from '../api'
import {
  fmtCOP, fmtNum,
  PLIEGO_SIZES, DISENADORES, PROCESS_GROUPS, CONDICIONES_PAGO,
  CONDICIONES_PAGO_OP, TIPOS_FACTURACION, ESTACIONES_CONFIG,
  SheetDiagram, Checkbox, MoneyInput, StatusPicker, NumField, SaveStatus, papelNombre,
} from './core'
import { CHARGE_MODES, applyChargeMode, laminadoCobro, PLANCHA_TAMANOS, COLORES_SUGERIDOS, impresionDesglose, nuevoIdColor, desgloseItems } from '../lib/opQuoteShared'
import { exactClientMatch } from '../lib/clienteDedup'

// =========================================================
// Section 1 — Datos Generales
// =========================================================
export function SectionGenerales({ d, set, showEstado = true, numeroLabel = 'N° cotización', showFechaEntrega = false, showClientDetails = true, showTipoCliente = true, emailError = '' }) {
  const [suggestions, setSuggestions] = useState([])
  const [showSugg, setShowSugg] = useState(false)
  const searchRef = useRef(null)
  const searchVersion = useRef(0)

  const handleClienteChange = (v) => {
    set({ cliente: v, clienteId: null })
    clearTimeout(searchRef.current)
    const version = ++searchVersion.current
    if (!v.trim()) { setSuggestions([]); setShowSugg(false); return }
    searchRef.current = setTimeout(() => {
      getClientes(v).then(data => {
        if (version !== searchVersion.current) return
        const results = data.results || data
        const exact = exactClientMatch(v, results)
        if (exact) { selectCliente(exact); return }
        setSuggestions(results)
        setShowSugg(results.length > 0)
      }).catch(() => {})
    }, 250)
  }

  const selectCliente = (c) => {
    clearTimeout(searchRef.current)
    searchVersion.current += 1
    set({ cliente: c.nombre, clienteId: c.id, clienteEmail: c.email || '', clienteTelefono: c.telefono || '', clienteNit: c.nit || '' })
    setSuggestions([])
    setShowSugg(false)
  }

  return (
    <div className="grid grid-6 fields-bottom" style={{ gap: 14 }}>
      <div className="field">
        <label className="field-label">{numeroLabel} <Icon.Lock /></label>
        <input className="input readonly mono" value={d.numero} readOnly />
      </div>
      <div className="field">
        <label className="field-label">Fecha <span className="editable-flag" title="Editable por admin"><Icon.Pencil /></span></label>
        <input className="input admin-editable mono" value={d.fecha} onChange={e => set({ fecha: e.target.value })} />
      </div>
      {showFechaEntrega && (
        <div className="field">
          <label className="field-label">Fecha de entrega <span className="editable-flag" title="Editable por admin"><Icon.Pencil /></span></label>
          <input className="input admin-editable mono" type="date" value={d.fechaEntrega || ''} onChange={e => set({ fechaEntrega: e.target.value })} />
        </div>
      )}
      <div className="field col-span-2" style={{ position: 'relative' }}>
        <label className="field-label">
          Cliente <span className="req">*</span>
          {d.clienteId && <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--ok, #27ae60)', fontWeight: 600 }}>✓ vinculado</span>}
          {!d.clienteId && d.cliente && <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--ink-3)' }}>· se creará nuevo</span>}
        </label>
        <input
          className="input"
          placeholder="Buscar cliente existente o escribir nuevo…"
          value={d.cliente}
          onChange={e => handleClienteChange(e.target.value)}
          onBlur={() => setTimeout(() => setShowSugg(false), 150)}
          onFocus={() => suggestions.length > 0 && setShowSugg(true)}
        />
        {showSugg && (
          <div style={{
            position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200,
            background: 'var(--surface)', border: '1px solid var(--border)',
            borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', marginTop: 2,
          }}>
            {suggestions.map(c => (
              <div
                key={c.id}
                onMouseDown={() => selectCliente(c)}
                style={{ padding: '9px 12px', cursor: 'pointer', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--surface-2)'}
                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
              >
                <span style={{ flex: 1 }}>{c.nombre}</span>
                {c.tipo === 'terciario' && <span style={{ fontSize: 10, color: 'var(--ink-3)' }}>Terciario</span>}
              </div>
            ))}
          </div>
        )}
      </div>
      {showClientDetails && showTipoCliente && (
        <div className="field col-span-2">
          <label className="field-label">Tipo de cliente</label>
          <div className="seg">
            <button className={d.tipoCliente === 'final' ? 'active' : ''} onClick={() => set({ tipoCliente: 'final' })}>Cliente Final</button>
            <button className={d.tipoCliente === 'terciario' ? 'active' : ''} onClick={() => set({ tipoCliente: 'terciario' })}>Cliente Terciario</button>
          </div>
        </div>
      )}

      {showClientDetails && (
        <div className="field col-span-2">
          <label className="field-label">Correo del cliente</label>
          <input
            className="input"
            type="email"
            placeholder="correo@empresa.com"
            value={d.clienteEmail || ''}
            onChange={e => set({ clienteEmail: e.target.value })}
            aria-invalid={!!emailError}
            aria-describedby={emailError ? 'client-email-error' : undefined}
            style={emailError ? { borderColor: 'var(--danger, #c0392b)' } : undefined}
          />
          {emailError && <span id="client-email-error" role="alert" style={{ color: 'var(--danger, #c0392b)', fontSize: 11 }}>{emailError}</span>}
        </div>
      )}
      {showClientDetails && (
        <div className="field col-span-2">
          <label className="field-label">Teléfono</label>
          <input
            className="input"
            type="tel"
            placeholder="Ej. 3001234567"
            value={d.clienteTelefono || ''}
            onChange={e => set({ clienteTelefono: e.target.value })}
          />
        </div>
      )}
      {showClientDetails && (
        <div className="field col-span-2">
          <label className="field-label">NIT / Cédula</label>
          <input
            className="input"
            placeholder="Ej. 900.123.456-7"
            value={d.clienteNit || ''}
            onChange={e => set({ clienteNit: e.target.value })}
          />
        </div>
      )}

      <div className="field col-span-2">
        <label className="field-label">Referencia / descripción del producto <span className="req">*</span></label>
        <input className="input" placeholder="Ej. Caja plegadiza para fragancia 100ml" value={d.referencia} onChange={e => set({ referencia: e.target.value })} />
      </div>
      <div className="field col-span-2">
        <label className="field-label">Tamaño</label>
        <input className="input" placeholder="Ej. 14cm x 25cm" value={d.tamano || ''} onChange={e => set({ tamano: e.target.value })} />
      </div>
      <div className="field col-span-1">
        <label className="field-label">Cantidad solicitada <span className="req">*</span></label>
        <div className="input-affix">
          <NumField value={d.cantidad} onChange={v => set({ cantidad: Math.round(v) })} step={1} />
          <span className="suffix">uds</span>
        </div>
      </div>
      <div className="field col-span-1">
        <label className="field-label" title="Tamaños de más (cuadros del molde), no unidades">Sobrante</label>
        <div className="input-affix">
          <NumField value={d.sobrante || 0} onChange={v => set({ sobrante: Math.max(0, Math.round(v)) })} step={1} min={0} />
          <span className="suffix">tamaños</span>
        </div>
      </div>
      {showEstado && (
        <div className="field col-span-2">
          <label className="field-label">Estado <span className="editable-flag"><Icon.Pencil /></span></label>
          <StatusPicker value={d.estado} onChange={(v) => set({ estado: v })} />
        </div>
      )}
    </div>
  )
}

// =========================================================
// Section 2 — Calculadora de Papel
// =========================================================
// `showMoney=false` (Operador armando una OP): la orden se arma solo con lo
// técnico —medidas, papel, procesos— y ni un valor en pesos a la vista. Los
// precios que ya existan se conservan intactos: el backend ignora lo que
// llegue en esos campos si quien guarda no es Admin (ver OP_CAMPOS_DINERO).
// El Operador sí puede registrar un papel que no está en el catálogo — solo
// el nombre, sin precio; el Admin le pone precio después.
export function SectionCortes({ d, set, showMoney = true }) {
  return (
    <div className="papel-block">
      <div className="papel-block-title">Cortes</div>
      <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginBottom: 8 }}>
        Si están activos, la OP pasa por Guillotina: corte inicial antes de Impresora y corte final después de Troqueladora.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {[
          { key: 'corteInicial', label: 'Corte inicial', activeKey: 'corteInicialActive', precioKey: 'corteInicialPrecio' },
          { key: 'corteFinal',   label: 'Corte final',   activeKey: 'corteFinalActive',   precioKey: 'corteFinalPrecio' },
        ].map(({ label, activeKey, precioKey }) => (
          <div key={activeKey} className={'proc-row' + (d[activeKey] ? ' active' : '')} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <Checkbox checked={!!d[activeKey]} onChange={() => set({ [activeKey]: !d[activeKey] })} />
            <div className="proc-name" style={{ flex: 1 }}>{label}</div>
            {showMoney && (
              <div className="proc-cost">
                <MoneyInput
                  className="admin-editable"
                  style={{ fontWeight: d[activeKey] ? 600 : 400 }}
                  value={d[precioKey] || 0}
                  onChange={(v) => set({ [precioKey]: v })}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

export function SectionPapel({ d, set, calc, papelCatalog, showMoney = true }) {
  const costoPapelValor = d.costoPapelOverride !== null ? d.costoPapelOverride : calc.costoPapel
  const papelEnCatalogo = papelCatalog.some(p => String(p.id) === String(d.papelId))
  const papelSeleccionado = d.papelId === 'manual' || papelEnCatalogo ? String(d.papelId) : ''
  const faltaNombrePapel = d.papelId === 'manual' && !(d.papelManualNombre || '').trim()
  return (
    <div className="papel-layout">
      <div className="papel-main">
      <div className="papel-block">
        <div className="papel-block-title">Dimensiones</div>
        <div className="grid grid-2 fields-bottom" style={{ gap: 14 }}>
          <div className="field">
            <label className="field-label">Ancho del molde abierto</label>
            <div className="input-affix">
              <NumField value={d.moldeAncho} onChange={v => set({ moldeAncho: v })} step={0.1} />
              <span className="suffix">cm</span>
            </div>
          </div>
          <div className="field">
            <label className="field-label">Alto del molde abierto</label>
            <div className="input-affix">
              <NumField value={d.moldeAlto} onChange={v => set({ moldeAlto: v })} step={0.1} />
              <span className="suffix">cm</span>
            </div>
          </div>
          <div className="field col-span-2">
            <label className="field-label" title="Número de unidades que se obtienen de cada tamaño del molde">
              Cavidades por tamaño
            </label>
            <div className="input-affix">
              <NumField value={d.cavidades || 1} onChange={v => set({ cavidades: Math.max(1, Math.round(v) || 1) })} step={1} min={1} />
              <span className="suffix">uds / tamaño</span>
            </div>
          </div>

          <div className={'field ' + (d.pliegoTipo === 'custom' ? '' : 'col-span-2')}>
            <label className="field-label">Tipo de pliego</label>
            <select className="select" value={d.pliegoTipo} onChange={e => {
              const t = PLIEGO_SIZES.find(p => p.id === e.target.value)
              if (t && t.id !== 'custom') set({ pliegoTipo: t.id, pliegoW: t.w, pliegoH: t.h })
              else set({ pliegoTipo: 'custom' })
            }}>
              {PLIEGO_SIZES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </div>
          {d.pliegoTipo === 'custom' && (
            <>
              <div className="field">
                <label className="field-label">Pliego ancho</label>
                <div className="input-affix"><NumField value={d.pliegoW} onChange={v => set({ pliegoW: v })} step={0.1} /><span className="suffix">cm</span></div>
              </div>
              <div className="field">
                <label className="field-label">Pliego alto</label>
                <div className="input-affix"><NumField value={d.pliegoH} onChange={v => set({ pliegoH: v })} step={0.1} /><span className="suffix">cm</span></div>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="papel-block">
        <div className="papel-block-title">{showMoney ? 'Catálogo de papel · costo' : 'Catálogo de papel'}</div>
        <div className="grid grid-3 fields-bottom" style={{ gap: 14 }}>
          <div className={showMoney ? 'field col-span-2' : 'field col-span-3'}>
            <label className="field-label">Referencia del papel</label>
            <select className="select" value={papelSeleccionado} onChange={e => {
              const v = e.target.value
              if (v === 'manual') { set({ papelId: 'manual' }); return }
              const p = papelCatalog.find(x => String(x.id) === v)
              set({ papelId: v, precioPliego: p ? Number(p.precio) : d.precioPliego, papelManualNombre: '' })
            }}>
              {!papelSeleccionado && <option value="" disabled>Selecciona un papel…</option>}
              {papelCatalog.map(p => (
                <option key={p.id} value={String(p.id)}>
                  {papelNombre(p)}{showMoney ? ` · ${fmtCOP(p.precio)} / pliego` : ''}
                </option>
              ))}
              <option value="manual">+ Otro papel</option>
            </select>
          </div>
          {showMoney && (
          <div className="field">
            <label className="field-label">Precio / pliego <span className="editable-flag"><Icon.Pencil /></span></label>
            <MoneyInput
              className="admin-editable"
              value={d.precioPliego}
              onChange={(v) => set({ precioPliego: v })}
            />
          </div>
          )}
          {d.papelId === 'manual' && (
          <div className="field col-span-3">
            <label className="field-label">Tipo de papel <span className="req">*</span></label>
            <input
              id="papel-manual-nombre"
              className={'input' + (faltaNombrePapel ? ' invalid' : '')}
              style={faltaNombrePapel ? { borderColor: 'var(--danger, #c0392b)' } : undefined}
              type="text"
              placeholder="Escribe el papel. Ej. Propalcote 250 g brillante"
              value={d.papelManualNombre || ''}
              onChange={e => set({ papelManualNombre: e.target.value })}
            />
          </div>
          )}

          {showMoney && (
          <div className="field col-span-3">
            <label className="field-label" title="Pliegos necesarios × precio por pliego. Puede sobrescribirse.">
              <Icon.Calc /> Costo total de papel
              {d.costoPapelOverride !== null && (
                <button
                  type="button"
                  className="link-btn"
                  style={{ marginLeft: 'auto', background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                    color: 'var(--accent)', fontSize: 11, fontWeight: 600, textTransform: 'none', letterSpacing: 0 }}
                  onClick={() => set({ costoPapelOverride: null })}
                  title="Restaurar al cálculo automático"
                >↺ Restaurar cálculo</button>
              )}
            </label>
            <MoneyInput
              className="calc admin-editable"
              style={{ fontSize: 16, fontWeight: 600, paddingTop: 10, paddingBottom: 10, paddingLeft: 12, paddingRight: 44 }}
              value={costoPapelValor}
              onChange={(v) => set({ costoPapelOverride: v })}
            />
          </div>
          )}
        </div>
      </div>

      <SectionCortes d={d} set={set} showMoney={showMoney} />
      </div>

      <div className="papel-diagram">
        <div className="sheet-diagram-card">
          <div className="ttl"><Icon.Calc /> Diagrama del pliego — distribución óptima</div>
          <SheetDiagram
            pliegoW={d.pliegoW} pliegoH={d.pliegoH}
            unitW={calc.unitW} unitH={calc.unitH}
            cols={calc.cols} rows={calc.rows}
            total={calc.tamanosPorPliego}
            cavidades={calc.cavidades}
          />
          <div className="sheet-stats">
            <div className="sheet-stat">
              <div className="lbl">Tamaños / pliego</div>
              <div className="val">{calc.tamanosPorPliego}</div>
            </div>
            <div className="sheet-stat">
              <div className="lbl">Unidades / pliego</div>
              <div className="val">{fmtNum(calc.unidadesPorPliego)}</div>
            </div>
            <div className="sheet-stat">
              <div className="lbl">Pliegos necesarios</div>
              <div className="val">{calc.pliegosNecesarios}</div>
            </div>
            <div className="sheet-stat">
              <div className="lbl">Desperdicio</div>
              <div className="val">{fmtNum(calc.desperdicio, 1)}<span className="sm">%</span></div>
            </div>
          </div>
          <TamanosDesglose calc={calc} cantidad={d.cantidad} />
        </div>
      </div>
    </div>
  )
}

// Desglose pliego → tamaños → unidades: cuántos tamaños se necesitan para la
// cantidad pedida (cantidad ÷ cavidades), más los tamaños de sobrante, y en
// cuántos pliegos caben.
function TamanosDesglose({ calc, cantidad }) {
  if (!calc.tamanosPorPliego) return null
  const row = (lbl, val, strong) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '3px 0',
      fontWeight: strong ? 700 : 400, borderTop: strong ? '1px solid var(--calc-line)' : 'none' }}>
      <span style={{ color: strong ? 'var(--calc-ink)' : 'var(--ink-3)' }}>{lbl}</span>
      <span className="mono">{val}</span>
    </div>
  )
  const sobranteUds = calc.sobranteTamanos * calc.cavidades
  return (
    <div style={{ marginTop: 12, fontSize: 12, padding: '8px 10px', background: 'white',
      border: '1px solid var(--calc-line)', borderRadius: 4 }}>
      {row(`Unidades solicitadas ÷ ${calc.cavidades} ${calc.cavidades === 1 ? 'cavidad' : 'cavidades'}`,
        `${fmtNum(cantidad || 0)} ÷ ${calc.cavidades} = ${fmtNum(calc.tamanosNecesarios)} tamaños`)}
      {row('Sobrante', `+ ${fmtNum(calc.sobranteTamanos)} tamaños${sobranteUds ? ` (${fmtNum(sobranteUds)} uds)` : ''}`)}
      {row('Tamaños totales', `${fmtNum(calc.tamanosTotales)} tamaños`, true)}
      {row(`Pliegos (÷ ${calc.tamanosPorPliego} tamaños / pliego)`, `${fmtNum(calc.pliegosNecesarios)} pliegos`)}
      {row('Unidades que salen en total', `${fmtNum(calc.unidadesTotales)} uds`)}
    </div>
  )
}

// =========================================================
// Section 3 — Procesos
// =========================================================
function ChargeModeSelect({ value, onChange, style }) {
  return (
    <select
      className="select"
      style={{ fontSize: 11, ...style }}
      value={value || 'fijo'}
      onChange={e => onChange(e.target.value)}
    >
      {CHARGE_MODES.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
    </select>
  )
}

function ChargeBreakdown({ cm }) {
  if (!cm || !cm.unidades) return null
  return (
    <div style={{ fontSize: 10, color: 'var(--ink-3)', textAlign: 'right', marginTop: 2 }}>
      {cm.detalle} = <span className="mono">{fmtCOP(cm.costo)}</span>
    </div>
  )
}

function ImpresionSide({ titulo, lado, p, onUpdate, info, showMoney = true }) {
  const k = (campo) => `${lado}${campo}`
  const activo = !!p[k('Active')]
  const cmyk = !!p[k('Cmyk')]
  const lista = p[k('ColoresLista')] || []
  const precios = p[k('ColoresPrecios')] || {}
  const costoCmykKey = lado === 'tiro' ? 'costoTiro' : 'costoRetiro'
  const cm = info.cm
  const listId = `colores-sugeridos-${lado}`

  const agregarColor = () => onUpdate({ [k('ColoresLista')]: [...lista, { id: nuevoIdColor(), nombre: '' }] })
  const editarColor = (id, nombre) =>
    onUpdate({ [k('ColoresLista')]: lista.map(c => (c.id === id ? { ...c, nombre } : c)) })
  const quitarColor = (id) => {
    const resto = { ...precios }
    delete resto[id]
    onUpdate({ [k('ColoresLista')]: lista.filter(c => c.id !== id), [k('ColoresPrecios')]: resto })
  }

  return (
    <div className={'impresion-side' + (activo ? ' active' : ' inactive')}>
      <div className="impresion-side-header" onClick={() => onUpdate({ [k('Active')]: !activo })}>
        <Checkbox checked={activo} onChange={() => onUpdate({ [k('Active')]: !activo })} />
        <span className="side-title">{titulo}</span>
        {activo && (
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
            {info.numColores} {info.numColores === 1 ? 'color' : 'colores'}
          </span>
        )}
        {activo && showMoney && <span className="side-cost mono">{fmtCOP(info.costo)}</span>}
      </div>
      {activo && (
        <div className="impresion-side-body">
          <div className={'imp-cmyk' + (cmyk ? ' on' : '')}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12.5, fontWeight: 600 }}>
              <Checkbox checked={cmyk} onChange={() => onUpdate({ [k('Cmyk')]: !cmyk })} />
              Full color (CMYK)
            </label>
            {cmyk && showMoney && (
              <div className="grid grid-2 fields-bottom" style={{ gap: 8, marginTop: 8 }}>
                <div className="field">
                  <label className="field-label">Modo de cobro</label>
                  <ChargeModeSelect value={p[k('ChargeMode')]} onChange={(v) => onUpdate({ [k('ChargeMode')]: v })} />
                </div>
                <div className="field">
                  <label className="field-label">{cm ? 'Tarifa CMYK' : 'Valor CMYK'} <span className="editable-flag"><Icon.Pencil /></span></label>
                  <MoneyInput
                    value={cm ? (p[k('ValorBase')] || 0) : (p[costoCmykKey] || 0)}
                    onChange={(v) => onUpdate(cm ? { [k('ValorBase')]: v } : { [costoCmykKey]: v })}
                    className="admin-editable"
                  />
                </div>
                {cm && <div className="col-span-2"><ChargeBreakdown cm={cm} /></div>}
              </div>
            )}
          </div>

          <div className="field">
            <label className="field-label">{cmyk ? 'Colores adicionales' : 'Colores'}</label>
            <datalist id={listId}>
              {COLORES_SUGERIDOS.map(c => <option key={c} value={c} />)}
            </datalist>
            {lista.length === 0 && (
              <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {cmyk ? 'Sin colores adicionales.' : 'Agrega cada color con su precio.'}
              </div>
            )}
            {lista.map((c, i) => (
              <div key={c.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  className="input"
                  list={listId}
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={i === 0 ? 'Ej. Negro' : 'Ej. Pantone 187 C'}
                  value={c.nombre}
                  onChange={ev => editarColor(c.id, ev.target.value)}
                />
                {showMoney && (
                  <div style={{ width: 120, flexShrink: 0 }}>
                    <MoneyInput
                      className="admin-editable"
                      value={precios[c.id] || 0}
                      onChange={(v) => onUpdate({ [k('ColoresPrecios')]: { ...precios, [c.id]: v } })}
                    />
                  </div>
                )}
                <button type="button" className="btn sm" title="Quitar color"
                  style={{ flexShrink: 0 }} onClick={() => quitarColor(c.id)}>Quitar</button>
              </div>
            ))}
            <button type="button" className="btn sm" style={{ alignSelf: 'flex-start', marginTop: 2 }}
              onClick={agregarColor}>+ Agregar color</button>
          </div>
        </div>
      )}
    </div>
  )
}

function PlanchasBlock({ p, onUpdate, imp, showMoney = true }) {
  const activo = !!p.planchasActive
  const auto = p.planchasCantidad == null
  return (
    <div className={'impresion-side' + (activo ? ' active' : ' inactive')} style={{ gridColumn: '1 / -1' }}>
      <div className="impresion-side-header" onClick={() => onUpdate({ planchasActive: !activo })}>
        <Checkbox checked={activo} onChange={() => onUpdate({ planchasActive: !activo })} />
        <span className="side-title">Planchas</span>
        <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>una plancha por color</span>
        {activo && showMoney && <span className="side-cost mono">{fmtCOP(imp.planchasCosto)}</span>}
      </div>
      {activo && (
        <div className="impresion-side-body">
          <div className={'grid fields-bottom ' + (showMoney ? 'grid-3' : 'grid-2')} style={{ gap: 12 }}>
            <div className="field">
              <label className="field-label">Tamaño de plancha</label>
              <select className="select" value={p.planchasTamano || 'medio'} onChange={e => onUpdate({ planchasTamano: e.target.value })}>
                {PLANCHA_TAMANOS.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label className="field-label">
                Cantidad
                {auto
                  ? <span className="hint">· {imp.coloresTotales} {imp.coloresTotales === 1 ? 'color' : 'colores'}</span>
                  : (
                    <button type="button"
                      style={{ marginLeft: 'auto', background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                        color: 'var(--accent)', fontSize: 11, fontWeight: 600, textTransform: 'none', letterSpacing: 0 }}
                      onClick={() => onUpdate({ planchasCantidad: null })}
                      title={`Volver a una plancha por color (${imp.coloresTotales})`}
                    >↺ {imp.coloresTotales}</button>
                  )}
              </label>
              <div className="input-affix">
                <NumField value={imp.planchasCantidad} onChange={v => onUpdate({ planchasCantidad: Math.max(0, Math.round(v)) })} step={1} min={0} />
                <span className="suffix">und</span>
              </div>
            </div>
            {showMoney && (
              <div className="field">
                <label className="field-label">Precio por plancha <span className="editable-flag"><Icon.Pencil /></span></label>
                <MoneyInput className="admin-editable" value={p.planchasPrecio || 0} onChange={(v) => onUpdate({ planchasPrecio: v })} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function ImpresionRow({ pdef, p, onToggle, onUpdate, cantidadProduccion, showMoney = true }) {
  const active = !!p.active
  const imp = impresionDesglose(p, cantidadProduccion)
  const costoTotal = active ? imp.total : 0
  const [tiro, retiro] = imp.lados
  return (
    <div className={'proc-row impresion-row' + (active ? ' active' : '')}>
      <div className="impresion-top">
        <Checkbox checked={active} onChange={onToggle} />
        <div className="proc-name">
          {pdef.nombre}
          {pdef.desc && <span className="desc">— {pdef.desc}</span>}
        </div>
        {showMoney && (
          <div className="proc-cost">
            <div className="input-affix">
              <input
                type="text" readOnly
                className="input mono calc"
                style={{ textAlign: 'right', paddingRight: 38, fontWeight: active ? 600 : 400, cursor: 'default' }}
                value={Number(Math.round(costoTotal || 0)).toLocaleString('es-CO')}
              />
              <span className="suffix" style={{ fontSize: 10 }}>COP</span>
            </div>
          </div>
        )}
      </div>
      {active && (
        <div className="impresion-bottom">
          <ImpresionSide showMoney={showMoney} titulo="Tiro" lado="tiro" p={p} onUpdate={onUpdate} info={tiro} />
          <ImpresionSide showMoney={showMoney} titulo="Retiro" lado="retiro" p={p} onUpdate={onUpdate} info={retiro} />
          <PlanchasBlock p={p} onUpdate={onUpdate} imp={imp} showMoney={showMoney} />
        </div>
      )}
    </div>
  )
}

function LaminadoSide({ titulo, activo, cobro, onCobro, onToggle, tipoLaminado, onTipo, precioM2, onPrecioM2, costoAuto, tipoMetalizado, onTipoMetalizado, metalizadoOtros, onMetalizadoOtros, chargeMode, onChargeMode, valorBase, onValorBase, cm, showMoney = true }) {
  return (
    <div className={'impresion-side' + (activo ? ' active' : ' inactive')}>
      <div className="impresion-side-header" onClick={onToggle}>
        <Checkbox checked={activo} onChange={onToggle} />
        <span className="side-title">{titulo}</span>
        {activo && showMoney && <span className="side-cost mono">{fmtCOP(costoAuto)}</span>}
      </div>
      {activo && (
        <div className="impresion-side-body">
          <div className="field">
            <label className="field-label">Tipo de laminado</label>
            <select className="select" value={tipoLaminado} onChange={e => onTipo(e.target.value)}>
              <option>Mate</option><option>Brillante</option><option>Metalizado</option>
            </select>
          </div>
          {tipoLaminado === 'Metalizado' && (
            <div className="field">
              <label className="field-label">Tipo de metalizado</label>
              <select className="select" value={tipoMetalizado || 'Plateado'} onChange={e => onTipoMetalizado(e.target.value)}>
                <option>Plateado</option><option>Dorado</option><option>Rosado</option><option>Otros</option>
              </select>
            </div>
          )}
          {tipoLaminado === 'Metalizado' && (tipoMetalizado || 'Plateado') === 'Otros' && (
            <div className="field">
              <label className="field-label">Especificar tipo</label>
              <input
                className="input"
                type="text"
                placeholder="Ej. Holográfico, Azul…"
                value={metalizadoOtros || ''}
                onChange={e => onMetalizadoOtros(e.target.value)}
              />
            </div>
          )}
          {showMoney && (
            <>
              <div className="field">
                <label className="field-label">Cobrar por</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  {[['m2', 'Metro cuadrado'], ['normal', 'Precio normal']].map(([id, label]) => (
                    <button key={id} type="button"
                      className={'btn' + (cobro === id ? ' primary' : ' ghost')}
                      style={{ flex: 1, fontSize: 11, padding: '4px 8px' }}
                      onClick={() => onCobro(id)}
                    >{label}</button>
                  ))}
                </div>
              </div>
              {cobro === 'm2' ? (
                <div className="field">
                  <label className="field-label">Precio $/m² <span className="editable-flag"><Icon.Pencil /></span></label>
                  <MoneyInput value={precioM2} onChange={onPrecioM2} className="admin-editable" suffix="" />
                </div>
              ) : (
                <>
                  <div className="field">
                    <label className="field-label">Modo de cobro</label>
                    <ChargeModeSelect value={chargeMode} onChange={onChargeMode} />
                  </div>
                  <div className="field">
                    <label className="field-label">{cm ? 'Tarifa' : 'Valor'} <span className="editable-flag"><Icon.Pencil /></span></label>
                    <MoneyInput value={valorBase} onChange={onValorBase} className="admin-editable" suffix="" />
                    <ChargeBreakdown cm={cm} />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function LaminadoRow({ pdef, p, onToggle, onUpdate, autoVal, cantidadProduccion, showMoney = true }) {
  const tiroCm = laminadoCobro(p, 'tiro') === 'normal' ? applyChargeMode(p.tiroChargeMode, p.tiroValorBase, cantidadProduccion) : null
  const retiroCm = laminadoCobro(p, 'retiro') === 'normal' ? applyChargeMode(p.retiroChargeMode, p.retiroValorBase, cantidadProduccion) : null
  const active = !!p.active
  const costoTiro = autoVal?.tiro || 0
  const costoRetiro = autoVal?.retiro || 0
  const costoCalculado = (active && p.tiroActive ? costoTiro : 0) + (active && p.retiroActive ? costoRetiro : 0)
  // El total se puede escribir a mano: queda como costoOverride y reemplaza el
  // cálculo por m² hasta que se restaure con ↺.
  const costoTotal = p.costoOverride != null ? p.costoOverride : costoCalculado
  return (
    <div className={'proc-row impresion-row' + (active ? ' active' : '')}>
      <div className="impresion-top">
        <Checkbox checked={active} onChange={onToggle} />
        <div className="proc-name">
          {pdef.nombre}
          {pdef.desc && <span className="desc">— {pdef.desc}</span>}
        </div>
        {showMoney && (
          <div className="proc-cost">
            <div style={{ position: 'relative' }}>
              <MoneyInput
                className="calc admin-editable"
                style={{ fontWeight: active ? 600 : 400 }}
                value={costoTotal}
                onChange={(v) => onUpdate({ costoOverride: v })}
              />
              {p.costoOverride != null && (
                <span
                  style={{ position: 'absolute', left: 6, top: '50%', transform: 'translateY(-50%)', cursor: 'pointer', color: 'var(--accent)', fontSize: 11, fontWeight: 600 }}
                  onClick={() => onUpdate({ costoOverride: null })}
                  title="Restaurar al cálculo por m²"
                >↺</span>
              )}
            </div>
          </div>
        )}
      </div>
      {active && (
        <div className="impresion-bottom">
          <LaminadoSide
            showMoney={showMoney}
            titulo="Tiro"
            cobro={laminadoCobro(p, 'tiro')} onCobro={(v) => onUpdate({ tiroCobro: v })}
            activo={!!p.tiroActive} onToggle={() => onUpdate({ tiroActive: !p.tiroActive })}
            tipoLaminado={p.tiroTipoLaminado || 'Mate'} onTipo={(v) => onUpdate({ tiroTipoLaminado: v })}
            precioM2={p.tiroPrecioM2 || 0} onPrecioM2={(v) => onUpdate({ tiroPrecioM2: v })}
            costoAuto={costoTiro}
            tipoMetalizado={p.tiroTipoMetalizado} onTipoMetalizado={(v) => onUpdate({ tiroTipoMetalizado: v })}
            metalizadoOtros={p.tiroMetalizadoOtros} onMetalizadoOtros={(v) => onUpdate({ tiroMetalizadoOtros: v })}
            chargeMode={p.tiroChargeMode} onChargeMode={(v) => onUpdate({ tiroChargeMode: v })}
            valorBase={p.tiroValorBase || 0} onValorBase={(v) => onUpdate({ tiroValorBase: v })}
            cm={tiroCm}
          />
          <LaminadoSide
            showMoney={showMoney}
            titulo="Retiro"
            cobro={laminadoCobro(p, 'retiro')} onCobro={(v) => onUpdate({ retiroCobro: v })}
            activo={!!p.retiroActive} onToggle={() => onUpdate({ retiroActive: !p.retiroActive })}
            tipoLaminado={p.retiroTipoLaminado || 'Mate'} onTipo={(v) => onUpdate({ retiroTipoLaminado: v })}
            precioM2={p.retiroPrecioM2 || 0} onPrecioM2={(v) => onUpdate({ retiroPrecioM2: v })}
            costoAuto={costoRetiro}
            tipoMetalizado={p.retiroTipoMetalizado} onTipoMetalizado={(v) => onUpdate({ retiroTipoMetalizado: v })}
            metalizadoOtros={p.retiroMetalizadoOtros} onMetalizadoOtros={(v) => onUpdate({ retiroMetalizadoOtros: v })}
            chargeMode={p.retiroChargeMode} onChargeMode={(v) => onUpdate({ retiroChargeMode: v })}
            valorBase={p.retiroValorBase || 0} onValorBase={(v) => onUpdate({ retiroValorBase: v })}
            cm={retiroCm}
          />
        </div>
      )}
    </div>
  )
}

function ProcRowDefault({ pdef, p, onToggle, onUpdate, autoVal, cantidadProduccion, showMoney = true, onRemove }) {
  const active = !!p.active
  // Cajas y cliset son siempre cantidad × precio unitario: sin modo de cobro.
  const esPorUnidad = !!pdef.porUnidad
  const cm = esPorUnidad ? null : applyChargeMode(p.chargeMode, p.valorBase, cantidadProduccion)
  return (
    <div className={'proc-row' + (active ? ' active' : '')}>
      <Checkbox checked={active} onChange={onToggle} />
      <div className="proc-name">
        {pdef.nombre}
        {pdef.desc && <span className="desc">— {pdef.desc}</span>}
        {onRemove && (
          <button type="button" onClick={onRemove} title="Quitar este proceso"
            style={{ marginLeft: 'auto', border: 'none', background: 'none', cursor: 'pointer', color: 'var(--ink-3)', fontSize: 15, lineHeight: 1, padding: '0 4px' }}>×</button>
        )}
      </div>
      <div className="proc-fields">
        {esPorUnidad && (
          <>
            <NumField value={p.cantidad} onChange={v => onUpdate({ cantidad: Math.round(v) })} step={1}
              placeholder="0" style={{ width: 64, flex: '0 0 64px', textAlign: 'right' }} />
            <span style={{ fontSize: 11, color: 'var(--ink-3)', whiteSpace: 'nowrap' }}>{pdef.porUnidad} ×</span>
            {showMoney && (
              <MoneyInput value={p.precioUnit} onChange={(v) => onUpdate({ precioUnit: v })}
                style={{ width: 110, flex: '0 0 110px' }} suffix="" placeholder="$/u" />
            )}
          </>
        )}
        {pdef.id === 'diseno' && (() => {
          const esLista = DISENADORES.includes(p.disenador)
          // Diseñadores de la lista anterior (Camilo, Laura…) quedan como "Otro" con su nombre
          const otroNombre = p.disenadorOtro ?? (esLista || p.disenador === 'Otro' ? '' : p.disenador || '')
          return (
            <>
              <select className="select" value={esLista ? p.disenador : 'Otro'}
                onChange={e => onUpdate(e.target.value === 'Otro'
                  ? { disenador: 'Otro', disenadorOtro: otroNombre }
                  : { disenador: e.target.value })}
                style={{ flex: '0 0 120px' }}>
                {DISENADORES.map(n => <option key={n}>{n}</option>)}
                <option value="Otro">Otro</option>
              </select>
              {!esLista && (
                <input className="input" placeholder="Nombre del diseñador" style={{ flex: '0 1 180px' }}
                  value={otroNombre} onChange={e => onUpdate({ disenador: 'Otro', disenadorOtro: e.target.value })} />
              )}
            </>
          )
        })()}
        {(pdef.id === 'otros' || /^otros_\d+$/.test(pdef.id)) && (
          <input className="input" placeholder="Descripción del proceso adicional"
            style={{ flex: '1 1 0', minWidth: 0 }}
            value={p.descripcion || ''}
            onChange={e => onUpdate({ descripcion: e.target.value })} />
        )}
        {pdef.note && active && (
          <div className="note" style={{ flex: 1 }}>
            <Icon.Info /><span>{pdef.note}</span>
          </div>
        )}
        {active && showMoney && !esPorUnidad && (
          <ChargeModeSelect
            style={{ flex: '0 0 110px', marginLeft: 'auto' }}
            value={p.chargeMode}
            onChange={(v) => onUpdate({ chargeMode: v, costoOverride: null })}
          />
        )}
      </div>
      {showMoney && (
      <div className="proc-cost">
        <div style={{ position: 'relative' }}>
          {cm && p.costoOverride == null ? (
            <>
              <MoneyInput
                className="admin-editable"
                style={{ fontWeight: active ? 600 : 400 }}
                value={p.valorBase || 0}
                onChange={(v) => onUpdate({ valorBase: v })}
              />
              <ChargeBreakdown cm={cm} />
            </>
          ) : (
            <MoneyInput
              className={pdef.autoCalc ? 'calc admin-editable' : 'admin-editable'}
              style={{ fontWeight: active ? 600 : 400 }}
              value={p.costoOverride != null ? p.costoOverride : (pdef.autoCalc ? autoVal : p.costo)}
              onChange={(v) => {
                if (pdef.autoCalc || cm) onUpdate({ costoOverride: v })
                else onUpdate({ costo: v, costoOverride: null })
              }}
            />
          )}
          {p.costoOverride != null && (pdef.autoCalc || cm) && (
            <span
              style={{ position: 'absolute', left: 6, top: '50%', transform: 'translateY(-50%)', cursor: 'pointer', color: 'var(--accent)', fontSize: 11, fontWeight: 600 }}
              onClick={() => onUpdate({ costoOverride: null })}
              title="Restaurar al cálculo automático"
            >↺</span>
          )}
        </div>
      </div>
      )}
      {active && pdef.desglose && (
        <ProcDesglose pdef={pdef} p={p} onUpdate={onUpdate} showMoney={showMoney} />
      )}
    </div>
  )
}

// Cobros adicionales de un proceso (mantillas, positivo, clisets, colaminado):
// se despliegan debajo de la fila al activarlo y se suman como líneas aparte.
function ProcDesglose({ pdef, p, onUpdate, showMoney = true }) {
  const items = desgloseItems(pdef, p)
  return (
    <div className="proc-desglose">
      {items.map(it => (
        <div key={it.key} className="proc-desglose-row">
          {it.porCantidad ? (
            <span className="proc-desglose-label">{it.label}</span>
          ) : (
            <label className="proc-desglose-label" style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <Checkbox checked={it.activo} onChange={() => onUpdate({ [`${it.key}Active`]: !it.activo })} />
              {it.label}
            </label>
          )}
          {it.porCantidad && (
            <div className="input-affix" style={{ width: 130 }}>
              <NumField value={it.cantidad} onChange={v => onUpdate({ [`${it.key}Cantidad`]: Math.max(0, Math.round(v)) })} step={1} min={0} />
              <span className="suffix" style={{ fontSize: 10 }}>{it.unidad}</span>
            </div>
          )}
          {showMoney && (it.porCantidad || it.activo) && (
            <>
              <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{it.porCantidad ? 'Valor unitario' : 'Valor'}</span>
              <div style={{ width: 130 }}>
                <MoneyInput className="admin-editable" value={it.precio} onChange={(v) => onUpdate({ [`${it.key}Precio`]: v })} />
              </div>
              <span className="mono proc-desglose-total">{fmtCOP(it.costo)}</span>
            </>
          )}
        </div>
      ))}
    </div>
  )
}

function ProcRow(props) {
  if (props.pdef.id === 'impresion') return <ImpresionRow {...props} />
  if (props.pdef.id === 'laminado') return <LaminadoRow {...props} />
  return <ProcRowDefault {...props} />
}

// Barnizadora hace un solo pase de UV por OP: activar uno de los tres apaga
// los otros para que no se pueda dejar más de uno marcado desde el formulario.
const BARNIZADO_EXCLUSIVOS = ESTACIONES_CONFIG.barnizadora.procesos

export function SectionProcesos({ procesos, setProc, autoValues, cantidadProduccion, showMoney = true, allowMultipleOtros = false, onAddOther, onRemoveOther }) {
  const toggle = (procesoId) => {
    const willActivate = !procesos[procesoId]?.active
    if (willActivate && BARNIZADO_EXCLUSIVOS.includes(procesoId)) {
      BARNIZADO_EXCLUSIVOS.forEach(id => { if (id !== procesoId) setProc(id, { active: false }) })
    }
    setProc(procesoId, { active: willActivate })
  }

  return (
    <div>
      {PROCESS_GROUPS.map(g => {
        const extraOtros = allowMultipleOtros && g.procesos.some(p => p.id === 'otros')
          ? Object.keys(procesos).filter(id => /^otros_\d+$/.test(id)) : []
        const activos = g.procesos.filter(p => procesos[p.id]?.active).length + extraOtros.filter(id => procesos[id]?.active).length
        return (
          <div className="proc-group" data-group={g.id} key={g.id}>
            <div className="proc-group-header">
              {g.titulo}
              <span className="count">{activos} de {g.procesos.length + extraOtros.length} activos</span>
            </div>
            {g.procesos.map(pdef => (
              <Fragment key={pdef.id}>
                <ProcRow
                  showMoney={showMoney}
                  pdef={pdef}
                  p={procesos[pdef.id]}
                  autoVal={autoValues[pdef.id]}
                  cantidadProduccion={cantidadProduccion}
                  onToggle={() => toggle(pdef.id)}
                  onUpdate={(patch) => setProc(pdef.id, patch)}
                />
                {allowMultipleOtros && pdef.id === 'otros' && <>
                  {Object.keys(procesos).filter(id => /^otros_\d+$/.test(id)).map(id => (
                    <ProcRow key={id} showMoney={showMoney} pdef={{ ...pdef, id }} p={procesos[id]}
                      autoVal={0} cantidadProduccion={cantidadProduccion}
                      onToggle={() => setProc(id, { active: !procesos[id].active })}
                      onUpdate={(patch) => setProc(id, patch)}
                      onRemove={() => onRemoveOther(id)} />
                  ))}
                  <button className="btn sm" type="button" onClick={onAddOther} style={{ margin: '6px 0 10px 36px' }}>+ Agregar otro proceso</button>
                </>}
              </Fragment>
            ))}
          </div>
        )
      })}
    </div>
  )
}

// =========================================================
// Tipo de facturación — compartido COT / OP
// =========================================================
function TipoFacturacionPicker({ d, set, readOnly = false }) {
  if (d.tipoCliente !== 'terciario') {
    return (
      <div className="note info" style={{ marginTop: 12 }}>
        <Icon.Info />
        <span>Cliente final: flujo de facturación completo (Factura).</span>
      </div>
    )
  }
  return (
    <div style={{ marginTop: 14 }}>
      <label className="field-label" style={{ marginBottom: 8, display: 'block' }}>¿Cómo se le cobra al cliente terciario?</label>
      <div className="cond-pago-options">
        {TIPOS_FACTURACION.map(t => (
          <div
            key={t.id}
            className={'opt' + (d.tipoFacturacion === t.id ? ' active' : '')}
            onClick={readOnly ? undefined : () => set({ tipoFacturacion: t.id })}
            style={readOnly ? { cursor: 'default', opacity: d.tipoFacturacion === t.id ? 1 : 0.5 } : undefined}
          >
            <div className="lbl">{t.lbl}</div>
            <div className="sub">{t.sub}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

// =========================================================
// Section 5 — Condiciones comerciales (Cotización)
// =========================================================
export function SectionCondiciones({ d, set }) {
  return (
    <div>
      <div className="cond-pago-options">
        {CONDICIONES_PAGO.map(c => (
          <div key={c.id} className={'opt' + (d.condicionPago === c.id ? ' active' : '')} onClick={() => set({ condicionPago: c.id })}>
            <div className="lbl">{c.lbl}</div>
            <div className="sub">{c.sub}</div>
          </div>
        ))}
      </div>
      {d.condicionPago === 'custom' && (
        <div className="field" style={{ marginTop: 12 }}>
          <label className="field-label">Condición personalizada</label>
          <input className="input" placeholder="Ej. 50% anticipo, 50% a 15 días"
            value={d.condicionCustom || ''}
            onChange={e => set({ condicionCustom: e.target.value })} />
        </div>
      )}
      <TipoFacturacionPicker d={d} set={set} />
      <div className="note info" style={{ marginTop: 12 }}>
        <Icon.Info />
        <span>La condición seleccionada se transfiere automáticamente a la Orden de Producción al confirmar.</span>
      </div>
    </div>
  )
}

// =========================================================
// Condiciones — Orden de Producción
// =========================================================
export function SectionCondicionesOP({ d, set, readOnly = false }) {
  const setSafe = readOnly ? () => {} : set
  return (
    <div>
      {readOnly && (
        <div className="banner-readonly" style={{ marginBottom: 14 }}>
          <Icon.Lock />
          <span>Condiciones pactadas en la cotización {d.cotizacionNumero || ''} — no editables.</span>
        </div>
      )}
      <div className="field" style={{ marginBottom: 14 }}>
        <label className="field-label">Tipo de cliente</label>
        <div className="seg">
          <button
            className={d.tipoCliente === 'final' ? 'active' : ''}
            onClick={() => setSafe({ tipoCliente: 'final', tipoFacturacion: 'factura' })}
            disabled={readOnly}
          >Cliente Final</button>
          <button
            className={d.tipoCliente === 'terciario' ? 'active' : ''}
            onClick={() => setSafe({ tipoCliente: 'terciario' })}
            disabled={readOnly}
          >Cliente Terciario</button>
        </div>
      </div>

      <TipoFacturacionPicker d={d} set={setSafe} readOnly={readOnly} />

      <label className="field-label" style={{ margin: '14px 0 8px', display: 'block' }}>Condición de pago</label>
      <div className="cond-pago-options">
        {CONDICIONES_PAGO_OP.map(c => (
          <div
            key={c.id}
            className={'opt' + (d.condicionPago === c.id ? ' active' : '')}
            onClick={readOnly ? undefined : () => set({ condicionPago: c.id })}
            style={readOnly ? { cursor: 'default', opacity: d.condicionPago === c.id ? 1 : 0.5 } : undefined}
          >
            <div className="lbl">{c.lbl}</div>
            <div className="sub">{c.sub}</div>
          </div>
        ))}
      </div>
      {d.condicionPago === 'custom' && (
        <div className="field" style={{ marginTop: 12 }}>
          <label className="field-label">Condición personalizada (heredada de la cotización)</label>
          <input className="input readonly" value={d.condicionCustom || ''} readOnly />
        </div>
      )}
    </div>
  )
}

// =========================================================
// Section 6 — Acciones
// =========================================================
export function SectionAcciones({ d, calc, onDelete, onSaveAndSend, saveStatus, onRetrySave, sending, originalEstado }) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const isConvertida = (originalEstado || d.estado) === 'convertida'
  const canDelete = !!d.id && !isConvertida
  const busy = sending || saveStatus === 'saving'

  return (
    <div>
      {isConvertida && (
        <div className="banner-readonly" style={{ marginBottom: 14 }}>
          <Icon.Lock />
          <span>Esta cotización fue convertida a una Orden de Producción. Modo solo lectura.</span>
        </div>
      )}
      <div className="actions-row">
        <button className="btn accent" onClick={onSaveAndSend} disabled={busy || isConvertida} style={{ gap: 6 }}>
          <Icon.Send /> {sending ? 'Enviando…' : 'Enviar al Cliente'}
        </button>
        {!isConvertida && (
          <button className="btn" onClick={onRetrySave} disabled={busy}>Guardar</button>
        )}
        <SaveStatus status={saveStatus} onRetry={onRetrySave} />
        <div className="spacer" />
        <span className="muted" style={{ fontSize: 11.5 }}>
          Total cotización: <strong className="mono" style={{ color: 'var(--ink)' }}>{fmtCOP(calc.valorTotal)}</strong>
        </span>
      </div>
      {canDelete && (
        <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 10 }}>
          {!confirmDelete ? (
            <button
              className="btn"
              style={{ color: 'var(--danger, #c0392b)', borderColor: 'var(--danger, #c0392b)' }}
              onClick={() => setConfirmDelete(true)}
              disabled={busy}
            >
              <Icon.Trash /> Eliminar cotización
            </button>
          ) : (
            <>
              <span style={{ fontSize: 13, color: 'var(--danger, #c0392b)', fontWeight: 500 }}>
                ¿Eliminar permanentemente?
              </span>
              <button
                className="btn"
                style={{ background: 'var(--danger, #c0392b)', color: '#fff', borderColor: 'var(--danger, #c0392b)' }}
                onClick={onDelete}
                disabled={busy}
              >
                Sí, eliminar
              </button>
              <button className="btn" onClick={() => setConfirmDelete(false)} disabled={busy}>
                Cancelar
              </button>
            </>
          )}
        </div>
      )}
      <div className="muted" style={{ fontSize: 11, marginTop: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
        <Icon.Info />
        Usa el botón Guardar para persistir los cambios. El cambio de estado y la conversión a OP se hacen desde el listado de cotizaciones.
      </div>
    </div>
  )
}
