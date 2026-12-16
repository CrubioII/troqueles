"""Facturación module: the accountant's pending list and invoice history.

Flow (two ways into Pendientes):
  PO born from an approved quote (comercial's crear_op) → billable at once:
    it already carries every price, so nobody has to wait for production,
    a remission or a liquidation. Its row stays in Pendientes until it is
    invoiced or production issues its remission (then the remission row takes
    over). Once the PO is on an active invoice its remission is never billed
    again, and it cannot be merged with others (views._error_op_facturada).
  Remission exists (OP ready to be delivered; the Admin's liquidation is
  not required — in practice it is often never done)
    → shows up in Facturación › Pendientes
    → accountant registers the invoice (number + grand total only)
    → it moves to Facturación › Historial, where she tracks its state:
      por_cobrar (owed) / pagada (paid) / cancelada (voided).

A voided invoice keeps its number (the sequence never skips) and its
remissions return to Pendientes so they can be invoiced again. While a
remission is on an active invoice it cannot be deleted, merged or undone
(views._error_facturada).

Access: roles.puede_facturacion (Admin or PerfilOperador.es_contadora).
"""
import traceback
from decimal import Decimal, InvalidOperation

from django.db import transaction
from django.db.models import Exists, F, OuterRef, Prefetch, Q
from django.db.models.functions import Length
from django.http import HttpResponse
from django.template.loader import render_to_string
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework import serializers, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response

from . import roles
from .models import Factura, OrdenProduccion, Remision


def _require_facturacion(request):
    if not roles.puede_facturacion(request.user):
        raise PermissionDenied("No tienes acceso al módulo de Facturación.")


def _remision_ops(rem):
    """The remission's own OP plus the ones merged into it (prefetched)."""
    ops = [rem.orden] if rem.orden_id else []
    ops += [src.orden for src in rem.remisiones_consolidadas.all() if src.orden_id]
    return ops


def _remision_total(rem):
    # "Total a pagar" of the remission document = sum of its line items.
    return sum((it.valor_total or 0) for it in rem.items.all())


def _remision_referencias(rem):
    return [op.referencia for op in _remision_ops(rem) if op.referencia]


# "Trabajo realizado" for the accountant: only the jobs the system records
# (die fabrication + the production chain). Barnizado groups the three
# Barnizadora processes. The detail of each process is on the remission.
TRABAJOS = {
    "troquel": ["troquel"],
    "impresion": ["impresion"],
    "laminado": ["laminado"],
    "barnizado": ["uvTotal", "uvParcial", "uvReserva"],
    "troquelado": ["troquelado"],
}
TRABAJO_POR_PROCESO = {p: t for t, procesos in TRABAJOS.items() for p in procesos}


def _remision_trabajos(rem):
    """TRABAJOS keys the remission's OPs have active, in TRABAJOS order."""
    activos = {
        TRABAJO_POR_PROCESO.get(p.proceso_id)
        for op in _remision_ops(rem) for p in op.procesos.all() if p.active
    }
    return [t for t in TRABAJOS if t in activos]


REMISION_PREFETCH = [
    "items",
    "orden__procesos",
    "remisiones_consolidadas__orden__procesos",
]


def _active_invoice_exists():
    return Exists(
        Factura.objects.filter(remisiones=OuterRef("pk")).exclude(estado="cancelada")
    )


def _op_invoice_exists(ref):
    """An active invoice bills the OP at `ref` directly (Factura.ordenes)."""
    return Exists(
        Factura.objects.filter(ordenes=OuterRef(ref)).exclude(estado="cancelada")
    )


def _sin_facturar_qs():
    # Merged ones are billed inside their target remission. A remission whose
    # OP was already invoiced straight from the quote is not billed again.
    return (
        Remision.objects.filter(estado__in=("pendiente", "liquidada"))
        .annotate(facturada=_active_invoice_exists(), op_facturada=_op_invoice_exists("orden_id"))
        .filter(facturada=False, op_facturada=False)
    )


def _ops_pendientes_qs():
    """POs born from a quote, billable before production finishes. Hidden once
    invoiced, or once their remission is the billable document: issued (has
    its REM- number), merged into another, or holding merged ones."""
    remision_toma_el_relevo = Remision.objects.filter(orden=OuterRef("pk")).filter(
        (Q(numero__isnull=False) & ~Q(numero=""))
        | Q(estado="consolidada")
        | Q(remisiones_consolidadas__isnull=False)
    )
    return (
        OrdenProduccion.objects.filter(cotizacion__isnull=False)
        .annotate(facturada=_op_invoice_exists("pk"), con_remision=Exists(remision_toma_el_relevo))
        .filter(facturada=False, con_remision=False)
        .select_related("cliente", "cotizacion")
        .prefetch_related("procesos")
        .order_by("-id")
    )


def _orden_total(op):
    # Frozen by crear_op from the quote's calculation.
    return op.valor_total_override or 0


def _orden_trabajos(op):
    activos = {TRABAJO_POR_PROCESO.get(p.proceso_id) for p in op.procesos.all() if p.active}
    return [t for t in TRABAJOS if t in activos]


def _orden_estado_produccion(op):
    rem = getattr(op, "remision", None)
    if rem is not None:
        return "Remisión por emitir"
    return "En producción"


def _pendientes_qs():
    """Billable remissions: only issued ones (with their REM- number). A
    remission auto-created when its OP hits 100% has no number until
    production generates it, and it may still be merged into another one or
    undone — billing it then would invoice a document that does not exist yet
    and break the order of the consecutive. Newest number first."""
    return (
        _sin_facturar_qs()
        .exclude(numero__isnull=True).exclude(numero="")
        .select_related("cliente", "orden")
        .prefetch_related(*REMISION_PREFETCH)
        .order_by(Length("numero").desc(), F("numero").desc(), "-id")
    )


def _trabajo_q(prefix, trabajo):
    """'Trabajo realizado' filter: an OP of the remission (own or merged) has
    one of the trabajo's processes active."""
    q = Q()
    for path in ("orden__procesos", "remisiones_consolidadas__orden__procesos"):
        q |= Q(**{
            f"{prefix}{path}__active": True,
            f"{prefix}{path}__proceso_id__in": TRABAJOS[trabajo],
        })
    return q


def _apply_common_filters(qs, params, date_field, remision_prefix, orden_prefix=None):
    cliente = (params.get("cliente") or "").strip()
    if cliente:
        qs = qs.filter(cliente__nombre__icontains=cliente)
    for key, lookup in (("fecha", ""), ("fecha_after", "__gte"), ("fecha_before", "__lte")):
        value = parse_date(params.get(key) or "")
        if value:
            qs = qs.filter(**{f"{date_field}{lookup}": value})
    trabajo = (params.get("trabajo") or "").strip()
    if trabajo in TRABAJOS:
        q = _trabajo_q(remision_prefix, trabajo)
        if orden_prefix:
            q |= Q(**{
                f"{orden_prefix}procesos__active": True,
                f"{orden_prefix}procesos__proceso_id__in": TRABAJOS[trabajo],
            })
        qs = qs.filter(q).distinct()
    return qs


def _fmt_money(value):
    return f"{Decimal(value or 0):.0f}"


# ─────────────── Serializers ───────────────

class RemisionPendienteSerializer(serializers.ModelSerializer):
    cliente_id = serializers.IntegerField(read_only=True)
    cliente_nombre = serializers.CharField(source="cliente.nombre", read_only=True)
    orden_numero = serializers.CharField(source="orden.numero", read_only=True, default="")
    referencias = serializers.SerializerMethodField()
    trabajos = serializers.SerializerMethodField()
    total = serializers.SerializerMethodField()

    class Meta:
        model = Remision
        fields = ["id", "numero", "fecha", "cliente_id", "cliente_nombre", "orden_numero",
                  "referencias", "trabajos", "total", "liquidada_en"]

    def get_referencias(self, obj):
        return _remision_referencias(obj)

    def get_trabajos(self, obj):
        return _remision_trabajos(obj)

    def get_total(self, obj):
        return _fmt_money(_remision_total(obj))


class OrdenPendienteSerializer(serializers.ModelSerializer):
    """A PO born from a quote, billable straight away (Pendientes)."""

    cliente_id = serializers.IntegerField(read_only=True)
    cliente_nombre = serializers.CharField(source="cliente.nombre", read_only=True)
    cotizacion_numero = serializers.CharField(source="cotizacion.numero", read_only=True, default="")
    referencias = serializers.SerializerMethodField()
    trabajos = serializers.SerializerMethodField()
    total = serializers.SerializerMethodField()
    condicion_pago = serializers.SerializerMethodField()
    estado_produccion = serializers.SerializerMethodField()

    class Meta:
        model = OrdenProduccion
        fields = ["id", "numero", "fecha", "fecha_entrega", "cliente_id", "cliente_nombre",
                  "cotizacion_numero", "referencias", "trabajos", "cantidad", "total",
                  "condicion_pago", "estado_produccion"]

    def get_referencias(self, obj):
        return [obj.referencia] if obj.referencia else []

    def get_trabajos(self, obj):
        return _orden_trabajos(obj)

    def get_total(self, obj):
        return _fmt_money(_orden_total(obj))

    def get_condicion_pago(self, obj):
        if obj.condicion_pago == "custom":
            return obj.condicion_custom
        return obj.get_condicion_pago_display()

    def get_estado_produccion(self, obj):
        return _orden_estado_produccion(obj)


def _orden_detalle(op):
    """What the invoice detail shows about a PO billed from its quote."""
    rem = getattr(op, "remision", None)
    return {
        "id": op.id,
        "numero": op.numero,
        "fecha": op.fecha,
        "cotizacion_numero": op.cotizacion.numero if op.cotizacion_id else "",
        "referencia": op.referencia,
        "cantidad": op.cantidad,
        "valor_unitario": _fmt_money(op.valor_unitario_override),
        "total": _fmt_money(_orden_total(op)),
        "trabajos": _orden_trabajos(op),
        "remision_numero": rem.numero if rem is not None and rem.numero else "",
    }


class FacturaSerializer(serializers.ModelSerializer):
    cliente_nombre = serializers.CharField(source="cliente.nombre", read_only=True)
    codigo = serializers.CharField(read_only=True)
    estado_display = serializers.CharField(source="get_estado_display", read_only=True)
    remisiones = serializers.SerializerMethodField()
    ordenes = serializers.SerializerMethodField()
    referencias = serializers.SerializerMethodField()
    trabajos = serializers.SerializerMethodField()

    class Meta:
        model = Factura
        fields = ["id", "consecutivo_dian", "codigo", "fecha", "cliente", "cliente_nombre", "total",
                  "estado", "estado_display", "observaciones", "remisiones", "ordenes",
                  "referencias", "trabajos", "estado_cambiado_en", "creada", "modificada"]
        read_only_fields = ["cliente", "creada", "modificada", "estado_cambiado_en"]

    def get_remisiones(self, obj):
        return [{"id": r.id, "numero": r.numero, "fecha": r.fecha} for r in obj.remisiones.all()]

    def get_ordenes(self, obj):
        return [{"id": op.id, "numero": op.numero, "fecha": op.fecha} for op in obj.ordenes.all()]

    def get_referencias(self, obj):
        refs = []
        for rem in obj.remisiones.all():
            refs += _remision_referencias(rem)
        refs += [op.referencia for op in obj.ordenes.all() if op.referencia]
        return list(dict.fromkeys(refs))

    def get_trabajos(self, obj):
        activos = {t for rem in obj.remisiones.all() for t in _remision_trabajos(rem)}
        activos |= {t for op in obj.ordenes.all() for t in _orden_trabajos(op)}
        return [t for t in TRABAJOS if t in activos]


def _remision_detalle(rem):
    """Everything the Remisiones screen shows about a liquidated remission,
    read-only: delivery data, line items with total, troquel breakdown with
    prices and the production delivered per OP."""
    from .views import _remision_operador_pdf_ctx

    items = list(rem.items.all())
    det = _remision_operador_pdf_ctx(rem, admin=True)
    return {
        "id": rem.id,
        "numero": rem.numero,
        "fecha": rem.fecha,
        "orden_numero": rem.orden.numero if rem.orden_id else "",
        "referencias": _remision_referencias(rem),
        "trabajos": _remision_trabajos(rem),
        "direccion": rem.direccion,
        "ciudad": rem.ciudad,
        "observaciones": rem.observaciones,
        "liquidada_en": rem.liquidada_en,
        "generada_por": rem.generada_por.username if rem.generada_por_id else "",
        "consolidadas": [r.numero for r in rem.remisiones_consolidadas.all() if r.numero],
        "items": [
            {"descripcion": it.descripcion, "cantidad": it.cantidad, "valor_total": it.valor_total}
            for it in items
        ],
        "total_cantidad": sum((it.cantidad or 0) for it in items),
        "total": _fmt_money(_remision_total(rem)),
        "troqueles": det["troqueles"],
        "total_troqueles": det.get("total_general"),
        "procesos": det["procesos"],
    }


class FacturaDetalleSerializer(FacturaSerializer):
    """GET /api/facturas/{id}/ — the invoice plus client data, who registered
    it and the full breakdown of each of its remissions."""

    cliente_datos = serializers.SerializerMethodField()
    creada_por = serializers.CharField(source="creada_por.username", read_only=True, default="")
    remisiones = serializers.SerializerMethodField()
    ordenes = serializers.SerializerMethodField()

    class Meta(FacturaSerializer.Meta):
        fields = FacturaSerializer.Meta.fields + ["cliente_datos", "creada_por"]

    def get_cliente_datos(self, obj):
        c = obj.cliente
        return {"nombre": c.nombre, "nit": c.nit, "telefono": c.telefono, "email": c.email,
                "direccion": c.direccion, "ciudad": c.ciudad}

    def get_remisiones(self, obj):
        return [_remision_detalle(rem) for rem in obj.remisiones.all()]

    def get_ordenes(self, obj):
        return [_orden_detalle(op) for op in obj.ordenes.all()]


def _factura_en_conflicto(factura):
    """Another active invoice that already bills what this (voided) one
    billed: the same remission, the same PO, a PO's remission or a
    remission's PO. Reviving it would bill that twice."""
    rem_ids = list(factura.remisiones.values_list("pk", flat=True))
    op_ids = list(factura.ordenes.values_list("pk", flat=True))
    rem_op_ids = list(factura.remisiones.exclude(orden__isnull=True).values_list("orden_id", flat=True))
    return (
        Factura.objects.filter(
            Q(remisiones__in=rem_ids) | Q(ordenes__in=op_ids)
            | Q(remisiones__orden__in=op_ids) | Q(ordenes__in=rem_op_ids)
        )
        .exclude(pk=factura.pk).exclude(estado="cancelada").distinct().first()
    )


# ─────────────── ViewSet ───────────────

class FacturaViewSet(viewsets.ModelViewSet):
    """/api/facturas/ — invoice history + the pending list (see module doc).

    History filters (all combinable; Pendientes has only a text search in the UI):
      cliente=<text>            client name contains
      fecha=YYYY-MM-DD          exact date
      fecha_after=YYYY-MM-DD    date >= (inclusive)
      fecha_before=YYYY-MM-DD   date <= (inclusive)
      trabajo=<TRABAJOS key>    troquel|impresion|laminado|barnizado|troquelado
      estado=por_cobrar|pagada|cancelada   (history only)
      numero=<text>             DIAN consecutive contains (history only)
    """

    serializer_class = FacturaSerializer
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]
    pagination_class = None

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        _require_facturacion(request)

    def get_queryset(self):
        rem_qs = Remision.objects.select_related("orden", "generada_por").prefetch_related(*REMISION_PREFETCH)
        op_qs = OrdenProduccion.objects.select_related("cotizacion", "remision").prefetch_related("procesos")
        qs = Factura.objects.select_related("cliente", "creada_por").prefetch_related(
            Prefetch("remisiones", queryset=rem_qs), Prefetch("ordenes", queryset=op_qs),
        )
        if self.action == "list":
            params = self.request.query_params
            qs = _apply_common_filters(qs, params, "fecha", "remisiones__", orden_prefix="ordenes__")
            estado = params.get("estado")
            if estado:
                qs = qs.filter(estado__in=estado.split(","))
            numero = (params.get("numero") or "").strip()
            if numero:
                qs = qs.filter(consecutivo_dian__icontains=numero)
        return qs.order_by("-id")

    def get_serializer_class(self):
        # Detail screen reads and edits through these; it needs the full breakdown back.
        if self.action in ("retrieve", "partial_update", "update"):
            return FacturaDetalleSerializer
        return FacturaSerializer

    def list(self, request, *args, **kwargs):
        facturas = list(self.get_queryset())
        data = self.get_serializer(facturas, many=True).data
        # Summed in Python: the 'trabajo' filter joins processes, so a SQL SUM
        # over the filtered queryset could count an invoice more than once.
        totales = {estado: Decimal(0) for estado, _ in Factura.ESTADO_CHOICES}
        for f in facturas:
            totales[f.estado] += f.total
        return Response({
            "results": data,
            "totales": {k: _fmt_money(v) for k, v in totales.items()},
        })

    @staticmethod
    def _parse_consecutivo(raw):
        return " ".join(str(raw or "").split())[:50]

    @staticmethod
    def _consecutivo_repetido(consecutivo, excluir_pk=None):
        qs = Factura.objects.filter(consecutivo_dian__iexact=consecutivo)
        if excluir_pk:
            qs = qs.exclude(pk=excluir_pk)
        return qs.exists()

    @staticmethod
    def _parse_total(raw):
        try:
            total = Decimal(str(raw).replace(",", "").strip())
        except (InvalidOperation, AttributeError):
            return None
        return total if total >= 0 else None

    def create(self, request, *args, **kwargs):
        """POST /api/facturas/ — Body:
        { remision_ids: [..], orden_ids: [..], consecutivo_dian, total, estado,
          fecha?, observaciones? }

        orden_ids are POs born from a quote, billed before their remission
        (see _ops_pendientes_qs). At least one remission or PO.

        `consecutivo_dian` is the DIAN invoice number, typed by the accountant
        (free text; the system does not generate it).

        `estado` is required (por_cobrar | pagada): the invoice already exists
        when it is registered, so the accountant states whether it is owed.

        All remissions/POs must still be pending, belong to the same client and
        not be on another active invoice.
        """
        data = request.data
        ids = [int(i) for i in (data.get("remision_ids") or []) if str(i).isdigit()]
        orden_ids = [int(i) for i in (data.get("orden_ids") or []) if str(i).isdigit()]
        if not ids and not orden_ids:
            return Response({"error": "Selecciona al menos una remisión u OP."}, status=400)
        consecutivo = self._parse_consecutivo(data.get("consecutivo_dian"))
        if not consecutivo:
            return Response({"error": "Escribe el consecutivo de la factura (DIAN)."}, status=400)
        if self._consecutivo_repetido(consecutivo):
            return Response({"error": f"Ya existe una factura con el consecutivo {consecutivo}."}, status=409)
        total = self._parse_total(data.get("total"))
        if total is None:
            return Response({"error": "El total de la factura no es válido."}, status=400)
        fecha = parse_date(str(data.get("fecha") or "")) or timezone.localdate()
        estado = data.get("estado")
        if estado not in ("por_cobrar", "pagada"):
            return Response({"error": "Indica si la factura quedó por cobrar o pagada."}, status=400)

        with transaction.atomic():
            remisiones = list(
                _pendientes_qs().select_for_update(of=("self",)).filter(pk__in=ids)
            )
            ordenes = list(
                _ops_pendientes_qs().select_for_update(of=("self",)).filter(pk__in=orden_ids)
            )
            if len(remisiones) != len(set(ids)) or len(ordenes) != len(set(orden_ids)):
                return Response({
                    "error": "Alguna remisión u OP ya fue facturada, fusionada o eliminada. Recarga la lista.",
                }, status=409)
            clientes = {r.cliente_id for r in remisiones} | {op.cliente_id for op in ordenes}
            if len(clientes) > 1:
                return Response({
                    "error": "Solo puedes facturar juntas remisiones u OPs del mismo cliente.",
                }, status=400)
            # A PO and its own remission on one invoice would bill it twice.
            if {r.orden_id for r in remisiones} & {op.id for op in ordenes}:
                return Response({"error": "No factures una OP junto con su propia remisión."}, status=400)

            cliente_id = clientes.pop()
            factura = Factura.objects.create(
                consecutivo_dian=consecutivo, fecha=fecha, cliente_id=cliente_id, total=total,
                estado=estado, estado_cambiado_en=timezone.now(),
                observaciones=(data.get("observaciones") or "").strip(),
                creada_por=request.user,
            )
            factura.remisiones.set(remisiones)
            factura.ordenes.set(ordenes)
            # An invoiced remission is an issued document: give it its REM- number.
            for rem in remisiones:
                rem.asignar_numero()

        factura = self.get_queryset().get(pk=factura.pk)
        return Response(self.get_serializer(factura).data, status=201)

    def partial_update(self, request, *args, **kwargs):
        """PATCH /api/facturas/{id}/ — consecutivo_dian, estado, total, fecha,
        observaciones. The remissions are fixed once registered."""
        factura = self.get_object()
        data = request.data
        fields = []
        if "consecutivo_dian" in data:
            consecutivo = self._parse_consecutivo(data["consecutivo_dian"])
            if not consecutivo:
                return Response({"error": "Escribe el consecutivo de la factura (DIAN)."}, status=400)
            if self._consecutivo_repetido(consecutivo, factura.pk):
                return Response({"error": f"Ya existe una factura con el consecutivo {consecutivo}."}, status=409)
            factura.consecutivo_dian = consecutivo
            fields.append("consecutivo_dian")
        if "estado" in data:
            estado = data["estado"]
            if estado not in dict(Factura.ESTADO_CHOICES):
                return Response({"error": "Estado no válido."}, status=400)
            if factura.estado == "cancelada" and estado != "cancelada":
                # Reviving a voided invoice: its remissions may have been
                # invoiced again in the meantime.
                ocupada = _factura_en_conflicto(factura)
                if ocupada:
                    return Response({
                        "error": (
                            f"Sus remisiones u OPs ya están en la factura {ocupada.codigo}; "
                            "no se puede reactivar."
                        ),
                    }, status=409)
            if estado != factura.estado:
                factura.estado = estado
                factura.estado_cambiado_en = timezone.now()
                fields += ["estado", "estado_cambiado_en"]
        if "total" in data:
            total = self._parse_total(data["total"])
            if total is None:
                return Response({"error": "El total de la factura no es válido."}, status=400)
            factura.total = total
            fields.append("total")
        if "fecha" in data:
            fecha = parse_date(str(data["fecha"] or ""))
            if not fecha:
                return Response({"error": "Fecha no válida."}, status=400)
            factura.fecha = fecha
            fields.append("fecha")
        if "observaciones" in data:
            factura.observaciones = (data["observaciones"] or "").strip()
            fields.append("observaciones")
        if fields:
            factura.save(update_fields=[*fields, "modificada"])
        factura = self.get_queryset().get(pk=factura.pk)
        return Response(self.get_serializer(factura).data)

    def update(self, request, *args, **kwargs):
        return self.partial_update(request, *args, **kwargs)

    def destroy(self, request, *args, **kwargs):
        """DELETE — to undo a wrong registration; its remissions go back to
        Pendientes. To keep the record of a voided invoice, mark it cancelada."""
        factura = self.get_object()
        codigo = factura.codigo
        factura.delete()
        return Response({"ok": True, "codigo": codigo})

    @action(detail=False, methods=["get"], url_path="pendientes")
    def pendientes(self, request):
        """GET /api/facturas/pendientes/ — issued remissions (pending or
        liquidated, not merged) with no active invoice, plus `ordenes`: POs
        born from a quote, billable before their remission."""
        rems = list(_pendientes_qs())
        ops = list(_ops_pendientes_qs().select_related("remision"))
        sin_emitir = (
            _sin_facturar_qs().filter(Q(numero__isnull=True) | Q(numero=""))
            # Their PO is already billable as an `ordenes` row.
            .exclude(orden__in=_ops_pendientes_qs().values("pk"))
            .count()
        )
        return Response({
            "results": RemisionPendienteSerializer(rems, many=True).data,
            "ordenes": OrdenPendienteSerializer(ops, many=True).data,
            "total": _fmt_money(
                sum(_remision_total(r) for r in rems) + sum(_orden_total(op) for op in ops)
            ),
            # Waiting for production to generate them; they show up once numbered.
            "sin_emitir": sin_emitir,
        })

    @action(detail=False, methods=["get"], url_path=r"remisiones/(?P<remision_id>\d+)/pdf")
    def remision_pdf(self, request, remision_id=None):
        """GET /api/facturas/remisiones/{id}/pdf/ — the remission document with
        prices (the same document sent to contaduría on liquidation)."""
        from weasyprint import HTML as WeasyprintHTML
        from .views import _remision_pdf_ctx

        rem = Remision.objects.filter(pk=remision_id).exclude(estado="consolidada").first()
        if not rem:
            return Response({"error": "Remisión no encontrada."}, status=404)
        try:
            html_pdf = render_to_string("cotizaciones/pdf_remision.html", _remision_pdf_ctx(rem))
            pdf_bytes = WeasyprintHTML(string=html_pdf).write_pdf()
        except Exception as e:
            traceback.print_exc()
            return Response({"error": str(e)}, status=502)
        response = HttpResponse(pdf_bytes, content_type="application/pdf")
        response["Content-Disposition"] = f'attachment; filename="Remision_{rem.numero}.pdf"'
        return response
