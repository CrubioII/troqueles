"""Facturación bills a PO born from a quote as soon as it exists: it already
carries every price, so the accountant does not wait for production or a
remission. Once billed, its remission never shows up as pending again."""

from decimal import Decimal

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.utils import timezone
from rest_framework.test import APIClient

from cotizaciones.models import (
    Cliente, Cotizacion, CotizacionProceso, Factura, OrdenProduccion, PerfilOperador, Remision,
)


class FacturacionOpTests(TestCase):
    def setUp(self):
        User = get_user_model()
        self.contadora = User.objects.create_user("fop_contadora")
        PerfilOperador.objects.create(user=self.contadora, es_contadora=True)
        self.comercial = User.objects.create_user("fop_comercial")
        PerfilOperador.objects.create(user=self.comercial, es_comercial=True)
        self.admin = User.objects.create_user("fop_admin", is_staff=True)
        self.api = APIClient()
        self.cliente = Cliente.objects.create(nombre="Cliente Cajas")
        self.otro = Cliente.objects.create(nombre="Otro")
        self._seq = 0

    def crear_op(self, cliente=None, referencia="CAJA", valor_total=250000):
        cot = Cotizacion.objects.create(
            fecha=timezone.localdate(), cliente=cliente or self.cliente, referencia=referencia,
            cantidad=1000, estado="aprobada",
        )
        for pid in ("impresion", "troquelado"):
            CotizacionProceso.objects.create(cotizacion=cot, proceso_id=pid, active=True)
        self.api.force_authenticate(self.comercial)
        res = self.api.post(f"/api/cotizaciones/{cot.id}/crear_op/", {
            "valor_unitario": valor_total / 1000, "valor_total": valor_total,
            "total_costos": 0, "costo_papel": 0,
        }, format="json")
        self.assertEqual(res.status_code, 201, res.data)
        self.api.force_authenticate(self.contadora)
        return OrdenProduccion.objects.get(pk=res.data["id"])

    def pendientes(self):
        self.api.force_authenticate(self.contadora)
        return self.api.get("/api/facturas/pendientes/").data

    def facturar(self, ordenes=(), remisiones=(), **extra):
        self._seq += 1
        self.api.force_authenticate(self.contadora)
        body = {"orden_ids": [o.id for o in ordenes], "remision_ids": [r.id for r in remisiones],
                "total": "250000", "estado": "por_cobrar", "consecutivo_dian": f"FE-{self._seq}",
                **extra}
        return self.api.post("/api/facturas/", body, format="json")

    def emitir_remision(self, op):
        rem = Remision.objects.create(orden=op, cliente=op.cliente, fecha=timezone.localdate())
        rem.items.create(descripcion="Caja", cantidad=1000, valor_total=250000)
        return rem

    def test_op_from_quote_is_pending_right_away_with_its_price(self):
        op = self.crear_op()
        data = self.pendientes()
        self.assertEqual([o["numero"] for o in data["ordenes"]], [op.numero])
        row = data["ordenes"][0]
        self.assertEqual(row["total"], "250000")
        self.assertEqual(row["cotizacion_numero"], op.cotizacion.numero)
        self.assertEqual(row["trabajos"], ["impresion", "troquelado"])
        self.assertEqual(row["estado_produccion"], "En producción")
        self.assertEqual(data["total"], "250000")
        self.assertEqual(data["sin_emitir"], 0)

    def test_direct_op_without_quote_is_not_listed(self):
        OrdenProduccion.objects.create(
            cliente=self.cliente, fecha=timezone.localdate(), referencia="DIRECTA", cantidad=5,
        )
        self.assertEqual(self.pendientes()["ordenes"], [])

    def test_invoiced_op_leaves_pending_and_its_remission_is_never_billed(self):
        op = self.crear_op()
        res = self.facturar([op])
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["ordenes"][0]["numero"], op.numero)
        self.assertEqual(res.data["referencias"], ["CAJA"])
        self.assertEqual(self.pendientes()["ordenes"], [])

        # Production finishes later: the remission is issued, but it is not
        # billed a second time.
        rem = self.emitir_remision(op)
        self.assertEqual(self.pendientes()["sin_emitir"], 0)
        rem.asignar_numero()
        self.assertEqual(self.pendientes()["results"], [])
        self.assertEqual(self.facturar(remisiones=[rem]).status_code, 409)

    def test_issued_remission_takes_over_the_op_row(self):
        op = self.crear_op()
        rem = self.emitir_remision(op)
        data = self.pendientes()
        # Remission still without number: the OP is the billable row.
        self.assertEqual([o["id"] for o in data["ordenes"]], [op.id])
        self.assertEqual(data["ordenes"][0]["estado_produccion"], "Remisión por emitir")
        self.assertEqual(data["sin_emitir"], 0)
        rem.asignar_numero()
        data = self.pendientes()
        self.assertEqual(data["ordenes"], [])
        self.assertEqual([r["id"] for r in data["results"]], [rem.id])

    def test_op_and_remissions_of_same_client_on_one_invoice(self):
        op = self.crear_op()
        otra = self.crear_op(referencia="SOBRE")
        rem = self.emitir_remision(otra)
        rem.asignar_numero()
        res = self.facturar([op], [rem])
        self.assertEqual(res.status_code, 201, res.data)
        f = Factura.objects.get()
        self.assertEqual(list(f.ordenes.all()), [op])
        self.assertEqual(list(f.remisiones.all()), [rem])

    def test_rejects_other_client_and_already_invoiced(self):
        op = self.crear_op()
        ajena = self.crear_op(cliente=self.otro)
        self.assertEqual(self.facturar([op, ajena]).status_code, 400)
        self.assertEqual(self.facturar([op]).status_code, 201)
        self.assertEqual(self.facturar([op]).status_code, 409)

    def test_cancelled_invoice_returns_op_and_cannot_revive_over_a_new_one(self):
        op = self.crear_op()
        self.facturar([op])
        f1 = Factura.objects.get()
        self.api.patch(f"/api/facturas/{f1.id}/", {"estado": "cancelada"}, format="json")
        self.assertEqual([o["id"] for o in self.pendientes()["ordenes"]], [op.id])
        self.assertEqual(self.facturar([op]).status_code, 201)
        res = self.api.patch(f"/api/facturas/{f1.id}/", {"estado": "por_cobrar"}, format="json")
        self.assertEqual(res.status_code, 409)

    def test_invoice_of_remission_blocks_reviving_an_op_invoice(self):
        op = self.crear_op()
        self.facturar([op])
        f1 = Factura.objects.get()
        self.api.patch(f"/api/facturas/{f1.id}/", {"estado": "cancelada"}, format="json")
        rem = self.emitir_remision(op)
        rem.asignar_numero()
        self.assertEqual(self.facturar(remisiones=[rem]).status_code, 201)
        res = self.api.patch(f"/api/facturas/{f1.id}/", {"estado": "pagada"}, format="json")
        self.assertEqual(res.status_code, 409)

    def test_detail_shows_the_op(self):
        op = self.crear_op()
        fid = self.facturar([op]).data["id"]
        data = self.api.get(f"/api/facturas/{fid}/").data
        det = data["ordenes"][0]
        self.assertEqual(det["numero"], op.numero)
        self.assertEqual(det["total"], "250000")
        self.assertEqual(det["cantidad"], 1000)
        self.assertEqual(det["remision_numero"], "")

    def test_history_trabajo_filter_includes_ops(self):
        op = self.crear_op()
        self.facturar([op])
        res = self.api.get("/api/facturas/", {"trabajo": "impresion"}).data["results"]
        self.assertEqual(len(res), 1)
        res = self.api.get("/api/facturas/", {"trabajo": "laminado"}).data["results"]
        self.assertEqual(res, [])

    def test_invoiced_op_cannot_be_deleted_nor_its_remission_merged(self):
        op = self.crear_op()
        otra = self.crear_op(referencia="SOBRE")
        self.facturar([op])
        rem = self.emitir_remision(op)
        rem_otra = self.emitir_remision(otra)
        self.api.force_authenticate(self.admin)
        self.assertEqual(self.api.delete(f"/api/ordenes/{op.id}/").status_code, 400)
        res = self.api.post(f"/api/remisiones/{rem_otra.id}/importar/",
                            {"remision_ids": [rem.id]}, format="json")
        self.assertEqual(res.status_code, 409)
        self.assertIn("FE-1", res.data["error"])
        res = self.api.post(f"/api/remisiones/{rem.id}/importar/",
                            {"remision_ids": [rem_otra.id]}, format="json")
        self.assertEqual(res.status_code, 409)
        self.assertEqual(Decimal(Factura.objects.get().total), Decimal("250000"))
