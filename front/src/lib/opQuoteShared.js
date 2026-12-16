// Lógica compartida entre Cotización y Orden de Producción (OP directa).
// Ambos documentos comparten el mismo shape de estado, calculadora de pliegos
// y conversión API <-> estado; difieren solo en campos propios (estado de COT,
// abono/cotizacionId de OP).
import { PROCESS_GROUPS, DESGLOSES, fmtCOP, fmtNum, papelNombre } from '../components/core'

// Modos de cobro por proceso: fijo (monto plano) o tarifa × unidades,
// redondeando SIEMPRE hacia arriba (107.896 uds → 108 millares).
export const CHARGE_MODES = [
  { id: 'fijo',     label: 'Fijo' },
  { id: 'unitario', label: 'Por unidad',   divisor: 1,    unidad: 'unidades' },
  { id: 'centenar', label: 'Por centenar', divisor: 100,  unidad: 'centenares' },
  { id: 'millar',   label: 'Por millar',   divisor: 1000, unidad: 'millares' },
]

// null para 'fijo' → el caller conserva el comportamiento de monto plano
export function applyChargeMode(mode, rate, cantidadProduccion) {
  const def = CHARGE_MODES.find(m => m.id === mode)
  if (!def || def.id === 'fijo') return null
  const qty = Math.max(0, cantidadProduccion || 0)
  const unidades = Math.ceil(qty / def.divisor)
  const tarifa = rate || 0
  return {
    modo: def.id, tarifa, unidades,
    costo: Math.round(unidades * tarifa),
    detalle: `${fmtNum(unidades)} ${def.unidad} × ${fmtCOP(tarifa)}`,
    detalleUnidades: `${fmtNum(unidades)} ${def.unidad}`,
  }
}

// ── Laminado: cómo se cobra cada lado ─────────────────────────────────────
// `${lado}Cobro`: 'm2' (precio $/m² × área × pliegos) o 'normal' (un valor fijo
// o una tarifa por unidad/centenar/millar). Cotizaciones viejas no lo traen: se
// deduce del modo de cobro (cualquier modo ≠ fijo era el cobro "normal").
export function laminadoCobro(p, lado) {
  const v = p?.[`${lado}Cobro`]
  if (v === 'm2' || v === 'normal') return v
  const modo = p?.[`${lado}ChargeMode`]
  return modo && modo !== 'fijo' ? 'normal' : 'm2'
}

// Costo de un lado del laminado. `cm` es no-null solo para tarifas por
// cantidad (cobro directo); m² y valor fijo van como costo.
export function laminadoLado(p, lado, { areaM2, pliegos, cantidadProduccion }) {
  if (laminadoCobro(p, lado) === 'm2') {
    return { cm: null, costo: Math.round(areaM2 * pliegos * (p?.[`${lado}PrecioM2`] || 0)) }
  }
  const cm = applyChargeMode(p?.[`${lado}ChargeMode`], p?.[`${lado}ValorBase`], cantidadProduccion)
  return { cm, costo: cm ? cm.costo : Math.round(p?.[`${lado}ValorBase`] || 0) }
}

// ── Impresión por colores ──────────────────────────────────────────────────
// Cada lado (tiro / retiro) se cobra así:
//   · Full color (CMYK): un solo valor por las cuatro tintas (con modo de cobro).
//   · Colores sueltos: una lista que se arma con "+ Agregar color", cada color
//     con su nombre y su propio precio (Negro $X, Amarillo $Y, Pantone $Z…).
// Se pueden combinar (CMYK + un Pantone). Las planchas van una por color:
// CMYK = 4 planchas.
export const PLANCHA_TAMANOS = [
  { id: 'pliego', label: 'Pliego · 70 × 100' },
  { id: 'medio',  label: 'Medio pliego · 50 × 70' },
  { id: 'cuarto', label: 'Cuarto de pliego · 50 × 35' },
]

export const COLORES_SUGERIDOS = ['Negro', 'Cyan', 'Magenta', 'Amarillo', 'Rojo', 'Azul', 'Verde', 'Blanco', 'Dorado', 'Plateado', 'Pantone ']

export function nuevoIdColor() {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

// Impresión guardada con el formato anterior (tiroTipo "1 color" / "Full Color"
// + un solo costo) → formato actual. Idempotente: si ya trae `tiroCmyk`, no toca.
export function normalizarImpresion(p) {
  if (!p) return p
  const out = { ...p }
  ;['tiro', 'retiro'].forEach(lado => {
    if (out[`${lado}Cmyk`] !== undefined) return
    const costoKey = lado === 'tiro' ? 'costoTiro' : 'costoRetiro'
    const tipo = out[`${lado}Tipo`]
    const esCmyk = tipo === 'Full Color'
    out[`${lado}Cmyk`] = esCmyk
    out[`${lado}ColoresLista`] = out[`${lado}ColoresLista`] || []
    out[`${lado}ColoresPrecios`] = out[`${lado}ColoresPrecios`] || {}
    if (!esCmyk && (out[`${lado}Colores`] || out[costoKey])) {
      const id = nuevoIdColor()
      out[`${lado}ColoresLista`] = [{ id, nombre: out[`${lado}Colores`] || tipo || 'Color' }]
      out[`${lado}ColoresPrecios`] = { [id]: out[costoKey] || 0 }
      out[costoKey] = 0
      out[`${lado}ChargeMode`] = 'fijo'
    }
  })
  return out
}

// Desglose de costos de Impresión (lo usan la fila de procesos y computeCalc).
export function impresionDesglose(p, cantidadProduccion) {
  const lados = ['tiro', 'retiro'].map(lado => {
    const activo = !!p[`${lado}Active`]
    const cmyk = !!p[`${lado}Cmyk`]
    const cm = cmyk ? applyChargeMode(p[`${lado}ChargeMode`], p[`${lado}ValorBase`], cantidadProduccion) : null
    const costoCmyk = cmyk ? (cm ? cm.costo : (p[lado === 'tiro' ? 'costoTiro' : 'costoRetiro'] || 0)) : 0
    const precios = p[`${lado}ColoresPrecios`] || {}
    const colores = (p[`${lado}ColoresLista`] || []).map(c => ({ ...c, precio: Number(precios[c.id]) || 0 }))
    const costo = costoCmyk + colores.reduce((a, c) => a + c.precio, 0)
    return { lado, activo, cmyk, cm, costoCmyk, colores, costo, numColores: (cmyk ? 4 : 0) + colores.length }
  })
  const coloresTotales = lados.reduce((acc, l) => acc + (l.activo ? l.numColores : 0), 0)
  const planchasActivas = !!p.planchasActive
  const planchasCantidad = p.planchasCantidad != null ? Number(p.planchasCantidad) || 0 : coloresTotales
  const planchasPrecio = Number(p.planchasPrecio) || 0
  const planchasCosto = planchasActivas ? Math.round(planchasCantidad * planchasPrecio) : 0
  const total = lados.reduce((acc, l) => acc + (l.activo ? l.costo : 0), 0) + planchasCosto
  return { lados, coloresTotales, planchasActivas, planchasCantidad, planchasPrecio, planchasCosto, total }
}

// Troquel, troquelado, muestra, diseño y terminado no se proponen: son internos
// (quien quiera, los agrega a mano en el documento).
// Especificaciones para el documento que se envía al cliente: una viñeta por
// cosa que lleva el producto ("Papel Propalcote 300 g", "Impresión full color
// por 2 lados", "UV parcial"…). Nunca precios ni datos internos (diseñador,
// mantillas, planchas, cortes). Recibe la cotización tal como la devuelve la
// API y el catálogo de papeles.
export function especificacionesParaCliente(cot, papeles = []) {
  const procs = {}
  ;(cot.procesos || []).forEach(p => { if (p.active) procs[p.proceso_id] = p.extras || {} })
  const items = []

  // "por 2 lados" si ambos lados llevan lo mismo; si no, un renglón por lado.
  const porLados = (base, tiro, retiro) => {
    if (tiro && retiro) {
      if (tiro === retiro) items.push(`${base} ${tiro} por 2 lados`)
      else items.push(`${base} ${tiro} por el tiro`, `${base} ${retiro} por el retiro`)
    } else if (tiro || retiro) items.push(`${base} ${tiro || retiro} por 1 lado`)
  }

  const papel = cot.papel ? papeles.find(x => x.id === cot.papel) : null
  const papelTxt = (papel ? papelNombre(papel) : (cot.papel_manual_nombre || '')).trim()
  if (papelTxt) items.push(/^(papel|cart[oó]n)/i.test(papelTxt) ? papelTxt : `Papel ${papelTxt}`)

  if (procs.impresion) {
    const imp = normalizarImpresion(procs.impresion)
    const lado = (l) => {
      if (!imp[`${l}Active`]) return null
      const tintas = (imp[`${l}ColoresLista`] || []).map(c => (c.nombre || '').trim()).filter(Boolean)
      if (imp[`${l}Cmyk`]) return tintas.length ? `full color + ${tintas.join(', ')}` : 'full color'
      if (!tintas.length) return null
      return `a ${tintas.length} ${tintas.length === 1 ? 'tinta' : 'tintas'} (${tintas.join(', ')})`
    }
    porLados('Impresión', lado('tiro'), lado('retiro'))
  }

  if (procs.laminado) {
    const l = procs.laminado
    const lado = (x) => {
      if (!l[`${x}Active`]) return null
      const tipo = l[`${x}TipoLaminado`] || 'Mate'
      if (tipo !== 'Metalizado') return tipo.toLowerCase()
      const m = l[`${x}TipoMetalizado`] || 'Plateado'
      const color = (m === 'Otros' ? (l[`${x}MetalizadoOtros`] || '') : m).trim().toLowerCase()
      return color ? `metalizado ${color}` : 'metalizado'
    }
    porLados('Laminado', lado('tiro'), lado('retiro'))
  }

  if (procs.uvTotal) items.push('UV total')
  if (procs.uvParcial) items.push('UV parcial')
  if (procs.uvReserva) items.push('UV reserva')
  if (procs.estampado) items.push('Estampado')
  if (procs.repujado) items.push('Repujado')
  if (procs.pegante) items.push('Pegado')
  if (procs.envio) items.push('Envío')
  Object.keys(procs).filter(id => /^otros(_\d+)?$/.test(id)).sort().forEach(id => {
    const otros = (procs[id]?.descripcion || '').trim()
    if (otros) items.push(otros.charAt(0).toUpperCase() + otros.slice(1))
  })
  return items
}

// Cobros adicionales dentro de un proceso (mantillas, positivo, clisets,
// colaminado). Solo cuentan los que aplican: por cantidad con cantidad > 0, o
// la casilla marcada.
export function desgloseItems(pdef, p) {
  return (pdef.desglose || []).map(key => {
    const def = DESGLOSES[key]
    const precio = Number(p?.[`${key}Precio`]) || 0
    if (def.porCantidad) {
      const cantidad = Math.max(0, Number(p?.[`${key}Cantidad`]) || 0)
      return { key, ...def, cantidad, precio, activo: cantidad > 0, costo: Math.round(cantidad * precio) }
    }
    const activo = !!p?.[`${key}Active`]
    return { key, ...def, cantidad: 1, precio, activo, costo: activo ? precio : 0 }
  })
}

// Build blank process state from PROCESS_GROUPS definitions
export function buildDefaultProcesos() {
  const init = {}
  PROCESS_GROUPS.forEach(g => g.procesos.forEach(p => {
    init[p.id] = {
      active: false,
      costo: p.defaultCost || 0,
      costoOverride: null,
      chargeMode: 'fijo',
      valorBase: 0,
      ...(p.extras || {}),
    }
  }))
  return init
}

// Seed procesos state from API rows (CotizacionProceso / OpProceso share shape)
export function seedProcesosFromApi(apiProcesos) {
  const fromApi = buildDefaultProcesos()
  ;(apiProcesos || []).forEach(p => {
    if (fromApi[p.proceso_id] || /^otros_\d+$/.test(p.proceso_id)) {
      fromApi[p.proceso_id] = {
        ...(fromApi[p.proceso_id] || { ...fromApi.otros, descripcion: '' }),
        active: p.active,
        costo: parseFloat(p.costo) || 0,
        costoOverride: p.costo_override != null ? parseFloat(p.costo_override) : null,
        ...(p.proceso_id === 'impresion' ? normalizarImpresion(p.extras || {}) : p.extras),
      }
    }
  })
  // Antes el cliset era un cobro dentro de Estampado (clisetsCantidad × clisetsPrecio);
  // ahora es su propio proceso. Los documentos viejos lo pasan a `cliset` al abrirse.
  const est = fromApi.estampado
  const clisetsCantidad = Number(est?.clisetsCantidad) || 0
  const clisetsPrecio = Number(est?.clisetsPrecio) || 0
  if (clisetsCantidad * clisetsPrecio > 0 && !(apiProcesos || []).some(p => p.proceso_id === 'cliset')) {
    fromApi.cliset = { ...fromApi.cliset, active: !!est.active, cantidad: clisetsCantidad, precioUnit: clisetsPrecio }
  }
  if (est) { delete est.clisetsCantidad; delete est.clisetsPrecio }
  return fromApi
}

// Blank state. kind: 'cot' | 'op'
export function buildBlankState(kind = 'cot') {
  const today = new Date().toISOString().slice(0, 10)
  const base = {
    id: null,
    numero: kind === 'op' ? 'OP-????' : 'COT-????',
    fecha: today,
    fechaEntrega: '',
    cliente: '',
    clienteId: null,
    clienteEmail: '',
    clienteTelefono: '',
    clienteNit: '',
    referencia: '',
    tamano: '',
    cantidad: 0,
    sobrante: 0,
    cavidades: 1,
    tipoCliente: 'final',

    moldeAncho: 0,
    moldeAlto: 0,
    pliegoTipo: '70x100',
    pliegoW: 70,
    pliegoH: 100,
    papelId: '',
    papelManualNombre: '',
    precioPliego: 0,
    costoPapelOverride: null,
    corteInicialActive: false,
    corteInicialPrecio: 0,
    corteFinalActive: false,
    corteFinalPrecio: 0,

    valorUnitarioOverride: null,
    valorTotalOverride: null,
    totalCostosOverride: null,
    subtotalOverride: null,

    margen: 70,

    condicionPago: kind === 'op' ? 'mismo' : '30',
    condicionCustom: '',
    tipoFacturacion: 'factura',
    observaciones: '',
  }
  if (kind === 'op') {
    return { ...base, abono: 0, cotizacionId: null, cotizacionNumero: '' }
  }
  return { ...base, estado: 'borrador', opciones: { baseTitulo: '', alternativas: [] } }
}

// Convert snake_case API response to camelCase app state. kind: 'cot' | 'op'
export function docToState(doc, papelCatalog, kind = 'cot') {
  const papelId = doc.papel ? String(doc.papel) : 'manual'
  const papelObj = papelCatalog.find(p => String(p.id) === papelId)

  const base = {
    id: doc.id,
    numero: doc.numero || (kind === 'op' ? 'OP-????' : 'COT-????'),
    fecha: doc.fecha || '',
    fechaEntrega: doc.fecha_entrega || '',
    cliente: doc.cliente_nombre || '',
    clienteId: doc.cliente || null,
    clienteEmail: doc.cliente_email || '',
    clienteTelefono: doc.cliente_telefono || '',
    clienteNit: doc.cliente_nit || '',
    referencia: doc.referencia || '',
    tamano: doc.tamano || '',
    cantidad: doc.cantidad || 0,
    sobrante: doc.sobrante || 0,
    cavidades: Math.max(1, parseInt(doc.cavidades) || 1),
    tipoCliente: doc.tipo_cliente || 'final',

    moldeAncho: parseFloat(doc.molde_ancho) || 0,
    moldeAlto: parseFloat(doc.molde_alto) || 0,
    pliegoTipo: doc.pliego_tipo || '70x100',
    pliegoW: parseFloat(doc.pliego_w) || 70,
    pliegoH: parseFloat(doc.pliego_h) || 100,
    papelId,
    papelManualNombre: doc.papel_manual_nombre || '',
    precioPliego: parseFloat(doc.precio_pliego) || (papelObj ? parseFloat(papelObj.precio) : 0),
    costoPapelOverride: doc.costo_papel_override != null ? parseFloat(doc.costo_papel_override) : null,
    corteInicialActive: !!doc.corte_inicial_active,
    corteInicialPrecio: parseFloat(doc.corte_inicial_precio) || 0,
    corteFinalActive: !!doc.corte_final_active,
    corteFinalPrecio: parseFloat(doc.corte_final_precio) || 0,

    valorUnitarioOverride: doc.valor_unitario_override != null ? parseFloat(doc.valor_unitario_override) : null,
    valorTotalOverride: doc.valor_total_override != null ? parseFloat(doc.valor_total_override) : null,
    totalCostosOverride: doc.total_costos_override != null ? parseFloat(doc.total_costos_override) : null,
    subtotalOverride: doc.subtotal_override != null ? parseFloat(doc.subtotal_override) : null,

    margen: doc.margen != null ? parseFloat(doc.margen) : 70,

    condicionPago: doc.condicion_pago || (kind === 'op' ? 'mismo' : '30'),
    condicionCustom: doc.condicion_custom || '',
    tipoFacturacion: doc.tipo_facturacion || 'factura',
    observaciones: doc.observaciones || '',
  }
  if (kind === 'op') {
    return {
      ...base,
      abono: doc.abono != null ? parseFloat(doc.abono) : 0,
      cotizacionId: doc.cotizacion || null,
      cotizacionNumero: doc.cotizacion_numero || '',
      remisionId: doc.remision_id || null,
      remisionGenerada: !!doc.remision_generada,
    }
  }
  return {
    ...base,
    estado: doc.estado || 'borrador',
    opciones: doc.opciones && Array.isArray(doc.opciones.alternativas)
      ? { baseTitulo: doc.opciones.baseTitulo || '', alternativas: doc.opciones.alternativas }
      : { baseTitulo: '', alternativas: [] },
  }
}

// Convert app state to snake_case API payload. kind: 'cot' | 'op'
export function stateToDoc(d, procesos, kind = 'cot') {
  const procesosArr = Object.entries(procesos).map(([proceso_id, p]) => ({
    proceso_id,
    active: !!p.active,
    costo: p.costo || 0,
    costo_override: p.costoOverride ?? null,
    extras: (() => {
      const { active, costo, costoOverride, ...rest } = p
      return rest
    })(),
  }))
  // Corte inicial/final no viven en PROCESS_GROUPS (tienen su propio campo de
  // precio en "Papel"), pero sí necesitan una fila de proceso para que la
  // cadena de Guillotina los pueda bloquear/completar. costo:0 a propósito —
  // ya se suman aparte vía corte_inicial_precio/corte_final_precio, sumar
  // también acá duplicaría el costo.
  procesosArr.push({ proceso_id: 'corteInicial', active: !!d.corteInicialActive, costo: 0, costo_override: null, extras: {} })
  procesosArr.push({ proceso_id: 'corteFinal', active: !!d.corteFinalActive, costo: 0, costo_override: null, extras: {} })

  const base = {
    fecha: d.fecha,
    fecha_entrega: d.fechaEntrega || null,
    cliente: d.clienteId,
    referencia: d.referencia,
    tamano: d.tamano,
    cantidad: d.cantidad,
    sobrante: d.sobrante,
    cavidades: Math.max(1, Math.round(d.cavidades || 1)),
    tipo_cliente: d.tipoCliente,

    molde_ancho: d.moldeAncho,
    molde_alto: d.moldeAlto,
    pliego_tipo: d.pliegoTipo,
    pliego_w: d.pliegoW,
    pliego_h: d.pliegoH,
    papel: d.papelId !== 'manual' ? parseInt(d.papelId) : null,
    papel_manual_nombre: d.papelId === 'manual' ? (d.papelManualNombre || '').trim() : '',
    precio_pliego: d.precioPliego,
    costo_papel_override: d.costoPapelOverride,
    corte_inicial_active: d.corteInicialActive,
    corte_inicial_precio: d.corteInicialPrecio,
    corte_final_active: d.corteFinalActive,
    corte_final_precio: d.corteFinalPrecio,

    valor_unitario_override: d.valorUnitarioOverride,
    valor_total_override: d.valorTotalOverride,
    total_costos_override: d.totalCostosOverride,
    subtotal_override: d.subtotalOverride,

    margen: d.margen,

    condicion_pago: d.condicionPago,
    condicion_custom: d.condicionCustom,
    tipo_facturacion: d.tipoFacturacion,
    observaciones: d.observaciones,

    procesos: procesosArr,
  }
  if (kind === 'op') {
    return { ...base, abono: d.abono || 0 }
  }
  return { ...base, estado: d.estado, opciones: d.opciones || { baseTitulo: '', alternativas: [] } }
}

// Calculadora de pliegos + costos + liquidación (compartida COT/OP)
export function computeCalc(d, procesos) {
  const w = d.moldeAncho, h = d.moldeAlto
  const pw = d.pliegoW, ph = d.pliegoH
  const o1 = w > 0 && h > 0 ? Math.floor(pw / w) * Math.floor(ph / h) : 0
  const o2 = w > 0 && h > 0 ? Math.floor(pw / h) * Math.floor(ph / w) : 0
  let cols = 0, rows = 0, total = 0, unitW = w, unitH = h
  if (!(w > 0 && h > 0 && pw > 0 && ph > 0)) {
    // Sin medidas válidas no hay distribución (evita Infinity por división en 0)
  } else if (o1 >= o2) {
    cols = Math.floor(pw / w); rows = Math.floor(ph / h); total = cols * rows; unitW = w; unitH = h
  } else {
    cols = Math.floor(pw / h); rows = Math.floor(ph / w); total = cols * rows; unitW = h; unitH = w
  }
  // Jerarquía: pliego → tamaños (cuadros del molde en el pliego) → unidades
  // (cavidades dentro de cada tamaño). La cantidad solicitada va en unidades;
  // el sobrante va en tamaños.
  const cavidades = Math.max(1, Math.round(d.cavidades || 1))
  const tamanosPorPliego = total
  const unidadesPorPliego = tamanosPorPliego * cavidades
  const tamanosNecesarios = Math.ceil((d.cantidad || 0) / cavidades)
  const sobranteTamanos = d.sobrante || 0
  const tamanosTotales = tamanosNecesarios + sobranteTamanos
  const unidadesTotales = tamanosTotales * cavidades
  // Unidades que salen de producción (cobros por millar/centenar/unidad)
  const cantidadProduccion = (d.cantidad || 0) + sobranteTamanos * cavidades
  const pliegosNecesarios = tamanosPorPliego > 0 ? Math.ceil(tamanosTotales / tamanosPorPliego) : 0
  const areaPliego = pw * ph
  const areaUsada = tamanosPorPliego * w * h
  const desperdicio = areaPliego > 0 ? Math.max(0, (areaPliego - areaUsada) / areaPliego * 100) : 0
  const costoPapelAuto = pliegosNecesarios * d.precioPliego
  const costoPapel = d.costoPapelOverride !== null ? d.costoPapelOverride : costoPapelAuto

  const lamP = procesos.laminado || {}
  const areaM2 = w * h / 10000
  const lamCtx = { areaM2, pliegos: pliegosNecesarios, cantidadProduccion }
  const { cm: lamTiroCm, costo: laminadoTiro } = laminadoLado(lamP, 'tiro', lamCtx)
  const { cm: lamRetiroCm, costo: laminadoRetiro } = laminadoLado(lamP, 'retiro', lamCtx)
  // Procesos por unidad (cajas, cliset): cantidad × precio unitario.
  const porUnidad = (id) => Math.round((procesos[id]?.cantidad || 0) * (procesos[id]?.precioUnit || 0))
  const autoValues = { laminado: { tiro: laminadoTiro, retiro: laminadoRetiro }, cajas: porUnidad('cajas'), cliset: porUnidad('cliset') }

  const costoCorteInicial = d.corteInicialActive ? (d.corteInicialPrecio || 0) : 0
  const costoCorteFinal = d.corteFinalActive ? (d.corteFinalPrecio || 0) : 0
  let totalProcesos = costoCorteInicial + costoCorteFinal
  // Líneas por millar/centenar/unidad son cobros directos al cliente: la tarifa
  // ya incluye el margen, así que no entran a costos ni al cálculo de margen.
  let totalCobrosDirectos = 0
  const procRows = []
  if (d.corteInicialActive) procRows.push({ id: 'corteInicial', nombre: 'Corte inicial', costo: costoCorteInicial })
  if (d.corteFinalActive)   procRows.push({ id: 'corteFinal',   nombre: 'Corte final',   costo: costoCorteFinal })
  PROCESS_GROUPS.forEach(g => g.procesos.forEach(pdef => {
    const p = procesos[pdef.id]
    if (!p?.active) return
    const addRow = (row, cm) => {
      if (cm) { totalCobrosDirectos += row.costo; row.directo = true }
      else totalProcesos += row.costo
      procRows.push(row)
    }
    if (pdef.id === 'impresion') {
      const imp = impresionDesglose(p, cantidadProduccion)
      imp.lados.forEach(l => {
        if (!l.activo) return
        const Lado = l.lado === 'tiro' ? 'Tiro' : 'Retiro'
        if (l.cmyk) {
          addRow({ id: `impresion-${l.lado}`, nombre: `Impresión · ${Lado} · Full color (CMYK)`,
            ...(l.cm || {}), costo: l.costoCmyk }, l.cm)
        }
        l.colores.forEach(c => addRow({
          id: `impresion-${l.lado}-color-${c.id}`,
          nombre: `Impresión · ${Lado} · ${(c.nombre || '').trim() || 'Color sin nombre'}`,
          costo: c.precio,
        }, null))
      })
      if (imp.planchasActivas) {
        const tam = PLANCHA_TAMANOS.find(t => t.id === p.planchasTamano)?.label || ''
        addRow({
          id: 'impresion-planchas',
          nombre: `Planchas · ${fmtNum(imp.planchasCantidad)} × ${tam}`,
          detalle: `${fmtNum(imp.planchasCantidad)} × ${fmtCOP(imp.planchasPrecio)}`,
          detalleUnidades: `${fmtNum(imp.planchasCantidad)} planchas · ${tam}`,
          costo: imp.planchasCosto,
        }, null)
      }
      return
    }
    if (pdef.id === 'laminado') {
      if (p.costoOverride != null) {
        const lados = [p.tiroActive && `Tiro (${p.tiroTipoLaminado || 'Mate'})`, p.retiroActive && `Retiro (${p.retiroTipoLaminado || 'Mate'})`].filter(Boolean)
        addRow({ id: 'laminado', nombre: lados.length ? `Laminado · ${lados.join(' + ')}` : 'Laminado', costo: p.costoOverride }, null)
        return
      }
      if (p.tiroActive) addRow({ id: 'laminado-tiro', nombre: `Laminado · Tiro (${p.tiroTipoLaminado || 'Mate'})`, ...(lamTiroCm || {}), costo: laminadoTiro }, lamTiroCm)
      if (p.retiroActive) addRow({ id: 'laminado-retiro', nombre: `Laminado · Retiro (${p.retiroTipoLaminado || 'Mate'})`, ...(lamRetiroCm || {}), costo: laminadoRetiro }, lamRetiroCm)
      return
    }
    const cm = p.costoOverride == null && !pdef.porUnidad ? applyChargeMode(p.chargeMode, p.valorBase, cantidadProduccion) : null
    let costo
    if (p.costoOverride != null) costo = p.costoOverride
    else if (cm) costo = cm.costo
    else if (pdef.autoCalc) costo = autoValues[pdef.id] || 0
    else costo = p.costo || 0
    addRow({ id: pdef.id, nombre: pdef.id === 'otros' && p.descripcion ? `Otros · ${p.descripcion}` : pdef.nombre, ...(cm || {}), costo }, cm)
    desgloseItems(pdef, p).forEach(it => {
      if (!it.activo || !it.costo) return
      addRow({
        id: `${pdef.id}-${it.key}`,
        nombre: `${pdef.nombre} · ${it.label}${it.porCantidad ? ` (${fmtNum(it.cantidad)})` : ''}`,
        ...(it.porCantidad ? {
          detalle: `${fmtNum(it.cantidad)} × ${fmtCOP(it.precio)}`,
          detalleUnidades: `${fmtNum(it.cantidad)} ${it.unidad}`,
        } : {}),
        costo: it.costo,
      }, null)
    })
  }))
  Object.entries(procesos).filter(([id, p]) => /^otros_\d+$/.test(id) && p.active).forEach(([id, p]) => {
    const cm = p.costoOverride == null ? applyChargeMode(p.chargeMode, p.valorBase, cantidadProduccion) : null
    const costo = p.costoOverride ?? cm?.costo ?? p.costo ?? 0
    const row = { id, nombre: p.descripcion ? `Otros · ${p.descripcion}` : 'Otros', ...(cm || {}), costo }
    if (cm) { totalCobrosDirectos += costo; row.directo = true }
    else totalProcesos += costo
    procRows.push(row)
  })
  const totalCostosOPAuto = costoPapel + totalProcesos
  const totalCostosOP = d.totalCostosOverride !== null ? d.totalCostosOverride : totalCostosOPAuto
  const valorUnitarioAuto = d.cantidad > 0 ? Math.round(totalCostosOPAuto / d.cantidad * (1 + (d.margen || 70) / 100)) : 0
  const valorUnitario = d.valorUnitarioOverride !== null ? d.valorUnitarioOverride : valorUnitarioAuto
  const valorTotalAuto = d.cantidad * valorUnitario + totalCobrosDirectos
  const valorTotal = d.valorTotalOverride !== null ? d.valorTotalOverride : valorTotalAuto
  const subtotalAuto = valorTotal - totalCostosOP
  const subtotal = d.subtotalOverride !== null ? d.subtotalOverride : subtotalAuto
  const comision = d.tipoCliente === 'terciario' ? subtotal / 2 : 0

  // Fila "Valor unitario" en los documentos generados: si todo el valor viene
  // de cobros por cantidad con una única tarifa, se muestra esa tarifa
  // ("Valor millar · $ 50.000") en lugar del valor unitario clásico.
  let valorUnitarioLabel = 'Valor unitario'
  let valorUnitarioDoc = valorUnitario
  const directRows = procRows.filter(r => r.directo)
  if (directRows.length > 0 && costoPapel + totalProcesos === 0) {
    const modos = [...new Set(directRows.map(r => r.modo))]
    const tarifas = [...new Set(directRows.map(r => r.tarifa))]
    if (modos.length === 1 && tarifas.length === 1) {
      valorUnitarioLabel = { unitario: 'Valor unidad', centenar: 'Valor centenar', millar: 'Valor millar' }[modos[0]]
      valorUnitarioDoc = tarifas[0]
    }
  }

  return {
    cols, rows, unitW, unitH,
    cavidades, tamanosPorPliego, tamanosNecesarios, sobranteTamanos, tamanosTotales, unidadesTotales,
    unidadesPorPliego, pliegosNecesarios, desperdicio, cantidadProduccion,
    costoPapel, costoPapelAuto,
    autoValues,
    totalProcesos, totalCobrosDirectos, procRows,
    totalCostosOP, totalCostosOPAuto,
    valorUnitario, valorUnitarioAuto,
    valorUnitarioLabel, valorUnitarioDoc,
    valorTotal, valorTotalAuto,
    subtotal, subtotalAuto,
    comision,
  }
}

// Recalcula la cotización con tarifas alternativas sobre las líneas por cantidad
// (cobros directos). `tarifas` va indexado por id de fila de procRows:
// 'laminado-tiro', 'impresion-retiro', 'troquelado', etc. Los overrides de la
// liquidación pertenecen a la opción base, así que aquí se ignoran.
export function computeCalcConTarifas(d, procesos, tarifas = {}) {
  const dd = {
    ...d,
    valorUnitarioOverride: null,
    valorTotalOverride: null,
    totalCostosOverride: null,
    subtotalOverride: null,
  }
  const clone = {}
  for (const [id, p] of Object.entries(procesos)) {
    const q = { ...p }
    if (tarifas[id] != null && q.chargeMode && q.chargeMode !== 'fijo') q.valorBase = tarifas[id]
    if (id === 'laminado') {
      for (const lado of ['tiro', 'retiro']) {
        if (tarifas[`${id}-${lado}`] != null && laminadoCobro(q, lado) === 'normal' && q[`${lado}ChargeMode`] && q[`${lado}ChargeMode`] !== 'fijo') q[`${lado}ValorBase`] = tarifas[`${id}-${lado}`]
      }
      clone[id] = q
      continue
    }
    if (tarifas[`${id}-tiro`] != null && q.tiroChargeMode && q.tiroChargeMode !== 'fijo') q.tiroValorBase = tarifas[`${id}-tiro`]
    if (tarifas[`${id}-retiro`] != null && q.retiroChargeMode && q.retiroChargeMode !== 'fijo') q.retiroValorBase = tarifas[`${id}-retiro`]
    clone[id] = q
  }
  return computeCalc(dd, clone)
}

// Arma el payload `opciones` para los PDF/correos: un bloque por opción de
// cobro (la base + cada alternativa). null cuando no hay alternativas.
export function buildOpcionesPdf(d, procesos, calc) {
  const alternativas = d.opciones?.alternativas || []
  if (alternativas.length === 0) return null
  const block = (c) => ({
    proc_rows: c.procRows.map(p => ({ nombre: p.nombre, costo: p.costo, detalle: p.detalle || '' })),
    costo_papel: c.costoPapel ?? 0,
    total_costos_op: (c.totalCostosOP ?? 0) + (c.totalCobrosDirectos ?? 0),
    valor_unitario: c.valorUnitarioDoc ?? c.valorUnitario ?? 0,
    valor_unitario_label: c.valorUnitarioLabel || 'Valor unitario',
    valor_total: c.valorTotal ?? 0,
  })
  return [
    { titulo: d.opciones?.baseTitulo || '', ...block(calc) },
    ...alternativas.map(o => ({
      titulo: o.titulo || '',
      ...block(computeCalcConTarifas(d, procesos, o.tarifas || {})),
    })),
  ]
}
