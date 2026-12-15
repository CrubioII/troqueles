"""Trazabilidad de una OP: quién cambió qué y cuándo (filas OrdenCambio).

Todo lo que se edita alrededor de una OP pasa por aquí: los campos de la OP y
sus procesos (formulario del Admin o del Operador), el formato de cuchillas del
troquelador, los registros de estación (corrección / anulación), los precios
del troquel y las acciones sueltas (descartar de remisiones, devolver un
formato…). La pantalla de edición de cada uno muestra la lista debajo.

Cada fila lleva `dinero`: los cambios de precios, tarifas y condiciones
comerciales solo los ve el Admin — al Operador se le filtran (misma frontera
que OP_CAMPOS_DINERO en serializers.py).

Patrón de uso: `antes = snapshot_x(obj)` → guardar → `registrar_diff(op,
antes, snapshot_x(obj), user, origen)`. Solo se crean filas por lo que de
verdad cambió.
"""

import json
from decimal import Decimal

from . import chain
from .models import OpProceso, OrdenCambio

# Orígenes (dónde se hizo el cambio). "" = formulario de la OP.
ORIGEN_OP = ""
ORIGEN_FORMATO = "formato_cuchillas"
ORIGEN_REGISTRO = "registro_proceso"
ORIGEN_COSTOS_TROQUEL = "costos_troquel"
ORIGEN_REMISION = "remision"

ORIGEN_LABELS = {
    ORIGEN_OP: "Orden de producción",
    ORIGEN_FORMATO: "Formato de cuchillas",
    ORIGEN_REGISTRO: "Registro de estación",
    ORIGEN_COSTOS_TROQUEL: "Costos del troquel",
    ORIGEN_REMISION: "Remisión",
    "vista_previa_remision": "Vista previa de remisión",
}

# Debe coincidir con OP_CAMPOS_DINERO + OP_CAMPOS_COMERCIALES y
# PROCESO_EXTRAS_DINERO de serializers.py (se importan allí para no duplicar
# la fuente de verdad; aquí se resuelven tarde para evitar import circular).


def _campos_dinero_op():
    from .serializers import OP_CAMPOS_DINERO, OP_CAMPOS_COMERCIALES
    return set(OP_CAMPOS_DINERO) | set(OP_CAMPOS_COMERCIALES)


def _extras_dinero():
    from .serializers import PROCESO_EXTRAS_DINERO
    return PROCESO_EXTRAS_DINERO


def texto(valor):
    """Valor legible y estable para comparar y mostrar."""
    if valor is None:
        return ""
    if isinstance(valor, bool):
        return "Sí" if valor else "No"
    if isinstance(valor, (int, float, Decimal)):
        return f"{float(valor):g}"
    if isinstance(valor, (list, dict)):
        if not valor:
            return ""
        return json.dumps(valor, ensure_ascii=False, sort_keys=True, default=str)
    return str(valor)


def _usuario(user):
    return user if getattr(user, "is_authenticated", False) else None


def registrar_diff(orden, antes, despues, user, origen=ORIGEN_OP):
    """Crea una fila por cada clave cuyo valor cambió.

    antes/despues = {clave: (etiqueta, valor_texto, dinero)}. Una clave que
    solo existe en uno de los dos lados cuenta como cambio (p. ej. un proceso
    que se agregó). Devuelve las filas creadas.
    """
    filas = []
    for clave in list(antes) + [k for k in despues if k not in antes]:
        etq_a, val_a, din_a = antes.get(clave, (None, "", False))
        etq_d, val_d, din_d = despues.get(clave, (None, "", False))
        if val_a == val_d:
            continue
        filas.append(OrdenCambio(
            orden=orden,
            campo=clave[:80],
            etiqueta=(etq_d or etq_a or clave)[:120],
            valor_anterior=val_a,
            valor_nuevo=val_d,
            dinero=bool(din_a or din_d),
            origen=origen,
            usuario=_usuario(user),
        ))
    if filas:
        OrdenCambio.objects.bulk_create(filas)
    return filas


def registrar_evento(orden, etiqueta, user, detalle="", origen=ORIGEN_OP, dinero=False, campo="evento"):
    """Una acción puntual sin antes/después (crear, enviar, anular, descartar…)."""
    if orden is None:
        return None
    return OrdenCambio.objects.create(
        orden=orden,
        campo=campo[:80],
        etiqueta=etiqueta[:120],
        valor_anterior="",
        valor_nuevo=detalle or "",
        dinero=dinero,
        origen=origen,
        usuario=_usuario(user),
    )


# ── Orden de producción ─────────────────────────────────────────────────────

OP_LABELS = {
    "cliente": "Cliente",
    "referencia": "Referencia",
    "fecha": "Fecha",
    "fecha_entrega": "Fecha de entrega",
    "tamano": "Tamaño",
    "cantidad": "Cantidad",
    "sobrante": "Sobrante (tamaños)",
    "cavidades": "Cavidades",
    "tipo_cliente": "Tipo de cliente",
    "molde_ancho": "Molde · ancho",
    "molde_alto": "Molde · alto",
    "pliego_tipo": "Pliego",
    "pliego_w": "Pliego · ancho",
    "pliego_h": "Pliego · alto",
    "papel": "Papel",
    "papel_manual_nombre": "Papel (nombre manual)",
    "corte_inicial_active": "Corte inicial",
    "corte_final_active": "Corte final",
    "observaciones": "Observaciones",
    # Dinero / comerciales (solo Admin)
    "precio_pliego": "Precio del pliego",
    "costo_papel_override": "Costo del papel (manual)",
    "corte_inicial_precio": "Corte inicial · precio",
    "corte_final_precio": "Corte final · precio",
    "valor_unitario_override": "Valor unitario (manual)",
    "valor_total_override": "Valor total (manual)",
    "total_costos_override": "Total costos (manual)",
    "subtotal_override": "Subtotal (manual)",
    "margen": "Margen",
    "abono": "Abono",
    "condicion_pago": "Condición de pago",
    "condicion_custom": "Condición de pago (detalle)",
    "tipo_facturacion": "Tipo de facturación",
}

EXTRAS_LABELS = {
    "descripcion": "descripción",
    "tintas": "tintas",
    "tiro": "tiro",
    "retiro": "retiro",
    "tipo": "tipo",
    "cantidad": "cantidad",
}


def _valor_op(orden, campo):
    if campo == "cliente":
        return orden.cliente.nombre if orden.cliente_id else ""
    if campo == "papel":
        return str(orden.papel) if orden.papel_id else ""
    display = getattr(orden, f"get_{campo}_display", None)
    if display and getattr(orden, campo):
        return display()
    return texto(getattr(orden, campo))


def proceso_label(proceso_id):
    if proceso_id == "troquel":
        return "Troquel (modelo)"
    return chain.PROCESO_LABELS.get(proceso_id) or proceso_id


def snapshot_orden(orden):
    dinero = _campos_dinero_op()
    extras_dinero = _extras_dinero()
    snap = {
        campo: (etq, _valor_op(orden, campo), campo in dinero)
        for campo, etq in OP_LABELS.items()
    }
    # Consulta fresca: el queryset del viewset precarga `procesos`, y tras
    # recrearlos esa caché quedaría vieja.
    for p in OpProceso.objects.filter(orden=orden):
        nombre = proceso_label(p.proceso_id)
        base = f"proceso.{p.proceso_id}"
        snap[f"{base}.active"] = (f"Proceso {nombre}", "Activo" if p.active else "Inactivo", False)
        snap[f"{base}.costo"] = (f"{nombre} · costo", texto(p.costo), True)
        snap[f"{base}.costo_override"] = (f"{nombre} · costo manual", texto(p.costo_override), True)
        for k, v in (p.extras or {}).items():
            etq = EXTRAS_LABELS.get(k, k)
            snap[f"{base}.extras.{k}"] = (f"{nombre} · {etq}", texto(v), k in extras_dinero)
    return snap


# ── Formato de cuchillas ────────────────────────────────────────────────────

FORMATO_LABELS = {
    "cuchilla_cm": "Cuchilla (cm)",
    "cuchilla_tipo": "Cuchilla · tipo",
    "cuchilla_puntos": "Cuchilla · puntos",
    "grafa_cm": "Grafa (cm)",
    "grafa_puntos": "Grafa · puntos",
    "grafa_altura": "Grafa · altura",
    "medio_corte_cm": "Medio corte (cm)",
    "ch_cm": "CH (cm)",
    "ch_medida": "CH · medida",
    "sac_cm": "Sacabocados (cm)",
    "sac_medida": "Sacabocados · medida",
    "sac_cantidad": "Sacabocados · cantidad",
    "sacabocados": "Sacabocados",
    "perfo_cm": "Perforado (cm)",
    "perfo_medida": "Perforado · medida",
    "perforados": "Perforados",
    "desperdicio_cm": "Desperdicio (cm)",
    "madera": "Madera",
    "cauchos": "Cauchos",
    "gan": "Gan",
    "observaciones": "Observaciones del troquel",
    "textos_remision": "Textos de la remisión",
    "tiempo_encalado_min": "Tiempo encalado (min)",
    "tiempo_encuchillado_min": "Tiempo encuchillado (min)",
    "tiempo_encauchado_min": "Tiempo encauchado (min)",
    "estado": "Estado del formato",
    "devolucion_motivo": "Motivo de devolución",
}


def _filas_legibles(campo, filas):
    if not filas:
        return ""
    partes = []
    for f in filas:
        if not isinstance(f, dict):
            partes.append(str(f))
            continue
        if campo == "cauchos":
            partes.append(f"{f.get('tipo', '')} {texto(f.get('cm'))} cm")
        elif campo == "sacabocados":
            partes.append(f"#{f.get('medida', '')} × {texto(f.get('cantidad'))}")
        elif campo == "perforados":
            partes.append(f"{f.get('medida', '')} {texto(f.get('cm'))} cm")
        elif campo == "gan":
            detalle = f" ({f['detalle']})" if f.get("detalle") else ""
            partes.append(f"{f.get('tipo', '')}{detalle} × {texto(f.get('cantidad'))}")
        else:
            partes.append(texto(f))
    return "; ".join(partes)


def snapshot_formato(formato):
    snap = {}
    for campo, etq in FORMATO_LABELS.items():
        valor = getattr(formato, campo)
        if campo in ("cauchos", "sacabocados", "perforados", "gan"):
            val = _filas_legibles(campo, valor)
        else:
            display = getattr(formato, f"get_{campo}_display", None)
            val = display() if (display and valor) else texto(valor)
        snap[f"formato.{campo}"] = (etq, val, False)
    return snap


# ── Registro de estación ────────────────────────────────────────────────────

REGISTRO_LABELS = {
    "cantidad_realizada": "Cantidad realizada",
    "tamano": "Tamaño",
    "tamano_otro": "Tamaño (otro)",
    "tiro_active": "Tiro",
    "tiro_colores_num": "Tiro · tintas",
    "tiro_colores_desc": "Tiro · colores",
    "retiro_active": "Retiro",
    "retiro_colores_num": "Retiro · tintas",
    "retiro_colores_desc": "Retiro · colores",
    "tipo_laminado": "Tipo de laminado",
    "tipo_metalizado": "Metalizado",
    "tipo_metalizado_otro": "Metalizado (otro)",
    "tipo_trabajo": "Tipo de trabajo",
    "tipo_trabajo_otro": "Tipo de trabajo (otro)",
    "material": "Material",
    "observaciones": "Observaciones",
    "monto_cobrado": "Monto cobrado",
}


def registro_nombre(registro):
    est = chain.ESTACION_POR_ID.get(registro.estacion)
    estacion = est["label"] if est else registro.estacion
    proceso = chain.PROCESO_LABELS.get(registro.proceso_id, registro.proceso_id)
    return estacion if proceso == estacion else f"{estacion} · {proceso}"


def snapshot_registro(registro):
    nombre = registro_nombre(registro)
    snap = {}
    for campo, etq in REGISTRO_LABELS.items():
        if not hasattr(registro, campo):
            continue
        valor = getattr(registro, campo)
        display = getattr(registro, f"get_{campo}_display", None)
        val = display() if (display and valor) else texto(valor)
        snap[f"registro.{registro.pk}.{campo}"] = (f"{nombre} · {etq}", val, campo == "monto_cobrado")
    return snap


# ── Costos del troquel (solo Admin) ─────────────────────────────────────────

def snapshot_costos_troquel(items):
    snap = {}
    for i in items or []:
        key = str(i.get("key") or "")
        concepto = " ".join(x for x in (i.get("concepto"), i.get("detalle")) if x) or key
        val = f"{texto(i.get('cantidad'))} × {texto(i.get('precio'))}"
        snap[f"troquel_costo.{key}"] = (f"Troquel · {concepto}", val, True)
    return snap
