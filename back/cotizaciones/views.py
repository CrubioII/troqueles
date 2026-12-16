import base64
import datetime
import os
import re
import threading
import traceback
from decimal import Decimal
from rest_framework import viewsets, filters, mixins
from rest_framework.decorators import action
from rest_framework.parsers import MultiPartParser, FormParser, JSONParser
from rest_framework.response import Response
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from django.core.mail import EmailMessage
from django.db import connection, transaction
from django.db.models import Exists, F, Max, OuterRef, ProtectedError, Q, Subquery, Sum
from django.db.models.functions import Length
from django.http import HttpResponse
from django.template.loader import render_to_string
from django.conf import settings
from django.utils import timezone
from django.utils.dateparse import parse_date
from weasyprint import HTML as WeasyprintHTML


_LOGO_PATH = os.path.join(settings.BASE_DIR, "cotizaciones", "static", "cotizaciones", "logo.png")

# Pre-warm WeasyPrint font engine so the first real PDF request isn't slow
def _warmup_weasyprint():
    try:
        WeasyprintHTML(string="<p>warmup</p>").write_pdf()
    except Exception:
        pass

threading.Thread(target=_warmup_weasyprint, daemon=True).start()


def _logo_data_uri():
    try:
        with open(_LOGO_PATH, "rb") as f:
            return "data:image/png;base64," + base64.b64encode(f.read()).decode()
    except Exception:
        return ""


# Firma de los PDF de cotización: la del usuario que genera el documento.
# Nombre = nombre completo del usuario (Django admin › Usuarios); mientras no
# esté cargado, estos usuarios conocidos firman con su nombre por el username.
FIRMA_EMAIL = "comercial@troquelesink.com"
FIRMA_TELEFONOS = ["316-320-0207", "317-825-6778"]
_FIRMANTES_POR_USUARIO = {
    "jessica": "Jessica Morales Holguín",
    "catalina": "Catalina Martínez",
}


def _firma_ctx(user):
    nombre = ""
    if user is not None and getattr(user, "is_authenticated", False):
        nombre = (user.get_full_name() or "").strip()
        if not nombre:
            username = (user.username or "").lower()
            nombre = next((n for clave, n in _FIRMANTES_POR_USUARIO.items() if clave in username), "")
            nombre = nombre or user.username
    return {"nombre": nombre, "email": FIRMA_EMAIL, "telefonos": FIRMA_TELEFONOS}


def _fmt_opcion_cot(o):
    """Formatea un bloque de opción de cobro (payload del front) para los templates."""
    return {
        "titulo": str(o.get("titulo", ""))[:80],
        "proc_rows": [
            {"nombre": p.get("nombre", ""), "costo": _fmt_cop(p.get("costo", 0)), "detalle": str(p.get("detalle", ""))[:120]}
            for p in o.get("proc_rows", [])
        ],
        "costo_papel": _fmt_cop(o.get("costo_papel", 0)),
        "mostrar_papel": float(o.get("costo_papel", 0) or 0) > 0,
        "total_costos_op": _fmt_cop(o.get("total_costos_op", 0)),
        "valor_unitario": _fmt_cop(o.get("valor_unitario", 0)),
        "valor_unitario_label": str(o.get("valor_unitario_label", "") or "Valor unitario")[:40],
        "valor_total": _fmt_cop(o.get("valor_total", 0)),
    }


def _fmt_cop(n):
    try:
        return "$ {:,.0f}".format(float(n)).replace(",", ".")
    except Exception:
        return "$ 0"


def _fmt_num(n):
    """Número con separador de miles por puntos (sin símbolo de moneda)."""
    try:
        f = float(n)
    except Exception:
        return "0"
    if f == int(f):
        return "{:,.0f}".format(f).replace(",", ".")
    # decimales con coma, miles con punto (formato es-CO)
    return "{:,.2f}".format(f).replace(",", "X").replace(".", ",").replace("X", ".")

from .models import (
    Cliente, Papel, Cotizacion, DocumentoCliente, OrdenProduccion, OpProceso,
    RegistroMaquina, TroquelModelo, FormatoCuchillas,
    Remision, RemisionItem, RegistroProceso, Notificacion, OrdenCambio,
    SalidaInventario,
)
from .models import ORDEN_CAMPOS_AUDITADOS, orden_valor_legible, registrar_cambios_orden
from . import auditoria
from .models import clientes_similares
from .serializers import (
    ClienteSerializer,
    PapelSerializer,
    CotizacionSerializer,
    CotizacionListSerializer,
    DocumentoClienteSerializer,
    DocumentoClienteListSerializer,
    OrdenSerializer,
    OrdenListSerializer,
    OpProcesoSerializer,
    RegistroMaquinaSerializer,
    TroquelModeloSerializer,
    FormatoCuchillasSerializer,
    OrdenOperadorSerializer,
    OrdenCambioSerializer,
    RemisionableOperadorSerializer,
    RemisionGeneradaOperadorSerializer,
    RemisionSerializer,
    RemisionListSerializer,
    RegistroProcesoSerializer,
    NotificacionSerializer,
    OrdenEstacionSerializer,
    SalidaInventarioSerializer,
)
from .serializers import (
    _orden_progreso, _orden_valor_total_efectivo, _orden_valor_unitario_efectivo,
    _cantidad_esperada,
)
from . import chain
from . import seguimiento
from . import roles
from .troquel_prioridades import reordenar_cola_troquel_por_clientes


def _require_admin(request):
    if not request.user.is_staff:
        raise PermissionDenied("Solo administradores pueden realizar esta acción.")


def _require_corregir_registros(request):
    if not roles.puede_corregir_registros(request.user):
        raise PermissionDenied(
            "Solo el jefe de producción o el administrador pueden corregir registros ya enviados."
        )


def _require_cotizar(request):
    if not roles.puede_cotizar(request.user):
        raise PermissionDenied("No tienes acceso al módulo de Cotizaciones.")


def _require_estacion(request, estacion_id):
    if estacion_id not in roles.estaciones_permitidas(request.user):
        raise PermissionDenied("No tienes acceso a esta estación.")


def _require_troqueles(request):
    if not roles.puede_troqueles(request.user):
        raise PermissionDenied("No tienes acceso al módulo de Troqueles.")


def _require_remisiones_generales(request):
    if not roles.puede_remisiones_generales(request.user):
        raise PermissionDenied("No tienes acceso a las remisiones de producción.")


def _require_alguna_remision(request):
    if not roles.puede_alguna_remision(request.user):
        raise PermissionDenied("No tienes acceso a remisiones.")


CAUCHO_LABELS = dict(FormatoCuchillas.CAUCHO_TIPO_CHOICES)
CUCHILLA_TIPO_LABELS = dict(FormatoCuchillas.CUCHILLA_TIPO_CHOICES)
SAC_MEDIDA_LABELS = dict(FormatoCuchillas.SAC_MEDIDA_CHOICES)
GAN_LABELS = dict(FormatoCuchillas.GAN_TIPO_CHOICES)


def _build_costos_seed(formato, precios=None):
    """Líneas de costo derivadas de un formato de cuchillas (una por concepto con datos).

    Cada línea lleva una `price_key` estable por concepto (para los cauchos,
    `caucho:{tipo}`; para la cuchilla, `cuchilla:{tipo}`; para el resto, su propio
    `key`). `precios` es el mapa de precios por cliente (price_key → precio); cuando
    trae un valor > 0 se usa como precio inicial en vez de 0.
    """
    precios = precios or {}
    lines = []

    def add(key, concepto, detalle, unidad, cantidad, price_key=None):
        pk = price_key or key
        lines.append({
            "key": key, "price_key": pk, "concepto": concepto, "detalle": detalle or "",
            "unidad": unidad, "cantidad": float(cantidad or 0),
            "precio": float(precios.get(pk) or 0),
        })

    for idx, fila in enumerate(formato.cauchos or []):
        tipo = fila.get("tipo") or ""
        cm = float(fila.get("cm") or 0)
        if cm > 0:
            add(f"caucho-{idx}", CAUCHO_LABELS.get(tipo, tipo or "Caucho"), "", "cm", cm,
                price_key=f"caucho:{tipo}" if tipo else "caucho")
    # Cuchilla y desperdicio se cobran juntos: una sola línea con el total,
    # desglosando en el detalle cuánto corresponde a cada uno.
    cuchilla_cm = float(formato.cuchilla_cm or 0)
    desperdicio_cm = float(formato.desperdicio_cm or 0)
    if cuchilla_cm > 0 or desperdicio_cm > 0:
        # Doble bisel y Bohler se cobran distinto: cada tipo tiene su price_key.
        # Los formatos sin tipo (previos al campo) conservan la key histórica.
        tipo = formato.cuchilla_tipo
        partes = []
        if tipo:
            partes.append(CUCHILLA_TIPO_LABELS.get(tipo, tipo))
        if formato.cuchilla_puntos:
            partes.append(f"{formato.cuchilla_puntos} puntos")
        partes.append(f"{cuchilla_cm:g} cm + {desperdicio_cm:g} cm desperdicio")
        add("cuchilla", "Cuchilla", " · ".join(partes), "cm", cuchilla_cm + desperdicio_cm,
            price_key=f"cuchilla:{tipo}" if tipo else "cuchilla")
    if float(formato.grafa_cm or 0) > 0:
        partes = []
        if formato.grafa_puntos:
            partes.append(f"{formato.grafa_puntos} puntos")
        if formato.grafa_altura:
            partes.append(f"altura {formato.grafa_altura} mm")
        add("grafa", "Grafa", " · ".join(partes), "cm", formato.grafa_cm)
    if float(formato.medio_corte_cm or 0) > 0:
        add("medio_corte", "Medio corte", "", "cm", formato.medio_corte_cm)
    if float(formato.ch_cm or 0) > 0:
        add("ch", "CH", formato.ch_medida, "cm", formato.ch_cm)
    sacabocados = formato.sacabocados or []
    if sacabocados:
        for idx, fila in enumerate(sacabocados):
            medida = fila.get("medida") or ""
            cantidad = float(fila.get("cantidad") or 0)
            if cantidad > 0:
                add(f"sacabocados-{idx}", "Sacabocados", SAC_MEDIDA_LABELS.get(medida, medida), "und", cantidad,
                    price_key=f"sacabocados:{medida}" if medida else "sacabocados")
    elif float(formato.sac_cm or 0) > 0:  # legacy: sacabocados en cm
        add("sacabocados", "Sacabocados", formato.sac_medida, "cm", formato.sac_cm)
    elif formato.sac_medida or float(formato.sac_cantidad or 0) > 0:
        add("sacabocados", "Sacabocados", formato.get_sac_medida_display(), "und", formato.sac_cantidad)
    if formato.perforados:
        for idx, fila in enumerate(formato.perforados):
            medida = fila.get("medida") or ""
            cm = float(fila.get("cm") or 0)
            if cm > 0:
                add(f"perforaciones-{idx}", "Perforado", medida, "cm", cm,
                    price_key=f"perforaciones:{medida}" if medida else "perforaciones")
    elif float(formato.perfo_cm or 0) > 0:
        add("perforaciones", "Perforado", formato.perfo_medida, "cm", formato.perfo_cm)
    gan = formato.gan or []
    if gan:
        for idx, fila in enumerate(gan):
            tipo = fila.get("tipo") or ""
            cantidad = float(fila.get("cantidad") or 0)
            if cantidad > 0:
                detalle = (fila.get("detalle") or "").strip() if tipo == "otros" else ""
                label = GAN_LABELS.get(tipo, tipo or "Gan")
                if detalle:
                    label = f"{label}: {detalle}"
                add(f"gan-{idx}", label, "", "und", cantidad,
                    price_key=f"gan:{tipo}" if tipo else "gan")
    elif (formato.gan_legacy or "").strip():
        add("gan", "Gan", formato.gan_legacy.strip(), "und", 0)
    return lines


def _sync_troquel_costos(op):
    """Re-siembra costos_items desde el último formato no-borrador, conservando
    los precios ya ingresados por el Admin (y cantidad/precio del gan)."""
    formato = op.formatos_cuchillas.exclude(estado="borrador").order_by("-fecha_hora").first()
    if not formato:
        return None
    modelo, _ = TroquelModelo.objects.get_or_create(orden=op)
    prev = {item.get("key"): item for item in (modelo.costos_items or [])}
    prev_caucho_precio = {}
    prev_sac_precio = {}
    prev_perfo_precio = {}
    prev_gan_precio = {}
    for item in (modelo.costos_items or []):
        if str(item.get("key", "")).startswith("caucho-") and float(item.get("precio") or 0) > 0:
            prev_caucho_precio.setdefault(item.get("concepto"), item.get("precio"))
        if str(item.get("key", "")).startswith("sacabocados-") and float(item.get("precio") or 0) > 0:
            # A diferencia del caucho, el concepto de sacabocados es genérico ("Sacabocados")
            # para toda medida — hay que distinguir por price_key (que sí lleva la medida).
            prev_sac_precio.setdefault(item.get("price_key"), item.get("precio"))
        if str(item.get("key", "")).startswith("perforaciones") and float(item.get("precio") or 0) > 0:
            prev_perfo_precio.setdefault(
                f"perforaciones:{item.get('detalle')}" if item.get("key") == "perforaciones"
                else item.get("price_key"), item.get("precio")
            )
        if str(item.get("key", "")).startswith("gan-") and float(item.get("precio") or 0) > 0:
            prev_gan_precio.setdefault(item.get("concepto"), item.get("precio"))
    # Precios por defecto del cliente (rellenan las líneas que el Admin no fijó).
    precios = (op.cliente.precios_troquel or {}) if op.cliente_id else {}
    seed = _build_costos_seed(formato, precios)
    for line in seed:
        old = prev.get(line["key"])
        # El precio pertenece a la price_key: si el Operador cambió el concepto
        # (p.ej. la cuchilla pasó de doble bisel a Bohler) el precio anterior ya no
        # aplica. Los items viejos sin price_key conservan el comportamiento previo.
        if old and old.get("price_key") and old["price_key"] != line["price_key"]:
            old = None
        if old:
            # Precio por-OP escrito a mano manda; si es 0, conserva el default del cliente.
            line["precio"] = old.get("precio") or line["precio"]
            if line["key"] == "gan":
                line["cantidad"] = old.get("cantidad") or line["cantidad"]
        # Precio previo del mismo tipo de caucho; si no hay, conserva el default del cliente.
        if line["key"].startswith("caucho-") and not float(line["precio"] or 0):
            line["precio"] = prev_caucho_precio.get(line["concepto"]) or line["precio"]
        # Precio previo de la misma medida de sacabocados; si no hay, conserva el default del cliente.
        if line["key"].startswith("sacabocados-") and not float(line["precio"] or 0):
            line["precio"] = prev_sac_precio.get(line["concepto"]) or line["precio"]
        if line["key"].startswith("perforaciones-") and not float(line["precio"] or 0):
            line["precio"] = prev_perfo_precio.get(line["price_key"]) or precios.get("perforaciones") or line["precio"]
        # Precio previo del mismo tipo de gan; si no hay, conserva el default del cliente.
        if line["key"].startswith("gan-") and not float(line["precio"] or 0):
            line["precio"] = prev_gan_precio.get(line["concepto"]) or line["precio"]
    modelo.costos_items = seed
    modelo.save(update_fields=["costos_items", "modificado"])
    _aplicar_costo_troquel(op, _costos_items_total(seed))
    return modelo


def _costos_items_total(items):
    return round(sum(
        float(i.get("cantidad") or 0) * float(i.get("precio") or 0) for i in (items or [])
    ), 2)


def _troquel_costos_total(op):
    # Consulta directa (no la relación cacheada): el modelo puede haberse
    # creado/actualizado por _sync_troquel_costos en este mismo request.
    modelo = TroquelModelo.objects.filter(orden=op).first()
    return _costos_items_total(modelo.costos_items) if modelo else 0


def _troquel_costos_incompletos(op):
    """True si al troquel le faltan precios: no hay modelo/costos, o alguna línea
    con cantidad > 0 quedó en precio 0 (concepto sin cotizar)."""
    modelo = TroquelModelo.objects.filter(orden=op).first()
    items = (modelo.costos_items if modelo else None) or []
    if not items:
        return True
    return any(
        float(i.get("cantidad") or 0) > 0 and float(i.get("precio") or 0) <= 0
        for i in items
    )


def _registrar_formato_cuchillas(formato):
    """Da por bueno el formato que el Operador acaba de enviar: completa el
    proceso troquel de la OP, siembra costos si faltan y dispara la creación de
    la remisión.

    No hay cola de aprobación: el Admin pone los precios sobre la remisión y,
    si el formato está mal, lo devuelve al Operador desde ahí.
    """
    formato.estado = "aprobado"
    formato.devolucion_motivo = ""
    formato.save(update_fields=["estado", "devolucion_motivo"])
    if formato.orden_id:
        formato.orden.procesos.filter(proceso_id="troquel").update(
            completado=True, completado_en=timezone.now()
        )
        # Bootstrap defensivo: si aún no hay líneas de costo, siémbralas.
        # No re-sincroniza si existen, para no pisar ediciones del Admin.
        modelo = TroquelModelo.objects.filter(orden=formato.orden).first()
        if not modelo or not modelo.costos_items:
            _sync_troquel_costos(formato.orden)
        _maybe_crear_remision(formato.orden)


def _reabrir_troquel(formato, motivo="", revisor=None):
    """Devuelve el troquel al Operador: el formato queda devuelto, el proceso
    vuelve a pendiente y reaparece en su cola.

    El llamador ya se encargó de la remisión (ver `_borrar_remision_de_op`).
    """
    formato.estado = "devuelto"
    formato.devolucion_motivo = (motivo or "").strip()[:300]
    formato.revisado_por = revisor
    formato.revisado_en = timezone.now() if revisor else None
    formato.save(update_fields=["estado", "devolucion_motivo", "revisado_por", "revisado_en"])
    if formato.orden_id:
        formato.orden.procesos.filter(proceso_id="troquel").update(
            completado=False, completado_en=None
        )


def _error_facturada(*remisiones):
    """Error message if any of these remissions is on an active invoice
    (Facturación). Deleting, merging or undoing it would leave the accountant's
    invoice pointing at a document that no longer matches."""
    for rem in remisiones:
        factura = rem.factura_activa() if rem is not None and rem.pk else None
        if factura:
            nombre = f"La remisión {rem.numero}" if rem.numero else "La remisión"
            return (
                f"{nombre} ya está en la factura {factura.codigo}. "
                "Para cambiarla, contabilidad debe cancelar esa factura primero."
            )
    return None


def _error_op_facturada(*ops):
    """Error message if any of these OPs was invoiced straight from its quote
    (Facturación bills it before its remission). Its remission must then
    stay on its own: merged into another, the other OPs' items would ride on a
    document whose OP is already billed."""
    for op in ops:
        factura = op.factura_activa() if op is not None and op.pk else None
        if factura:
            return (
                f"La OP {op.numero} ya está en la factura {factura.codigo}; "
                "su remisión no se puede fusionar con otras."
            )
    return None


# Remissions created before this moment may be delivered without a
# generada_en/enviada_en stamp (see remisiones_generadas_operador).
HISTORIAL_TROQUEL_LEGACY_HASTA = datetime.datetime(2026, 9, 12, tzinfo=datetime.timezone.utc)


def _retirar_remision(rem, user=None, motivo=""):
    """Undo a remission without ever losing a consecutive number.

    Issued (has its REM- number) → it is voided (`Remision.anular`): it keeps
    the number, the items and the client, and frees its OP. Never issued (the
    automatic draft created when the OP hits 100%) → there is no number to
    lose, so the draft is simply discarded. If it grouped others, they get
    their own remission back first.
    """
    with transaction.atomic():
        if rem.remisiones_consolidadas.exists():
            _desconsolidar_remision(rem)
        if rem.numero:
            rem.anular(user, motivo)
        else:
            rem.items.all().delete()
            rem.delete()


def _borrar_remision_de_op(op, user=None, motivo=""):
    """Retira la remisión pendiente de la OP para que su troquel pueda volver a
    la cola del Operador (anulándola si ya tenía número, ver _retirar_remision).
    Devuelve un mensaje de error si ya no se puede deshacer.

    Si la remisión vive fusionada dentro de otra, solo se le sacan sus ítems (las
    demás OPs conservan la suya); si es ella la que consolidó a otras, se
    desconsolida antes de borrarla, para no arrastrarlas al vacío.
    """
    rem = Remision.objects.filter(orden=op).first()
    if rem is None:
        return None
    destino = rem.consolidada_en_remision if rem.estado == "consolidada" else rem
    if destino is not None and destino.estado == "liquidada":
        return (
            f"La remisión {destino.numero} ya fue liquidada; "
            "no se puede devolver este troquel al operador."
        )
    error = _error_facturada(rem, destino)
    if error:
        return error
    if destino is not None and destino.pk != rem.pk and not destino.items.filter(op=op).exists():
        # Consolidación anterior a la columna `op`: no se sabe qué ítems de la
        # remisión destino salieron de esta OP y borrar de más cobraría mal.
        return (
            f"La remisión {destino.numero} se consolidó antes de esta versión y no se puede "
            f"identificar qué ítems son de {op.numero}. Devuélvela desde el historial de "
            "remisiones del operador (así cada OP recupera la suya) y vuelve a intentarlo."
        )
    with transaction.atomic():
        if destino is not None and destino.pk != rem.pk:
            destino.items.filter(op=op).delete()
        _retirar_remision(rem, user, motivo)
    return None


def _aplicar_costo_troquel(op, total):
    """Escribe el total del troquel en el proceso de la OP y en el ítem de su
    remisión pendiente: lo que el Admin cotiza es lo que se cobra."""
    op.procesos.filter(proceso_id="troquel").update(costo=total)
    _sync_remision_item_op(op)


def _remision_visible_de_op(op):
    """Id de la remisión donde se cobra esta OP: la suya, o la que la consolidó
    (una remisión consolidada ya no se edita). None si aún no existe."""
    rem = Remision.objects.filter(orden=op).first()
    if rem is None:
        return None
    if rem.estado == "consolidada":
        return rem.consolidada_en_remision_id
    return rem.id


def _valor_registros_op(op):
    """Suma de los montos que el Admin cobró por registro de la cadena de esta
    OP (Impresora/Laminadora/Barnizadora/Troqueladora) — ver `monto_cobrado`
    en RegistroProceso. No incluye el troquel: ese cobro vive aparte."""
    return op.registros_proceso.aggregate(total=Sum("monto_cobrado"))["total"] or 0


def _sync_remision_item_op(op):
    """Refleja en el ítem que la OP aporta a su remisión lo que de verdad se le
    cobra: el troquel (si tiene) más lo que el Admin cargó por registro de la
    cadena. Con la remisión ya creada antes de que existan precios, el ítem
    nace en 0 (o con el valor de venta de la cotización); esto lo pone al día
    cada vez que cambian los costos. Solo toca remisiones pendientes:
    liquidadas y consolidadas son historia.
    """
    troquel_proceso = op.procesos.filter(proceso_id="troquel", active=True).first()
    troquel_costo = (troquel_proceso.costo or 0) if troquel_proceso else 0
    total = troquel_costo + _valor_registros_op(op)

    rem = Remision.objects.filter(orden=op).first()
    if rem is None:
        return
    destino = rem.consolidada_en_remision if rem.estado == "consolidada" else rem
    if destino is None or destino.estado != "pendiente":
        return
    items = list(destino.items.filter(op=op))
    if not items and destino.items.count() == 1 and len(_remision_operador_ops(destino)) == 1:
        # Ítems anteriores a la columna `op`: sin ambigüedad posible, es este.
        items = list(destino.items.all())
    if len(items) == 1:
        RemisionItem.objects.filter(pk=items[0].pk).update(valor_total=total)


def _seed_remision_item(rem, op):
    """Ítem inicial de la remisión derivado de la OP (referencia + valor total de
    venta, o el total de costos de troquel si la OP tiene ese proceso activo).
    El dueño lo edita/divide al liquidar."""
    valor = 0
    if op.procesos.filter(proceso_id="troquel", active=True).exists():
        valor = _troquel_costos_total(op)
    if not valor:
        valor = _orden_valor_total_efectivo(op) or 0
    return RemisionItem.objects.create(
        remision=rem,
        descripcion=op.referencia,
        cantidad=op.cantidad or 0,
        valor_total=valor,
        orden=0,
        op=op,
    )


def _crear_remision(op):
    """Crea la remisión de la OP (estado=pendiente) si no existe; devuelve la existente si ya hay.

    No valida progreso ni aprobación.
    """
    existente = Remision.objects.filter(orden=op).first()
    if existente:
        return existente
    with transaction.atomic():
        rem = Remision.objects.create(
            fecha=timezone.localdate(),
            orden=op,
            cliente=op.cliente,
            direccion=op.cliente.direccion,
            ciudad=op.cliente.ciudad,
            observaciones="",
            tiene_troquel=op.procesos.filter(proceso_id="troquel", active=True).exists(),
        )
        _seed_remision_item(rem, op)
    return rem


def _is_direct_finished(op):
    return op.cotizacion_id is None and op.procesos.filter(
        proceso_id="terminado", active=True
    ).exists()


def _maybe_crear_remision(op):
    """Si la OP está al 100% y aún no tiene remisión, créala (estado=pendiente).

    Idempotente y silencioso ante errores para no romper el flujo de
    finalización de procesos.
    """
    try:
        progreso = _orden_progreso(op)
        if not progreso or progreso.get("porcentaje") != 100:
            return None
        if Remision.objects.filter(orden=op).exists():
            return None
        return _crear_remision(op)
    except Exception:
        traceback.print_exc()
        return None


def _remision_pdf_ctx(rem, admin=False):
    items = list(rem.items.all())
    total_cantidad = sum((it.cantidad or 0) for it in items)
    total_valor = sum((it.valor_total or 0) for it in items)
    ctx = {
        "rem": rem,
        "items": [
            {
                "descripcion": item.descripcion,
                "cantidad": _fmt_num(item.cantidad),
                "valor_total": _fmt_cop(item.valor_total),
            }
            for item in items
        ],
        "total_cantidad": _fmt_num(total_cantidad),
        "total_valor": _fmt_cop(total_valor),
        "logo_uri": _logo_data_uri(),
    }
    # Desglose por concepto del troquel (cuchilla, madera, goma…) con precio
    # unitario, tal como lo dejó el Admin en TroquelModelo.costos_items.
    det = _remision_operador_pdf_ctx(rem, admin=True)
    ctx["troqueles"] = det["troqueles"]
    ctx["total_general"] = det["total_general"]
    ctx["procesos"] = det["procesos"]
    ctx["complementary_processes"] = det["complementary_processes"]
    if admin:
        modelo = TroquelModelo.objects.filter(orden=rem.orden).first() if rem.orden_id else None
        costos = list(modelo.costos_items) if modelo else []
        ctx["costos"] = [
            {
                "concepto": c.get("concepto") or "",
                "detalle": c.get("detalle") or "",
                "unidad": c.get("unidad") or "",
                "cantidad": _fmt_num(c.get("cantidad")),
                "precio": _fmt_cop(c.get("precio")),
                "total": _fmt_cop(float(c.get("cantidad") or 0) * float(c.get("precio") or 0)),
            }
            for c in costos
        ]
        ctx["costos_total"] = _fmt_cop(_costos_items_total(costos))
    return ctx


def _consolidar_remisiones(target, fuentes, now=None):
    """Fusiona los ítems de `fuentes` (remisiones pendientes del mismo cliente)
    dentro de `target`. Cada fuente pasa a estado=consolidada apuntando al target.

    Devuelve `target` refrescada. No valida (el llamador comprueba cliente/estado).
    """
    now = now or timezone.now()
    next_orden = (target.items.aggregate(m=Max("orden")).get("m") or 0) + 1
    with transaction.atomic():
        for f in fuentes:
            for it in f.items.all():
                RemisionItem.objects.create(
                    remision=target,
                    descripcion=it.descripcion,
                    cantidad=it.cantidad,
                    valor_total=it.valor_total,
                    orden=next_orden,
                    op_id=it.op_id or f.orden_id,
                )
                next_orden += 1
            # An issued source keeps its REM- number (shown as merged into the
            # target): clearing it would lose a consecutive.
            f.estado = "consolidada"
            f.consolidada_en = now
            f.consolidada_en_remision = target
            f.save(update_fields=["estado", "consolidada_en", "consolidada_en_remision", "modificado"])
    target.refresh_from_db()
    return target


def _desconsolidar_remision(rem):
    """Deshace una remisión generada por el Operador: sus fuentes vuelven a
    pendiente y el destino se re-siembra solo con su propia OP, de modo que cada
    OP regresa por separado a la cola de remisionables.

    Se borran todos los ítems del destino en vez de identificar cuáles vinieron
    de cada fuente: la consolidación no deja rastro del origen y el Admin puede
    haberlos reescrito. Re-sembrar es lo único que garantiza que no queden
    copias que se cobrarían dos veces. Los precios no se pierden: viven en
    TroquelModelo.costos_items, no en los ítems de la remisión.
    """
    with transaction.atomic():
        for f in rem.remisiones_consolidadas.all():
            f.estado = "pendiente"
            f.consolidada_en = None
            f.consolidada_en_remision = None
            f.save(update_fields=["estado", "consolidada_en", "consolidada_en_remision", "modificado"])
        rem.items.all().delete()
        if rem.orden_id:
            _seed_remision_item(rem, rem.orden)
        rem.generada_en = None
        rem.generada_por = None
        rem.save(update_fields=["generada_en", "generada_por", "modificado"])
    rem.refresh_from_db()
    return rem


def _remision_operador_ops(rem):
    """OPs incluidas en la remisión: la propia + las de sus remisiones consolidadas."""
    ops = []
    if rem.orden_id:
        ops.append(rem.orden)
    for src in rem.remisiones_consolidadas.select_related("orden").all():
        if src.orden_id:
            ops.append(src.orden)
    return ops


_DESPERDICIO_RE = re.compile(r"\s*·?\s*[\d.,]+\s*cm\s*\+\s*[\d.,]+\s*cm\s+desperdicio")


def _sin_desperdicio(detalle):
    """Quita el fragmento '120 cm + 15 cm desperdicio' del detalle de la cuchilla.

    El total en cm (cuchilla + desperdicio) ya va en la columna de consumo, así
    que fuera del PDF interno del Admin solo se muestra ese total. Se limpia al
    renderizar y no en `_build_costos_seed` porque los costos_items ya guardados
    llevan el texto viejo y el Admin lo sigue necesitando para auditar.
    """
    return _DESPERDICIO_RE.sub("", detalle or "").strip(" ·")


_TAMANO_LABELS = dict(RegistroProceso.TAMANO_CHOICES)
_TIPO_LAMINADO_LABELS = dict(RegistroProceso.TIPO_LAMINADO_CHOICES)
_TIPO_METALIZADO_LABELS = dict(RegistroProceso.TIPO_METALIZADO_CHOICES)
_TIPO_TRABAJO_LABELS = dict(RegistroProceso.TIPO_TRABAJO_CHOICES)


def _registro_detalle(registro):
    """Especificación legible de lo que el Operador registró en esta estación,
    como líneas separadas (no un string plano): tamaño, lado (Tiro/Retiro) con
    sus tintas si las hay (Impresora), tipo de laminado (Laminadora). Mismo
    criterio que el historial del front (RegistroProceso.jsx), reconstruido
    acá porque el PDF no comparte JS."""
    lineas = []
    if registro.tamano:
        if registro.tamano == "otro":
            lineas.append(f"Tamaño: {registro.tamano_otro or 'Otro'}")
        else:
            lineas.append(f"Tamaño: {_TAMANO_LABELS.get(registro.tamano, registro.tamano)}")
    if registro.tiro_active:
        lineas.append("Tiro")
        if registro.tiro_colores_num:
            colores = f"{registro.tiro_colores_num} Colores"
            if registro.tiro_colores_desc:
                colores += f": {registro.tiro_colores_desc}"
            lineas.append(colores)
    if registro.retiro_active:
        lineas.append("Retiro")
        if registro.retiro_colores_num:
            colores = f"{registro.retiro_colores_num} Colores"
            if registro.retiro_colores_desc:
                colores += f": {registro.retiro_colores_desc}"
            lineas.append(colores)
    if registro.tipo_laminado:
        lineas.append(_TIPO_LAMINADO_LABELS.get(registro.tipo_laminado, registro.tipo_laminado))
        # Mate/brillante no tienen color; metalizado sí — y es un tono, nunca
        # un número de tintas (eso es cosa de Impresora).
        if registro.tipo_laminado == "metalizado" and registro.tipo_metalizado:
            if registro.tipo_metalizado == "otros":
                lineas.append(registro.tipo_metalizado_otro or "Otros")
            else:
                lineas.append(_TIPO_METALIZADO_LABELS.get(registro.tipo_metalizado, registro.tipo_metalizado))
    if registro.tipo_trabajo:
        if registro.tipo_trabajo == "otro":
            lineas.append(registro.tipo_trabajo_otro or "Otro")
        else:
            lineas.append(_TIPO_TRABAJO_LABELS.get(registro.tipo_trabajo, registro.tipo_trabajo))
    return lineas


def _additional_processes(op):
    """Custom work descriptions that do not produce a station record or quantity."""
    custom = sorted(
        (
            p for p in op.procesos.all()
            if p.active and (p.proceso_id == "otros" or re.fullmatch(r"otros_\d+", p.proceso_id))
        ),
        key=lambda p: 0 if p.proceso_id == "otros" else int(p.proceso_id[6:]),
    )
    return [
        description
        for p in custom
        if (description := str((p.extras or {}).get("descripcion") or "").strip())
    ]


def _remision_procesos_ctx(op):
    """Production details and delivered quantity for one OP.

    Delivery uses the latest record from the last recorded active process in
    chain order. A direct finished OP without records uses its planned units.
    """
    proceso_ids = sorted(
        op.procesos.filter(proceso_id__in=chain.CHAIN_PROCESOS, active=True)
        .values_list("proceso_id", flat=True),
        key=lambda pid: chain.PROCESO_A_ESTACION[pid]["orden"],
    )
    items = []
    for proceso_id in proceso_ids:
        registro = op.registros_proceso.filter(proceso_id=proceso_id).order_by("-fecha_hora").first()
        if not registro:
            continue
        textos = registro.textos_remision or {}
        items.append({
            "registro_id": registro.id,
            "proceso_label": textos.get("proceso") or chain.PROCESO_LABELS.get(proceso_id, proceso_id),
            "detalle": (
                [line for line in str(textos["detalle"]).splitlines() if line.strip()]
                if "detalle" in textos else _registro_detalle(registro)
            ),
            "observaciones": (registro.observaciones or "").strip(),
            "cantidad_realizada": registro.cantidad_realizada,
            "fecha_hora": registro.fecha_hora,
        })
    if not items and _is_direct_finished(op):
        items.append({
            "registro_id": None,
            "proceso_label": "Terminado",
            "detalle": [],
            "observaciones": "",
            "cantidad_realizada": op.cantidad or 0,
            "fecha_hora": None,
        })
    if not items:
        return None
    return {
        "op_id": op.id,
        "op_numero": op.numero,
        "referencia": op.referencia,
        "cantidad_entregada": _fmt_num(items[-1]["cantidad_realizada"]),
        # Raw value + where it comes from, for the editable remisión preview:
        # the latest record of the last process, or the OP itself (None).
        "cantidad_entregada_valor": items[-1]["cantidad_realizada"],
        "entrega_registro_id": items[-1]["registro_id"],
        "items": items,
        "additional_processes": _additional_processes(op),
    }


def _textos_linea(ln, override, con_desperdicio=False):
    """Printed `concepto`/`detalle` of a consumption line: the wording typed on
    the remisión preview (FormatoCuchillas.textos_remision) wins over the one
    derived from the form."""
    detalle = ln["detalle"] if con_desperdicio else _sin_desperdicio(ln["detalle"])
    return {
        "concepto": override.get("concepto") or ln["concepto"],
        "detalle": override["detalle"] if "detalle" in override else detalle,
    }


def _remision_operador_pdf_ctx(rem, admin=False, con_desperdicio=False):
    """Contexto del PDF de remisión: consumo en cm por troquel + cantidad
    entregada. Por defecto (admin=False) nunca lleva precios: los valores
    monetarios son de uso interno y solo se incluyen cuando admin=True, en
    cuyo caso se toman de TroquelModelo.costos_items (precios ya definidos
    por el Admin) en vez de re-derivarlos del formato con precio en 0.

    `con_desperdicio` solo lo activan los documentos internos del Admin (PDF
    admin y desglose de la pantalla de liquidación); en todo lo demás la línea
    de cuchilla muestra únicamente el total en cm."""
    ops = _remision_operador_ops(rem)
    troqueles = []
    total_general = 0.0
    for op in ops:
        if not op.procesos.filter(proceso_id="troquel", active=True).exists():
            # OP de cadena sin troquel: su resultado va en `procesos`, no aquí.
            continue
        formato = (
            op.formatos_cuchillas.exclude(estado="borrador").order_by("-fecha_hora").first()
            or op.formatos_cuchillas.order_by("-fecha_hora").first()
        )
        if admin:
            # Re-siembra las cantidades desde el formato vigente antes de imprimir
            # (conservando los precios ya puestos): la caché puede haber quedado
            # desactualizada respecto a la última corrección del Operador.
            modelo = _sync_troquel_costos(op) if formato else TroquelModelo.objects.filter(orden=op).first()
            raw_items = list(modelo.costos_items) if modelo and modelo.costos_items else []
        else:
            raw_items = _build_costos_seed(formato) if formato else []
        textos = (formato.textos_remision or {}) if formato else {}
        consumos = [
            {
                # key + raw value: the editable preview maps each printed line
                # back to its field in the die form (see _editar_consumo_formato).
                "key": ln.get("key", ""),
                "valor": float(ln.get("cantidad") or 0),
                **_textos_linea(ln, textos.get(ln.get("key", "")) or {}, con_desperdicio),
                "cantidad": _fmt_num(ln["cantidad"]),
                "unidad": ln["unidad"],
                **({
                    "precio": _fmt_cop(ln.get("precio")),
                    "total": _fmt_cop(float(ln.get("cantidad") or 0) * float(ln.get("precio") or 0)),
                } if admin else {}),
            }
            for ln in raw_items
        ]
        troquel = {
            # op_id/formato_id no los usa ninguna plantilla: son para la pantalla
            # de liquidación, que edita precios y devuelve el formato por OP.
            "op_id": op.id,
            "formato_id": formato.id if formato else None,
            "op_numero": op.numero,
            "referencia": op.referencia,
            # Una tarea de troquel entregada = 1, sin importar la cantidad de
            # producto de la OP (eso es harina de otro costal: la cadena).
            "cantidad": 1,
            "consumos": consumos,
            "additional_processes": (
                _additional_processes(op)
                if not op.procesos.filter(proceso_id__in=chain.CHAIN_PROCESOS, active=True).exists()
                else []
            ),
            # Nota del Operador sobre este troquel: se imprime bajo su bloque.
            "observaciones": (formato.observaciones or "") if formato else "",
            # Quién y cuándo llenó este formato de cuchillas — el Admin lo pide
            # para saber a quién preguntarle si algo no cuadra.
            "operador_username": (formato.operador.username if formato and formato.operador_id else ""),
            "fecha_hora": formato.fecha_hora if formato else None,
        }
        if admin:
            troquel_total = _costos_items_total(raw_items)
            troquel["total"] = _fmt_cop(troquel_total)
            total_general += troquel_total
        troqueles.append(troquel)

    procesos = [p for p in (_remision_procesos_ctx(op) for op in ops) if p]
    complementary_processes = [
        {"op_numero": op.numero, "items": descriptions}
        for op in ops
        if (descriptions := _additional_processes(op))
    ]

    # Preserve the aggregate for API compatibility. Documents display the
    # delivered quantity on each OP instead of combining different products.
    cantidad_entregada = sum(p["items"][-1]["cantidad_realizada"] for p in procesos if p["items"])

    ctx = {
        "rem": rem,
        "troqueles": troqueles,
        "procesos": procesos,
        "complementary_processes": complementary_processes,
        "cantidad_entregada": _fmt_num(cantidad_entregada),
        "logo_uri": _logo_data_uri(),
    }
    if admin:
        ctx["total_general"] = _fmt_cop(total_general)
    return ctx


# REM- numbers newest first, numerically: shorter strings first would put
# REM-10000 below REM-9999, so order by length, then by the text.
REMISION_NUMERO_DESC = (Length("numero").desc(), F("numero").desc(), "-id")


def _render_pdf_numerado(rem, render):
    """Issue the remission's REM- number and render its PDF as one step.

    A REM- number only exists once its PDF does: `render()` runs inside the
    same transaction as the numbering, so if it fails the number goes back
    (rem.numero is restored too) and the next PDF takes it — no gaps, and no
    numbered remission without a document. Returns (pdf_bytes, None) or
    (None, 502 Response).
    """
    numero_previo = rem.numero
    try:
        with transaction.atomic():
            rem.asignar_numero()
            return render(), None
    except Exception as e:
        traceback.print_exc()
        rem.numero = numero_previo
        return None, Response({"error": str(e)}, status=502)


def _tras_corregir_cantidad(registro, op):
    """Side effects of correcting a record's `cantidad_realizada` (the caller
    already saved it with its `faltante` flag): a stale shortage alert goes
    away, and a free OP's quantity follows its first record."""
    if not registro.faltante:
        # Corrected up to the required quantity: the shortage alert is stale.
        Notificacion.objects.filter(registro=registro, tipo="cantidad_faltante").delete()
    if (
        op.origen == "registro_libre"
        and op.registros_proceso.order_by("fecha_hora", "id").first() == registro
    ):
        # A free OP's quantity is what came out of its first record.
        op.cantidad = registro.cantidad_realizada
        op.save(update_fields=["cantidad"])


# ── Editable remisión preview ────────────────────────────────────────────────
# The preview shows the remisión exactly as it will print, and whoever handles
# general remissions can correct what is wrong right there. A correction is
# never a cosmetic override of the PDF: it is written to the record the line
# comes from (die form, station record, OP), so the system and the printed
# remisión never disagree, and every change is audited in OrdenCambio with
# origen=ORIGEN_VISTA_PREVIA (who, when, before, after).

ORIGEN_VISTA_PREVIA = "vista_previa_remision"
_OTROS_RE = re.compile(r"otros(_\d+)?")
# Die-form fields behind each printed consumption line (`key` of _build_costos_seed).
_CONSUMO_CAMPO = {"cuchilla": "cuchilla_cm", "grafa": "grafa_cm", "medio_corte": "medio_corte_cm", "ch": "ch_cm"}
_CONSUMO_LISTA = {
    "caucho": ("cauchos", "cm"),
    "sacabocados": ("sacabocados", "cantidad"),
    "perforaciones": ("perforados", "cm"),
    "gan": ("gan", "cantidad"),
}


def puede_editar_desde_remision(user):
    return roles.puede_remisiones_generales(user) or roles.puede_corregir_registros(user)


def _op_editable_desde_remision(op):
    """Data can be corrected from the preview only while the OP has not been
    remitted yet: once its remisión is generated it is a delivered document."""
    rem = Remision.objects.filter(orden=op).first()
    return rem is None or (rem.estado == "pendiente" and not rem.generada_en and not rem.enviada_en)


def _formato_de_remision(op):
    """The die form the remisión prints (same choice as _remision_operador_pdf_ctx)."""
    return (
        op.formatos_cuchillas.exclude(estado="borrador").order_by("-fecha_hora").first()
        or op.formatos_cuchillas.order_by("-fecha_hora").first()
    )


def _numero_no_negativo(valor, entero=False):
    try:
        numero = float(str(valor).replace(",", "."))
    except (TypeError, ValueError):
        raise ValidationError("El valor debe ser un número.")
    if numero < 0 or numero > 10_000_000:
        raise ValidationError("El valor debe ser un número positivo.")
    if entero:
        if numero != int(numero):
            raise ValidationError("Este valor debe ser un número entero.")
        return int(numero)
    return round(numero, 2)


def _fmt_valor(v):
    if isinstance(v, (int, float, Decimal)):
        return f"{float(v):g}"
    return str(v or "")


def _editar_consumo_formato(formato, key, valor):
    """Write a printed consumption line back into the die form. Returns
    (label, before, after)."""
    linea = next((ln for ln in _build_costos_seed(formato) if ln["key"] == key), None)
    if linea is None:
        raise ValidationError("Esa línea ya no está en el formato de cuchillas. Recarga la vista previa.")
    label = f"{linea['concepto']} {_sin_desperdicio(linea['detalle'])}".strip()
    label = f"{label} ({linea['unidad']})"
    if key in _CONSUMO_CAMPO:
        campo = _CONSUMO_CAMPO[key]
        antes = getattr(formato, campo)
        if key == "cuchilla":
            label = "Cuchilla sin desperdicio (cm)"
        setattr(formato, campo, Decimal(str(_numero_no_negativo(valor))))
        formato.save(update_fields=[campo])
        return label, antes, getattr(formato, campo)
    if key == "sacabocados":  # legacy single-row forms
        campo = "sac_cm" if float(formato.sac_cm or 0) > 0 else "sac_cantidad"
        antes = getattr(formato, campo)
        nuevo = _numero_no_negativo(valor, entero=campo == "sac_cantidad")
        setattr(formato, campo, Decimal(str(nuevo)) if campo == "sac_cm" else nuevo)
        formato.save(update_fields=[campo])
        return label, antes, nuevo
    if key == "perforaciones":  # legacy
        antes = formato.perfo_cm
        formato.perfo_cm = Decimal(str(_numero_no_negativo(valor)))
        formato.save(update_fields=["perfo_cm"])
        return label, antes, formato.perfo_cm
    base, _, idx = key.rpartition("-")
    if base not in _CONSUMO_LISTA or not idx.isdigit():
        raise ValidationError("Esta línea no se puede editar desde la vista previa.")
    campo, subcampo = _CONSUMO_LISTA[base]
    filas = [dict(f) for f in (getattr(formato, campo) or [])]
    i = int(idx)
    if i >= len(filas):
        raise ValidationError("Esa línea ya no está en el formato de cuchillas. Recarga la vista previa.")
    antes = filas[i].get(subcampo)
    nuevo = _numero_no_negativo(valor, entero=subcampo == "cantidad")
    filas[i][subcampo] = nuevo
    setattr(formato, campo, filas)
    formato.save(update_fields=[campo])
    return label, antes, nuevo


def _aplicar_cambio_remision(op, cambio, user):
    """Apply one correction from the remisión preview to its source record.
    Returns the OrdenCambio created (None if nothing changed)."""
    tipo = cambio.get("tipo")
    valor = cambio.get("valor")
    resync_troquel = False
    if tipo in ("consumo", "desperdicio", "troquel_observaciones"):
        formato = _formato_de_remision(op)
        if formato is None or str(formato.id) != str(cambio.get("formato_id")):
            raise ValidationError("El formato de cuchillas cambió. Recarga la vista previa.")
        if tipo == "consumo":
            label, antes, despues = _editar_consumo_formato(formato, cambio.get("key"), valor)
        elif tipo == "desperdicio":
            label, antes = "Desperdicio de cuchilla (cm)", formato.desperdicio_cm
            formato.desperdicio_cm = Decimal(str(_numero_no_negativo(valor)))
            formato.save(update_fields=["desperdicio_cm"])
            despues = formato.desperdicio_cm
        else:
            label, antes = "Observaciones del troquel", formato.observaciones
            formato.observaciones = str(valor or "").strip()
            formato.save(update_fields=["observaciones"])
            despues = formato.observaciones
        resync_troquel = tipo != "troquel_observaciones" and formato.estado not in ("borrador", "devuelto")
    elif tipo == "texto_consumo":
        # Wording of a consumption line (Elemento / Detalle). Stored apart
        # from the structured fields so quantities and prices are untouched.
        formato = _formato_de_remision(op)
        if formato is None or str(formato.id) != str(cambio.get("formato_id")):
            raise ValidationError("El formato de cuchillas cambió. Recarga la vista previa.")
        key = str(cambio.get("key") or "")
        linea = next((ln for ln in _build_costos_seed(formato) if ln["key"] == key), None)
        if linea is None:
            raise ValidationError("Esa línea ya no está en el formato de cuchillas. Recarga la vista previa.")
        campo = cambio.get("campo")
        if campo not in ("concepto", "detalle"):
            raise ValidationError("Solo se edita el elemento o el detalle de la línea.")
        textos = dict(formato.textos_remision or {})
        linea_textos = dict(textos.get(key) or {})
        generado = _textos_linea(linea, {})[campo]
        antes = _textos_linea(linea, linea_textos)[campo]
        nuevo = str(valor or "").strip()[:300]
        if campo == "concepto" and not nuevo:
            nuevo = generado  # an element always has a name: empty = back to the form's
        if nuevo == generado:
            linea_textos.pop(campo, None)
        else:
            linea_textos[campo] = nuevo
        if linea_textos:
            textos[key] = linea_textos
        else:
            textos.pop(key, None)
        formato.textos_remision = textos
        formato.save(update_fields=["textos_remision"])
        label = f"{linea['concepto']} · {'elemento' if campo == 'concepto' else 'detalle'} impreso"
        despues = nuevo
    elif tipo == "texto_registro":
        registro = op.registros_proceso.filter(pk=cambio.get("registro_id")).first()
        if registro is None:
            raise ValidationError("Ese registro no es de esta OP.")
        campo = cambio.get("campo")
        if campo not in ("proceso", "detalle"):
            raise ValidationError("Solo se edita el nombre o el detalle del proceso.")
        proceso = chain.PROCESO_LABELS.get(registro.proceso_id, registro.proceso_id)
        generado = proceso if campo == "proceso" else "\n".join(_registro_detalle(registro))
        textos = dict(registro.textos_remision or {})
        antes = textos.get(campo, generado)
        nuevo = "\n".join(line.strip() for line in str(valor or "").splitlines() if line.strip())
        if campo == "proceso":
            nuevo = nuevo.replace("\n", " ")[:120] or generado
        if nuevo == generado:
            textos.pop(campo, None)
        else:
            textos[campo] = nuevo
        registro.textos_remision = textos
        registro.save(update_fields=["textos_remision"])
        label = f"{proceso} · {'nombre' if campo == 'proceso' else 'detalle'} impreso"
        despues = nuevo
    elif tipo == "registro":
        registro = op.registros_proceso.filter(pk=cambio.get("registro_id")).first()
        if registro is None:
            raise ValidationError("Ese registro no es de esta OP.")
        proceso = chain.PROCESO_LABELS.get(registro.proceso_id, registro.proceso_id)
        campo = cambio.get("campo")
        if campo == "cantidad_realizada":
            label, antes = f"{proceso} · cantidad realizada", registro.cantidad_realizada
            registro.cantidad_realizada = _numero_no_negativo(valor, entero=True)
            registro.faltante = registro.cantidad_realizada < (int(op.cantidad or 0) - int(op.sobrante or 0))
            registro.save(update_fields=["cantidad_realizada", "faltante"])
            _tras_corregir_cantidad(registro, op)
            despues = registro.cantidad_realizada
        elif campo == "observaciones":
            label, antes = f"{proceso} · observaciones", registro.observaciones
            registro.observaciones = str(valor or "").strip()
            registro.save(update_fields=["observaciones"])
            despues = registro.observaciones
        else:
            raise ValidationError("Ese dato del registro no se edita desde la vista previa.")
    elif tipo == "op":
        campo = cambio.get("campo")
        if campo == "referencia":
            nuevo = str(valor or "").strip()
            if not nuevo:
                raise ValidationError("La referencia no puede quedar vacía.")
            label, antes = "Referencia", op.referencia
            op.referencia = nuevo[:300]
            op.save(update_fields=["referencia"])
            # The pending remisión item was seeded with the old reference.
            RemisionItem.objects.filter(op=op, remision__estado="pendiente", descripcion=antes).update(
                descripcion=op.referencia)
            despues = op.referencia
        elif campo == "cantidad":
            # Only an OP that prints its own quantity (direct finished, no records).
            if op.registros_proceso.exists():
                raise ValidationError("La cantidad entregada sale del registro de la estación.")
            label, antes = "Cantidad entregada", op.cantidad
            op.cantidad = _numero_no_negativo(valor, entero=True)
            op.save(update_fields=["cantidad"])
            despues = op.cantidad
        else:
            raise ValidationError("Ese dato de la OP no se edita desde la vista previa.")
    elif tipo == "complementario":
        proceso_id = str(cambio.get("proceso_id") or "")
        proceso = op.procesos.filter(proceso_id=proceso_id, active=True).first()
        if proceso is None or not _OTROS_RE.fullmatch(proceso_id):
            raise ValidationError("Ese proceso complementario no es de esta OP.")
        extras = dict(proceso.extras or {})
        label, antes = "Proceso complementario", extras.get("descripcion") or ""
        extras["descripcion"] = str(valor or "").strip()
        proceso.extras = extras
        proceso.save(update_fields=["extras"])
        despues = extras["descripcion"]
    else:
        raise ValidationError("Tipo de cambio desconocido.")

    if resync_troquel:
        # Same as saving the form: costs re-seeded (prices kept) and the
        # pending remisión item updated.
        _sync_troquel_costos(op)
    if _fmt_valor(antes) == _fmt_valor(despues):
        return None
    return OrdenCambio.objects.create(
        orden=op,
        campo=label[:80],
        valor_anterior=_fmt_valor(antes)[:300],
        valor_nuevo=_fmt_valor(despues)[:300],
        usuario=user if getattr(user, "is_authenticated", False) else None,
        origen=ORIGEN_VISTA_PREVIA,
    )


def _aplicar_datos_remision(rem, data, save=False):
    """Remisión-level fields typed in the preview: the observation printed on
    the PDF and the client data printed under "Señores" (name, NIT, phone,
    address, city). Only keys present are applied."""
    campos = []
    for campo, largo in (("observacion_impresa", None), ("direccion", 300), ("ciudad", 120)):
        if campo in data and data[campo] is not None:
            valor = str(data[campo]).strip()
            setattr(rem, campo, valor[:largo] if largo else valor)
            campos.append(campo)
    # Client name / NIT / phone: kept only when they differ from the client's
    # (blank = the client's own data), so an untouched remisión follows the
    # client record like before.
    for campo, original, largo in (
        ("nombre_impreso", rem.cliente.nombre, 200),
        ("nit_impreso", rem.cliente.nit, 50),
        ("telefono_impreso", rem.cliente.telefono, 50),
    ):
        if campo in data and data[campo] is not None:
            valor = str(data[campo]).strip()
            setattr(rem, campo, "" if valor == (original or "") else valor[:largo])
            campos.append(campo)
    if save and campos:
        rem.save(update_fields=campos + ["modificado"])


def _liquidar_remision(rem, email=None, extra_emails=None):
    """Envía el PDF CLIENTE por correo y marca la remisión liquidada.

    Destinatarios: email (o el del cliente) + CONTADURIA_EMAIL + extra_emails.
    Tanto el cuerpo del correo como el PDF adjunto llevan el desglose por
    concepto del troquel y el total a pagar en COP.
    Devuelve (payload_dict, http_status).
    """
    recipients = []
    email_cliente = email or rem.cliente.email
    if email_cliente and email_cliente.strip():
        recipients.append(email_cliente.strip())
    contaduria = getattr(settings, "CONTADURIA_EMAIL", "")
    if contaduria and contaduria.strip():
        recipients.append(contaduria.strip())
    recipients += [e.strip() for e in (extra_emails or []) if e and e.strip()]
    # Únicos preservando orden
    recipients = list(dict.fromkeys(recipients))
    if not recipients:
        return {"error": "No hay destinatarios (cliente sin email y CONTADURIA_EMAIL vacío)."}, 400

    # Number, PDF and email are one step: if any of them fails the REM-
    # number is given back (see _render_pdf_numerado).
    numero_previo = rem.numero
    try:
        with transaction.atomic():
            rem.asignar_numero()
            ctx = _remision_pdf_ctx(rem)
            html_pdf = render_to_string("cotizaciones/pdf_remision.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
            html_email = render_to_string("cotizaciones/email_remision.html", ctx)

            msg = EmailMessage(
                subject=f"Remisión {rem.numero} — Troqueles INK",
                body=html_email,
                from_email=settings.DEFAULT_FROM_EMAIL,
                to=recipients,
            )
            msg.content_subtype = "html"
            msg.attach(f"Remision_{rem.numero}.pdf", pdf_bytes, "application/pdf")
            if not msg.send():
                raise RuntimeError("SMTP no confirmó el envío (send() = 0).")
    except Exception as e:
        traceback.print_exc()
        rem.numero = numero_previo
        return {"error": str(e)}, 502

    now = timezone.now()
    rem.estado = "liquidada"
    rem.enviada_en = now
    rem.liquidada_en = now
    rem.save(update_fields=["estado", "enviada_en", "liquidada_en", "modificado"])
    if rem.orden_id:
        OrdenProduccion.objects.filter(pk=rem.orden_id).update(
            remision_solicitada_en=None, remision_solicitada_por=None)
    return {"ok": True, "enviado_a": recipients}, 200


INACTIVE_DAYS = 90


def _cliente_ultima_actividad(cliente):
    """(fecha date|None, tipo str|None) de la actividad más reciente del cliente,
    considerando cotizaciones, órdenes y remisiones (por fecha de negocio)."""
    eventos = []
    cot = cliente.cotizaciones.order_by("-fecha").first()
    if cot:
        eventos.append((cot.fecha, "cotizacion"))
    orden = cliente.ordenes.order_by("-fecha").first()
    if orden:
        eventos.append((orden.fecha, "orden"))
    rem = cliente.remisiones.order_by("-fecha").first()
    if rem:
        eventos.append((rem.fecha, "remision"))
    if not eventos:
        return None, None
    fecha, tipo = max(eventos, key=lambda e: e[0])
    return fecha, tipo


def _cliente_finanzas(cliente):
    """Total facturado y saldo pendiente a partir de las OPs del cliente."""
    total_facturado = 0.0
    saldo_pendiente = 0.0
    for op in cliente.ordenes.all():
        valor = _orden_valor_total_efectivo(op)
        if valor is None:
            continue
        total_facturado += valor
        saldo_pendiente += valor - float(op.abono or 0)
    return round(total_facturado), round(saldo_pendiente)


class ClienteViewSet(viewsets.ModelViewSet):
    queryset = Cliente.objects.all()
    serializer_class = ClienteSerializer
    filter_backends = [filters.SearchFilter]
    search_fields = ["nombre"]

    def create(self, request, *args, **kwargs):
        """Alta de cliente, con freno a los duplicados por typo.

        El unique de `nombre_normalizado` solo atrapa el mismo nombre exacto;
        deja pasar "Prepensa Inalmega" junto a "Preprensa Inalmega" y
        "Troquelesink" junto a "troqueles ink". Eso parte en dos la cola de
        remisiones del Operador (agrupa por cliente_id y solo deja remisionar
        un cliente a la vez), que es como se manifestó el bug: el troquel
        enviado "no aparecía" y había que rehacer la remisión.

        Si el nombre se parece a uno existente devolvemos 409 con los
        candidatos para que el front ofrezca elegir el que ya existe. Crear de
        todos modos es válido —hay clientes con nombres legítimamente
        parecidos— pero tiene que ser deliberado: `confirmar_nuevo: true`.
        """
        nombre = (request.data.get("nombre") or "").strip()
        if nombre and not request.data.get("confirmar_nuevo"):
            similares = clientes_similares(nombre)
            if similares:
                return Response({
                    "code": "cliente_similar",
                    "error": (
                        "Ya existe un cliente con un nombre casi igual. "
                        "Elige el existente o confirma que es uno nuevo."
                    ),
                    "candidatos": [{"id": c.id, "nombre": c.nombre} for c in similares[:5]],
                }, status=409)
        return super().create(request, *args, **kwargs)

    @action(detail=False, methods=["get"])
    def resumen(self, request):
        """Listado de clientes con señales de re-engagement y finanzas."""
        hoy = timezone.localdate()
        qs = Cliente.objects.prefetch_related(
            "cotizaciones", "ordenes", "ordenes__procesos", "remisiones",
        ).order_by("nombre")
        clientes = []
        inactivos = 0
        for c in qs:
            ultima, tipo = _cliente_ultima_actividad(c)
            dias = (hoy - ultima).days if ultima else None
            inactivo = dias is not None and dias >= INACTIVE_DAYS
            if inactivo:
                inactivos += 1
            total_facturado, saldo_pendiente = _cliente_finanzas(c)
            clientes.append({
                "id": c.id,
                "nombre": c.nombre,
                "tipo": c.tipo,
                "email": c.email,
                "telefono": c.telefono,
                "ultima_actividad": ultima,
                "ultima_actividad_tipo": tipo,
                "dias_inactivo": dias,
                "inactivo": inactivo,
                "n_cotizaciones": c.cotizaciones.count(),
                "n_ordenes": c.ordenes.count(),
                "total_facturado": total_facturado,
                "saldo_pendiente": saldo_pendiente,
            })
        return Response({"inactivos": inactivos, "clientes": clientes})

    @action(detail=True, methods=["get", "patch"], url_path="precios_troquel")
    def precios_troquel(self, request, pk=None):
        """GET/PATCH /api/clientes/{id}/precios_troquel/ — precios de troquel por cliente (solo Admin).

        Precios unitarios por concepto (price_key → precio) que se usan como valor
        por defecto al sembrar los costos de cualquier troquel del cliente. PATCH body
        {"precios": {...}}: se fusiona sobre lo existente y re-siembra los troqueles del
        cliente (solo rellena líneas en 0; nunca pisa un precio ya escrito por-OP).
        """
        _require_admin(request)
        cliente = self.get_object()
        if request.method == "PATCH":
            raw = request.data.get("precios")
            if not isinstance(raw, dict):
                return Response({"error": "precios debe ser un objeto."}, status=400)
            precios = dict(cliente.precios_troquel or {})
            for k, v in raw.items():
                try:
                    precio = float(v or 0)
                except (TypeError, ValueError):
                    return Response({"error": "Los precios deben ser numéricos."}, status=400)
                if precio < 0:
                    return Response({"error": "Los precios no pueden ser negativos."}, status=400)
                precios[str(k)] = precio
            cliente.precios_troquel = precios
            cliente.save(update_fields=["precios_troquel"])
            # Rellena los troqueles del cliente con los nuevos defaults (conservando
            # los precios que el Admin ya escribió por-OP).
            ops = OrdenProduccion.objects.filter(
                cliente=cliente, procesos__proceso_id="troquel", procesos__active=True
            ).distinct()
            for op in ops:
                _sync_troquel_costos(op)
        return Response({"precios": cliente.precios_troquel or {}})

    @action(detail=True, methods=["get"])
    def perfil(self, request, pk=None):
        """Perfil completo: datos, finanzas e historial del cliente."""
        cliente = self.get_object()
        hoy = timezone.localdate()
        ultima, tipo = _cliente_ultima_actividad(cliente)
        dias = (hoy - ultima).days if ultima else None
        total_facturado, saldo_pendiente = _cliente_finanzas(cliente)

        cotizaciones = cliente.cotizaciones.select_related("cliente").order_by("-creado")
        ordenes = cliente.ordenes.select_related("cliente", "cotizacion").prefetch_related("procesos").order_by("-creado")
        remisiones = cliente.remisiones.select_related("cliente", "orden").order_by("-creado")

        ctx = {"request": request}
        return Response({
            "cliente": ClienteSerializer(cliente).data,
            "finanzas": {
                "total_facturado": total_facturado,
                "saldo_pendiente": saldo_pendiente,
                "n_cotizaciones": cotizaciones.count(),
                "n_ordenes": ordenes.count(),
                "n_remisiones": remisiones.count(),
                "ultima_actividad": ultima,
                "ultima_actividad_tipo": tipo,
                "dias_inactivo": dias,
                "inactivo": dias is not None and dias >= INACTIVE_DAYS,
            },
            "cotizaciones": CotizacionListSerializer(cotizaciones, many=True, context=ctx).data,
            "ordenes": OrdenListSerializer(ordenes, many=True, context=ctx).data,
            "remisiones": RemisionListSerializer(remisiones, many=True, context=ctx).data,
        })


class PapelViewSet(viewsets.ModelViewSet):
    queryset = Papel.objects.filter(activo=True)
    serializer_class = PapelSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        if self.request.query_params.get("all"):
            return Papel.objects.all()
        return qs


def _siguiente_pk(model):
    """Próximo id que dará la secuencia de `model`, sin consumirla.

    Postgres: lee last_value/is_called de la secuencia (no salta números
    aunque se hayan borrado las últimas filas). SQLite: sqlite_sequence."""
    table = model._meta.db_table
    with connection.cursor() as cur:
        if connection.vendor == "postgresql":
            cur.execute("SELECT pg_get_serial_sequence(%s, 'id')", [table])
            seq = cur.fetchone()[0]
            if seq:
                cur.execute(f"SELECT last_value, is_called FROM {seq}")
                last, called = cur.fetchone()
                return last + 1 if called else last
        elif connection.vendor == "sqlite":
            cur.execute("SELECT seq FROM sqlite_sequence WHERE name = %s", [table])
            row = cur.fetchone()
            if row:
                return row[0] + 1
    return (model.objects.aggregate(m=Max("id"))["m"] or 0) + 1


class CotizacionViewSet(viewsets.ModelViewSet):
    queryset = Cotizacion.objects.select_related("cliente", "papel").prefetch_related("procesos")
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["numero", "cliente__nombre", "referencia"]
    ordering_fields = ["creado", "fecha", "estado"]

    def get_queryset(self):
        qs = super().get_queryset()
        estado = self.request.query_params.get("estado")
        if estado:
            qs = qs.filter(estado=estado)
        cliente_id = self.request.query_params.get("cliente")
        if cliente_id:
            qs = qs.filter(cliente_id=cliente_id)
        return qs

    def get_serializer_class(self):
        if self.action == "list":
            return CotizacionListSerializer
        return CotizacionSerializer

    def create(self, request, *args, **kwargs):
        _require_cotizar(request)
        return super().create(request, *args, **kwargs)

    def update(self, request, *args, **kwargs):
        _require_cotizar(request)
        return super().update(request, *args, **kwargs)

    def partial_update(self, request, *args, **kwargs):
        _require_cotizar(request)
        return super().partial_update(request, *args, **kwargs)

    def destroy(self, request, *args, **kwargs):
        _require_cotizar(request)
        return super().destroy(request, *args, **kwargs)

    @action(detail=False, methods=["get"], url_path="siguiente_numero")
    def siguiente_numero(self, request):
        """GET /api/cotizaciones/siguiente_numero/ — consecutivo que tomará la
        próxima COT. Solo vista previa: no reserva nada; el número real se asigna
        al guardar (Cotizacion.save → COT-{pk}), así que puede variar si otra
        persona guarda una cotización antes."""
        _require_cotizar(request)
        return Response({"numero": f"COT-{_siguiente_pk(Cotizacion):04d}"})

    @action(detail=False, methods=["get"], url_path="seguimiento")
    def seguimiento(self, request):
        """GET /api/cotizaciones/seguimiento/ — how quotes turned into POs are
        going in production (Cotizaciones › Producción).

        Query: estado=en_curso (default) | terminadas | todas, search=,
        cotizacion={id}, orden={id}. Paginated. Per PO: each active process
        done or not, the quantity each station recorded and the remisión once
        issued — no technical station data, no money (see seguimiento.py).
        """
        _require_cotizar(request)
        qs = seguimiento.queryset()
        params = request.query_params
        cot_id = params.get("cotizacion")
        orden_id = params.get("orden")
        if cot_id:
            qs = qs.filter(cotizacion_id=cot_id)
        if orden_id:
            qs = qs.filter(id=orden_id)
        search = (params.get("search") or "").strip()
        if search:
            qs = qs.filter(
                Q(numero__icontains=search) | Q(cotizacion__numero__icontains=search)
                | Q(cliente__nombre__icontains=search) | Q(referencia__icontains=search)
            )
        estado = params.get("estado") or "en_curso"
        if cot_id or orden_id:
            estado = "todas"
        if estado == "en_curso":
            qs = qs.filter(tiene_pendientes=True).order_by(
                F("fecha_entrega").asc(nulls_last=True), "creado")
        elif estado == "terminadas":
            qs = qs.filter(tiene_pendientes=False).order_by("-modificado")
        else:
            qs = qs.order_by("-tiene_pendientes", F("fecha_entrega").asc(nulls_last=True), "-creado")
        page = self.paginate_queryset(qs)
        filas = [seguimiento.orden_payload(op) for op in (page if page is not None else qs)]
        if page is not None:
            return self.get_paginated_response(filas)
        return Response(filas)

    @action(detail=True, methods=["post"], url_path="duplicar")
    def duplicar(self, request, pk=None):
        """POST /api/cotizaciones/{id}/duplicar/ — copia la COT (y sus procesos) como borrador nuevo.

        Permite cotizar el mismo producto con condiciones distintas (p. ej. tarifa
        con o sin suministros del cliente) sin re-digitar todo.
        """
        _require_cotizar(request)
        cot = self.get_object()
        procesos = list(cot.procesos.all())
        with transaction.atomic():
            copia = cot
            copia.pk = None
            copia.id = None
            copia.numero = ""
            copia.estado = "borrador"
            copia.fecha = timezone.localdate()
            copia.save()
            for p in procesos:
                p.pk = None
                p.id = None
                p.cotizacion = copia
                p.save()
        return Response(CotizacionSerializer(copia).data, status=201)

    @action(detail=True, methods=["post"], url_path="enviar")
    def enviar_correo(self, request, pk=None):
        """POST /api/cotizaciones/{id}/enviar/ — envía cotización por correo con PDF adjunto."""
        _require_cotizar(request)
        cot = self.get_object()
        email_destino = request.data.get("email") or (cot.cliente.email if cot.cliente.email else None)
        if not email_destino:
            return Response({"error": "No hay email de destino configurado."}, status=400)

        extra_emails = [e for e in request.data.get("extra_emails", []) if e and e.strip()]
        all_recipients = [email_destino] + extra_emails

        raw_rows = request.data.get("proc_rows", [])
        ctx = {
            "cot": cot,
            "proc_rows": [{"nombre": p.get("nombre", ""), "costo": _fmt_cop(p.get("costo", 0)), "detalle": str(p.get("detalle", ""))[:120]} for p in raw_rows],
            "costo_papel": _fmt_cop(request.data.get("costo_papel", 0)),
            "mostrar_papel": float(request.data.get("costo_papel", 0) or 0) > 0,
            "total_costos_op": _fmt_cop(request.data.get("total_costos_op", 0)),
            "valor_unitario": _fmt_cop(request.data.get("valor_unitario", 0)),
            "valor_unitario_label": str(request.data.get("valor_unitario_label", "") or "Valor unitario")[:40],
            "valor_total": _fmt_cop(request.data.get("valor_total", 0)),
            "logo_uri": _logo_data_uri(),
            "firma": _firma_ctx(request.user),
        }
        raw_opciones = request.data.get("opciones") or []
        ctx["opciones"] = [_fmt_opcion_cot(o) for o in raw_opciones] if len(raw_opciones) >= 2 else []

        try:
            html_email = render_to_string("cotizaciones/email_cotizacion.html", ctx)
            html_pdf = render_to_string("cotizaciones/pdf_cotizacion.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()

            msg = EmailMessage(
                subject=f"Cotización {cot.numero} — Troqueles INK",
                body=html_email,
                from_email=settings.DEFAULT_FROM_EMAIL,
                to=all_recipients,
            )
            msg.content_subtype = "html"
            msg.attach(f"Cotizacion_{cot.numero}.pdf", pdf_bytes, "application/pdf")
            sent = msg.send()
            if not sent:
                return Response({"error": "SMTP no confirmó el envío (send() = 0)."}, status=502)
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        return Response({"ok": True, "enviado_a": all_recipients})

    @action(detail=True, methods=["patch"], url_path="estado")
    def cambiar_estado(self, request, pk=None):
        """PATCH /api/cotizaciones/{id}/estado/ — cambia solo el estado."""
        _require_cotizar(request)
        cotizacion = self.get_object()
        nuevo = request.data.get("estado")
        opciones = [c[0] for c in Cotizacion.ESTADO_CHOICES]
        if nuevo not in opciones:
            return Response({"error": f"Estado inválido. Opciones: {opciones}"}, status=400)
        cotizacion.estado = nuevo
        cotizacion.save(update_fields=["estado", "modificado"])
        return Response(CotizacionSerializer(cotizacion).data)

    @action(detail=True, methods=["post"], url_path="pdf_interno")
    def pdf_interno(self, request, pk=None):
        """POST /api/cotizaciones/{id}/pdf_interno/ — devuelve el PDF interno como descarga."""
        cot = self.get_object()
        raw_rows = request.data.get("proc_rows", [])
        ctx = {
            "cot": cot,
            "proc_rows": [{"nombre": p.get("nombre", ""), "costo": _fmt_cop(p.get("costo", 0)), "detalle": str(p.get("detalle", ""))[:120]} for p in raw_rows],
            "costo_papel": _fmt_cop(request.data.get("costo_papel", 0)),
            "mostrar_papel": float(request.data.get("costo_papel", 0) or 0) > 0,
            "total_costos_op": _fmt_cop(request.data.get("total_costos_op", 0)),
            "valor_unitario": _fmt_cop(request.data.get("valor_unitario", 0)),
            "valor_unitario_label": str(request.data.get("valor_unitario_label", "") or "Valor unitario")[:40],
            "valor_total": _fmt_cop(request.data.get("valor_total", 0)),
            "logo_uri": _logo_data_uri(),
            "firma": _firma_ctx(request.user),
        }
        raw_opciones = request.data.get("opciones") or []
        ctx["opciones"] = [_fmt_opcion_cot(o) for o in raw_opciones] if len(raw_opciones) >= 2 else []
        try:
            html_pdf = render_to_string("cotizaciones/pdf_cotizacion.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="Interno_{cot.numero}.pdf"'
        return response

    @action(detail=True, methods=["post"], url_path="crear_op")
    def crear_op(self, request, pk=None):
        """POST /api/cotizaciones/{id}/crear_op/ — convierte la COT aprobada en OP.

        Body: { valor_unitario, valor_total, total_costos, costo_papel } — valores
        efectivos del cálculo del front; se estampan en los overrides de la OP
        para que queden congelados (independientes de cambios futuros de precios).
        """
        _require_cotizar(request)
        cot = self.get_object()
        if cot.estado != "aprobada":
            return Response({"error": "Solo se puede crear OP desde una cotización aprobada."}, status=409)
        if cot.ordenes.exists():
            return Response({"error": "Esta cotización ya tiene una OP creada."}, status=409)

        def _num(key):
            try:
                v = float(request.data.get(key, 0) or 0)
            except (TypeError, ValueError):
                v = -1
            return v

        vals = {k: _num(k) for k in ("valor_unitario", "valor_total", "total_costos", "costo_papel")}
        if any(v < 0 for v in vals.values()):
            return Response({"error": "Valores de liquidación inválidos."}, status=400)

        with transaction.atomic():
            op = OrdenProduccion.objects.create(
                fecha=timezone.localdate(),
                cotizacion=cot,
                cliente=cot.cliente,
                referencia=cot.referencia,
                tamano=cot.tamano,
                cantidad=cot.cantidad,
                sobrante=cot.sobrante,
                cavidades=cot.cavidades,
                tipo_cliente=cot.tipo_cliente,
                molde_ancho=cot.molde_ancho,
                molde_alto=cot.molde_alto,
                pliego_tipo=cot.pliego_tipo,
                pliego_w=cot.pliego_w,
                pliego_h=cot.pliego_h,
                papel=cot.papel,
                precio_pliego=cot.precio_pliego,
                costo_papel_override=vals["costo_papel"],
                corte_inicial_active=cot.corte_inicial_active,
                corte_inicial_precio=cot.corte_inicial_precio,
                corte_final_active=cot.corte_final_active,
                corte_final_precio=cot.corte_final_precio,
                valor_unitario_override=vals["valor_unitario"],
                valor_total_override=vals["valor_total"],
                total_costos_override=vals["total_costos"],
                subtotal_override=cot.subtotal_override,
                margen=cot.margen,
                abono=0,
                condicion_pago=cot.condicion_pago,
                condicion_custom=cot.condicion_custom,
                tipo_facturacion=cot.tipo_facturacion,
                observaciones=cot.observaciones,
            )
            OpProceso.objects.bulk_create([
                OpProceso(
                    orden=op,
                    proceso_id=p.proceso_id,
                    active=p.active,
                    costo=p.costo,
                    costo_override=p.costo_override,
                    extras=p.extras,
                )
                for p in cot.procesos.all()
            ])
            cot.estado = "convertida"
            cot.save(update_fields=["estado", "modificado"])

        return Response(OrdenSerializer(op).data, status=201)


class DocumentoClienteViewSet(viewsets.ModelViewSet):
    queryset = DocumentoCliente.objects.select_related("cliente").prefetch_related("items")
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["numero", "cliente__nombre"]
    ordering_fields = ["creado", "fecha", "estado"]

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        # El documento cliente es el paso "Enviar al cliente" de la cotización:
        # lo usa quien cotiza (Admin o Comercial).
        _require_cotizar(request)

    def get_serializer_class(self):
        if self.action == "list":
            return DocumentoClienteListSerializer
        return DocumentoClienteSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        estado = self.request.query_params.get("estado")
        if estado:
            qs = qs.filter(estado=estado)
        return qs

    @action(detail=False, methods=["get"], url_path="siguiente_numero")
    def siguiente_numero(self, request):
        """GET /api/documentos/siguiente_numero/ — consecutivo que tomará el
        próximo documento cliente (vista previa, no reserva: DC-{pk} al guardar)."""
        return Response({"numero": f"DC-{_siguiente_pk(DocumentoCliente):04d}"})

    def _build_pdf_ctx(self, doc):
        return {
            "doc": doc,
            "firma": _firma_ctx(self.request.user),
            "items": [
                {
                    "referencia": item.referencia,
                    "descripcion": item.descripcion,
                    "tamano_display": item.tamano_display,
                    "especificaciones": item.especificaciones or [],
                    "cantidad": item.cantidad,
                    "valor_unitario": _fmt_cop(item.valor_unitario),
                    "valor_total": _fmt_cop(item.valor_total),
                    # Sin precio cargado no se imprime "$ 0": solo la cantidad.
                    "mostrar_precio": bool(item.valor_unitario or item.valor_total),
                }
                for item in doc.items.all()
            ],
            "logo_uri": _logo_data_uri(),
        }

    @action(detail=True, methods=["post"], url_path="pdf")
    def generar_pdf(self, request, pk=None):
        """POST /api/documentos/{id}/pdf/ — devuelve el PDF cliente como descarga."""
        doc = self.get_object()
        ctx = self._build_pdf_ctx(doc)
        try:
            html_pdf = render_to_string("cotizaciones/pdf_documento_cliente.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="Cotizacion_{doc.numero}.pdf"'
        return response

    @action(detail=True, methods=["post"], url_path="enviar")
    def enviar_correo(self, request, pk=None):
        """POST /api/documentos/{id}/enviar/ — envía el PDF cliente por correo."""
        doc = self.get_object()
        email_destino = request.data.get("email") or (doc.cliente.email if doc.cliente.email else None)
        if not email_destino:
            return Response({"error": "No hay email de destino configurado."}, status=400)

        extra_emails = [e for e in request.data.get("extra_emails", []) if e and e.strip()]
        all_recipients = [email_destino] + extra_emails

        ctx = self._build_pdf_ctx(doc)
        try:
            html_pdf = render_to_string("cotizaciones/pdf_documento_cliente.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()

            msg = EmailMessage(
                subject=f"Cotización {doc.numero} — Troqueles INK",
                body=html_pdf,
                from_email=settings.DEFAULT_FROM_EMAIL,
                to=all_recipients,
            )
            msg.content_subtype = "html"
            msg.attach(f"Cotizacion_{doc.numero}.pdf", pdf_bytes, "application/pdf")
            sent = msg.send()
            if not sent:
                return Response({"error": "SMTP no confirmó el envío (send() = 0)."}, status=502)
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)

        doc.estado = "enviado"
        doc.save(update_fields=["estado", "modificado"])
        return Response({"ok": True, "enviado_a": all_recipients})




class OrdenProduccionViewSet(viewsets.ModelViewSet):
    """Órdenes de producción. Módulo admin-only, sin estados."""

    queryset = OrdenProduccion.objects.select_related(
        "cliente", "cotizacion", "papel", "remision", "remision__consolidada_en_remision"
    ).prefetch_related("procesos")
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["numero", "cliente__nombre", "referencia"]
    ordering_fields = ["creado", "fecha"]

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        # list/retrieve/create/update/next_numero: reservado a General y
        # Troquelador (`_ACCIONES_ORDENES_DIRECTAS` abajo) — Guillotina y
        # Estaciones no tienen nada que hacer en la pantalla de Órdenes (CRUD)
        # ni en el modal de "+ Nueva tarea de troquel". Los campos monetarios
        # se ocultan en el serializer para quien no sea staff; `_solo_op_directa`
        # le cierra al no-staff las OPs que nacieron de una cotización, que son
        # del Admin.
        if self.action in ("list", "retrieve", "produccion", "buscar", "produccion_pendientes", "enviar_remision", "remision_pdf", "cancelar_remision", "remisionables_operador", "remisionables_produccion", "remisionables_central", "previsualizar_remision_operador", "editar_desde_remision", "consolidar_remision_operador", "remision_operador_pdf", "remisiones_generadas_operador", "devolver_remision_operador", "descartar_remisionable_operador", "remisiones_solicitadas", "editar_campos", "cambios", "create", "update", "partial_update", "next_numero"):
            self._require_rol_produccion(request)
            return
        _require_admin(request)

    # Acciones del Operador que además de "autenticado" exigen un rol de
    # producción concreto (ver cotizaciones/roles.py). `produccion_pendientes`
    # se valida a sí misma más abajo porque su chequeo depende de query params
    # (?estacion= vs ?proceso=troquel).
    #
    # Las remisiones de producción de cadena son de General. El Troquelador
    # también puede cerrar y remisionar las OPs que son únicamente de troquel;
    # esas son las que aparecen en `remisionables_operador`.
    _ACCIONES_REMISIONES_GENERALES = {
        "remisionables_produccion",
    }
    _ACCIONES_ALGUNA_REMISION = {
        "enviar_remision", "remision_pdf", "cancelar_remision",
        "remisiones_solicitadas",
        "remisionables_operador", "descartar_remisionable_operador",
        "consolidar_remision_operador", "remision_operador_pdf",
        "remisiones_generadas_operador", "devolver_remision_operador",
        # Producción › Remisiones (central page): the queue filters production
        # orders by role itself; the preview runs the same checks as generating.
        "remisionables_central", "previsualizar_remision_operador",
        # Corrections from the preview check their own (narrower) role inside.
        "editar_desde_remision",
    }
    # CRUD de la OP en sí (pantalla "Órdenes (CRUD)" y el modal de "+ Nueva
    # tarea de troquel" en Troqueles.jsx): General y Troquelador, no Guillotina
    # ni Estaciones — igual que `_ACCIONES_ALGUNA_REMISION`, mismo chequeo.
    _ACCIONES_ORDENES_DIRECTAS = {
        "list", "retrieve", "create", "update", "partial_update", "next_numero",
    }

    def _require_rol_produccion(self, request):
        if request.user.is_staff:
            return
        accion = self.action
        if accion in self._ACCIONES_REMISIONES_GENERALES:
            _require_remisiones_generales(request)
        elif accion in self._ACCIONES_ALGUNA_REMISION or accion in self._ACCIONES_ORDENES_DIRECTAS:
            _require_alguna_remision(request)

    def _solo_troquel_puro_para_no_general(self, request, ops):
        """Evita que un troquelador acceda por API a remisiones de cadena.

        La interfaz solo le muestra troqueles puros, pero esta validación deja
        la misma frontera de permisos también para llamadas directas.
        """
        if roles.puede_remisiones_generales(request.user):
            return
        if any(op.procesos.filter(
            proceso_id__in=chain.CHAIN_PROCESOS, active=True
        ).exists() for op in ops):
            raise PermissionDenied(
                "Solo puedes gestionar remisiones de tareas únicamente de troquel."
            )

    def _solo_op_directa(self, request):
        """Le cierra al Operador las OPs derivadas de una cotización.

        En esas, lo único editable es la liquidación (OP_LOCKED_WHITELIST), que
        es justo lo que él no puede tocar: mejor un 403 claro que un PATCH que
        no cambia nada.
        """
        if request.user.is_staff:
            return
        if self.get_object().cotizacion_id is not None:
            raise PermissionDenied(
                "Esta OP viene de una cotización: solo el administrador puede editarla."
            )

    def update(self, request, *args, **kwargs):
        # DRF's partial_update also lands here (update(partial=True)).
        self._solo_op_directa(request)
        with transaction.atomic():
            antes = self._procesos_activos(self.get_object())
            response = super().update(request, *args, **kwargs)
            if self._sync_remision_con_trabajo(self.get_object(), antes):
                # The remission changed under the response: send it fresh.
                response.data = self.get_serializer(self.get_object()).data
        return response

    @staticmethod
    def _procesos_activos(op):
        return {p.proceso_id for p in op.procesos.all() if p.active}

    def _sync_remision_con_trabajo(self, op, antes):
        """Keep the OP's pending remission in step with new work.

        A finished OP gets a pending remission on its own (`_maybe_crear_remision`).
        When the client then orders more work on the SAME OP (e.g. a printing
        job after the die), the OP is reopened: the pending remission is taken
        back so the OP leaves the remissions queue and goes through production
        again; once the new work is done the remission is recreated with
        everything together. If that remission already went out, the work
        cannot be added silently: it has to be returned from Historial first.
        Undoing the new work before it is done brings the remission back.
        Returns True if the remission was removed or recreated.
        """
        despues = self._procesos_activos(op)
        es_trabajo = lambda pid: pid != "otros" and not pid.startswith("otros_")
        nuevos = {pid for pid in despues - antes if es_trabajo(pid)}
        rem = Remision.objects.filter(orden=op).first()
        pendientes_nuevos = [
            p for p in op.procesos.all()
            if p.proceso_id in nuevos and p.active and not p.completado
        ]
        if pendientes_nuevos and rem is not None:
            destino = rem.consolidada_en_remision if rem.estado == "consolidada" else rem
            if destino is not None and destino.estado == "liquidada":
                raise ValidationError({"procesos": [
                    f"La remisión {destino.numero} de {op.numero} ya fue liquidada: el trabajo "
                    "nuevo no se puede agregar a esta OP. Crea una OP nueva para él."
                ]})
            if destino is not None and (destino.generada_en or destino.enviada_en):
                raise ValidationError({"procesos": [
                    f"La remisión {destino.numero or ''} de {op.numero} ya se generó. Para agregarle "
                    "trabajo, primero devuélvela desde Producción › Remisiones › Historial."
                ]})
            error = _borrar_remision_de_op(
                op, self.request.user, "Se agregó trabajo nuevo a la OP")
            if error:
                raise ValidationError({"procesos": [error]})
            return True
        if rem is None and {pid for pid in antes - despues if es_trabajo(pid)}:
            # The new work was removed again before being done: the OP is back
            # to finished, so its remission comes back too.
            if any(p.active and p.completado for p in op.procesos.all()):
                return _maybe_crear_remision(op) is not None
        return False

    def get_queryset(self):
        qs = super().get_queryset()
        # Las OP ya remisionadas salen de los LISTADOS de producción, pero siguen
        # accesibles por detalle (retrieve, troquel_costos, etc.) para que el
        # Admin pueda editar precios aunque ya se haya generado la remisión.
        # "Remisionada" = su remisión ya salió (generada, enviada, liquidada o
        # fusionada). Una que solo está pendiente sigue en la lista: la OP aún
        # puede recibir trabajo nuevo (ver `_sync_remision_con_trabajo`).
        if self.action == "list" and not self.request.query_params.get("incluir_remisionadas"):
            qs = qs.filter(
                Q(remision__isnull=True)
                | Q(remision__estado="pendiente", remision__generada_en__isnull=True,
                    remision__enviada_en__isnull=True)
            )
        cliente_id = self.request.query_params.get("cliente")
        if cliente_id:
            qs = qs.filter(cliente_id=cliente_id)
        origen = self.request.query_params.get("origen")
        if origen == "cotizacion":
            qs = qs.filter(cotizacion__isnull=False)
        elif origen == "directa":
            qs = qs.filter(cotizacion__isnull=True)
        proceso_id = self.request.query_params.get("proceso")
        if proceso_id:
            ids = proceso_id.split(",")
            qs = qs.filter(procesos__proceso_id__in=ids, procesos__active=True).distinct()
            # Una OP con formato de cuchillas enviado (pendiente → Revisar troqueles) o
            # aprobado (→ remisión) sale de "OPs en Troquel". Los devueltos/borrador siguen
            # en la lista porque el troquel aún está en curso con el Operador.
            if self.action == "list" and "troquel" in ids:
                qs = qs.exclude(formatos_cuchillas__estado__in=["pendiente", "aprobado"])
        return qs

    def get_serializer_class(self):
        if self.action == "list":
            return OrdenListSerializer
        return OrdenSerializer

    def destroy(self, request, *args, **kwargs):
        factura = self.get_object().factura_activa()
        if factura:
            return Response(
                {"detail": f"La OP ya está en la factura {factura.codigo} y no puede eliminarse."},
                status=400,
            )
        try:
            return super().destroy(request, *args, **kwargs)
        except ProtectedError:
            return Response(
                {"detail": "La OP ya tiene remisión y no puede eliminarse."},
                status=400,
            )

    @action(detail=False, methods=["get"], url_path="next_numero")
    def next_numero(self, request):
        """GET /api/ordenes/next_numero/ — número estimado de la próxima OP.

        En SQLite el id usa AUTOINCREMENT (la secuencia no retrocede al borrar),
        así que el estimado sale de sqlite_sequence y no solo de Max(id).
        """
        max_id = OrdenProduccion.objects.aggregate(m=Max("id"))["m"] or 0
        if connection.vendor == "sqlite":
            table = OrdenProduccion._meta.db_table
            with connection.cursor() as cur:
                cur.execute("SELECT seq FROM sqlite_sequence WHERE name = %s", [table])
                row = cur.fetchone()
            if row and row[0]:
                max_id = max(max_id, int(row[0]))
        return Response({"next": f"OP-{max_id + 1:04d}"})

    def _ctx_admin(self, op, data):
        raw_rows = data.get("proc_rows", [])
        saldo = float(data.get("valor_total", 0) or 0) - float(op.abono or 0)
        return {
            "op": op,
            "proc_rows": [{"nombre": p.get("nombre", ""), "costo": _fmt_cop(p.get("costo", 0)), "detalle": str(p.get("detalle", ""))[:120]} for p in raw_rows],
            "costo_papel": _fmt_cop(data.get("costo_papel", 0)),
            "mostrar_papel": float(data.get("costo_papel", 0) or 0) > 0,
            "total_costos_op": _fmt_cop(data.get("total_costos_op", 0)),
            "valor_unitario": _fmt_cop(data.get("valor_unitario", 0)),
            "valor_unitario_label": str(data.get("valor_unitario_label", "") or "Valor unitario")[:40],
            "valor_total": _fmt_cop(data.get("valor_total", 0)),
            "abono": _fmt_cop(op.abono),
            "saldo": _fmt_cop(saldo),
            "logo_uri": _logo_data_uri(),
        }

    @action(detail=True, methods=["post"], url_path="pdf_admin")
    def pdf_admin(self, request, pk=None):
        """POST /api/ordenes/{id}/pdf_admin/ — PDF completo (cliente + finanzas)."""
        op = self.get_object()
        ctx = self._ctx_admin(op, request.data)
        try:
            html_pdf = render_to_string("cotizaciones/pdf_op_admin.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="{op.numero}_admin.pdf"'
        return response

    @action(detail=True, methods=["post"], url_path="pdf_produccion")
    def pdf_produccion(self, request, pk=None):
        """POST /api/ordenes/{id}/pdf_produccion/ — PDF para taller.

        Sin datos de cliente ni valores monetarios.
        """
        op = self.get_object()
        raw_rows = request.data.get("proc_rows", [])
        ctx = {
            "op": op,
            "proc_rows": [{"nombre": p.get("nombre", ""), "detalle": str(p.get("detalle", ""))[:120]} for p in raw_rows],
            "unidades_por_pliego": request.data.get("unidades_por_pliego", ""),
            "tamanos_por_pliego": request.data.get("tamanos_por_pliego", ""),
            "pliegos_necesarios": request.data.get("pliegos_necesarios", ""),
            "papel_referencia": request.data.get("papel_referencia", ""),
            "logo_uri": _logo_data_uri(),
        }
        try:
            html_pdf = render_to_string("cotizaciones/pdf_op_produccion.html", ctx)
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="{op.numero}_produccion.pdf"'
        return response

    @action(detail=True, methods=["patch"], url_path=r"procesos/(?P<proceso_id>[^/.]+)/completado")
    def toggle_proceso_completado(self, request, pk=None, proceso_id=None):
        """PATCH /api/ordenes/{id}/procesos/{proceso_id}/completado/ — Body: { completado: bool }.

        Solo para ítems de servicio sin máquina ni formato propios (diseño,
        muestra, envío, etc.): los procesos de la cadena y troquel solo se
        completan con un registro real (RegistroProceso / FormatoCuchillas
        aprobado), nunca con este toggle manual.
        """
        if proceso_id in chain.CHAIN_PROCESOS or proceso_id == "troquel":
            return Response(
                {
                    "code": "requiere_registro_real",
                    "error": "Este proceso solo se completa con un registro real en su estación.",
                },
                status=409,
            )
        op = self.get_object()
        try:
            proceso = op.procesos.get(proceso_id=proceso_id)
        except OpProceso.DoesNotExist:
            return Response({"error": "Proceso no encontrado en esta OP."}, status=404)
        completado = bool(request.data.get("completado"))
        proceso.completado = completado
        proceso.completado_en = timezone.now() if completado else None
        proceso.save(update_fields=["completado", "completado_en"])
        if completado:
            # OP fresca: el prefetch de procesos quedó desactualizado tras el save.
            _maybe_crear_remision(OrdenProduccion.objects.get(pk=op.pk))
        return Response(OpProcesoSerializer(proceso).data)

    @action(detail=False, methods=["post"], url_path=r"procesos/(?P<proceso_id>[^/.]+)/prioridades")
    def set_proceso_prioridades(self, request, proceso_id=None):
        """POST /api/ordenes/procesos/{proceso_id}/prioridades/ — Body: { orden_ids: [id, ...] }.

        Reordena la cola arrastrando: la posición en la lista es la prioridad
        (1 = primero). Solo se numeran las OPs que llegan en la lista.
        """
        return self._guardar_prioridades(request, [proceso_id], f"proceso '{proceso_id}'")

    @action(detail=False, methods=["post"], url_path="procesos/troquel/prioridades-clientes")
    def set_troquel_cliente_prioridades(self, request):
        """POST /api/ordenes/procesos/troquel/prioridades-clientes/.

        Body: ``{ cliente_ids: [id, ...] }``. La lista ordena todos los
        clientes activos de Troqueles; las OPs de cada cliente se mantienen
        juntas y FIFO. Solo Admin (por ``initial``).
        """
        if "cliente_ids" not in request.data:
            return Response({"error": "Se espera 'cliente_ids' como lista."}, status=400)
        try:
            orden_ids = reordenar_cola_troquel_por_clientes(request.data.get("cliente_ids"))
        except ValueError as exc:
            return Response({"error": str(exc)}, status=400)
        return Response({"ok": True, "total": len(orden_ids), "orden_ids": orden_ids})

    @action(detail=False, methods=["post"], url_path=r"estaciones/(?P<estacion_id>[^/.]+)/prioridades")
    def set_estacion_prioridades(self, request, estacion_id=None):
        """POST /api/ordenes/estaciones/{estacion_id}/prioridades/ — Body: { orden_ids: [id, ...] }.

        Igual que la de un proceso suelto, pero para la cola de una estación de
        la cadena: numera TODOS los procesos que esa estación cubre (Barnizadora
        puede tener uvTotal + uvParcial en la misma OP), porque la cola se
        ordena por el menor de ellos.
        """
        if estacion_id not in chain.ESTACION_POR_ID:
            return Response({"error": "Estación desconocida."}, status=400)
        est = chain.ESTACION_POR_ID[estacion_id]
        return self._guardar_prioridades(
            request, est["procesos"], f"procesos de {est['label']}"
        )

    def _guardar_prioridades(self, request, proceso_ids, que):
        """Numera 1..N la prioridad de `proceso_ids` según el orden de orden_ids.

        Admin-only: priorizar la cola es decisión suya, no de quien la trabaja
        (bloqueado en `initial` — set_proceso_prioridades/set_estacion_prioridades
        ya no están en la whitelist del Operador).
        """
        orden_ids = request.data.get("orden_ids")
        if not isinstance(orden_ids, list):
            return Response({"error": "Se espera 'orden_ids' como lista."}, status=400)

        procesos = {}
        for p in OpProceso.objects.filter(
            proceso_id__in=proceso_ids, orden_id__in=orden_ids
        ):
            procesos.setdefault(p.orden_id, []).append(p)
        faltantes = [i for i in orden_ids if i not in procesos]
        if faltantes:
            return Response({"error": f"OPs sin {que}: {faltantes}"}, status=400)

        with transaction.atomic():
            actualizados = []
            for pos, orden_id in enumerate(orden_ids, start=1):
                for proceso in procesos[orden_id]:
                    proceso.prioridad = pos
                    actualizados.append(proceso)
            OpProceso.objects.bulk_update(actualizados, ["prioridad"])
        return Response({"ok": True, "total": len(actualizados)})

    @action(detail=True, methods=["get"], url_path="produccion")
    def produccion(self, request, pk=None):
        """GET /api/ordenes/{id}/produccion/ — OP sanitizada para el Operador.

        Sin cliente ni valores monetarios; incluye el modelo del troquel sanitizado.
        """
        op = self.get_object()
        return Response(OrdenOperadorSerializer(op, context={"request": request}).data)

    @action(detail=True, methods=["patch"], url_path="editar-campos")
    def editar_campos(self, request, pk=None):
        """PATCH /api/ordenes/{id}/editar-campos/ — Operador (o Admin) edita referencia,
        fecha_entrega y cliente de la OP. Cada cambio queda auditado en OrdenCambio.

        En OPs derivadas de una cotización el cliente queda bloqueado (coherente con
        OP_LOCKED_WHITELIST); referencia y fecha_entrega siguen editables.
        """
        op = self.get_object()
        data = request.data or {}

        # Campos permitidos según origen de la OP.
        campos_permitidos = ["referencia", "fecha_entrega"]
        if op.cotizacion_id is None:
            campos_permitidos.append("cliente")

        errores = {}
        pendientes = {}  # campo -> valor validado a asignar
        if "referencia" in data:
            pendientes["referencia"] = str(data.get("referencia") or "").strip()
        if "fecha_entrega" in data:
            fe = data.get("fecha_entrega")
            if fe in (None, ""):
                pendientes["fecha_entrega"] = None
            else:
                parsed = parse_date(str(fe))
                if parsed is None:
                    errores["fecha_entrega"] = "Fecha inválida (use AAAA-MM-DD)."
                else:
                    pendientes["fecha_entrega"] = parsed
        if "cliente" in data and "cliente" in campos_permitidos:
            cliente_id = data.get("cliente")
            cliente = Cliente.objects.filter(pk=cliente_id).first() if cliente_id else None
            if cliente is None:
                errores["cliente"] = "Cliente no encontrado."
            else:
                pendientes["cliente"] = cliente

        if errores:
            return Response(errores, status=400)

        antes = auditoria.snapshot_orden(op)
        for campo, valor in pendientes.items():
            setattr(op, campo, valor)
        op.save()
        if "cliente" in pendientes and op.procesos.filter(
            proceso_id="troquel", active=True, completado=False
        ).exists():
            reordenar_cola_troquel_por_clientes()
        auditoria.registrar_diff(op, antes, auditoria.snapshot_orden(op), request.user)
        return Response(OrdenOperadorSerializer(op, context={"request": request}).data)

    @action(detail=True, methods=["get"], url_path="cambios")
    def cambios(self, request, pk=None):
        """GET /api/ordenes/{id}/cambios/ — historial de auditoría de la OP.

        Todo cambio asociado a la OP (OP, procesos, formato de cuchillas,
        registros de estación, costos, acciones). Abierto a quien trabaja la OP
        en producción; al no-Admin se le quitan los cambios de dinero.
        """
        op = OrdenProduccion.objects.filter(pk=pk).first()
        if op is None:
            raise NotFound("OP no encontrada.")
        qs = op.cambios.select_related("usuario", "usuario__perfil_operador", "orden")
        if not request.user.is_staff:
            qs = qs.filter(dinero=False)
        return Response(OrdenCambioSerializer(qs, many=True).data)

    @action(detail=False, methods=["get"], url_path="buscar")
    def buscar(self, request):
        """GET /api/ordenes/buscar/?numero=OP-0001 — búsqueda por número (Operador).

        Devuelve la OP sanitizada, evitando exponer la lista admin con cliente.
        """
        numero = (request.query_params.get("numero") or "").strip()
        if not numero:
            return Response({"error": "Falta el parámetro 'numero'."}, status=400)
        op = OrdenProduccion.objects.filter(numero__iexact=numero).first()
        if op is None:
            op = OrdenProduccion.objects.filter(numero__icontains=numero).first()
        if op is None:
            return Response({"error": "OP no encontrada."}, status=404)
        return Response(OrdenOperadorSerializer(op, context={"request": request}).data)

    @action(detail=False, methods=["get"], url_path="produccion_pendientes")
    def produccion_pendientes(self, request):
        """GET /api/ordenes/produccion_pendientes/?proceso=troquel — lista para el Operador.

        OPs con un proceso activo pendiente (no completado). Ordenadas por la
        prioridad que el Admin le dio al proceso (1 = primero; sin prioridad al
        final) y, a igualdad, por fecha de entrega ascendente.
        Vista sanitizada: sin valores monetarios (el cliente sí es visible).
        """
        proceso_id = (request.query_params.get("proceso") or "").strip()
        estacion_id = (request.query_params.get("estacion") or "").strip()
        qs = OrdenProduccion.objects.select_related("cliente").prefetch_related("procesos", "formatos_cuchillas")

        if estacion_id:
            # Cola de una estación de la cadena (impresora → … → troqueladora).
            # A diferencia de `?proceso=`, aquí la visibilidad NO la marca el
            # Admin: la OP entra sola cuando le llega el turno.
            if estacion_id not in chain.ESTACION_POR_ID:
                return Response({"error": "Estación desconocida."}, status=400)
            _require_estacion(request, estacion_id)
            est = chain.ESTACION_POR_ID[estacion_id]
            bloqueantes = OpProceso.objects.filter(
                orden=OuterRef("pk"), active=True, completado=False,
                proceso_id__in=chain.procesos_anteriores(estacion_id),
            )
            qs = (
                qs.prefetch_related("registros_proceso")
                .filter(
                    procesos__proceso_id__in=est["procesos"],
                    procesos__active=True,
                    procesos__completado=False,
                )
                .distinct()
                # Bloqueo duro: mientras quede un proceso activo pendiente de una
                # estación anterior, la OP no aparece en esta cola.
                .exclude(Exists(bloqueantes))
                .annotate(
                    prioridad_estacion=Subquery(
                        OpProceso.objects.filter(
                            orden=OuterRef("pk"), proceso_id__in=est["procesos"]
                        ).order_by(F("prioridad").asc(nulls_last=True)).values("prioridad")[:1]
                    )
                )
                .order_by(
                    F("prioridad_estacion").asc(nulls_last=True),
                    F("fecha_entrega").asc(nulls_last=True),
                    "creado",
                )
            )
            return Response(
                OrdenEstacionSerializer(
                    qs, many=True, context={"request": request, "estacion": estacion_id}
                ).data
            )

        if proceso_id:
            if proceso_id == "troquel":
                _require_troqueles(request)
            # Todas estas condiciones van en un solo filter() para que apliquen a
            # la MISMA fila de proceso (no a filas distintas de la misma OP).
            proc_cond = {
                "procesos__proceso_id": proceso_id,
                "procesos__active": True,
                "procesos__completado": False,
            }
            qs = qs.filter(**proc_cond).distinct()
            if proceso_id == "troquel":
                # OPs con formato esperando aprobación del Admin no están
                # pendientes para el Operador (los devueltos sí reaparecen).
                qs = qs.exclude(formatos_cuchillas__estado="pendiente")
            # La prioridad del Admin manda sobre la fecha de entrega. Se anota con
            # subconsulta: order_by sobre 'procesos__' abriría un segundo JOIN.
            qs = qs.annotate(
                prioridad_proceso=Subquery(
                    OpProceso.objects.filter(
                        orden=OuterRef("pk"), proceso_id=proceso_id
                    ).values("prioridad")[:1]
                )
            ).order_by(
                F("prioridad_proceso").asc(nulls_last=True),
                F("fecha_entrega").asc(nulls_last=True),
                "creado",
            )
            return Response(
                OrdenOperadorSerializer(qs, many=True, context={"request": request}).data
            )
        # Sin filtro: "todo lo pendiente en el taller" — solo el rol general
        # (o el Admin) lo ve completo, sin recortar por estación.
        if not request.user.is_staff and not roles.puede_remisiones_generales(request.user):
            raise PermissionDenied("No tienes acceso a esta vista.")
        qs = qs.order_by(F("fecha_entrega").asc(nulls_last=True), "creado")
        data = OrdenOperadorSerializer(qs, many=True, context={"request": request}).data
        return Response(data)

    @action(detail=True, methods=["get", "patch"], url_path="troquel_costos")
    def troquel_costos(self, request, pk=None):
        """GET/PATCH /api/ordenes/{id}/troquel_costos/ — líneas de costo (solo Admin).

        Las líneas se siembran desde el formato de cuchillas del Operador y el
        Admin las edita (cantidad × precio). PATCH body: {"items": [...]}.
        El total se refleja en el costo del proceso troquel de la OP.
        """
        op = self.get_object()
        if request.method == "PATCH":
            raw = request.data.get("items")
            if not isinstance(raw, list):
                return Response({"error": "items debe ser una lista."}, status=400)
            items = []
            for i in raw:
                if not isinstance(i, dict):
                    return Response({"error": "Cada línea debe ser un objeto."}, status=400)
                try:
                    cantidad = float(i.get("cantidad") or 0)
                    precio = float(i.get("precio") or 0)
                except (TypeError, ValueError):
                    return Response({"error": "cantidad y precio deben ser numéricos."}, status=400)
                if cantidad < 0 or precio < 0:
                    return Response({"error": "cantidad y precio no pueden ser negativos."}, status=400)
                items.append({
                    "key": str(i.get("key") or ""),
                    "price_key": str(i.get("price_key") or i.get("key") or ""),
                    "concepto": str(i.get("concepto") or "")[:100],
                    "detalle": str(i.get("detalle") or "")[:200],
                    "unidad": str(i.get("unidad") or "")[:10],
                    "cantidad": cantidad,
                    "precio": precio,
                })
            modelo, _ = TroquelModelo.objects.get_or_create(orden=op)
            antes = auditoria.snapshot_costos_troquel(modelo.costos_items)
            modelo.costos_items = items
            modelo.save(update_fields=["costos_items", "modificado"])
            auditoria.registrar_diff(
                op, antes, auditoria.snapshot_costos_troquel(items), request.user,
                origen=auditoria.ORIGEN_COSTOS_TROQUEL,
            )
            _aplicar_costo_troquel(op, _costos_items_total(items))
        else:
            modelo = getattr(op, "troquel_modelo", None)
            if not modelo or not modelo.costos_items:
                # bootstrap para formatos previos a esta función
                modelo = _sync_troquel_costos(op) or modelo
        items = list(modelo.costos_items) if modelo else []
        for i in items:
            i["total"] = round(float(i.get("cantidad") or 0) * float(i.get("precio") or 0), 2)
        return Response({"items": items, "total": _costos_items_total(items)})

    def _op_para_remision(self, request, pk):
        """(op, error_response) para las acciones de remisión del Operador.

        No usa get_object(): el queryset excluye OPs ya remisionadas (404).
        Si faltan los precios del troquel registra la solicitud (alerta
        persistente del Admin) y devuelve 409 precios_pendientes.
        La aprobación del formato NO condiciona nada, solo los precios.
        """
        op = OrdenProduccion.objects.filter(pk=pk).first()
        if op is None:
            return None, Response({"error": "OP no encontrada."}, status=404)
        if _troquel_costos_total(op) <= 0:
            OrdenProduccion.objects.filter(pk=op.pk).update(
                remision_solicitada_en=timezone.now(),
                remision_solicitada_por=request.user,
            )
            return None, Response({
                "code": "precios_pendientes",
                "error": "El administrador aún no ha completado los precios del troquel.",
            }, status=409)
        return op, None

    @action(detail=True, methods=["post"], url_path="enviar_remision")
    def enviar_remision(self, request, pk=None):
        """POST /api/ordenes/{id}/enviar_remision/ — Operador o Admin.

        Envía el PDF CLIENTE de la remisión (creándola si no existe) al correo
        del cliente + contaduría. Body {"email"} opcional: reemplaza el correo
        del cliente (el Operador no ve el registrado y puede digitarlo).
        Bloqueado si los costos del troquel siguen en 0 (409 precios_pendientes).
        """
        op, error = self._op_para_remision(request, pk)
        if error:
            return error

        rem = Remision.objects.filter(orden=op).first()
        if rem and rem.estado != "pendiente":
            return Response({
                "code": "ya_enviada",
                "error": f"La remisión {rem.numero} ya fue enviada o consolidada.",
            }, status=409)
        if rem is None:
            rem = _crear_remision(op)

        email = (request.data.get("email") or "").strip() or None
        data, status_code = _liquidar_remision(rem, email=email)
        if status_code == 200:
            # Sin datos financieros ni de contacto para el Operador
            data["remision_numero"] = rem.numero
        return Response(data, status=status_code)

    @action(detail=True, methods=["post"], url_path="remision_pdf")
    def remision_pdf(self, request, pk=None):
        """POST /api/ordenes/{id}/remision_pdf/ — Operador o Admin.

        Descarga el PDF CLIENTE de la remisión (creándola en pendiente si no
        existe) para imprimirla. Nunca genera la plantilla admin. Mismo
        bloqueo por precios que enviar_remision.
        """
        op, error = self._op_para_remision(request, pk)
        if error:
            return error

        rem = Remision.objects.filter(orden=op).first() or _crear_remision(op)
        pdf_bytes, error = _render_pdf_numerado(rem, lambda: WeasyprintHTML(
            string=render_to_string("cotizaciones/pdf_remision.html", _remision_pdf_ctx(rem)),
        ).write_pdf())
        if error:
            return error
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="Remision_{rem.numero}.pdf"'
        return response

    @action(detail=True, methods=["post"], url_path="cancelar_remision")
    def cancelar_remision(self, request, pk=None):
        """POST /api/ordenes/{id}/cancelar_remision/ — Operador o Admin.

        Elimina la remisión pendiente de la OP (si existe) para sacarla de la
        cola y poder generarla de nuevo más adelante. Bloqueado si ya fue
        enviada, liquidada o consolidada (estado != pendiente).
        """
        op = OrdenProduccion.objects.filter(pk=pk).first()
        if op is None:
            return Response({"error": "OP no encontrada."}, status=404)
        rem = Remision.objects.filter(orden=op).first()
        if rem is None:
            return Response({"ok": True})
        if rem.estado != "pendiente":
            return Response({
                "error": f"La remisión {rem.numero} ya fue enviada o consolidada.",
            }, status=409)
        error = _error_facturada(rem)
        if error:
            return Response({"error": error}, status=409)
        _retirar_remision(rem, request.user, "Cancelada desde la cola de remisiones")
        return Response({"ok": True})

    @action(detail=False, methods=["get"], url_path="remisionables_operador")
    def remisionables_operador(self, request):
        """GET /api/ordenes/remisionables_operador/ — Operador o Admin.

        OPs de troquel *puro* (troquel activo y ningún proceso de cadena
        activo — la tarea nace de "+ Nueva tarea de troquel") cuya remisión
        aún está pendiente (o aún no existe). Vista sanitizada (sin valores).
        El front agrupa por cliente y filtra en memoria.

        Una OP con troquel activo Y procesos de cadena (impresión, laminado…)
        es un trabajo completo de producción: su remisión vive en
        `remisionables_produccion`, no acá.

        Lo que el Operador ya generó sale de esta cola y vive en
        `remisiones_generadas_operador`, desde donde puede devolverse. Lo que
        el Operador descartó (`descartar_remisionable_operador`) también sale
        de aquí: la OP sigue intacta, queda a cargo del Admin.
        """
        data = RemisionableOperadorSerializer(
            self._qs_remisionables_troquel(), many=True, context={"request": request}
        ).data
        return Response(data)

    @staticmethod
    def _qs_remisionables_troquel():
        """Pure die tasks ready to remit (see `remisionables_operador`)."""
        return (
            OrdenProduccion.objects
            .filter(procesos__proceso_id="troquel", procesos__active=True)
            # One subquery so "active" and "chain" apply to the SAME process
            # row: a multi-valued exclude() matches them on different rows, so
            # an OP made from the full form (inactive chain rows + active
            # troquel) dropped out of every queue (OP-0151 local, OP-1485 prod).
            .exclude(Exists(OpProceso.objects.filter(
                orden_id=OuterRef("pk"), proceso_id__in=chain.CHAIN_PROCESOS, active=True,
            )))
            # Solo OP con el formato de cuchillas enviado: sin él no hay consumo
            # que remisionar, y uno devuelto tiene que corregirse y reenviarse
            # antes de volver a entrar en una remisión.
            .filter(formatos_cuchillas__estado__in=["pendiente", "aprobado"])
            .filter(remision_descartada_operador_en__isnull=True)
            .filter(
                Q(remision__isnull=True)
                | Q(remision__estado="pendiente", remision__generada_en__isnull=True)
            )
            .select_related("cliente", "remision")
            .distinct()
            .order_by("cliente__nombre", F("fecha_entrega").asc(nulls_last=True), "creado")
        )

    @action(detail=False, methods=["get"], url_path="remisionables_produccion")
    def remisionables_produccion(self, request):
        """GET /api/ordenes/remisionables_produccion/ — Operador o Admin.

        Completed chain orders and direct orders with an active `terminado`
        process. The latter can be remitted without station records. Pure die
        tasks stay in `remisionables_operador`.
        """
        data = RemisionableOperadorSerializer(
            self._qs_remisionables_produccion(), many=True, context={"request": request}
        ).data
        return Response(data)

    @action(detail=False, methods=["get"], url_path="remisionables_central")
    def remisionables_central(self, request):
        """GET /api/ordenes/remisionables_central/ — one queue for every exit.

        Producción › Remisiones (central page): pure die tasks plus, for whoever
        has general remissions (General / Admin), the production orders. Each
        row carries `tipo` ("troquel" | "produccion") so the screen can say
        what is being remitted. A Troquelador only gets his die tasks — same
        boundary `consolidar_remision_operador` enforces.
        """
        ctx = {"request": request}
        filas = [
            {**fila, "tipo": "troquel"}
            for fila in RemisionableOperadorSerializer(self._qs_remisionables_troquel(), many=True, context=ctx).data
        ]
        if roles.puede_remisiones_generales(request.user):
            ya = {f["id"] for f in filas}
            filas += [
                {**fila, "tipo": "produccion"}
                for fila in RemisionableOperadorSerializer(self._qs_remisionables_produccion(), many=True, context=ctx).data
                if fila["id"] not in ya
            ]
        filas.sort(key=lambda f: ((f["cliente_nombre"] or "").lower(), f["fecha_entrega"] or "9999", f["id"]))
        return Response(filas)

    @staticmethod
    def _qs_remisionables_produccion():
        """Production orders ready to remit (see `remisionables_produccion`)."""
        return (
            OrdenProduccion.objects
            .filter(remision_descartada_operador_en__isnull=True)
            .filter(
                Q(procesos__proceso_id__in=chain.CHAIN_PROCESOS,
                  procesos__active=True, remision__estado="pendiente",
                  remision__generada_en__isnull=True)
                | Q(cotizacion__isnull=True, procesos__proceso_id="terminado",
                    procesos__active=True, remision__isnull=True)
                | Q(cotizacion__isnull=True, procesos__proceso_id="terminado",
                    procesos__active=True, remision__estado="pendiente",
                    remision__generada_en__isnull=True)
            )
            .select_related("cliente", "remision")
            .distinct()
            .order_by("cliente__nombre", F("fecha_entrega").asc(nulls_last=True), "creado")
        )

    @action(detail=False, methods=["post"], url_path="consolidar_remision_operador")
    @transaction.atomic
    def consolidar_remision_operador(self, request):
        """POST /api/ordenes/consolidar_remision_operador/ — Operador o Admin.

        Body { "orden_ids": [int, ...] }. Asegura una
        remisión pendiente para cada OP (mismo cliente), fusiona todas en la
        primera y devuelve { remision_id, remision_numero }. No exige precios
        del troquel.

        La remisión queda marcada como generada: sus OPs salen de la cola del
        Operador. Todavía NO tiene número: el REM- lo toma al generar su PDF
        (`remision_operador_pdf`), y hasta entonces no aparece en ningún
        listado. Si el PDF falla, el cliente la devuelve a la cola con
        `devolver_remision_operador`.
        """
        target, error = self._preparar_remision_operador(request)
        if error is not None:
            return error
        # Observation / address typed in the preview travel with the remisión
        # and print on its PDF.
        _aplicar_datos_remision(target, request.data, save=True)
        # Se estampa aquí y no al descargar el PDF: `remision_operador_pdf`
        # también sirve para re-descargar desde el historial.
        campos = ["generada_en", "generada_por", "modificado"]
        target.generada_en = timezone.now()
        target.generada_por = request.user if request.user.is_authenticated else None
        target.save(update_fields=campos)
        return Response({"remision_id": target.id, "remision_numero": target.numero or ""})

    @action(detail=False, methods=["post"], url_path="previsualizar_remision_operador")
    def previsualizar_remision_operador(self, request):
        """POST /api/ordenes/previsualizar_remision_operador/ — Operador o Admin.

        Body { "orden_ids": [int, ...], "observacion_impresa"?, "direccion"?, "ciudad"? }.
        Exactly what `consolidar_remision_operador` would put in the remisión
        PDF — client, the number it would take, each die's consumption and each
        production order's records — without generating anything: the same
        preparation runs inside a transaction that is always rolled back. Same
        validations (and errors) as generating.

        Also carries what the editable preview needs: raw values and the
        record behind each printed line, whether this user may correct them
        (`puede_editar`) and the corrections already made from a preview.
        """
        # Before preparing: inside the preview the OPs' remissions are already
        # merged (consolidada), which would read as "already remitted".
        editables = {
            op.id: _op_editable_desde_remision(op)
            for op in OrdenProduccion.objects.filter(pk__in=request.data.get("orden_ids") or [])
        } if isinstance(request.data.get("orden_ids"), list) else {}
        with transaction.atomic():
            target, error = self._preparar_remision_operador(request)
            if error is not None:
                transaction.set_rollback(True)
                return error
            _aplicar_datos_remision(target, request.data)
            data = self._datos_vista_previa(request, target, editables)
            transaction.set_rollback(True)
        return Response(data)

    @action(detail=False, methods=["post"], url_path="editar_desde_remision")
    def editar_desde_remision(self, request):
        """POST /api/ordenes/editar_desde_remision/ — General / jefe / Admin.

        Body { "orden_id": int, "cambios": [ {tipo, ...}, ... ] }. Corrections
        made on the remisión preview, written to the record each printed line
        comes from, so the OP keeps what was actually delivered:
          - consumo {formato_id, key, valor}: a die-form quantity (cuchilla cm,
            caucho cm, sacabocados und…); costs and the pending remisión
            item are re-synced as when the form is saved
          - desperdicio {formato_id, valor} · troquel_observaciones {formato_id, valor}
          - registro {registro_id, campo: cantidad_realizada|observaciones, valor}
          - op {campo: referencia|cantidad, valor} (cantidad only without records)
          - complementario {proceso_id, valor}: an "otros" process description
        All-or-nothing; each change is audited in OrdenCambio (who, when,
        before, after, origen=vista_previa_remision). Only while the OP has not
        been remitted.
        """
        if not puede_editar_desde_remision(request.user):
            raise PermissionDenied("Solo el operador general, el jefe de producción o el administrador pueden corregir datos desde la remisión.")
        op = OrdenProduccion.objects.filter(pk=request.data.get("orden_id")).first()
        if op is None:
            return Response({"error": "OP no encontrada."}, status=404)
        cambios = request.data.get("cambios")
        if not isinstance(cambios, list) or not cambios:
            return Response({"error": "Falta cambios."}, status=400)
        if not _op_editable_desde_remision(op):
            return Response({"error": f"La remisión de {op.numero} ya fue generada: ya no se corrige desde aquí."}, status=409)
        try:
            with transaction.atomic():
                hechos = [c for c in (_aplicar_cambio_remision(op, cambio, request.user) for cambio in cambios) if c]
        except ValidationError as e:
            detalle = e.detail[0] if isinstance(e.detail, list) else e.detail
            return Response({"error": str(detalle)}, status=400)
        return Response({"ok": True, "cambios": OrdenCambioSerializer(hechos, many=True).data})

    def _datos_vista_previa(self, request, target, editables):
        ctx = _remision_operador_pdf_ctx(target)
        ops = _remision_operador_ops(target)
        formatos = {
            f.id: f for f in FormatoCuchillas.objects.filter(
                pk__in=[t["formato_id"] for t in ctx["troqueles"] if t["formato_id"]])
        }
        troqueles = []
        for t in ctx["troqueles"]:
            formato = formatos.get(t["formato_id"])
            troqueles.append({
                **t,
                # Raw cuchilla parts: the PDF prints their sum on one line.
                "cuchilla_cm": float(formato.cuchilla_cm or 0) if formato else 0,
                "desperdicio_cm": float(formato.desperdicio_cm or 0) if formato else 0,
            })
        return {
            # Same rule as asignar_numero: a remission numbered earlier keeps
            # its number; otherwise it takes the next one.
            "numero_estimado": target.numero or Remision.siguiente_numero(),
            "fecha": target.fecha,
            "logo_uri": ctx["logo_uri"],
            "cliente": {
                "nombre": target.pdf_nombre,
                "nit": target.pdf_nit,
                "telefono": target.pdf_telefono,
            },
            "direccion": target.direccion,
            "ciudad": target.ciudad,
            "observacion_impresa": target.observacion_impresa,
            "ops": [
                {
                    "id": op.id, "numero": op.numero, "referencia": op.referencia,
                    "tipo": "produccion" if op.procesos.filter(
                        proceso_id__in=chain.CHAIN_PROCESOS, active=True
                    ).exists() or _is_direct_finished(op) else "troquel",
                    "editable": editables.get(op.id, False),
                }
                for op in ops
            ],
            "troqueles": troqueles,
            "procesos": ctx["procesos"],
            "complementary_processes": ctx["complementary_processes"],
            # Same descriptions with the process they belong to, for editing.
            "complementarios": [
                {
                    "op_id": op.id, "op_numero": op.numero,
                    "items": [
                        {"proceso_id": p.proceso_id, "descripcion": str((p.extras or {}).get("descripcion") or "").strip()}
                        for p in sorted(
                            (p for p in op.procesos.all() if p.active and _OTROS_RE.fullmatch(p.proceso_id)),
                            key=lambda p: 0 if p.proceso_id == "otros" else int(p.proceso_id[6:]),
                        )
                        if str((p.extras or {}).get("descripcion") or "").strip()
                    ],
                }
                for op in ops
            ],
            "puede_editar": puede_editar_desde_remision(request.user),
            "cambios": OrdenCambioSerializer(
                OrdenCambio.objects.filter(orden__in=ops, origen=ORIGEN_VISTA_PREVIA)
                .select_related("usuario", "orden")[:50],
                many=True,
            ).data,
        }

    def _preparar_remision_operador(self, request):
        """Validate `orden_ids` and build the pending remission they would form
        (each OP's own remission, merged into the first). Returns
        (remision, None) or (None, error Response). Shared by generating and
        previewing so the preview can never drift from the real document."""
        ids = request.data.get("orden_ids", [])
        if not isinstance(ids, list) or not ids:
            return None, Response({"error": "Falta orden_ids."}, status=400)

        ops = list(OrdenProduccion.objects.filter(pk__in=ids).select_related("cliente"))
        if len(ops) != len(set(ids)):
            return None, Response({"error": "Alguna OP no existe."}, status=404)
        self._solo_troquel_puro_para_no_general(request, ops)
        cliente_ids = {op.cliente_id for op in ops}
        if len(cliente_ids) > 1:
            return None, Response({"error": "Todas las OP deben ser del mismo cliente."}, status=400)

        # A direct finished order can skip the die form and station records.
        sin_formato = [
            op.numero for op in ops
            if op.procesos.filter(proceso_id="troquel", active=True).exists()
            and not _is_direct_finished(op)
            and not op.formatos_cuchillas.filter(estado__in=["pendiente", "aprobado"]).exists()
        ]
        if sin_formato:
            return None, Response({
                "error": f"Falta el formato de cuchillas en: {', '.join(sin_formato)}.",
            }, status=409)

        # Preserva el orden solicitado por el Operador (la primera es el destino).
        ops.sort(key=lambda op: ids.index(op.id))
        remisiones = []
        for op in ops:
            rem = Remision.objects.filter(orden=op).first()
            if rem is not None:
                if rem.estado != "pendiente" or rem.generada_en or rem.enviada_en:
                    return None, Response({
                        "error": f"La remisión {rem.numero or 'de esta OP'} ya fue generada o consolidada.",
                    }, status=409)
            else:
                has_chain = op.procesos.filter(
                    proceso_id__in=chain.CHAIN_PROCESOS, active=True
                ).exists()
                has_die = op.procesos.filter(proceso_id="troquel", active=True).exists()
                if not _is_direct_finished(op) and (has_chain or not has_die):
                    return None, Response({
                        "error": f"La OP {op.numero} aún no está lista para remisionar.",
                    }, status=409)
            remisiones.append(rem)

        if len(ops) > 1:
            error = _error_facturada(*remisiones) or _error_op_facturada(*ops)
            if error:
                return None, Response({"error": error}, status=409)
        remisiones = [rem or _crear_remision(op) for op, rem in zip(ops, remisiones)]

        target = remisiones[0]
        fuentes = remisiones[1:]
        if fuentes:
            _consolidar_remisiones(target, fuentes)
        return target, None

    @action(detail=False, methods=["post"], url_path="remision_operador_pdf")
    def remision_operador_pdf(self, request):
        """POST /api/ordenes/remision_operador_pdf/ — Operador o Admin.

        Body { "remision_id": int }. Descarga el PDF de remisión del Operador
        (consumo en cm por troquel + cantidad entregada, con firma del cliente).
        Sin valores salvo que el Admin haya activado `mostrar_valores`. Sin
        bloqueo por precios.
        """
        rem_id = request.data.get("remision_id")
        rem = Remision.objects.filter(pk=rem_id).select_related("cliente", "orden").first()
        if rem is None:
            return Response({"error": "Remisión no encontrada."}, status=404)
        self._solo_troquel_puro_para_no_general(request, _remision_operador_ops(rem))
        pdf_bytes, error = _render_pdf_numerado(rem, lambda: WeasyprintHTML(
            string=render_to_string("cotizaciones/pdf_remision_operador.html", _remision_operador_pdf_ctx(rem)),
        ).write_pdf())
        if error:
            return error
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="Remision_{rem.numero}.pdf"'
        return response

    @action(detail=False, methods=["get"], url_path="remisiones_generadas_operador")
    def remisiones_generadas_operador(self, request):
        """GET /api/ordenes/remisiones_generadas_operador/ — Operador o Admin.

        Historial de remisiones que el Operador ya generó, para volver a
        descargar el PDF o devolverlas a la cola. Vista sanitizada (sin
        valores). Incluye las liquidadas: el historial no se vacía cuando el
        Admin cobra. También incluye las remisiones entregadas por el flujo
        anterior, que dejó ``enviada_en`` pero no ``generada_en``, y las que
        ya quedaron liquidadas o consolidadas antes de que se registraran esos
        sellos. También conserva las remisiones ya creadas para un formato de
        troquel aprobado: las versiones antiguas podían dejar esa remisión en
        pendiente y sin sellos (OP-0653/OP-0654/REM-0259), aunque el trabajo
        ya estuviera cerrado.
        """
        qs = (
            Remision.objects
            .filter(
                Q(generada_en__isnull=False)
                | Q(enviada_en__isnull=False)
                | ~Q(estado="pendiente")
                | Q(
                    # Legacy only: before generation was stamped (Sept 2026)
                    # an approved die could leave its remission pending with
                    # no stamp even though it was delivered. A newer pending
                    # one is simply not generated yet: it lives in the queue,
                    # not here (otherwise its PDF button would number it —
                    # REM-0083 on localhost).
                    creado__lt=HISTORIAL_TROQUEL_LEGACY_HASTA,
                    orden__procesos__proceso_id="troquel",
                    orden__procesos__active=True,
                    orden__formatos_cuchillas__estado="aprobado",
                )
            )
            # A voided one is no longer a delivery: Admin keeps it in Anuladas.
            .exclude(estado="anulada")
            # No REM- number means no PDF yet (or merged as a draft): not listed.
            .exclude(numero__isnull=True).exclude(numero="")
            .select_related("cliente", "orden", "generada_por")
            .prefetch_related("remisiones_consolidadas__orden")
            .distinct()
            # Every listed one has a REM- number: newest number first.
            .order_by(*REMISION_NUMERO_DESC)
        )
        if not roles.puede_remisiones_generales(request.user):
            # Sin permiso de remisiones generales: fuera las que incluyan una
            # OP de la cadena de máquinas (propia o de una consolidada). Se
            # filtra en SQL para poder paginar.
            qs = qs.exclude(Exists(OpProceso.objects.filter(
                orden_id=OuterRef("orden_id"),
                proceso_id__in=chain.CHAIN_PROCESOS, active=True,
            ))).exclude(Exists(Remision.objects.filter(
                consolidada_en_remision_id=OuterRef("pk"),
                orden__procesos__proceso_id__in=chain.CHAIN_PROCESOS,
                orden__procesos__active=True,
            )))
        search = (request.query_params.get("search") or "").strip()
        if search:
            qs = qs.filter(
                Q(numero__icontains=search)
                | Q(cliente__nombre__icontains=search)
                | Q(orden__numero__icontains=search)
                | Q(orden__referencia__icontains=search)
                | Q(remisiones_consolidadas__orden__numero__icontains=search)
                | Q(remisiones_consolidadas__orden__referencia__icontains=search)
            )
        ctx = {"request": request}
        # Paginado (50 por página) solo si se pide `page`: el historial de
        # Producción General todavía consume la lista completa.
        if "page" in request.query_params:
            page = self.paginate_queryset(qs)
            if page is not None:
                data = RemisionGeneradaOperadorSerializer(page, many=True, context=ctx).data
                return self.get_paginated_response(data)
        data = RemisionGeneradaOperadorSerializer(qs, many=True, context=ctx).data
        return Response(data)

    @action(detail=False, methods=["post"], url_path="devolver_remision_operador")
    def devolver_remision_operador(self, request):
        """POST /api/ordenes/devolver_remision_operador/ — Operador o Admin.

        Body { "remision_id": int }. Deshace una remisión generada: sus OPs
        vuelven por separado a la cola de remisionables. Bloqueado si el Admin
        ya la liquidó (o si fue consolidada dentro de otra).
        """
        rem_id = request.data.get("remision_id")
        rem = Remision.objects.filter(pk=rem_id).select_related("orden").first()
        if rem is None:
            return Response({"error": "Remisión no encontrada."}, status=404)
        self._solo_troquel_puro_para_no_general(request, _remision_operador_ops(rem))
        if rem.generada_en is None:
            return Response({"error": f"La remisión {rem.numero} no está generada."}, status=409)
        if rem.estado != "pendiente":
            return Response({
                "error": f"La remisión {rem.numero} ya fue liquidada; no se puede devolver.",
            }, status=409)
        error = _error_facturada(rem)
        if error:
            return Response({"error": error}, status=409)
        _desconsolidar_remision(rem)
        return Response({"ok": True})

    @action(detail=False, methods=["post"], url_path="descartar_remisionable_operador")
    def descartar_remisionable_operador(self, request):
        """POST /api/ordenes/descartar_remisionable_operador/ — Operador o Admin.

        Body { "orden_id": int }. No es un delete: la OP sigue intacta y con su
        formato de cuchillas aprobado, solo sale de `remisionables_operador`
        (la cola del Operador para armar remisiones) de ahí en adelante queda
        a cargo del Admin, que la sigue viendo igual en su propia gestión.
        """
        orden_id = request.data.get("orden_id")
        orden = OrdenProduccion.objects.filter(pk=orden_id).first()
        if orden is None:
            return Response({"error": "OP no encontrada."}, status=404)
        self._solo_troquel_puro_para_no_general(request, [orden])
        if orden.remision_descartada_operador_en is None:
            orden.remision_descartada_operador_en = timezone.now()
            orden.remision_descartada_operador_por = request.user
            orden.save(update_fields=["remision_descartada_operador_en", "remision_descartada_operador_por"])
            auditoria.registrar_evento(
                orden, "Descartada de la cola de remisiones", request.user,
                origen=auditoria.ORIGEN_REMISION,
            )
        return Response({"ok": True})

    @action(detail=False, methods=["get"], url_path="remisiones_solicitadas")
    def remisiones_solicitadas(self, request):
        """GET /api/ordenes/remisiones_solicitadas/ — solo Admin (via initial).

        OPs donde el Operador pidió enviar la remisión y los precios del
        troquel siguen en 0. La alerta desaparece sola al poner precios.

        `remision_id` apunta a la remisión donde se ponen esos precios (la de la
        OP, o la que la consolidó); es null si todavía no existe.
        """
        qs = (
            OrdenProduccion.objects
            .filter(remision_solicitada_en__isnull=False)
            .select_related("cliente", "remision_solicitada_por",
                            "remision", "remision__consolidada_en_remision")
            .order_by("remision_solicitada_en")
        )
        modelos = {m.orden_id: m for m in TroquelModelo.objects.filter(orden__in=qs)}
        data = [
            {
                "id": op.id,
                "numero": op.numero,
                "cliente_nombre": op.cliente.nombre,
                "referencia": op.referencia,
                "solicitada_en": op.remision_solicitada_en,
                "solicitada_por": getattr(op.remision_solicitada_por, "username", ""),
                "remision_id": _remision_visible_de_op(op),
            }
            for op in qs
            if _costos_items_total(getattr(modelos.get(op.id), "costos_items", None)) <= 0
        ]
        return Response(data)


class RegistroMaquinaViewSet(viewsets.ModelViewSet):
    """Registros de ejecución por máquina (troquel, guillotina).

    fecha_hora y operador se estampan server-side. Editar un registro ya
    enviado: Admin o jefe de producción; eliminar: Admin. Listar/crear es
    para cualquier usuario autenticado.
    """

    queryset = RegistroMaquina.objects.select_related("orden", "orden__cliente", "operador")
    serializer_class = RegistroMaquinaSerializer
    filter_backends = [filters.OrderingFilter]
    ordering_fields = ["fecha_hora"]

    def get_queryset(self):
        qs = super().get_queryset()
        maquina = self.request.query_params.get("maquina")
        if maquina:
            qs = qs.filter(maquina=maquina)
        orden_id = self.request.query_params.get("orden")
        if orden_id:
            # A non-numeric id (e.g. an old bookmarked URL) matches nothing
            # instead of raising a 500.
            qs = qs.filter(orden_id=orden_id) if str(orden_id).isdigit() else qs.none()
        return qs

    def perform_create(self, serializer):
        user = self.request.user
        maquina = serializer.validated_data.get("maquina")
        if not user.is_staff:
            if maquina == "guillotina" and "guillotina" not in roles.estaciones_permitidas(user):
                raise PermissionDenied("No tienes acceso a Guillotina.")
            if maquina == "troquel" and not roles.puede_troqueles(user):
                raise PermissionDenied("No tienes acceso al módulo de Troqueles.")
        serializer.save(operador=user)

    def update(self, request, *args, **kwargs):
        _require_corregir_registros(request)
        return super().update(request, *args, **kwargs)

    def partial_update(self, request, *args, **kwargs):
        _require_corregir_registros(request)
        return super().partial_update(request, *args, **kwargs)

    def destroy(self, request, *args, **kwargs):
        _require_admin(request)
        return super().destroy(request, *args, **kwargs)


class RemisionViewSet(viewsets.ModelViewSet):
    """Remisiones (comprobante de entrega/cobro). Módulo admin-only.

    Se autogeneran al completar una OP (estado=pendiente). El dueño edita los
    ítems y al liquidar se envía por correo (cliente + contaduría) y pasa al
    historial (estado=liquidada). No se crean desde la API ni se borran nunca:
    para deshacer una se anula (conserva su número, ver `anular`).
    El Operador envía remisiones por su propia vía:
    OrdenProduccionViewSet.enviar_remision (solo PDF cliente).
    """

    queryset = Remision.objects.select_related("cliente", "orden", "orden_anulada", "anulada_por").prefetch_related(
        "items", "orden__procesos", "orden_anulada__procesos",
        "remisiones_consolidadas__orden__procesos",
    )
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["numero", "cliente__nombre", "orden__numero", "orden__referencia"]
    ordering_fields = ["creado", "fecha", "estado"]
    http_method_names = ["get", "patch", "put", "post", "delete", "head", "options"]

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        _require_admin(request)

    def get_serializer_class(self):
        if self.action == "list":
            return RemisionListSerializer
        return RemisionSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        if self.action == "list":
            # Only issued remissions (with a REM- number) are listed anywhere:
            # a draft has no PDF yet and is issued from Producción › Remisiones.
            qs = qs.exclude(numero__isnull=True).exclude(numero="")
            if not self.request.query_params.get("ordering"):
                qs = qs.order_by(*REMISION_NUMERO_DESC)
        estado = self.request.query_params.get("estado")
        if estado:
            qs = qs.filter(estado=estado)
        fecha = self.request.query_params.get("fecha")
        if fecha:
            qs = qs.filter(fecha=fecha)
        fecha_after = self.request.query_params.get("fecha_after")
        if fecha_after:
            qs = qs.filter(fecha__gte=fecha_after)
        fecha_before = self.request.query_params.get("fecha_before")
        if fecha_before:
            qs = qs.filter(fecha__lte=fecha_before)
        return qs

    def destroy(self, request, *args, **kwargs):
        """DELETE /api/remisiones/{id}/ — kept for old bundles: it no longer
        deletes anything, it voids the remission exactly like `anular`."""
        return self._anular(request)

    @action(detail=True, methods=["post"], url_path="anular")
    def anular(self, request, pk=None):
        """POST /api/remisiones/{id}/anular/ — Body { motivo } (solo Admin).

        Una remisión nunca se elimina: se anula. Conserva su número REM- (el
        consecutivo no pierde ninguno), sus ítems y el cliente, queda en
        Remisiones › Anuladas, y sus OPs vuelven a la cola de remisiones para
        rehacerla con un número nuevo. El correo ya enviado no se deshace.

        Si agrupaba otras, primero se desconsolidan (cada OP recupera la suya).
        Una consolidada dentro de otra no se anula sola: se anula (o devuelve)
        la que la agrupa. Tampoco una que está en una factura activa.
        """
        return self._anular(request)

    def _anular(self, request):
        rem = self.get_object()
        if rem.estado == "anulada":
            return Response({"error": f"La remisión {rem.numero} ya está anulada."}, status=409)
        if rem.estado == "consolidada":
            destino = rem.consolidada_en_remision
            return Response({
                "error": (
                    f"La remisión {rem.numero or ''} está consolidada dentro de "
                    f"{destino.numero if destino else 'otra remisión'}; "
                    "anula esa remisión."
                ),
            }, status=409)
        error = _error_facturada(rem)
        if error:
            return Response({"error": error}, status=409)
        motivo = (request.data.get("motivo") if hasattr(request, "data") else "") or ""
        numero = rem.numero
        with transaction.atomic():
            if rem.orden_id:
                OrdenProduccion.objects.filter(pk=rem.orden_id).update(
                    remision_solicitada_en=None, remision_solicitada_por=None)
            _retirar_remision(rem, request.user, motivo or "Anulada por el administrador")
        return Response({"ok": True, "numero": numero, "anulada": bool(numero)}, status=200)

    @action(detail=True, methods=["post"], url_path="pdf")
    def generar_pdf(self, request, pk=None):
        """POST /api/remisiones/{id}/pdf/ — devuelve el PDF de la remisión como descarga.

        Body {"tipo": "admin"} → documento interno con desglose de costos del
        troquel; por defecto genera el PDF para el cliente (sin valores por ítem).
        """
        rem = self.get_object()
        es_admin = (request.data.get("tipo") or request.query_params.get("tipo")) == "admin"
        template = "cotizaciones/pdf_remision_admin.html" if es_admin else "cotizaciones/pdf_remision_operador.html"
        # El desglose de la cuchilla con el desperdicio solo va en el documento interno.
        pdf_bytes, error = _render_pdf_numerado(rem, lambda: WeasyprintHTML(string=render_to_string(
            template, _remision_operador_pdf_ctx(rem, admin=es_admin, con_desperdicio=es_admin),
        )).write_pdf())
        if error:
            return error
        filename = f"Remision_{rem.numero}_admin.pdf" if es_admin else f"Remision_{rem.numero}.pdf"
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="{filename}"'
        return response

    @action(detail=True, methods=["get"], url_path="desglose")
    def desglose(self, request, pk=None):
        """GET /api/remisiones/{id}/desglose/ — solo Admin (via initial).

        Desglose por concepto del/los troquel(es) de la remisión (incluidas las
        consolidadas), con precio unitario y subtotal. Mismos datos que van al
        PDF y al correo, ya formateados en COP.

        Cada troquel trae también `precios_incompletos`: la pantalla de
        liquidación es donde el Admin pone los precios, así que avisa antes de
        cobrar un concepto que quedó en cero.
        """
        rem = self.get_object()
        # Pantalla interna del Admin: conserva el desperdicio de la cuchilla.
        det = _remision_operador_pdf_ctx(rem, admin=True, con_desperdicio=True)
        ops = {op.id: op for op in _remision_operador_ops(rem)}
        for troquel in det["troqueles"]:
            op = ops.get(troquel["op_id"])
            troquel["precios_incompletos"] = bool(op and _troquel_costos_incompletos(op))
        return Response({
            "troqueles": det["troqueles"],
            "total_general": det["total_general"],
            "procesos": det["procesos"],
            "cantidad_entregada": det["cantidad_entregada"],
        })

    @action(detail=True, methods=["post"], url_path="liquidar")
    def liquidar(self, request, pk=None):
        """POST /api/remisiones/{id}/liquidar/ — envía por correo y pasa al historial.

        Destinatarios: email del cliente + CONTADURIA_EMAIL (settings) + extra_emails.
        Marca estado=liquidada y estampa enviada_en/liquidada_en.
        """
        rem = self.get_object()
        if rem.estado != "pendiente":
            return Response(
                {"error": "Esta remisión ya fue liquidada o consolidada."}, status=409)

        data, status_code = _liquidar_remision(
            rem,
            email=request.data.get("email"),
            extra_emails=request.data.get("extra_emails", []),
        )
        if status_code == 200:
            data["remision"] = RemisionSerializer(rem).data
        return Response(data, status=status_code)

    def _resumen_importable(self, rem):
        items = list(rem.items.all())
        return {
            "id": rem.id,
            "numero": rem.numero,
            "orden_numero": rem.orden.numero if rem.orden_id else "",
            "fecha": rem.fecha,
            "total_cantidad": sum((it.cantidad or 0) for it in items),
            "total_valor": sum((it.valor_total or 0) for it in items),
            "items": [
                {"descripcion": it.descripcion, "cantidad": it.cantidad, "valor_total": it.valor_total}
                for it in items
            ],
        }

    @action(detail=True, methods=["get"], url_path="importables")
    def importables(self, request, pk=None):
        """GET /api/remisiones/{id}/importables/ — otras remisiones pendientes del mismo
        cliente que pueden fusionarse en esta. Excluye liquidadas/consolidadas y a sí misma."""
        rem = self.get_object()
        qs = (
            Remision.objects.filter(cliente=rem.cliente, estado="pendiente")
            .exclude(pk=rem.pk)
            .select_related("orden")
            .prefetch_related("items")
            .order_by("fecha", "numero")
        )
        return Response([self._resumen_importable(r) for r in qs])

    @action(detail=True, methods=["post"], url_path="importar")
    def importar(self, request, pk=None):
        """POST /api/remisiones/{id}/importar/ — fusiona los ítems de las remisiones origen
        (mismo cliente, pendientes) en esta. Cada origen pasa a estado=consolidada.

        Body: { "remision_ids": [int, ...] }
        """
        target = self.get_object()
        if target.estado != "pendiente":
            return Response(
                {"error": "Solo se puede importar a una remisión pendiente."}, status=409)

        ids = request.data.get("remision_ids", [])
        if not isinstance(ids, list) or not ids:
            return Response({"error": "Falta remision_ids."}, status=400)

        fuentes = list(
            Remision.objects.filter(pk__in=ids).prefetch_related("items").exclude(pk=target.pk)
        )
        if len(fuentes) != len({i for i in ids if i != target.pk}):
            return Response({"error": "Alguna remisión no existe."}, status=404)
        for f in fuentes:
            if f.cliente_id != target.cliente_id:
                return Response({"error": "Todas las remisiones deben ser del mismo cliente."}, status=400)
            if f.estado != "pendiente":
                return Response({"error": f"La remisión {f.numero} ya fue enviada o consolidada."}, status=409)
        error = _error_facturada(target, *fuentes) or _error_op_facturada(
            *(r.orden for r in (target, *fuentes) if r.orden_id)
        )
        if error:
            return Response({"error": error}, status=409)

        _consolidar_remisiones(target, fuentes)
        return Response(RemisionSerializer(target).data)


class TroquelModeloViewSet(viewsets.ModelViewSet):
    """Modelo del troquel asociado a una OP.

    Admin-only salvo `create`: el Operador adjunta el modelo cuando levanta una
    tarea de troquel nueva (mismo modal que el Admin). Consultarlo, editarlo o
    borrarlo sigue siendo del Admin — el Operador lo ve sanitizado dentro de su
    propia OP (TroquelModeloOperadorSerializer).
    """

    queryset = TroquelModelo.objects.select_related("orden")
    serializer_class = TroquelModeloSerializer
    parser_classes = [MultiPartParser, FormParser, JSONParser]

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        if self.action != "create":
            _require_admin(request)
        else:
            _require_troqueles(request)

    def get_queryset(self):
        qs = super().get_queryset()
        orden_id = self.request.query_params.get("orden")
        if orden_id:
            # A non-numeric id (e.g. an old bookmarked URL) matches nothing
            # instead of raising a 500.
            qs = qs.filter(orden_id=orden_id) if str(orden_id).isdigit() else qs.none()
        return qs


class FormatoCuchillasViewSet(viewsets.ModelViewSet):
    """Formato de cuchillas + tiempos. Listar/crear: autenticados (Operador).

    Editar/eliminar requiere admin. operador y fecha_hora se estampan server-side.
    """

    queryset = FormatoCuchillas.objects.select_related(
        "orden", "orden__cliente", "operador", "revisado_por"
    ).order_by("-fecha_hora", "-id")
    serializer_class = FormatoCuchillasSerializer
    filter_backends = [filters.OrderingFilter]
    ordering_fields = ["fecha_hora"]

    def get_queryset(self):
        qs = super().get_queryset()
        orden_id = self.request.query_params.get("orden")
        if orden_id:
            # A non-numeric id (e.g. an old bookmarked URL) matches nothing
            # instead of raising a 500.
            qs = qs.filter(orden_id=orden_id) if str(orden_id).isdigit() else qs.none()
        estado = self.request.query_params.get("estado")
        if estado:
            qs = qs.filter(estado=estado)
        # Historial (Producción › Troqueles): se pagina de 50 en 50, así que
        # la búsqueda tiene que hacerse aquí y no sobre la página ya cargada.
        search = (self.request.query_params.get("search") or "").strip()
        if search:
            qs = qs.filter(
                Q(orden__numero__icontains=search)
                | Q(orden__cliente__nombre__icontains=search)
                | Q(orden__referencia__icontains=search)
            )
        return qs

    def perform_create(self, serializer):
        if not self.request.user.is_staff:
            _require_troqueles(self.request)
        # Un solo formato por OP: el Operador registra una vez y queda bloqueado.
        # Solo el Admin puede crear/editar adicionales.
        orden = serializer.validated_data.get("orden")
        if not self.request.user.is_staff and FormatoCuchillas.objects.filter(orden=orden).exists():
            raise ValidationError(
                "Esta OP ya tiene un formato de cuchillas registrado. "
                "Solo el administrador puede modificarlo."
            )
        # El Operador guarda avances como borrador y decide cuándo enviar
        # (enviar=true). Al enviar, el troquel se da por terminado de una vez:
        # no hay cola de aprobación, el Admin cotiza sobre la remisión.
        if self.request.user.is_staff:
            formato = serializer.save(operador=self.request.user)
        else:
            formato = serializer.save(
                operador=self.request.user,
                estado="aprobado" if self.request.data.get("enviar") else "borrador",
            )
        self._post_guardado(formato)
        auditoria.registrar_evento(
            formato.orden,
            "Formato de cuchillas enviado" if formato.estado != "borrador" else "Formato de cuchillas guardado (borrador)",
            self.request.user, origen=auditoria.ORIGEN_FORMATO,
        )

    def update(self, request, *args, **kwargs):
        self._check_update_permission(request)
        return super().update(request, *args, **kwargs)

    def partial_update(self, request, *args, **kwargs):
        self._check_update_permission(request)
        return super().partial_update(request, *args, **kwargs)

    def _post_guardado(self, formato):
        """Cierra el ciclo tras guardar el formato.

        Un formato que no es borrador ni devuelto está enviado: se da el troquel
        por terminado (proceso completo → remisión) y se re-siembran los costos
        conservando los precios que el Admin ya hubiera puesto.
        """
        if formato.estado in ("borrador", "devuelto") or not formato.orden_id:
            return
        _registrar_formato_cuchillas(formato)
        _sync_troquel_costos(formato.orden)

    def _check_update_permission(self, request):
        # Cualquier operador puede editar el formato de otro operador (no solo
        # el que lo registró): perform_update reasigna `operador` al último que
        # guardó, que es la trazabilidad de quién lo dejó así. Solo se
        # restringe por estado: no aprobados (pendiente, devuelto o borrador).
        # El estado solo cambia a pendiente cuando el body trae enviar=true;
        # si no, se conserva.
        if request.user.is_staff:
            return
        formato = self.get_object()
        if formato.estado not in ("pendiente", "devuelto", "borrador"):
            # Last review before remitting: General / jefe may fix an approved
            # formato, but only while its OP's remisión has not been generated.
            if (
                formato.estado == "aprobado"
                and formato.orden_id
                and puede_editar_desde_remision(request.user)
                and _op_editable_desde_remision(formato.orden)
            ):
                return
            raise PermissionDenied("Solo administradores pueden realizar esta acción.")

    def perform_update(self, serializer):
        antes = auditoria.snapshot_formato(serializer.instance)
        formato = self._guardar_update(serializer)
        auditoria.registrar_diff(
            formato.orden, antes, auditoria.snapshot_formato(formato), self.request.user,
            origen=auditoria.ORIGEN_FORMATO,
        )

    def _guardar_update(self, serializer):
        if self.request.user.is_staff:
            formato = serializer.save()
        elif self.request.data.get("enviar"):
            # Envío/reenvío del Operador: el troquel queda terminado.
            formato = serializer.save(
                operador=self.request.user,
                estado="aprobado",
                devolucion_motivo="",
            )
        else:
            # Guardar avance: conserva el estado actual (borrador/devuelto).
            formato = serializer.save(operador=self.request.user)
        self._post_guardado(formato)
        return formato

    def destroy(self, request, *args, **kwargs):
        _require_admin(request)
        return super().destroy(request, *args, **kwargs)

    @action(detail=True, methods=["post"], url_path="cancelar_envio")
    def cancelar_envio(self, request, pk=None):
        """POST /api/formatos-cuchillas/{id}/cancelar_envio/ — el jefe de
        producción (o el Admin) retira un formato enviado para volver a editarlo
        (→ borrador). Un Operador normal no puede tocar un formato ya enviado,
        ni siquiera el suyo.

        Deshace el cierre del troquel: borra la remisión que se creó al enviarlo
        y devuelve la OP a su cola. Si el Admin ya la liquidó, 409.
        """
        _require_corregir_registros(request)
        formato = self.get_object()
        if formato.estado in ("borrador", "devuelto"):
            return Response({"error": "Este formato no está enviado."}, status=409)
        if formato.orden_id:
            error = _borrar_remision_de_op(
                formato.orden, request.user, "Se devolvió el envío del formato de cuchillas")
            if error:
                return Response({"error": error}, status=409)
            formato.orden.procesos.filter(proceso_id="troquel").update(
                completado=False, completado_en=None
            )
        antes = auditoria.snapshot_formato(formato)
        formato.estado = "borrador"
        formato.devolucion_motivo = ""
        formato.save(update_fields=["estado", "devolucion_motivo"])
        auditoria.registrar_diff(
            formato.orden, antes, auditoria.snapshot_formato(formato), request.user,
            origen=auditoria.ORIGEN_FORMATO,
        )
        return Response(self.get_serializer(formato).data)

    @action(detail=True, methods=["post"], url_path="devolver")
    def devolver(self, request, pk=None):
        """POST /api/formatos-cuchillas/{id}/devolver/ — Body: { motivo }.

        El Admin devuelve el formato al Operador desde la remisión: se borra la
        remisión de esa OP, el proceso troquel vuelve a pendiente y la OP
        reaparece en la cola del Operador para que corrija y reenvíe.

        Responde además `remision_eliminada_id` para que la pantalla que lo pidió
        sepa si se quedó sin remisión que mostrar.
        """
        _require_admin(request)
        formato = self.get_object()
        if formato.estado in ("borrador", "devuelto"):
            return Response({"error": "Este formato no está enviado."}, status=409)
        rem_id = None
        if formato.orden_id:
            rem = Remision.objects.filter(orden=formato.orden).first()
            rem_id = rem.id if rem else None
            error = _borrar_remision_de_op(
                formato.orden, request.user,
                f"Formato de cuchillas devuelto al operador: {request.data.get('motivo') or ''}".rstrip(": "))
            if error:
                return Response({"error": error}, status=409)
        antes = auditoria.snapshot_formato(formato)
        _reabrir_troquel(formato, request.data.get("motivo"), revisor=request.user)
        auditoria.registrar_diff(
            formato.orden, antes, auditoria.snapshot_formato(formato), request.user,
            origen=auditoria.ORIGEN_FORMATO,
        )
        if formato.operador_id:
            op = formato.orden
            Notificacion.objects.create(
                tipo="formato_devuelto",
                titulo=f"Formato devuelto · {op.numero if op else ''}",
                mensaje=(
                    f"El formato de cuchillas de {op.referencia}" if op and op.referencia else "Tu formato de cuchillas"
                ) + (f" fue devuelto: {formato.devolucion_motivo}" if formato.devolucion_motivo else " fue devuelto para corregir."),
                orden=op,
                destinatario=formato.operador,
                creada_por=request.user,
            )
        return Response({
            **self.get_serializer(formato).data,
            "remision_eliminada_id": rem_id,
        })


class RegistroProcesoViewSet(viewsets.ModelViewSet):
    """Registros de las máquinas de la cadena (impresora → … → troqueladora).

    Listar/crear: cualquier autenticado (Operador). Corregir (editar/anular) un
    registro ya enviado: el jefe de producción o el Admin. Única excepción: en
    Troqueladora el Operador edita (no anula) los suyos — ver
    roles.puede_editar_registro. Eliminar en crudo: admin.
    Crear un registro cierra el OpProceso correspondiente y la OP pasa sola a la
    cola de la estación siguiente.
    """

    queryset = RegistroProceso.objects.select_related("orden", "orden__cliente", "operador")
    serializer_class = RegistroProcesoSerializer
    filter_backends = [filters.OrderingFilter]
    ordering_fields = ["fecha_hora"]

    def get_queryset(self):
        qs = super().get_queryset()
        orden_id = self.request.query_params.get("orden")
        if orden_id:
            # A non-numeric id (e.g. an old bookmarked URL) matches nothing
            # instead of raising a 500.
            qs = qs.filter(orden_id=orden_id) if str(orden_id).isdigit() else qs.none()
        # One station or several comma-separated (Guillotina shows its two in
        # one paginated history).
        estaciones = [e for e in (self.request.query_params.get("estacion") or "").split(",") if e]
        if estaciones:
            if not self.request.user.is_staff:
                permitidas = roles.estaciones_permitidas(self.request.user)
                if any(e not in permitidas for e in estaciones):
                    raise PermissionDenied("No tienes acceso a esta estación.")
            qs = qs.filter(estacion__in=estaciones)
        if self.request.query_params.get("mias"):
            qs = qs.filter(operador=self.request.user)
        # The station history is paginated (50 per page), so search runs here
        # and not over the page already loaded.
        search = (self.request.query_params.get("search") or "").strip()
        if search:
            qs = qs.filter(
                Q(orden__numero__icontains=search)
                | Q(orden__cliente__nombre__icontains=search)
                | Q(orden__referencia__icontains=search)
                | Q(operador__username__icontains=search)
            )
        return qs

    def create(self, request, *args, **kwargs):
        return self._registrar(request, request.data)

    def _registrar(self, request, data):
        """Shared by `create` and `libre`: validates and stores one station record."""
        serializer = self.get_serializer(data=data)
        serializer.is_valid(raise_exception=True)
        datos = serializer.validated_data
        if not request.user.is_staff:
            # monto_cobrado lo fija el Admin después, nunca en el registro del Operador.
            datos.pop("monto_cobrado", None)
        op = datos["orden"]
        estacion_id = datos["estacion"]
        proceso_id = datos["proceso_id"]

        est = chain.ESTACION_POR_ID.get(estacion_id)
        if est is None or proceso_id not in est["procesos"]:
            return Response(
                {"error": f"El proceso '{proceso_id}' no pertenece a esta estación."},
                status=400,
            )
        _require_estacion(request, estacion_id)

        proceso = op.procesos.filter(proceso_id=proceso_id, active=True, completado=False).first()
        if proceso is None:
            return Response(
                {
                    "code": "proceso_no_activo",
                    "error": "Este proceso no está activo o ya fue registrado en esta OP.",
                },
                status=409,
            )

        # Bloqueo duro: primero impresora, después laminadora, barnizadora y
        # troquelado. Solo cuentan los procesos que la OP sí tiene activos.
        falta = chain.bloqueado_por(op, estacion_id)
        if falta:
            return Response(
                {
                    "code": "fuera_de_orden",
                    "error": f"Falta completar {falta} antes de registrar en {est['label']}.",
                },
                status=409,
            )

        # Solo exige el molde si esta OP de verdad tiene tarea de troquel activa:
        # una OP puede pasar por troqueladora (troquelado en la cadena) sin
        # necesitar fabricar molde propio (p. ej. molde ya existente de un
        # trabajo anterior), y ahí no debe bloquear.
        tiene_troquel_activo = op.procesos.filter(proceso_id="troquel", active=True).exists()
        if estacion_id == "troqueladora" and tiene_troquel_activo and getattr(op, "troquel_modelo", None) is None:
            return Response(
                {
                    "code": "troquel_no_registrado",
                    "error": "Esta OP no tiene el troquel registrado. Pide al Admin que lo cargue antes de continuar.",
                },
                status=409,
            )

        esperada = _cantidad_esperada(op)
        requerida = int(op.cantidad or 0)
        margen = int(op.sobrante or 0)
        realizada = int(datos.get("cantidad_realizada") or 0)
        # El sobrante es el margen de error que la empresa ya está asumiendo:
        # un faltante dentro de ese margen no bloquea el registro ni avisa al
        # Admin, solo lo que quede por debajo de (requerida - margen).
        faltante = realizada < (requerida - margen)
        if faltante and not data.get("confirmar_faltante"):
            # El servidor es la autoridad: sin confirmación explícita no se
            # registra, para que el aviso al Admin no se pueda saltar.
            return Response(
                {
                    "code": "cantidad_faltante",
                    "error": "La cantidad registrada es menor a la requerida.",
                    "cantidad_esperada": esperada,
                    "cantidad_requerida": requerida,
                    "cantidad_realizada": realizada,
                },
                status=409,
            )

        with transaction.atomic():
            registro = serializer.save(
                operador=request.user, cantidad_esperada=esperada, faltante=faltante,
            )
            op.procesos.filter(proceso_id=proceso_id).update(
                completado=True, completado_en=timezone.now()
            )
            auditoria.registrar_evento(
                op, f"Registro enviado · {auditoria.registro_nombre(registro)}", request.user,
                detalle=f"Cantidad {realizada}", origen=auditoria.ORIGEN_REGISTRO,
            )
            if faltante:
                Notificacion.objects.create(
                    tipo="cantidad_faltante",
                    titulo=f"Faltan unidades · {op.cliente.nombre if op.cliente else 'Sin cliente'}",
                    mensaje=(
                        f"{est['label']}: se registraron {realizada:,} de {requerida:,} "
                        f"requeridas en la {op.numero}"
                        + (f" ({op.referencia})." if op.referencia else ".")
                    ).replace(",", "."),
                    orden=op,
                    registro=registro,
                    creada_por=request.user,
                )

        # El prefetch de procesos quedó obsoleto tras el update(): sin refetch,
        # el progreso se calcularía con el estado anterior.
        op_fresca = OrdenProduccion.objects.get(pk=op.pk)
        _maybe_crear_remision(op_fresca)

        siguiente = chain.siguiente_estacion(op_fresca)
        return Response(
            {
                **self.get_serializer(registro).data,
                "siguiente_estacion": (
                    {"id": siguiente["id"], "label": siguiente["label"]} if siguiente else None
                ),
                "estacion_terminada": not chain.procesos_pendientes_de(op_fresca, estacion_id),
                "progreso": _orden_progreso(op_fresca),
            },
            status=201,
        )

    @action(detail=False, methods=["post"], url_path="libre")
    def libre(self, request):
        """POST /api/registros-proceso/libre/ — free record at a station.

        For jobs the Admin never loaded as an OP. The worker gives the client
        (an existing one), the reference, the quantity that came out, the
        station's technical data and, optionally, the processes still ahead
        (`procesos_adicionales`). A direct OP (origen=registro_libre, no
        prices, cantidad = what came out) is created on the fly and the record
        goes through the same path as `create`:
          · no extra processes → the OP is complete, its remisión is created
            and it shows up in Producción General for remission;
          · with extra processes → the OP enters the next station's queue.
        """
        data = request.data
        estacion_id = data.get("estacion")
        proceso_id = data.get("proceso_id")
        est = chain.ESTACION_POR_ID.get(estacion_id)
        if est is None or proceso_id not in est["procesos"]:
            return Response(
                {"error": f"El proceso '{proceso_id}' no pertenece a esta estación."}, status=400,
            )
        _require_estacion(request, estacion_id)

        try:
            cliente = Cliente.objects.get(pk=data.get("cliente"))
        except (Cliente.DoesNotExist, ValueError, TypeError):
            return Response({"error": "Selecciona un cliente registrado."}, status=400)
        referencia = str(data.get("referencia") or "").strip()
        if not referencia:
            return Response({"error": "La referencia es obligatoria."}, status=400)
        try:
            cantidad = int(data.get("cantidad_realizada") or 0)
        except (ValueError, TypeError):
            cantidad = 0
        if cantidad <= 0:
            return Response({"error": "La cantidad debe ser mayor a cero."}, status=400)

        adicionales = data.get("procesos_adicionales") or []
        if not isinstance(adicionales, list):
            return Response({"error": "procesos_adicionales debe ser una lista."}, status=400)
        adicionales = list(dict.fromkeys(adicionales))
        if len([pid for pid in adicionales if pid in chain.UV_PROCESOS]) > 1:
            return Response({"error": chain.UV_UNICO_ERROR}, status=400)
        for pid in adicionales:
            siguiente = chain.PROCESO_A_ESTACION.get(pid)
            if siguiente is None or siguiente["orden"] <= est["orden"]:
                return Response(
                    {"error": f"'{pid}' no es un proceso posterior a {est['label']}."}, status=400,
                )
        # Troqueladora's form always asks for the work type. A free record
        # without it comes from a screen still running an old version of the
        # app (it only asked for the quantity): refuse it so the worker reloads
        # instead of saving a record with no size, work type or material.
        if estacion_id == "troqueladora" and not str(data.get("tipo_trabajo") or "").strip():
            return Response(
                {
                    "code": "app_desactualizada",
                    "error": (
                        "Falta el tipo de trabajo. Si no ves ese campo, recarga la página "
                        "(tu pantalla tiene una versión vieja de la aplicación)."
                    ),
                },
                status=400,
            )

        with transaction.atomic():
            op = OrdenProduccion.objects.create(
                fecha=timezone.localdate(),
                cliente=cliente,
                referencia=referencia[:300],
                cantidad=cantidad,
                tipo_cliente=cliente.tipo or "final",
                origen="registro_libre",
                corte_inicial_active=proceso_id == "corteInicial",
                corte_final_active="corteFinal" in [proceso_id, *adicionales],
            )
            for pid in [proceso_id, *adicionales]:
                OpProceso.objects.create(orden=op, proceso_id=pid, active=True)
            registro_data = {
                k: v for k, v in data.items()
                if k not in ("cliente", "referencia", "procesos_adicionales", "monto_cobrado")
            }
            registro_data.update(orden=op.pk, cantidad_realizada=cantidad)
            response = self._registrar(request, registro_data)
            if response.status_code != 201:
                transaction.set_rollback(True)
                return response
        response.data["orden_numero"] = op.numero
        return response

    @action(detail=True, methods=["post"], url_path="anular")
    def anular(self, request, pk=None):
        """POST /api/registros-proceso/{id}/anular/ — deshace un registro.

        Solo el jefe de producción o el Admin: si un Operador se equivoca, es
        el jefe quien lo corrige (el Operador no puede deshacer ni lo suyo).
        """
        _require_corregir_registros(request)
        registro = self.get_object()
        op = registro.orden

        with transaction.atomic():
            error = _borrar_remision_de_op(op, request.user, "Se anuló un registro de producción de la OP")
            if error:
                return Response({"error": error}, status=409)
            auditoria.registrar_evento(
                op, f"Registro anulado · {auditoria.registro_nombre(registro)}", request.user,
                detalle=f"Cantidad {registro.cantidad_realizada}"
                + (f" · hecho por {registro.operador.username}" if getattr(registro, "operador_id", None) else ""),
                origen=auditoria.ORIGEN_REGISTRO,
            )
            op.procesos.filter(proceso_id=registro.proceso_id).update(
                completado=False, completado_en=None
            )
            Notificacion.objects.filter(registro=registro).delete()
            registro.delete()
            # A free record created its own OP: undoing it leaves nothing behind.
            if op.origen == "registro_libre" and not op.registros_proceso.exists():
                op.delete()
        return Response({"ok": True})

    # What the jefe de producción may correct on a submitted record: the work
    # data the Operador typed. Which OP/station/process it belongs to is fixed
    # (to move it, anular and register again); money stays Admin-only.
    CAMPOS_CORREGIBLES = {
        "cantidad_realizada", "tamano", "tamano_otro",
        "tiro_active", "tiro_colores_num", "tiro_colores_desc",
        "retiro_active", "retiro_colores_num", "retiro_colores_desc",
        "tipo_laminado", "tipo_metalizado", "tipo_metalizado_otro",
        "tipo_trabajo", "tipo_trabajo_otro", "material", "observaciones",
    }

    def update(self, request, *args, **kwargs):
        return self._corregir(request, partial=False)

    def partial_update(self, request, *args, **kwargs):
        return self._corregir(request, partial=True)

    def _corregir(self, request, partial):
        registro = self.get_object()
        if not roles.puede_editar_registro(request.user, registro):
            raise PermissionDenied(
                "Solo el jefe de producción o el administrador pueden corregir registros ya enviados."
            )
        op = registro.orden
        if request.user.is_staff:
            data = request.data
        else:
            data = {k: v for k, v in request.data.items() if k in self.CAMPOS_CORREGIBLES}
            partial = True
        serializer = self.get_serializer(registro, data=data, partial=partial)
        serializer.is_valid(raise_exception=True)
        extra = {}
        if "cantidad_realizada" in serializer.validated_data:
            realizada = int(serializer.validated_data.get("cantidad_realizada") or 0)
            extra["faltante"] = realizada < (int(op.cantidad or 0) - int(op.sobrante or 0))
        antes = auditoria.snapshot_registro(registro)
        with transaction.atomic():
            registro = serializer.save(**extra)
            if "cantidad_realizada" in serializer.validated_data:
                _tras_corregir_cantidad(registro, op)
            auditoria.registrar_diff(
                op, antes, auditoria.snapshot_registro(registro), request.user,
                origen=auditoria.ORIGEN_REGISTRO,
            )
        if "monto_cobrado" in data:
            _sync_remision_item_op(op)
        return Response(self.get_serializer(registro).data)

    def destroy(self, request, *args, **kwargs):
        _require_admin(request)
        return super().destroy(request, *args, **kwargs)


class NotificacionViewSet(viewsets.ReadOnlyModelViewSet):
    """Avisos del flujo de producción: broadcast para el Admin (faltantes de
    cantidad) o dirigidos a un Operador puntual (p. ej. un formato devuelto).

    Cada quien ve solo lo suyo: el Admin, las broadcast (destinatario=None) más
    las que le dirigieron a él directamente; el Operador, únicamente las que
    tienen su usuario como destinatario.
    """

    queryset = Notificacion.objects.select_related("orden", "creada_por")
    serializer_class = NotificacionSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        user = self.request.user
        if user.is_staff:
            qs = qs.filter(Q(destinatario__isnull=True) | Q(destinatario=user))
        else:
            qs = qs.filter(destinatario=user)
        if self.request.query_params.get("no_leidas"):
            qs = qs.filter(leida_en__isnull=True)
        return qs

    @action(detail=True, methods=["post"], url_path="leer")
    def leer(self, request, pk=None):
        noti = self.get_object()
        if noti.leida_en is None:
            noti.leida_en = timezone.now()
            noti.leida_por = request.user
            noti.save(update_fields=["leida_en", "leida_por"])
        return Response(self.get_serializer(noti).data)

    @action(detail=False, methods=["post"], url_path="marcar_todas_leidas")
    def marcar_todas_leidas(self, request):
        n = self.get_queryset().filter(leida_en__isnull=True).update(
            leida_en=timezone.now(), leida_por=request.user
        )
        return Response({"ok": True, "total": n})

    @action(detail=False, methods=["get"], url_path="resumen")
    def resumen(self, request):
        return Response(
            {"no_leidas": self.get_queryset().filter(leida_en__isnull=True).count()}
        )


class SalidaInventarioViewSet(mixins.CreateModelMixin, mixins.ListModelMixin,
                              mixins.RetrieveModelMixin, viewsets.GenericViewSet):
    """Gestor de inventario de Troqueles: registro de insumos sacados de bodega.

    Solo quien tiene acceso al módulo Troqueles (y el Admin) lo ve y registra.
    Es un log: no hay edición ni borrado por API. ?q= busca en descripción y
    operador.
    """

    queryset = SalidaInventario.objects.select_related("operador")
    serializer_class = SalidaInventarioSerializer

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        _require_troqueles(request)

    def get_queryset(self):
        qs = super().get_queryset()
        q = (self.request.query_params.get("search") or "").strip()
        if q:
            qs = qs.filter(
                Q(descripcion__icontains=q)
                | Q(operador__username__icontains=q)
                | Q(operador__first_name__icontains=q)
                | Q(operador__last_name__icontains=q)
            )
        return qs

    def perform_create(self, serializer):
        serializer.save(operador=self.request.user)
