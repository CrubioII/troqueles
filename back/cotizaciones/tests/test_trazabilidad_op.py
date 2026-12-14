"""Trazabilidad de la OP: quién cambió qué y cuándo (GET /api/ordenes/{id}/cambios/).

  - El troquelador edita su formato de cuchillas → cada campo queda registrado
  - El Admin edita la OP → el troquelador lo ve (sin los cambios de dinero)
  - El Admin ve todo, incluido dinero
"""
from django.contrib.auth.models import User
from django.test import TestCase
from rest_framework.test import APIClient

from cotizaciones.models import Cliente, OrdenCambio, PerfilOperador


def _api(user):
    c = APIClient()
    c.force_authenticate(user=user)
    return c


class TrazabilidadOpTests(TestCase):
    def setUp(self):
        self.admin = User.objects.create_user("admin_traza", is_staff=True, password="x")
        self.troq = User.objects.create_user("troq_traza", password="x")
        PerfilOperador.objects.create(user=self.troq, es_troquelador=True)
        self.cliente = Cliente.objects.create(nombre="Cliente Traza")
        self.c_admin = _api(self.admin)
        self.c_troq = _api(self.troq)

    def _op(self):
        resp = self.c_troq.post("/api/ordenes/", {
            "fecha": "2026-12-01", "cliente": self.cliente.id, "referencia": "CAJA",
            "cantidad": 100, "procesos": [{"proceso_id": "troquel", "active": True}],
        }, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        return resp.data["id"]

    def _cambios(self, client, op_id):
        resp = client.get(f"/api/ordenes/{op_id}/cambios/")
        self.assertEqual(resp.status_code, 200, resp.data)
        return resp.data

    def test_creacion_queda_registrada(self):
        op_id = self._op()
        cambios = self._cambios(self.c_troq, op_id)
        self.assertEqual([c["campo_label"] for c in cambios], ["OP creada"])
        self.assertEqual(cambios[0]["usuario_username"], "troq_traza")
        self.assertEqual(cambios[0]["usuario_rol"], "Troquelador")

    def test_formato_editado_por_troquelador(self):
        op_id = self._op()
        resp = self.c_troq.post("/api/formatos-cuchillas/", {
            "orden": op_id, "cuchilla_cm": 100, "cuchilla_puntos": "2",
        }, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        formato_id = resp.data["id"]
        resp = self.c_troq.patch(f"/api/formatos-cuchillas/{formato_id}/", {
            "cuchilla_cm": 120, "observaciones": "Madera nueva",
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)

        cambios = {c["campo_label"]: c for c in self._cambios(self.c_admin, op_id)}
        self.assertIn("Formato de cuchillas guardado (borrador)", cambios)
        self.assertEqual(cambios["Cuchilla (cm)"]["valor_anterior"], "100")
        self.assertEqual(cambios["Cuchilla (cm)"]["valor_nuevo"], "120")
        self.assertEqual(cambios["Cuchilla (cm)"]["usuario_username"], "troq_traza")
        self.assertEqual(cambios["Cuchilla (cm)"]["origen_label"], "Formato de cuchillas")
        self.assertEqual(cambios["Observaciones del troquel"]["valor_nuevo"], "Madera nueva")

    def test_admin_cambia_op_y_troquelador_lo_ve_sin_dinero(self):
        op_id = self._op()
        resp = self.c_admin.patch(f"/api/ordenes/{op_id}/", {
            "cantidad": 250, "abono": "50000",
        }, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)

        admin = {c["campo_label"]: c for c in self._cambios(self.c_admin, op_id)}
        self.assertEqual(admin["Cantidad"]["valor_anterior"], "100")
        self.assertEqual(admin["Cantidad"]["valor_nuevo"], "250")
        self.assertEqual(admin["Cantidad"]["usuario_rol"], "Administrador")
        self.assertIn("Abono", admin)
        self.assertTrue(admin["Abono"]["dinero"])

        troq = {c["campo_label"]: c for c in self._cambios(self.c_troq, op_id)}
        self.assertIn("Cantidad", troq)
        self.assertNotIn("Abono", troq)

    def test_guardar_sin_cambios_no_registra_nada(self):
        op_id = self._op()
        antes = OrdenCambio.objects.filter(orden_id=op_id).count()
        resp = self.c_troq.patch(f"/api/ordenes/{op_id}/", {"referencia": "CAJA"}, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        self.assertEqual(OrdenCambio.objects.filter(orden_id=op_id).count(), antes)

    def test_descartar_de_remisiones_queda_registrado(self):
        op_id = self._op()
        resp = self.c_troq.post(
            "/api/ordenes/descartar_remisionable_operador/", {"orden_id": op_id}, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        labels = [c["campo_label"] for c in self._cambios(self.c_troq, op_id)]
        self.assertIn("Descartada de la cola de remisiones", labels)
