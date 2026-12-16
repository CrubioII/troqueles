import { createCliente, getCliente } from '../api'
import { confirmar } from '../context/ConfirmContext'

export const sameClientName = (left, right) => {
  const normalize = value => (value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ')
  return !!normalize(left) && normalize(left) === normalize(right)
}

export const exactClientMatch = (name, clients) =>
  clients.find(client => sameClientName(name, client.nombre))

// El backend frena el alta de un cliente cuyo nombre se parece a uno que ya
// existe (409 cliente_similar, ver ClienteViewSet.create): un typo como
// "Prepensa Inalmega" junto a "Preprensa Inalmega" parte en dos la cola de
// remisiones, que agrupa por cliente_id y solo deja remisionar un cliente a la
// vez. Crear igual sigue siendo válido —hay nombres legítimamente parecidos—
// pero tiene que ser una decisión, no el efecto de no haber elegido la
// sugerencia.
//
// Si el nombre coincide con uno existente, usar ese cliente directamente.
// Para nombres solo parecidos, las pantallas de Admin piden una decisión; el
// modal de troquel resuelve ese caso con su propia interfaz.
export async function crearClienteConGuard(data) {
  try {
    return await createCliente(data)
  } catch (e) {
    if (e?.code !== 'cliente_similar') throw e
    const candidatos = e.body?.candidatos || []
    const exact = exactClientMatch(data.nombre, candidatos)
    if (exact) return getCliente(exact.id)
    const lista = candidatos.map(c => `  • ${c.nombre}`).join('\n')
    const unico = candidatos.length === 1
    const eleccion = await confirmar({
      title: 'Ya existe un cliente con un nombre casi igual',
      message: `${lista}\n\n` +
        (unico ? `Si es el mismo, usa «${candidatos[0].nombre}».` : 'Si es uno de estos, elígelo aquí mismo.') +
        `\n\n¿O crear «${data.nombre}» como un cliente aparte?`,
      confirmLabel: 'Crear cliente aparte',
      options: candidatos.map(c => ({ label: `Usar «${c.nombre}»`, value: { usar: c.id } })),
    })
    if (eleccion?.usar) return getCliente(eleccion.usar)
    if (eleccion !== true) {
      throw new Error('Elige el cliente existente o confirma crear uno aparte.')
    }
    return createCliente({ ...data, confirmar_nuevo: true })
  }
}
