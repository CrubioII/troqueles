import { getCotizacion, getPapeles, crearOpDesdeCotizacion } from '../api'
import { docToState, seedProcesosFromApi, buildDefaultProcesos, computeCalc } from './opQuoteShared'

// Convierte una COT aprobada en OP sin abrir el formulario (p. ej. desde el
// listado). crear_op recibe los valores efectivos del cálculo para congelarlos
// en la OP, así que se recalcula igual que en CotizacionEdit.handleCrearOp.
export async function crearOpDesdeCotizacionId(cotId) {
  const [cot, papelesResp] = await Promise.all([getCotizacion(cotId), getPapeles()])
  const papeles = papelesResp?.results || papelesResp
  const d = { ...docToState(cot, papeles, 'cot'), tipoCliente: 'final' }
  const procesos = cot.procesos?.length ? seedProcesosFromApi(cot.procesos) : buildDefaultProcesos()
  const calc = computeCalc(d, procesos)
  return crearOpDesdeCotizacion(cotId, {
    valor_unitario: Math.round(calc.valorUnitario || 0),
    valor_total: Math.round(calc.valorTotal || 0),
    total_costos: Math.round(calc.totalCostosOP || 0),
    costo_papel: Math.round(calc.costoPapel || 0),
  })
}
