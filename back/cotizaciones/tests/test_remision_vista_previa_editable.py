"""Editable remisión preview: corrections made on the preview are written to
the record each printed line comes from (die form, station record, OP), are
audited, and the remisión's observation travels to its PDF."""
from decimal import Decimal

from django.contrib.auth.models import User
from django.test import TestCase
from rest_framework.test import APIClient

from cotizaciones.models import (
    Cliente, FormatoCuchillas, OrdenCambio, OrdenProduccion, PerfilOperador, Remision,
    TroquelModelo,
)


def _api(user):
    c = APIClient()
    c.force_authenticate(user=user)
    return c


class RemisionVistaPreviaEditableTestCase(TestCase):
    def setUp(self):
        self.u_general = User.objects.create_user("general_prev", password="x")
        PerfilOperador.objects.create(user=self.u_general, es_general=True)
        self.u_troq = User.objects.create_user("troq_prev", password="x")
        PerfilOperador.objects.create(user=self.u_troq, es_troquelador=True)
        self.c_general = _api(self.u_general)
        self.c_troq = _api(self.u_troq)
        self.cliente = Cliente.objects.create(nombre="Cliente Prev", email="p@test.com")

    def _troquel(self):
        resp = self.c_troq.post("/api/ordenes/", {
            "fecha": "2026-12-01", "cliente": self.cliente.id, "referencia": "TQ-PREV",
            "cantidad": 1, "procesos": [{"proceso_id": "troquel", "active": True}],
        }, format="json")
        op_id = resp.data["id"]
        resp = self.c_troq.post("/api/formatos-cuchillas/", {
            "orden": op_id, "cuchilla_cm": 3, "cuchilla_puntos": "2", "cuchilla_tipo": "doble_bisel",
            "desperdicio_cm": 0, "cauchos": [{"tipo": "verde", "cm": 10}],
            "observaciones": "Nota", "enviar": True,
        }, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        return op_id, resp.data["id"]

    def _prev(self, ids, **extra):
        resp = self.c_general.post("/api/ordenes/previsualizar_remision_operador/",
                                   {"orden_ids": ids, **extra}, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        return resp.data

    def test_editar_cuchilla_se_guarda_en_el_formato_y_se_audita(self):
        op_id, formato_id = self._troquel()
        d = self._prev([op_id])
        self.assertTrue(d["puede_editar"])
        cuchilla = next(c for c in d["troqueles"][0]["consumos"] if c["key"] == "cuchilla")
        self.assertEqual(cuchilla["valor"], 3.0)

        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [{"tipo": "consumo", "formato_id": formato_id, "key": "cuchilla", "valor": 40}],
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)

        self.assertEqual(FormatoCuchillas.objects.get(pk=formato_id).cuchilla_cm, Decimal("40"))
        cambio = OrdenCambio.objects.get(orden_id=op_id, origen="vista_previa_remision")
        self.assertEqual((cambio.valor_anterior, cambio.valor_nuevo), ("3", "40"))
        self.assertEqual(cambio.usuario, self.u_general)
        # Costs re-seeded from the corrected form.
        modelo = TroquelModelo.objects.get(orden_id=op_id)
        self.assertEqual(next(i for i in modelo.costos_items if i["key"] == "cuchilla")["cantidad"], 40)
        # And the preview now prints 40, with the change listed.
        d = self._prev([op_id])
        cuchilla = next(c for c in d["troqueles"][0]["consumos"] if c["key"] == "cuchilla")
        self.assertEqual(cuchilla["cantidad"], "40")
        self.assertEqual(d["cambios"][0]["usuario_username"], "general_prev")

    def test_todas_las_ops_de_una_remision_conjunta_son_editables(self):
        a, _ = self._troquel()
        b, _ = self._troquel()
        d = self._prev([a, b])
        self.assertEqual({o["id"]: o["editable"] for o in d["ops"]}, {a: True, b: True})

    def test_editar_fila_de_caucho_y_referencia(self):
        op_id, formato_id = self._troquel()
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [
                {"tipo": "consumo", "formato_id": formato_id, "key": "caucho-0", "valor": 25.5},
                {"tipo": "op", "campo": "referencia", "valor": "TQ-NUEVA"},
            ],
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        self.assertEqual(FormatoCuchillas.objects.get(pk=formato_id).cauchos[0]["cm"], 25.5)
        self.assertEqual(OrdenProduccion.objects.get(pk=op_id).referencia, "TQ-NUEVA")
        self.assertEqual(OrdenCambio.objects.filter(orden_id=op_id, origen="vista_previa_remision").count(), 2)

    def test_cambio_invalido_no_aplica_nada(self):
        op_id, formato_id = self._troquel()
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [
                {"tipo": "consumo", "formato_id": formato_id, "key": "cuchilla", "valor": 40},
                {"tipo": "consumo", "formato_id": formato_id, "key": "grafa", "valor": -1},
            ],
        }, format="json")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(FormatoCuchillas.objects.get(pk=formato_id).cuchilla_cm, Decimal("3"))

    def test_troquelador_no_edita(self):
        op_id, formato_id = self._troquel()
        resp = self.c_troq.post("/api/ordenes/previsualizar_remision_operador/", {"orden_ids": [op_id]}, format="json")
        self.assertFalse(resp.data["puede_editar"])
        resp = self.c_troq.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [{"tipo": "consumo", "formato_id": formato_id, "key": "cuchilla", "valor": 40}],
        }, format="json")
        self.assertEqual(resp.status_code, 403)

    def test_cantidad_de_op_terminada_y_registro_bloqueado_tras_generar(self):
        resp = self.c_general.post("/api/ordenes/", {
            "fecha": "2026-12-01", "cliente": self.cliente.id, "referencia": "PROD",
            "cantidad": 500, "procesos": [{"proceso_id": "terminado", "active": True}],
        }, format="json")
        op_id = resp.data["id"]
        d = self._prev([op_id])
        self.assertIsNone(d["procesos"][0]["entrega_registro_id"])
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id, "cambios": [{"tipo": "op", "campo": "cantidad", "valor": 480}],
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        self.assertEqual(self._prev([op_id])["procesos"][0]["cantidad_entregada"], "480")

        # Generated: no more corrections from the preview.
        self.c_general.post("/api/ordenes/consolidar_remision_operador/", {"orden_ids": [op_id]}, format="json")
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id, "cambios": [{"tipo": "op", "campo": "cantidad", "valor": 1}],
        }, format="json")
        self.assertEqual(resp.status_code, 409)

    def test_observacion_viaja_a_la_remision_y_al_pdf(self):
        op_id, _ = self._troquel()
        d = self._prev([op_id], observacion_impresa="Entregar en portería")
        self.assertEqual(d["observacion_impresa"], "Entregar en portería")
        self.assertEqual(Remision.objects.get(orden_id=op_id).observacion_impresa, "")  # preview rolled back

        resp = self.c_general.post("/api/ordenes/consolidar_remision_operador/", {
            "orden_ids": [op_id], "observacion_impresa": "Entregar en portería", "ciudad": "Palmira",
        }, format="json")
        rem = Remision.objects.get(pk=resp.data["remision_id"])
        self.assertEqual((rem.observacion_impresa, rem.ciudad), ("Entregar en portería", "Palmira"))

        from django.template.loader import render_to_string
        from cotizaciones.views import _remision_operador_pdf_ctx
        html = render_to_string("cotizaciones/pdf_remision_operador.html", _remision_operador_pdf_ctx(rem))
        self.assertIn("Entregar en portería", html)

    def test_textos_de_linea_se_imprimen_sin_tocar_cantidades_ni_precios(self):
        op_id, formato_id = self._troquel()
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [
                {"tipo": "texto_consumo", "formato_id": formato_id, "key": "cuchilla",
                 "campo": "concepto", "valor": "Cuchilla especial"},
                {"tipo": "texto_consumo", "formato_id": formato_id, "key": "cuchilla",
                 "campo": "detalle", "valor": "Corte recto, sin bisel"},
            ],
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        cuchilla = next(c for c in self._prev([op_id])["troqueles"][0]["consumos"] if c["key"] == "cuchilla")
        self.assertEqual((cuchilla["concepto"], cuchilla["detalle"], cuchilla["cantidad"]),
                         ("Cuchilla especial", "Corte recto, sin bisel", "3"))
        # Costing keeps the form's concept (prices are matched on it).
        modelo = TroquelModelo.objects.get(orden_id=op_id)
        self.assertEqual(next(i for i in modelo.costos_items if i["key"] == "cuchilla")["concepto"], "Cuchilla")
        self.assertEqual(OrdenCambio.objects.filter(orden_id=op_id, origen="vista_previa_remision").count(), 2)

        # Writing the form's own wording back drops the override.
        self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op_id,
            "cambios": [{"tipo": "texto_consumo", "formato_id": formato_id, "key": "cuchilla",
                         "campo": "concepto", "valor": ""}],
        }, format="json")
        self.assertNotIn("concepto", FormatoCuchillas.objects.get(pk=formato_id).textos_remision["cuchilla"])

    def test_textos_de_proceso(self):
        resp = self.c_general.post("/api/ordenes/", {
            "fecha": "2026-12-01", "cliente": self.cliente.id, "referencia": "CADENA",
            "cantidad": 100, "procesos": [{"proceso_id": "impresion", "active": True}],
        }, format="json")
        op = OrdenProduccion.objects.get(pk=resp.data["id"])
        from cotizaciones.models import RegistroProceso
        registro = RegistroProceso.objects.create(
            orden=op, estacion="impresora", proceso_id="impresion", cantidad_realizada=100,
            tamano="pliego", tiro_active=True, tiro_colores_num=4)
        resp = self.c_general.post("/api/ordenes/editar_desde_remision/", {
            "orden_id": op.id,
            "cambios": [
                {"tipo": "texto_registro", "registro_id": registro.id, "campo": "proceso", "valor": "Impresión offset"},
                {"tipo": "texto_registro", "registro_id": registro.id, "campo": "detalle", "valor": "Pliego\n\n4x0 CMYK"},
            ],
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        from cotizaciones.views import _remision_procesos_ctx
        item = _remision_procesos_ctx(op)["items"][0]
        self.assertEqual((item["proceso_label"], item["detalle"]), ("Impresión offset", ["Pliego", "4x0 CMYK"]))
        registro.refresh_from_db()
        self.assertEqual(registro.tiro_colores_num, 4)  # structured data untouched

    def test_nombre_del_cliente_impreso_solo_en_esta_remision(self):
        op_id, _ = self._troquel()
        d = self._prev([op_id], nombre_impreso="Cliente Prev S.A.S.", nit_impreso="900.123")
        self.assertEqual((d["cliente"]["nombre"], d["cliente"]["nit"]), ("Cliente Prev S.A.S.", "900.123"))
        resp = self.c_general.post("/api/ordenes/consolidar_remision_operador/", {
            "orden_ids": [op_id], "nombre_impreso": "Cliente Prev S.A.S.",
            "nit_impreso": "", "telefono_impreso": "",
        }, format="json")
        rem = Remision.objects.get(pk=resp.data["remision_id"])
        self.assertEqual(rem.pdf_nombre, "Cliente Prev S.A.S.")
        self.cliente.refresh_from_db()
        self.assertEqual(self.cliente.nombre, "Cliente Prev")  # client record untouched
        from django.template.loader import render_to_string
        from cotizaciones.views import _remision_operador_pdf_ctx
        html = render_to_string("cotizaciones/pdf_remision_operador.html", _remision_operador_pdf_ctx(rem))
        self.assertIn("Cliente Prev S.A.S.", html)

    def test_nombre_igual_al_del_cliente_no_se_guarda(self):
        op_id, _ = self._troquel()
        resp = self.c_general.post("/api/ordenes/consolidar_remision_operador/", {
            "orden_ids": [op_id], "nombre_impreso": "Cliente Prev",
        }, format="json")
        self.assertEqual(Remision.objects.get(pk=resp.data["remision_id"]).nombre_impreso, "")
