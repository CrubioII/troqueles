"""Cotizaciones › Producción: the commercial follows a quote's PO on the floor."""
from django.contrib.auth.models import User
from django.test import TestCase
from rest_framework.test import APIClient

from cotizaciones.models import (
    Cliente, Cotizacion, CotizacionProceso, OpProceso, PerfilOperador,
)

URL = "/api/cotizaciones/seguimiento/"


def _api(user):
    c = APIClient()
    c.force_authenticate(user=user)
    return c


class SeguimientoComercialTest(TestCase):
    def setUp(self):
        self.u_com = User.objects.create_user("com_seg", password="x")
        PerfilOperador.objects.create(user=self.u_com, es_comercial=True)
        self.u_est = User.objects.create_user("est_seg", password="x")
        PerfilOperador.objects.create(user=self.u_est, es_estaciones=True)
        self.c_com = _api(self.u_com)
        self.c_est = _api(self.u_est)
        cliente = Cliente.objects.create(nombre="Cliente Seg")
        self.cot = Cotizacion.objects.create(
            fecha="2026-12-10", cliente=cliente, referencia="CAJA", cantidad=1000,
            sobrante=150, estado="aprobada",
        )
        for pid in ("impresion", "troquel", "troquelado", "otros"):
            CotizacionProceso.objects.create(cotizacion=self.cot, proceso_id=pid, active=True)
        resp = self.c_com.post(f"/api/cotizaciones/{self.cot.id}/crear_op/", {}, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        self.op_id = resp.data["id"]

    def _fila(self, **params):
        resp = self.c_com.get(URL, params)
        self.assertEqual(resp.status_code, 200, resp.data)
        filas = resp.data["results"] if isinstance(resp.data, dict) else resp.data
        return next((f for f in filas if f["id"] == self.op_id), None)

    def test_solo_cotizar(self):
        self.assertEqual(self.c_est.get(URL).status_code, 403)

    def test_avance_y_cantidades(self):
        fila = self._fila()
        self.assertIsNotNone(fila)
        self.assertEqual(fila["cotizacion_numero"], self.cot.numero)
        self.assertEqual(fila["estado"], "sin_iniciar")
        ids = [p["proceso_id"] for p in fila["procesos"]]
        self.assertEqual(ids, ["troquel", "impresion", "troquelado"])  # 'otros' never counts
        self.assertEqual(fila["estacion_actual"], "Impresora")
        imp = fila["procesos"][1]
        self.assertEqual(imp["estado"], "en_turno")
        self.assertEqual(fila["procesos"][2]["estado"], "pendiente")
        self.assertNotIn("costo", imp)
        self.assertNotIn("valor_total_efectivo", fila)

        resp = self.c_est.post("/api/registros-proceso/", {
            "orden": self.op_id, "estacion": "impresora", "proceso_id": "impresion",
            "cantidad_realizada": 1040,
        }, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)

        fila = self._fila()
        self.assertEqual(fila["estado"], "en_produccion")
        imp = fila["procesos"][1]
        self.assertTrue(imp["completado"])
        self.assertEqual(imp["registro"]["cantidad_realizada"], 1040)
        self.assertEqual(fila["ultima_cantidad"]["cantidad_realizada"], 1040)
        self.assertEqual(fila["progreso"], {"total": 3, "completados": 1})

    def test_terminadas(self):
        OpProceso.objects.filter(orden_id=self.op_id).update(completado=True)
        self.assertIsNone(self._fila())
        fila = self._fila(estado="terminadas")
        self.assertIn(fila["estado"], ("terminada", "remisionada"))

    def test_filtro_por_cotizacion(self):
        OpProceso.objects.filter(orden_id=self.op_id).update(completado=True)
        fila = self._fila(cotizacion=self.cot.id)
        self.assertIsNotNone(fila)


class UvUnicoTest(TestCase):
    """Barnizadora does one UV pass per order: never two UV types together."""

    def setUp(self):
        self.admin = User.objects.create_user("adm_uv", password="x", is_staff=True)
        self.c = _api(self.admin)
        self.cliente = Cliente.objects.create(nombre="Cliente UV")

    def _payload(self, *uvs):
        return {
            "cliente": self.cliente.id, "referencia": "CAJA", "cantidad": 100, "fecha": "2026-12-15",
            "procesos": [{"proceso_id": u, "active": True} for u in uvs],
        }

    def test_cotizacion_rechaza_dos_uv(self):
        resp = self.c.post("/api/cotizaciones/", self._payload("uvTotal", "uvParcial"), format="json")
        self.assertEqual(resp.status_code, 400)
        self.assertIn("procesos", resp.data)
        resp = self.c.post("/api/cotizaciones/", self._payload("uvReserva"), format="json")
        self.assertEqual(resp.status_code, 201, resp.data)

    def test_op_rechaza_dos_uv(self):
        resp = self.c.post("/api/ordenes/", self._payload("uvTotal", "uvReserva"), format="json")
        self.assertEqual(resp.status_code, 400)

    def test_registro_antiguo_con_varios_uv_sigue_guardando(self):
        cot = Cotizacion.objects.create(fecha="2026-12-15", cliente=self.cliente, referencia="VIEJA", cantidad=10)
        for u in ("uvTotal", "uvParcial"):
            CotizacionProceso.objects.create(cotizacion=cot, proceso_id=u, active=True)
        payload = self._payload("uvTotal", "uvParcial")
        resp = self.c.put(f"/api/cotizaciones/{cot.id}/", payload, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        payload = self._payload("uvTotal", "uvParcial", "uvReserva")
        resp = self.c.put(f"/api/cotizaciones/{cot.id}/", payload, format="json")
        self.assertEqual(resp.status_code, 400)
