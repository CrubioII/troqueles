"""Production follow-up for the commercial side (Cotizaciones › Producción).

Read-only view of how a quote that became a PO is going on the floor: which
of its processes are done, what quantity came out of each station and whether
the remisión was issued. It answers "will we make the date I promised?" —
so it carries quantities and dates, never station technical data (colors,
laminate type, knife format) and never money.
"""
from django.db.models import Exists, OuterRef, Prefetch

from . import chain
from .models import OpProceso, OrdenProduccion, RegistroProceso

# Processes outside the chain, with the label the commercial knows them by.
# Chain labels come from chain.PROCESO_LABELS.
OTROS_LABELS = {
    "diseno": "Diseño",
    "muestra": "Muestra",
    "troquel": "Troquel",
    "estampado": "Estampado",
    "cliset": "Cliset",
    "repujado": "Repujado",
    "pegante": "Pegante",
    "terminado": "Terminado",
    "cajas": "Cajas de empaque",
    "envio": "Envío",
    "recogida": "Recogida",
}

# Display order: the way a job actually flows (prepress → chain → finishing).
ORDEN_PROCESOS = [
    "diseno", "muestra", "troquel",
    "corteInicial", "impresion", "laminado", "uvTotal", "uvParcial", "uvReserva",
    "estampado", "cliset", "troquelado", "repujado", "corteFinal",
    "pegante", "terminado", "cajas", "envio", "recogida",
]
_POSICION = {p: i for i, p in enumerate(ORDEN_PROCESOS)}


def _es_otros(proceso_id):
    return proceso_id == "otros" or proceso_id.startswith("otros_")


def _label(proceso_id):
    return chain.PROCESO_LABELS.get(proceso_id) or OTROS_LABELS.get(proceso_id) or proceso_id


def pendientes_subquery():
    """Exists() of an active, countable process still open on the PO."""
    return Exists(
        OpProceso.objects.filter(orden=OuterRef("pk"), active=True, completado=False)
        .exclude(proceso_id="otros").exclude(proceso_id__startswith="otros_")
    )


def queryset():
    """POs born from a quote, with everything the payload reads prefetched."""
    return (
        OrdenProduccion.objects.filter(cotizacion__isnull=False)
        .select_related("cliente", "cotizacion", "remision")
        .prefetch_related(
            "procesos",
            Prefetch(
                "registros_proceso",
                queryset=RegistroProceso.objects.select_related("operador").order_by("-fecha_hora", "-id"),
            ),
        )
        .annotate(tiene_pendientes=pendientes_subquery())
    )


def _operador_nombre(user):
    if user is None:
        return ""
    return user.get_full_name() or user.username


def _proceso_payload(op, p, registros_por_proceso, en_turno):
    item = {
        "proceso_id": p.proceso_id,
        "label": _label(p.proceso_id),
        "completado": p.completado,
        "completado_en": p.completado_en.isoformat() if p.completado_en else None,
        "en_cadena": p.proceso_id in chain.CHAIN_PROCESOS,
        "estacion": None,
        # pendiente = waiting for an earlier step; en_turno = it's in that
        # station's queue right now; completado = done.
        "estado": "completado" if p.completado else ("en_turno" if en_turno else "pendiente"),
        "registro": None,
    }
    est = chain.PROCESO_A_ESTACION.get(p.proceso_id)
    if est:
        item["estacion"] = est["label"]
    reg = registros_por_proceso.get(p.proceso_id)
    if reg is not None and p.completado:
        item["registro"] = {
            "cantidad_realizada": reg.cantidad_realizada,
            "faltante": reg.faltante,
            "fecha_hora": reg.fecha_hora.isoformat(),
            "operador": _operador_nombre(reg.operador),
        }
    return item


def orden_payload(op):
    procesos = [p for p in op.procesos.all() if p.active and not _es_otros(p.proceso_id)]
    procesos.sort(key=lambda p: (_POSICION.get(p.proceso_id, len(ORDEN_PROCESOS)), p.proceso_id))

    # Records are prefetched newest first: the first one seen per process is
    # the one that closed it (voided records are deleted, not kept).
    registros_por_proceso = {}
    for r in op.registros_proceso.all():
        registros_por_proceso.setdefault(r.proceso_id, r)

    siguiente = chain.siguiente_estacion(op)
    en_turno_ids = set(siguiente["procesos"]) if siguiente else set()

    items = []
    for p in procesos:
        if p.proceso_id in chain.CHAIN_PROCESOS:
            en_turno = p.proceso_id in en_turno_ids
        else:
            # Outside the chain nothing blocks: if it's active and open, it's
            # someone's job right now.
            en_turno = True
        items.append(_proceso_payload(op, p, registros_por_proceso, en_turno))

    total = len(items)
    completados = sum(1 for i in items if i["completado"])

    # Latest quantity that came out of the chain: what is physically ready so far.
    ultima = None
    for i in items:
        if i["registro"] and (ultima is None or i["registro"]["fecha_hora"] > ultima["fecha_hora"]):
            ultima = {**i["registro"], "proceso": i["label"]}

    remision = getattr(op, "remision", None)
    remision_data = None
    if remision is not None and remision.numero and remision.estado != "anulada":
        remision_data = {
            "numero": remision.numero,
            "fecha": remision.fecha.isoformat() if remision.fecha else None,
            "estado": remision.estado,
        }

    if remision_data:
        estado = "remisionada"
    elif total and completados == total:
        estado = "terminada"
    elif completados:
        estado = "en_produccion"
    else:
        estado = "sin_iniciar"

    return {
        "id": op.id,
        "numero": op.numero,
        "cotizacion": op.cotizacion_id,
        "cotizacion_numero": op.cotizacion.numero if op.cotizacion_id else "",
        "cliente_nombre": op.cliente.nombre,
        "referencia": op.referencia,
        "fecha": op.fecha.isoformat() if op.fecha else None,
        "fecha_entrega": op.fecha_entrega.isoformat() if op.fecha_entrega else None,
        "cantidad": op.cantidad,
        "sobrante": op.sobrante,
        "estado": estado,
        "progreso": {"total": total, "completados": completados},
        "estacion_actual": siguiente["label"] if siguiente else None,
        "ultima_cantidad": ultima,
        "procesos": items,
        "remision": remision_data,
        "modificado": op.modificado.isoformat() if op.modificado else None,
    }
