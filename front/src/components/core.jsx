import { useState, useMemo, useEffect, useRef } from 'react'
import { Icon } from './Icons'

export { useState, useMemo, useEffect, useRef }

// ============ Formatting helpers ============
export const fmtCOP = (n) => {
  if (n === null || n === undefined || isNaN(n)) return '$ 0'
  return '$ ' + Math.round(n).toLocaleString('es-CO')
}
export const fmtNum = (n, d = 0) => {
  if (n === null || n === undefined || isNaN(n)) return '0'
  return Number(n).toLocaleString('es-CO', { minimumFractionDigits: d, maximumFractionDigits: d })
}

// ============ Save status indicator ============
export function SaveStatus({ status, onRetry, style }) {
  const base = { fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 5, ...style }
  if (status === 'saving') return <span className="muted" style={base}><Icon.Spinner /> Guardando…</span>
  if (status === 'saved') return <span style={{ ...base, color: '#1a7a3e' }}><Icon.Check /> Guardado</span>
  if (status === 'error') return (
    <span style={{ ...base, color: '#c0392b', cursor: 'pointer' }} onClick={onRetry}>
      Error al guardar — reintentar
    </span>
  )
  return null
}

// ============ Static catalogs (UI logic, not DB data) ============
export const PLIEGO_SIZES = [
  { id: '70x100', w: 70, h: 100, label: '70 × 100 cm  (Estándar)' },
  { id: '61x86',  w: 61, h: 86,  label: '61 × 86 cm  (Medio pliego)' },
  { id: '50x70',  w: 50, h: 70,  label: '50 × 70 cm  (Cuarto)' },
  { id: 'custom', w: 0,  h: 0,   label: 'Personalizado…' },
]
export const DISENADORES = ['Oscar', 'Henry']

// Cobros adicionales que se despliegan dentro de un proceso al activarlo
// (PROCESS_GROUPS[].desglose). `porCantidad`: cantidad × valor unitario;
// si no, es una casilla con un valor (p. ej. el colaminado del terminado).
// Las claves en extras son `${key}Cantidad`, `${key}Precio` y `${key}Active`.
export const DESGLOSES = {
  mantillas:  { label: 'Mantillas',  unidad: 'mantillas', porCantidad: true },
  positivo:   { label: 'Positivo',   unidad: 'positivos', porCantidad: true },
  colaminado: { label: 'Colaminado', porCantidad: false },
}

// ============ Cadena de producción (estaciones de máquina) ============
// Los ids espejan RegistroProceso.TAMANO_CHOICES del backend.
export const TAMANOS_REGISTRO = [
  { id: 'pliego',        label: 'Pliego completo' },
  { id: 'medio_pliego',  label: '1/2 pliego' },
  { id: 'cuarto_pliego', label: '1/4 pliego' },
  { id: 'octavo_pliego', label: '1/8 pliego' },
  { id: 'carta',         label: 'Carta' },
  { id: 'media_carta',   label: '1/2 carta' },
  { id: 'cuarto_carta',  label: '1/4 carta' },
  { id: 'otro',          label: 'Otro (especificar)' },
]
export const TIPOS_LAMINADO_REGISTRO = [
  { id: 'mate',       label: 'Mate' },
  { id: 'brillante',  label: 'Brillante' },
  { id: 'metalizado', label: 'Metalizado' },
]

// Troqueladora: tipo de trabajo realizado. Espeja RegistroProceso.TIPO_TRABAJO_CHOICES.
export const TIPOS_TRABAJO_REGISTRO = [
  { id: 'troquelado',  label: 'Troquelado' },
  { id: 'medio_corte', label: 'Medio corte' },
  { id: 'perforado',   label: 'Perforado' },
  { id: 'grapado',     label: 'Grapado' },
  { id: 'repujado',    label: 'Repujado' },
  { id: 'otro',        label: 'Otro (especificar)' },
]

// Mate/brillante no tienen color; metalizado sí — un tono, nunca un número de
// tintas (eso es cosa de Impresora, ver tiro/retiro_colores_num).
export const TIPOS_METALIZADO_REGISTRO = [
  { id: 'plateado', label: 'Plateado' },
  { id: 'dorado',   label: 'Dorado' },
  { id: 'rosado',   label: 'Rosado' },
  { id: 'otros',    label: 'Otros' },
]

// Solo presentación: el ORDEN de la cadena y el bloqueo los decide el backend
// (back/cotizaciones/chain.py). Aquí solo vive cómo se pinta cada estación, qué
// campos muestra su formulario y qué procesos cubre — `procesos` sirve para
// etiquetar, nunca para calcular turnos.
export const ESTACIONES_CONFIG = {
  guillotina: {
    label: 'Guillotina · Corte inicial', ruta: '/produccion/guillotina/inicial',
    desc: 'Corte previo a la cadena: la OP pasa por acá antes de Impresora. Registra lo que salió cortado, el tamaño y el material.',
    color: '#6B5B95', soft: '#EAE6F2', campos: ['tamano', 'material'],
    procesos: ['corteInicial'],
  },
  impresora: {
    label: 'Impresora', ruta: '/produccion/impresora',
    desc: 'Primer proceso: registra lo impreso, el tamaño del papel y las tintas de cada cara.',
    color: '#B8541C', soft: '#FBE9DA', campos: ['tamano', 'colores'],
    procesos: ['impresion'],
  },
  laminadora: {
    label: 'Laminadora', ruta: '/produccion/laminadora',
    desc: 'Segundo proceso: registra lo laminado, el tamaño del papel y el tipo de laminado.',
    color: '#3A5B8C', soft: '#DEE6F3', campos: ['tamano', 'laminado', 'lado'],
    procesos: ['laminado'],
  },
  barnizadora: {
    label: 'Barnizadora', ruta: '/produccion/barnizadora',
    desc: 'Tercer proceso: registra lo barnizado (UV total, parcial o reserva) y el tamaño del papel.',
    color: '#7B4A9E', soft: '#EDE3F5', campos: ['tamano'], multiproceso: true,
    procesos: ['uvTotal', 'uvParcial', 'uvReserva'],
  },
  troqueladora: {
    label: 'Troqueladora', ruta: '/produccion/troqueladora',
    desc: 'Último proceso: registra la cantidad que sale de la máquina, el tamaño, el tipo de trabajo y el material.',
    color: '#2E7D5B', soft: '#DCEFE3', campos: ['tamano', 'tipoTrabajo', 'material'],
    procesos: ['troquelado'],
  },
  guillotina_final: {
    label: 'Guillotina · Corte final', ruta: '/produccion/guillotina/final',
    desc: 'Corte de cierre: la OP pasa por acá después de Troqueladora. Registra lo que salió terminado, el tamaño y el material.',
    color: '#6B5B95', soft: '#EAE6F2', campos: ['tamano', 'material'],
    procesos: ['corteFinal'],
  },
  // Config de presentación para la página centralizada de Guillotina (pestaña
  // "Cadena"), que combina guillotina + guillotina_final en una sola cola.
  guillotina_central: {
    label: 'Guillotina', ruta: '/produccion/guillotina',
    desc: 'Corte inicial, cadena y corte final en un solo lugar.',
    color: '#6B5B95', soft: '#EAE6F2', campos: [],
    procesos: [],
  },
}
// Las cuatro estaciones "de máquina" propiamente dichas, en orden de cadena —
// usado solo para presentación (tarjetas del hub, gráfico de utilización).
// Guillotina queda fuera a propósito: vive en sus propias tarjetas porque no
// es un paso intermedio del recorrido, sino la entrada y la salida de la OP.
export const ESTACIONES_ORDEN = ['impresora', 'laminadora', 'barnizadora', 'troqueladora']

// Marks OPs a station worker created on the fly (no Admin OP behind them).
export function LibreBadge() {
  return (
    <span title="Creada desde un registro libre en planta" style={{
      marginLeft: 6, fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999,
      background: 'var(--warn-soft, #fef6e7)', color: 'var(--ink-2)', whiteSpace: 'nowrap',
      fontFamily: 'inherit',
    }}>
      Registro libre
    </span>
  )
}

// Full chain order (mirror of back/cotizaciones/chain.py ESTACIONES). Used by
// the free record to offer only the processes that come after a station.
export const CADENA_ESTACIONES = ['guillotina', 'impresora', 'laminadora', 'barnizadora', 'troqueladora', 'guillotina_final']

// proceso_id → readable label (mirror of chain.PROCESO_LABELS).
export const PROCESO_LABELS = {
  corteInicial: 'Corte inicial',
  impresion: 'Impresión',
  laminado: 'Laminado',
  uvTotal: 'UV total',
  uvParcial: 'UV parcial',
  uvReserva: 'UV reserva',
  troquelado: 'Troquelado',
  corteFinal: 'Corte final',
}

// Processes that can still follow `estacion` in the chain, grouped by station.
export function procesosPosteriores(estacion) {
  const idx = CADENA_ESTACIONES.indexOf(estacion)
  return CADENA_ESTACIONES.slice(idx + 1).map(id => ({
    estacion: id,
    label: ESTACIONES_CONFIG[id].label,
    procesos: ESTACIONES_CONFIG[id].procesos.map(p => ({ id: p, label: PROCESO_LABELS[p] || p })),
  }))
}

// proceso_id → label de la estación que normalmente lo registra. Se arma de
// TODO ESTACIONES_CONFIG (no solo ESTACIONES_ORDEN) para que Guillotina
// también aparezca acá.
export const ESTACION_DE_PROCESO = Object.fromEntries(
  Object.keys(ESTACIONES_CONFIG).flatMap(id => ESTACIONES_CONFIG[id].procesos.map(p => [p, ESTACIONES_CONFIG[id].label]))
)

// ============ Process definitions ============
export const PROCESS_GROUPS = [
  {
    id: 'impresion',
    titulo: 'Impresión / Planchas',
    procesos: [
      {
        id: 'impresion',
        nombre: 'Impresión por colores',
        desc: 'Cada color con su precio · CMYK un solo valor · una plancha por color',
        defaultCost: 0,
        customLayout: true,
        extras: {
          tiroActive: true,
          tiroCmyk: true,
          costoTiro: 0,
          tiroChargeMode: 'fijo',
          tiroValorBase: 0,
          tiroColoresLista: [],
          tiroColoresPrecios: {},
          retiroActive: false,
          retiroCmyk: false,
          costoRetiro: 0,
          retiroChargeMode: 'fijo',
          retiroValorBase: 0,
          retiroColoresLista: [],
          retiroColoresPrecios: {},
          planchasActive: false,
          planchasTamano: 'medio',
          planchasCantidad: null,
          planchasPrecio: 0,
        },
      },
    ],
  },
  {
    id: 'acabados',
    titulo: 'Acabados superficiales',
    procesos: [
      { id: 'laminado',   nombre: 'Laminado',   desc: 'Por m² o precio normal · Tiro y retiro por separado', defaultCost: 0, customLayout: true, extras: { tiroActive: false, tiroTipoLaminado: 'Mate', tiroPrecioM2: 0, tiroChargeMode: 'fijo', tiroValorBase: 0, retiroActive: false, retiroTipoLaminado: 'Mate', retiroPrecioM2: 0, retiroChargeMode: 'fijo', retiroValorBase: 0 } },
      { id: 'uvTotal',    nombre: 'UV total',    defaultCost: 0,  desglose: ['mantillas'], extras: { mantillasCantidad: 1, mantillasPrecio: 0 } },
      { id: 'uvParcial',  nombre: 'UV parcial',  defaultCost: 0, desglose: ['mantillas', 'positivo'], extras: { mantillasCantidad: 1, mantillasPrecio: 0, positivoCantidad: 1, positivoPrecio: 0 } },
      { id: 'uvReserva',  nombre: 'UV reserva',  defaultCost: 0, desglose: ['mantillas'], extras: { mantillasCantidad: 1, mantillasPrecio: 0 } },
      { id: 'estampado',  nombre: 'Estampado',   desc: 'Con terceros', defaultCost: 0 },
      { id: 'cliset',     nombre: 'Cliset',      defaultCost: 0, extras: { cantidad: 1, precioUnit: 0 }, autoCalc: true, porUnidad: 'clisets' },
      { id: 'repujado',   nombre: 'Repujado',    defaultCost: 0 },
    ],
  },
  {
    id: 'corte',
    titulo: 'Corte y forma',
    procesos: [
      { id: 'troquel',    nombre: 'Troquel',    desc: 'Fabricación del molde', defaultCost: 0 },
      { id: 'troquelado', nombre: 'Troquelado', desc: 'Corte con el molde',    defaultCost: 0 },
      { id: 'muestra',    nombre: 'Muestra',    defaultCost: 0 },
    ],
  },
  {
    id: 'terminado',
    titulo: 'Terminado y entrega',
    procesos: [
      { id: 'terminado', nombre: 'Terminado', defaultCost: 0, desglose: ['colaminado'], extras: { colaminadoActive: false, colaminadoPrecio: 0 } },
      { id: 'diseno',    nombre: 'Diseño',    defaultCost: 30000, extras: { disenador: 'Oscar', disenadorOtro: '' } },
      { id: 'pegante',   nombre: 'Pegante',   defaultCost: 0 },
      { id: 'cajas',     nombre: 'Cajas de empaque', defaultCost: 0, extras: { cantidad: 1, precioUnit: 3000 }, autoCalc: true, porUnidad: 'cajas' },
      { id: 'envio',     nombre: 'Envío',     defaultCost: 0 },
      { id: 'recogida',  nombre: 'Recogida',  defaultCost: 0 },
      { id: 'otros',     nombre: 'Otros',     defaultCost: 0, extras: { descripcion: '' } },
    ],
  },
]

// ============ Status definitions ============
export const STATUS_DEFS = [
  { id: 'borrador',   label: 'Borrador',        cls: 'draft' },
  { id: 'enviada',    label: 'Enviada',          cls: 'sent' },
  { id: 'aprobada',   label: 'Aprobada',         cls: 'approved' },
  { id: 'rechazada',  label: 'Rechazada',        cls: 'rejected' },
  { id: 'convertida', label: 'Convertida a OP',  cls: 'converted' },
]

// ============ Remisiones: estados ============
export const REMISION_STATUS_DEFS = [
  { id: 'pendiente', label: 'Pendiente',  cls: 'sent' },
  { id: 'liquidada', label: 'Liquidada',  cls: 'approved' },
  { id: 'consolidada', label: 'Consolidada', cls: 'draft' },
  { id: 'anulada', label: 'Anulada', cls: 'rejected' },
]

// ============ OP: condiciones de pago (ids = backend) ============
export const CONDICIONES_PAGO_OP = [
  { id: 'mismo', lbl: 'Mismo día', sub: 'Contra entrega' },
  { id: '8',     lbl: '8 días',    sub: 'Crédito corto' },
  { id: '30',    lbl: '30 días',   sub: 'Crédito estándar' },
  { id: '60',    lbl: '60 días',   sub: 'Crédito largo' },
]

// ============ Tipo de facturación (cliente terciario) ============
export const TIPOS_FACTURACION = [
  { id: 'op',       lbl: 'Solo OP',  sub: 'Se cobra con la orden' },
  { id: 'remision', lbl: 'Remisión', sub: 'Se cobra por remisiones' },
  { id: 'factura',  lbl: 'Factura',  sub: 'Facturación completa' },
]

// ============ Payment conditions ============
export const CONDICIONES_PAGO = [
  { id: 'mismo',  lbl: 'Pago el mismo día', sub: 'Contra entrega' },
  { id: '8',      lbl: 'Pago en 8 días',    sub: 'Crédito corto' },
  { id: '30',     lbl: 'Pago en 30 días',   sub: 'Crédito estándar' },
  { id: '60',     lbl: 'Pago en 60 días',   sub: 'Crédito largo' },
  { id: 'custom', lbl: 'Personalizado',     sub: 'Otra condición' },
]

// Nombre legible de un papel del catálogo: "Propalcote 300 g", "Buena 250 g ·
// Ecológico", "Cartón corrugado" (gramaje 0 = no aplica).
export function papelNombre(p) {
  if (!p) return ''
  const base = Number(p.gramaje) > 0 ? `${p.nombre} ${p.gramaje} g` : p.nombre
  return p.material ? `${base} · ${p.material}` : base
}

// ============ Sheet diagram (SVG) ============
// Reparte las cavidades de un tamaño en una cuadrícula cols × rows (cols·rows =
// n) cuyas celdas queden lo más cuadradas posible. Es solo ilustrativo: la
// posición real de cada cavidad la define el troquel.
export function cavidadesGrid(n, w, h) {
  const total = Math.max(1, Math.round(n || 1))
  let best = { cols: total, rows: 1 }, bestScore = Infinity
  for (let cols = 1; cols <= total; cols++) {
    if (total % cols) continue
    const rows = total / cols
    const score = Math.abs(Math.log((w / cols) / (h / rows)))
    if (score < bestScore) { bestScore = score; best = { cols, rows } }
  }
  return best
}

export function SheetDiagram({ pliegoW, pliegoH, unitW, unitH, cols, rows, total, cavidades = 1 }) {
  if (!pliegoW || !pliegoH || !unitW || !unitH || cols === 0 || rows === 0) {
    return (
      <div style={{
        aspectRatio: `${pliegoW || 1} / ${pliegoH || 1}`,
        background: 'white', border: '1px dashed var(--calc-line)',
        borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--ink-3)', fontSize: 11, padding: 24, textAlign: 'center',
      }}>
        Ingresa medidas válidas para ver el diagrama
      </div>
    )
  }
  const usedW = cols * unitW
  const usedH = rows * unitH
  const wastePctX = (pliegoW - usedW) / pliegoW
  const wastePctY = (pliegoH - usedH) / pliegoH
  const cav = cavidadesGrid(cavidades, unitW, unitH)
  const cells = []
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      cells.push({ r, c })

  return (
    <div style={{ position: 'relative', paddingTop: 22, paddingLeft: 24 }}>
      <div style={{
        position: 'absolute', top: 0, left: 24, right: 4, height: 18,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: 'JetBrains Mono, monospace', fontSize: 11, fontWeight: 600,
        color: 'var(--calc-ink)',
      }}>
        <span style={{ color: 'var(--ink-3)', marginRight: 6 }}>↔</span>
        {pliegoW} cm
      </div>
      <div style={{
        position: 'absolute', top: 22, left: 0, bottom: 0, width: 20,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: 'JetBrains Mono, monospace', fontSize: 11, fontWeight: 600,
        color: 'var(--calc-ink)',
        writingMode: 'vertical-rl',
        transform: 'rotate(180deg)',
      }}>
        <span style={{ color: 'var(--ink-3)', marginRight: 6 }}>↔</span>
        {pliegoH} cm
      </div>
      <svg viewBox={`0 0 ${pliegoW} ${pliegoH}`} style={{ width: '100%', display: 'block' }}>
        <rect x="0" y="0" width={pliegoW} height={pliegoH} fill="#FFFFFF" stroke="#2B4D5C" strokeWidth="0.4"/>
        <rect x="0" y="0" width={usedW} height={usedH} fill="rgba(184,84,28,0.04)" />
        {wastePctX > 0.01 && <rect x={usedW} y="0" width={pliegoW - usedW} height={pliegoH} fill="url(#stripes)" opacity="0.5"/>}
        {wastePctY > 0.01 && <rect x="0" y={usedH} width={usedW} height={pliegoH - usedH} fill="url(#stripes)" opacity="0.5"/>}
        <defs>
          <pattern id="stripes" patternUnits="userSpaceOnUse" width="3" height="3" patternTransform="rotate(45)">
            <line x1="0" y="0" x2="0" y2="3" stroke="#807A6E" strokeWidth="0.8"/>
          </pattern>
        </defs>
        {cells.map(({ r, c }, i) => {
          const x0 = c * unitW, y0 = r * unitH
          const subW = unitW / cav.cols, subH = unitH / cav.rows
          return (
            <g key={i}>
              <rect
                x={x0} y={y0}
                width={unitW} height={unitH}
                fill="rgba(184,84,28,0.12)"
                stroke="#B8541C" strokeWidth={cavidades > 1 ? 0.6 : 0.3}
              />
              {cavidades > 1 && Array.from({ length: cavidades }, (_, k) => {
                const sx = x0 + (k % cav.cols) * subW
                const sy = y0 + Math.floor(k / cav.cols) * subH
                const pad = Math.min(subW, subH) * 0.08
                return (
                  <rect
                    key={k}
                    x={sx + pad} y={sy + pad}
                    width={subW - pad * 2} height={subH - pad * 2}
                    rx={Math.min(subW, subH) * 0.06}
                    fill="rgba(255,255,255,0.55)"
                    stroke="#B8541C" strokeWidth="0.2" strokeDasharray="0.8 0.6"
                  />
                )
              })}
              {unitW > 6 && unitH > 4 && (
                <text
                  x={x0 + unitW / 2} y={y0 + unitH / 2}
                  textAnchor="middle" dominantBaseline="central"
                  fontSize={Math.min(unitW, unitH) * 0.25}
                  fill="#B8541C" fontFamily="JetBrains Mono, monospace" fontWeight="600"
                >{i + 1}</text>
              )}
            </g>
          )
        })}
      </svg>
      <div style={{
        position: 'absolute', top: 26, right: 4,
        background: 'rgba(255,255,255,0.92)',
        border: '1px solid var(--calc-line)',
        borderRadius: 4, padding: '3px 7px',
        fontSize: 10, fontFamily: 'JetBrains Mono, monospace',
        color: 'var(--calc-ink)', fontWeight: 600,
      }}>
        {cols} × {rows} = {total} {total === 1 ? 'tamaño' : 'tamaños'}{cavidades > 1 ? ` × ${cavidades} cav = ${total * cavidades} u` : ''}
      </div>
    </div>
  )
}

// ============ Section wrapper ============
export function Section({ num, title, desc, open, onToggle, locked, summary, children }) {
  return (
    <div className={'section' + (open ? ' open' : '') + (locked ? ' locked' : '')}>
      <div className="section-header" onClick={locked ? undefined : onToggle}>
        <div className="num">{num}</div>
        <div className="title">{title}</div>
        <div className="desc">· {desc}</div>
        {summary && <div className="section-summary">{summary}</div>}
        {!locked && <div className="chev"><Icon.Chev /></div>}
      </div>
      {open && <div className="section-body">{children}</div>}
    </div>
  )
}

// ============ Status badge picker ============
export function StatusPicker({ value, onChange }) {
  return (
    <div className="badge-status-picker">
      {STATUS_DEFS.map(s => {
        const isConvertida = s.id === 'convertida'
        if (isConvertida && value !== 'convertida') return null
        return (
          <span
            key={s.id}
            className={'badge ' + s.cls + (value === s.id ? ' active' : '') + (isConvertida ? ' readonly' : '')}
            onClick={() => !isConvertida && onChange(s.id)}
            style={isConvertida ? { cursor: 'default', opacity: 0.8 } : undefined}
          >
            <span className="dot"></span>
            {s.label}
          </span>
        )
      })}
    </div>
  )
}

// ============ Progress bar ============
export function ProgressBar({ pct }) {
  return (
    <div style={{ width: 100, height: 6, background: 'var(--surface-2)', borderRadius: 3, overflow: 'hidden', flexShrink: 0 }}>
      <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.2s' }} />
    </div>
  )
}

// ============ Checkbox ============
export function Checkbox({ checked, onChange }) {
  return (
    <div className={'checkbox' + (checked ? ' checked' : '')} onClick={onChange}>
      {checked && <Icon.Check />}
    </div>
  )
}

// ============ Money input ============
// Con `placeholder`, el cero se muestra vacío (placeholder gris) en vez de "0".
export function MoneyInput({ value, onChange, className = '', style = {}, suffix = 'COP', placeholder = '' }) {
  const n = Number(Math.round(value || 0))
  const display = placeholder && !n ? '' : n.toLocaleString('es-CO')
  return (
    <div className="input-affix" style={{ flex: style.flex }}>
      <input
        type="text"
        inputMode="numeric"
        className={'input mono ' + className}
        style={{ textAlign: 'right', paddingRight: suffix ? 38 : 10, ...style }}
        placeholder={placeholder}
        value={display}
        onChange={(e) => {
          const v = parseInt(e.target.value.replace(/[^\d]/g, '')) || 0
          onChange(v)
        }}
      />
      {suffix && <span className="suffix" style={{ fontSize: 10 }}>{suffix}</span>}
    </div>
  )
}

// ============ Module card (Dashboard / Producción hub) ============
export function ModuleCard({ mod, onNavigate }) {
  const disabled = !mod.path

  return (
    <div
      style={{
        background: 'var(--surface)',
        borderRadius: 10,
        border: '1px solid var(--line)',
        borderTop: `3px solid ${mod.color}`,
        padding: '20px 20px 18px',
        display: 'flex', flexDirection: 'column', gap: 10,
        opacity: disabled ? 0.72 : 1,
        boxShadow: 'var(--shadow-sm)',
        transition: 'box-shadow 0.15s, transform 0.15s',
        cursor: disabled ? 'default' : 'pointer',
      }}
      onClick={disabled ? undefined : onNavigate}
      onMouseEnter={e => {
        if (!disabled) {
          e.currentTarget.style.boxShadow = 'var(--shadow-md)'
          e.currentTarget.style.transform = 'translateY(-1px)'
        }
      }}
      onMouseLeave={e => {
        e.currentTarget.style.boxShadow = 'var(--shadow-sm)'
        e.currentTarget.style.transform = 'translateY(0)'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: mod.color, marginBottom: 3 }}>
          {mod.label}
        </div>
        <div style={{
          width: 38, height: 38, borderRadius: 8,
          background: mod.soft, color: mod.color,
          display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        }}>
          {mod.icon}
        </div>
      </div>

      <div style={{ fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.55, flex: 1 }}>
        {mod.desc}
      </div>

      <div>
        <button
          onClick={e => { e.stopPropagation(); if (!disabled) onNavigate() }}
          disabled={disabled}
          style={{
            padding: '6px 14px',
            background: 'transparent',
            border: `1px solid ${disabled ? 'var(--line)' : mod.color}`,
            borderRadius: 6,
            color: disabled ? 'var(--ink-3)' : mod.color,
            fontSize: 12, fontWeight: 500,
            cursor: disabled ? 'not-allowed' : 'pointer',
            transition: 'background 0.12s',
          }}
          onMouseEnter={e => { if (!disabled) e.currentTarget.style.background = mod.soft }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
        >
          {mod.action} →
        </button>
      </div>
    </div>
  )
}

// ============ Chip toggle ============
export function ChipToggle({ active, onClick, children }) {
  return (
    <button type="button" className={'chip-toggle' + (active ? ' active' : '')} onClick={onClick}>
      {children}
    </button>
  )
}

// ============ Numeric input — clears to empty, commits on blur ============
export function NumField({ value, onChange, step = 'any', className = '', style = {}, placeholder = '' }) {
  const [focused, setFocused] = useState(false)
  const [raw, setRaw] = useState('')
  const isInt = step === 1 || step === '1'
  // Cero se muestra vacío también cuando llega como string decimal del API ("0.00").
  const hasValue = !!Number(value)
  return (
    <input
      type="text"
      inputMode={isInt ? 'numeric' : 'decimal'}
      className={'input mono ' + className}
      style={style}
      placeholder={placeholder}
      value={focused ? raw : (hasValue ? value : '')}
      onFocus={() => { setFocused(true); setRaw(hasValue ? String(value) : '') }}
      onChange={e => {
        const filtered = isInt
          ? e.target.value.replace(/[^\d]/g, '')
          : e.target.value.replace(/[^\d.,]/g, '').replace(',', '.')
        setRaw(filtered)
        const n = parseFloat(filtered)
        if (!isNaN(n)) onChange(n)
      }}
      onBlur={e => {
        setFocused(false)
        onChange(parseFloat(e.target.value.replace(',', '.')) || 0)
      }}
    />
  )
}
