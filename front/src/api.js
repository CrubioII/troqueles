export const BASE = import.meta.env.VITE_API_URL || '/api'

function getToken() {
  return localStorage.getItem('access')
}

function authHeaders(extra = {}) {
  const token = getToken()
  const h = { ...extra }
  if (token) h['Authorization'] = `Bearer ${token}`
  return h
}

function handleUnauth() {
  localStorage.removeItem('access')
  localStorage.removeItem('refresh')
  window.location.href = '/login'
}

let refreshPromise = null

export function refreshAccessToken() {
  const refresh = localStorage.getItem('refresh')
  if (!refresh) return Promise.resolve(false)
  if (!refreshPromise) {
    refreshPromise = fetch(`${BASE}/auth/refresh/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh }),
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data?.access) {
          localStorage.setItem('access', data.access)
          return true
        }
        return false
      })
      .catch(() => false)
      .finally(() => { refreshPromise = null })
  }
  return refreshPromise
}

async function apiFetch(url, opts = {}) {
  const run = () => fetch(url, { ...opts, headers: authHeaders(opts.headers) })
  let res = await run()
  if (res.status === 401) {
    const refreshed = await refreshAccessToken()
    if (refreshed) res = await run()
    if (res.status === 401) {
      handleUnauth()
      throw new Error('No autenticado')
    }
  }
  return res
}

const json = (r) => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

const ok = (r) => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
}

// Sigue los links `next` de una respuesta paginada de DRF y junta todos los
// resultados. Usar solo en listas que el front necesita completas en memoria
// (búsqueda/orden/reordenamiento client-side) — de lo contrario, más allá de
// PAGE_SIZE (50) los ítems más viejos quedan invisibles en silencio.
async function fetchAllPages(url) {
  const all = []
  while (url) {
    const data = await apiFetch(url).then(json)
    if (Array.isArray(data)) return all.concat(data)
    all.push(...(data.results || []))
    url = data.next || null
  }
  return all
}

// Como `json`, pero propaga el mensaje de error del servidor ({ error } o { detail })
const jsonConError = async (r) => {
  if (!r.ok) {
    const body = await r.json().catch(() => null)
    throw new Error(body?.error || body?.detail || `HTTP ${r.status}`)
  }
  return r.json()
}

const validationFieldLabels = {
  email: 'Correo del cliente',
  cliente: 'Cliente',
  nombre: 'Nombre del cliente',
  referencia: 'Referencia',
  fecha: 'Fecha',
  cantidad: 'Cantidad solicitada',
  non_field_errors: 'Datos',
}

function apiErrorMessage(body, status) {
  if (typeof body?.error === 'string') return body.error
  if (typeof body?.detail === 'string') return body.detail
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const fieldErrors = Object.entries(body).flatMap(([field, value]) => {
      const messages = Array.isArray(value) ? value : [value]
      return messages.filter(message => typeof message === 'string')
        .map(message => `${validationFieldLabels[field] || field}: ${message}`)
    })
    if (fieldErrors.length) return fieldErrors.join(' ')
  }
  return `HTTP ${status}`
}

// Como `jsonConError`, pero conserva code/status y el cuerpo del servidor en el
// Error — quien lo atrapa suele necesitar los datos que acompañan al código
// (p. ej. `candidatos` en un 409 cliente_similar).
const jsonConCodigo = async (r) => {
  if (!r.ok) {
    const body = await r.json().catch(() => null)
    const err = new Error(apiErrorMessage(body, r.status))
    err.code = body?.code
    err.status = r.status
    err.body = body
    throw err
  }
  return r.json()
}

// Versiones por recurso para el polling barato (ver lib/useSyncPolling.js)
export const getSync = () =>
  apiFetch(`${BASE}/sync/`).then(json)

export const getPapeles = () =>
  apiFetch(`${BASE}/papel/`).then(json)

export const getClientes = (q = '') =>
  apiFetch(`${BASE}/clientes/?search=${encodeURIComponent(q)}`).then(json)

export const getCliente = (id) =>
  apiFetch(`${BASE}/clientes/${id}/`).then(json)

// Responde 409 { code: 'cliente_similar', candidatos } si el nombre se parece a
// uno existente; reintentar con `confirmar_nuevo: true` para crearlo igual.
// Ver crearClienteConGuard en lib/clienteDedup.js.
export const createCliente = (data) =>
  apiFetch(`${BASE}/clientes/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

export const updateCliente = (id, data) =>
  apiFetch(`${BASE}/clientes/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

// Listado de clientes con señales de re-engagement y finanzas
export const getClientesResumen = () =>
  apiFetch(`${BASE}/clientes/resumen/`).then(json)

// Perfil completo de un cliente: datos, finanzas e historial
export const getClientePerfil = (id) =>
  apiFetch(`${BASE}/clientes/${id}/perfil/`).then(json)

export const getCotizaciones = (params = '') =>
  apiFetch(`${BASE}/cotizaciones/${params}`).then(json)

export const getSiguienteNumeroCotizacion = () =>
  apiFetch(`${BASE}/cotizaciones/siguiente_numero/`).then(json)

export const getSiguienteNumeroDocumento = () =>
  apiFetch(`${BASE}/documentos/siguiente_numero/`).then(json)

export const getCotizacion = (id) =>
  apiFetch(`${BASE}/cotizaciones/${id}/`).then(json)

export const createCotizacion = (data) =>
  apiFetch(`${BASE}/cotizaciones/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

export const updateCotizacion = (id, data) =>
  apiFetch(`${BASE}/cotizaciones/${id}/`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

// Copia una cotización (con sus procesos) como borrador nuevo — mismo producto,
// condiciones distintas (p. ej. tarifa con o sin suministros del cliente)
export const duplicarCotizacion = (id) =>
  apiFetch(`${BASE}/cotizaciones/${id}/duplicar/`, {
    method: 'POST',
  }).then(json)

export const deleteCotizacion = (id) =>
  apiFetch(`${BASE}/cotizaciones/${id}/`, {
    method: 'DELETE',
  }).then(ok)

export const cambiarEstado = (id, estado) =>
  apiFetch(`${BASE}/cotizaciones/${id}/estado/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ estado }),
  }).then(json)

export const enviarCotizacion = (id, email, calc, extraEmails = [], opciones = null) =>
  apiFetch(`${BASE}/cotizaciones/${id}/enviar/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      extra_emails: extraEmails,
      proc_rows: (calc?.procRows || []).map(p => ({ nombre: p.nombre, costo: p.costo, detalle: p.detalle || '' })),
      costo_papel: calc?.costoPapel ?? 0,
      total_costos_op: (calc?.totalCostosOP ?? 0) + (calc?.totalCobrosDirectos ?? 0),
      valor_unitario: calc?.valorUnitarioDoc ?? calc?.valorUnitario ?? 0,
      valor_unitario_label: calc?.valorUnitarioLabel || 'Valor unitario',
      valor_total: calc?.valorTotal ?? 0,
      opciones: opciones || [],
    }),
  }).then(json)

export const pdfInterno = (id, calc, opciones = null) =>
  apiFetch(`${BASE}/cotizaciones/${id}/pdf_interno/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proc_rows: (calc?.procRows || []).map(p => ({ nombre: p.nombre, costo: p.costo, detalle: p.detalle || '' })),
      costo_papel: calc?.costoPapel ?? 0,
      total_costos_op: (calc?.totalCostosOP ?? 0) + (calc?.totalCobrosDirectos ?? 0),
      valor_unitario: calc?.valorUnitarioDoc ?? calc?.valorUnitario ?? 0,
      valor_unitario_label: calc?.valorUnitarioLabel || 'Valor unitario',
      valor_total: calc?.valorTotal ?? 0,
      opciones: opciones || [],
    }),
  })

export const getDocumentos = (params = '') =>
  apiFetch(`${BASE}/documentos/${params}`).then(json)

export const getDocumento = (id) =>
  apiFetch(`${BASE}/documentos/${id}/`).then(json)

export const createDocumento = (data) =>
  apiFetch(`${BASE}/documentos/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const updateDocumento = (id, data) =>
  apiFetch(`${BASE}/documentos/${id}/`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const deleteDocumento = (id) =>
  apiFetch(`${BASE}/documentos/${id}/`, {
    method: 'DELETE',
  }).then(ok)

export const pdfDocumento = (id) =>
  apiFetch(`${BASE}/documentos/${id}/pdf/`, {
    method: 'POST',
  })

export const enviarDocumento = (id, email, extraEmails = []) =>
  apiFetch(`${BASE}/documentos/${id}/enviar/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, extra_emails: extraEmails }),
  }).then(json)

// ─────────────── Órdenes de Producción ───────────────

export const getOrdenes = (params = '') =>
  apiFetch(`${BASE}/ordenes/${params}`).then(json)

// Como getOrdenes, pero trae todas las páginas: para listas que se
// buscan/reordenan completas en memoria (p. ej. la cola de troquel).
export const getOrdenesTodas = (params = '') =>
  fetchAllPages(`${BASE}/ordenes/${params}`)

export const getOrden = (id) =>
  apiFetch(`${BASE}/ordenes/${id}/`).then(json)

export const createOrden = (data) =>
  apiFetch(`${BASE}/ordenes/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const updateOrden = (id, data) =>
  apiFetch(`${BASE}/ordenes/${id}/`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const patchOrden = (id, data) =>
  apiFetch(`${BASE}/ordenes/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

export const deleteOrden = (id) =>
  apiFetch(`${BASE}/ordenes/${id}/`, {
    method: 'DELETE',
  }).then(ok)

export const getNextNumeroOrden = () =>
  apiFetch(`${BASE}/ordenes/next_numero/`).then(json)

export const crearOpDesdeCotizacion = (cotId, body) =>
  apiFetch(`${BASE}/cotizaciones/${cotId}/crear_op/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(json)

export const pdfOpAdmin = (id, calc, d) =>
  apiFetch(`${BASE}/ordenes/${id}/pdf_admin/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proc_rows: (calc?.procRows || []).map(p => ({ nombre: p.nombre, costo: p.costo, detalle: p.detalle || '' })),
      costo_papel: calc?.costoPapel ?? 0,
      total_costos_op: (calc?.totalCostosOP ?? 0) + (calc?.totalCobrosDirectos ?? 0),
      valor_unitario: calc?.valorUnitarioDoc ?? calc?.valorUnitario ?? 0,
      valor_unitario_label: calc?.valorUnitarioLabel || 'Valor unitario',
      valor_total: calc?.valorTotal ?? 0,
    }),
  })

export const pdfOpProduccion = (id, calc, papelReferencia = '') =>
  apiFetch(`${BASE}/ordenes/${id}/pdf_produccion/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proc_rows: (calc?.procRows || []).map(p => ({ nombre: p.nombre, detalle: p.detalleUnidades || '' })),
      unidades_por_pliego: calc?.unidadesPorPliego ?? '',
      tamanos_por_pliego: calc?.tamanosPorPliego ?? '',
      cavidades: calc?.cavidades ?? 1,
      pliegos_necesarios: calc?.pliegosNecesarios ?? '',
      papel_referencia: papelReferencia,
    }),
  })

export const toggleProcesoCompletado = (opId, procesoId, completado) =>
  apiFetch(`${BASE}/ordenes/${opId}/procesos/${procesoId}/completado/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ completado }),
  }).then(json)

// Reordena una cola: la posición en orden_ids es la prioridad (1 = primero)
export const setProcesoPrioridades = (procesoId, ordenIds) =>
  apiFetch(`${BASE}/ordenes/procesos/${procesoId}/prioridades/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orden_ids: ordenIds }),
  }).then(json)

// Cola de Troqueles por cliente: cada cliente es un bloque y sus OPs se
// conservan FIFO dentro de ese bloque.
export const setTroquelClientePrioridades = (clienteIds) =>
  apiFetch(`${BASE}/ordenes/procesos/troquel/prioridades-clientes/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cliente_ids: clienteIds }),
  }).then(json)

// Igual, pero para la cola de una estación de la cadena (numera todos los
// procesos que la estación cubre, no uno solo)
export const setEstacionPrioridades = (estacionId, ordenIds) =>
  apiFetch(`${BASE}/ordenes/estaciones/${estacionId}/prioridades/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orden_ids: ordenIds }),
  }).then(json)

// ─────────────── Remisiones ───────────────

export const getRemisiones = (params = '') =>
  apiFetch(`${BASE}/remisiones/${params}`).then(json)

export const getRemision = (id) =>
  apiFetch(`${BASE}/remisiones/${id}/`).then(json)

export const updateRemision = (id, data) =>
  apiFetch(`${BASE}/remisiones/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

// Anula la remisión (Admin): nunca se borra, conserva su número REM- (el
// consecutivo no pierde ninguno) y sus OPs vuelven a la cola de remisiones.
// 409 si está consolidada en otra o en una factura activa.
export const anularRemision = (id, motivo) =>
  apiFetch(`${BASE}/remisiones/${id}/anular/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ motivo: motivo || '' }),
  }).then(jsonConError)

// Desglose por concepto del troquel (mismos datos que van al PDF y al correo,
// ya formateados en COP)
export const getRemisionDesglose = (id) =>
  apiFetch(`${BASE}/remisiones/${id}/desglose/`).then(json)

export const liquidarRemision = (id, email, extraEmails = []) =>
  apiFetch(`${BASE}/remisiones/${id}/liquidar/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, extra_emails: extraEmails }),
  }).then(json)

// tipo: 'cliente' (sin valores por ítem) | 'admin' (desglose interno de costos)
export const pdfRemision = (id, tipo = 'cliente') =>
  apiFetch(`${BASE}/remisiones/${id}/pdf/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tipo }),
  })

// Remisiones pendientes del mismo cliente que pueden fusionarse en esta
export const getRemisionesImportables = (id) =>
  apiFetch(`${BASE}/remisiones/${id}/importables/`).then(json)

// Fusiona los ítems de las remisiones origen (mismo cliente, pendientes) en esta
export const importarRemisiones = (id, remisionIds) =>
  apiFetch(`${BASE}/remisiones/${id}/importar/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remision_ids: remisionIds }),
  }).then(json)

// ─────────────── Registros de máquina (Troqueles / Guillotina) ───────────────

export const getRegistrosMaquina = (params = '') =>
  apiFetch(`${BASE}/registros-maquina/${params}`).then(json)

export const createRegistroMaquina = (data) =>
  apiFetch(`${BASE}/registros-maquina/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

// ─────────────── Troqueles: modelo, formato de cuchillas, costos ───────────────

// OP sanitizada para el Operador (sin dinero; incluye cliente).
// incluir_remisionadas: sin él la OP desaparece del queryset al crearse su remisión (404).
export const getOrdenProduccion = (id) =>
  apiFetch(`${BASE}/ordenes/${id}/produccion/?incluir_remisionadas=1`).then(json)

// El Operador (o Admin) edita referencia / fecha_entrega / cliente de la OP.
// Cada cambio queda auditado server-side (quién / cuándo / antes → después).
export const editarCamposOrden = (id, data) =>
  apiFetch(`${BASE}/ordenes/${id}/editar-campos/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

// Historial de auditoría de la OP (Admin).
export const getOrdenCambios = (id) =>
  apiFetch(`${BASE}/ordenes/${id}/cambios/`).then(json)

// El Operador (o Admin) envía la remisión de la OP al cliente + contaduría.
// email opcional: reemplaza el correo registrado del cliente.
export const enviarRemisionOperador = (opId, email = '') =>
  apiFetch(`${BASE}/ordenes/${opId}/enviar_remision/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  }).then(jsonConCodigo)

// Descarga el PDF cliente de la remisión de la OP (Operador); 409 si faltan precios.
// Devuelve el Response crudo: el caller decide entre blob (ok) y json de error.
export const pdfRemisionOperador = (opId) =>
  apiFetch(`${BASE}/ordenes/${opId}/remision_pdf/`, { method: 'POST' })

// Solicitudes de envío de remisión bloqueadas por falta de precios (Admin)
export const getRemisionesSolicitadas = () =>
  apiFetch(`${BASE}/ordenes/remisiones_solicitadas/`).then(json)

// OPs de troquel pendientes de remisionar (aún sin remisión generada), sin dinero.
// El front agrupa por cliente y filtra en memoria.
export const getRemisionablesOperador = () =>
  apiFetch(`${BASE}/ordenes/remisionables_operador/`).then(jsonConError)

// No es un delete: solo saca la OP de la cola de remisionables del Operador;
// sigue intacta y a cargo del Admin de ahí en adelante.
export const descartarRemisionableOperador = (ordenId) =>
  apiFetch(`${BASE}/ordenes/descartar_remisionable_operador/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orden_id: ordenId }),
  }).then(jsonConCodigo)

// Historial de remisiones ya generadas por el Operador, sin dinero.
export const getRemisionesGeneradasOperador = () =>
  apiFetch(`${BASE}/ordenes/remisiones_generadas_operador/`).then(jsonConError)

// Deshace una remisión generada: sus OPs vuelven a la cola de remisionables.
export const devolverRemisionOperador = (remisionId) =>
  apiFetch(`${BASE}/ordenes/devolver_remision_operador/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remision_id: remisionId }),
  }).then(jsonConCodigo)

// OPs de la cadena (impresora/laminadora/barnizadora/troqueladora) ya completas
// y pendientes de remisionar. No incluye troquel (ver getRemisionablesOperador).
export const getRemisionablesProduccion = () =>
  apiFetch(`${BASE}/ordenes/remisionables_produccion/`).then(json)

// Crea/consolida una remisión del Operador a partir de varias OP del mismo cliente.
// Devuelve { remision_id, remision_numero }.
// `datos`: what was typed in the preview for the remisión itself —
// { observacion_impresa, direccion, ciudad } — printed on its PDF.
export const consolidarRemisionOperador = (ordenIds, datos = {}) =>
  apiFetch(`${BASE}/ordenes/consolidar_remision_operador/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...datos, orden_ids: ordenIds }),
  }).then(jsonConCodigo)

// Producción › Remisiones (página central): troqueles + producción en una sola
// cola, cada fila con `tipo` ('troquel' | 'produccion').
export const getRemisionablesCentral = () =>
  apiFetch(`${BASE}/ordenes/remisionables_central/`).then(jsonConError)

// Lo que llevaría el PDF de la remisión de estas OPs, sin generar nada.
// Mismos errores que consolidarRemisionOperador.
export const previsualizarRemisionOperador = (ordenIds, datos = {}) =>
  apiFetch(`${BASE}/ordenes/previsualizar_remision_operador/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...datos, orden_ids: ordenIds }),
  }).then(jsonConCodigo)

// Corrections typed on the remisión preview, written to the die form /
// station record / OP they come from (audited server-side).
// cambios: [{ tipo: 'consumo'|'desperdicio'|'troquel_observaciones'|'registro'|'op'|'complementario', ... }]
export const editarDesdeRemision = (ordenId, cambios) =>
  apiFetch(`${BASE}/ordenes/editar_desde_remision/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orden_id: ordenId, cambios }),
  }).then(jsonConCodigo)

// Descarga el PDF de remisión del Operador (consumo en cm + firma del cliente).
// Devuelve el Response crudo: el caller decide entre blob (ok) y json de error.
export const pdfRemisionOperadorConsolidada = (remisionId) =>
  apiFetch(`${BASE}/ordenes/remision_operador_pdf/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remision_id: remisionId }),
  })

// Generates the remisión for these OPs and its PDF as one step. The REM-
// number is only taken when the PDF is produced; if the PDF fails, the
// remisión is handed back to the queue (no number, nothing in Historial) and
// this throws. Returns { remisionId, numero, blob, filename }.
export const generarRemisionConPdf = async (ordenIds, datos = {}) => {
  const { remision_id: remisionId } = await consolidarRemisionOperador(ordenIds, datos)
  let error
  try {
    const r = await pdfRemisionOperadorConsolidada(remisionId)
    if (r.ok) {
      const filename = (r.headers.get('Content-Disposition') || '').match(/filename="(.+?)"/)?.[1] || ''
      const numero = filename.match(/REM-\d+/)?.[0] || ''
      return { remisionId, numero, blob: await r.blob(), filename: filename || `Remision_${numero || remisionId}.pdf` }
    }
    const body = await r.json().catch(() => null)
    error = new Error(body?.error || `HTTP ${r.status}`)
  } catch (e) {
    error = e
  }
  await devolverRemisionOperador(remisionId).catch(() => null)
  throw new Error(`No se generó la remisión: falló el PDF (${error?.message || 'error'}). Intenta de nuevo.`)
}

export const buscarOrdenPorNumero = (numero) =>
  apiFetch(`${BASE}/ordenes/buscar/?numero=${encodeURIComponent(numero)}`).then(json)

// Lista de OPs con proceso pendiente, ordenadas por fecha de entrega asc (Operador)
export const getOrdenesPendientes = (proceso = 'troquel') =>
  apiFetch(`${BASE}/ordenes/produccion_pendientes/?proceso=${encodeURIComponent(proceso)}`).then(json)

// ─────────────── Cadena de producción (4 estaciones de máquina) ───────────────
// La cola de cada estación ya viene filtrada por el backend: una OP solo aparece
// cuando le llega su turno (ver back/cotizaciones/chain.py).
export const getOrdenesEstacion = (estacion) =>
  apiFetch(`${BASE}/ordenes/produccion_pendientes/?estacion=${encodeURIComponent(estacion)}`).then(json)

export const getRegistrosProceso = (params = '') =>
  apiFetch(`${BASE}/registros-proceso/${params}`).then(json)

// jsonConCodigo: los 409 `cantidad_faltante` / `fuera_de_orden` traen `code`,
// y el formulario decide qué hacer según cuál sea.
export const createRegistroProceso = (data) =>
  apiFetch(`${BASE}/registros-proceso/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

// Free record: no OP yet — the backend creates one (origen=registro_libre)
// with { cliente, referencia, estacion, proceso_id, cantidad_realizada,
// procesos_adicionales, ...station fields }.
export const createRegistroLibre = (data) =>
  apiFetch(`${BASE}/registros-proceso/libre/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConCodigo)

export const anularRegistroProceso = (id) =>
  apiFetch(`${BASE}/registros-proceso/${id}/anular/`, { method: 'POST' }).then(jsonConError)

// Admin: fija el monto a cobrar por un registro puntual de la cadena.
// Jefe de producción: corrige los datos de trabajo de un registro ya enviado
// (el backend ignora orden/estación/proceso y el dinero para él).
export const updateRegistroProceso = (id, data) =>
  apiFetch(`${BASE}/registros-proceso/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConError)

// ─────────────── Notificaciones (solo Admin) ───────────────
export const getNotificaciones = (params = '') =>
  apiFetch(`${BASE}/notificaciones/${params}`).then(json)

export const leerNotificacion = (id) =>
  apiFetch(`${BASE}/notificaciones/${id}/leer/`, { method: 'POST' }).then(json)

export const marcarNotificacionesLeidas = () =>
  apiFetch(`${BASE}/notificaciones/marcar_todas_leidas/`, { method: 'POST' }).then(json)

// Costos de troquel (solo Admin): líneas sembradas del formato de cuchillas
export const getTroquelCostos = (id) =>
  apiFetch(`${BASE}/ordenes/${id}/troquel_costos/`).then(json)

export const saveTroquelCostos = (id, items) =>
  apiFetch(`${BASE}/ordenes/${id}/troquel_costos/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  }).then(json)

// Precios de troquel por cliente (solo Admin): defaults por concepto (price_key → precio)
export const getClientePreciosTroquel = (id) =>
  apiFetch(`${BASE}/clientes/${id}/precios_troquel/`).then(json)

export const saveClientePreciosTroquel = (id, precios) =>
  apiFetch(`${BASE}/clientes/${id}/precios_troquel/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ precios }),
  }).then(json)

// Modelo del troquel (Admin)
export const getTroquelModelo = (ordenId) =>
  apiFetch(`${BASE}/troquel-modelos/?orden=${ordenId}`).then(json)

// formData: FormData con archivo + campos. Sin Content-Type manual (boundary automático).
export const saveTroquelModelo = (id, formData) =>
  apiFetch(`${BASE}/troquel-modelos/${id ? id + '/' : ''}`, {
    method: id ? 'PATCH' : 'POST',
    body: formData,
  }).then(json)

// Formato de cuchillas
export const getFormatosCuchillas = (ordenId) =>
  apiFetch(`${BASE}/formatos-cuchillas/?orden=${ordenId}`).then(json)

// Historial paginado (50 por página en el servidor). Devuelve { count, next, previous, results }.
const pageQuery = (page, search) => {
  const qs = new URLSearchParams({ page: String(page || 1), page_size: '20' })
  if (search && search.trim()) qs.set('search', search.trim())
  return qs.toString()
}

export const getFormatosCuchillasPagina = (page = 1, search = '') =>
  apiFetch(`${BASE}/formatos-cuchillas/?${pageQuery(page, search)}`).then(jsonConError)

export const getRemisionesGeneradasOperadorPagina = (page = 1, search = '') =>
  apiFetch(`${BASE}/ordenes/remisiones_generadas_operador/?${pageQuery(page, search)}`).then(jsonConError)

// Inventario de Troqueles: salidas de insumos de bodega (operador y hora los pone el servidor).
export const getSalidasInventarioPagina = (page = 1, search = '') =>
  apiFetch(`${BASE}/salidas-inventario/?${pageQuery(page, search)}`).then(jsonConError)

export const createSalidaInventario = (data) =>
  apiFetch(`${BASE}/salidas-inventario/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConError)

export const createFormatoCuchillas = (data) =>
  apiFetch(`${BASE}/formatos-cuchillas/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

// Editar formato existente — Admin, o el Operador guardando avance / reenviando.
// El body acepta enviar:true para dar el troquel por terminado.
export const updateFormatoCuchillas = (id, data) =>
  apiFetch(`${BASE}/formatos-cuchillas/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(json)

// El Admin devuelve el troquel al Operador desde la remisión: la remisión de esa
// OP se elimina. Responde { …formato, remision_eliminada_id }.
export const devolverFormatoCuchillas = (id, motivo = '') =>
  apiFetch(`${BASE}/formatos-cuchillas/${id}/devolver/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ motivo }),
  }).then(jsonConError)

// El Operador cancela un formato enviado (→ borrador) para editarlo
export const cancelarEnvioFormato = (id) =>
  apiFetch(`${BASE}/formatos-cuchillas/${id}/cancelar_envio/`, { method: 'POST' }).then(jsonConError)

// ─────────────── Facturación (contadora / Admin) ───────────────
// Filtros combinables: cliente, fecha, fecha_after, fecha_before, proceso,
// estado (solo historial), numero (solo historial). Ver facturacion_views.py.

const facturacionQuery = (filtros = {}) => {
  const qs = new URLSearchParams()
  Object.entries(filtros).forEach(([k, v]) => { if (v !== '' && v != null) qs.set(k, v) })
  const s = qs.toString()
  return s ? `?${s}` : ''
}

export const getFacturacionPendientes = (filtros) =>
  apiFetch(`${BASE}/facturas/pendientes/${facturacionQuery(filtros)}`).then(jsonConError)

export const getFacturas = (filtros) =>
  apiFetch(`${BASE}/facturas/${facturacionQuery(filtros)}`).then(jsonConError)

// Factura con los datos del cliente y el desglose completo de sus remisiones
export const getFactura = (id) =>
  apiFetch(`${BASE}/facturas/${id}/`).then(jsonConError)

export const createFactura = (data) =>
  apiFetch(`${BASE}/facturas/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConError)

export const updateFactura = (id, data) =>
  apiFetch(`${BASE}/facturas/${id}/`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }).then(jsonConError)

export const deleteFactura = (id) =>
  apiFetch(`${BASE}/facturas/${id}/`, { method: 'DELETE' }).then(jsonConError)

// Devuelve el Response crudo (blob para descargar).
export const pdfRemisionFacturacion = (remisionId) =>
  apiFetch(`${BASE}/facturas/remisiones/${remisionId}/pdf/`)
