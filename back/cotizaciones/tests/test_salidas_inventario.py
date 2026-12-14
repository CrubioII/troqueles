"""Gestor de inventario de Troqueles: salidas de insumos de bodega."""
import datetime

from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient

from cotizaciones.models import PerfilOperador, SalidaInventario

User = get_user_model()
URL = "/api/salidas-inventario/"


class SalidasInventarioTestCase(TestCase):
    def setUp(self):
        self.troq = User.objects.create_user("troq_inv", password="x", first_name="Pedro", last_name="Pérez")
        PerfilOperador.objects.create(user=self.troq, es_troquelador=True)
        self.estaciones = User.objects.create_user("est_inv", password="x")
        PerfilOperador.objects.create(user=self.estaciones, es_estaciones=True)
        self.admin = User.objects.create_user("admin_inv", password="x", is_staff=True)

    def _c(self, user):
        c = APIClient()
        c.force_authenticate(user)
        return c

    def test_troquelador_registra_con_operador_y_fecha_del_servidor(self):
        otra_fecha = "2020-01-01T00:00:00Z"
        r = self._c(self.troq).post(URL, {
            "descripcion": "Cuchilla de corte 2pt", "cantidad": "1/2",
            "operador": self.admin.id, "fecha_hora": otra_fecha,
        }, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        s = SalidaInventario.objects.get()
        self.assertEqual(s.operador, self.troq)
        self.assertEqual(s.cantidad, "1/2")
        self.assertGreater(s.fecha_hora.year, 2020)
        self.assertEqual(r.data["operador_nombre"], "Pedro Pérez")

    def test_campos_obligatorios(self):
        r = self._c(self.troq).post(URL, {"descripcion": "  ", "cantidad": ""}, format="json")
        self.assertEqual(r.status_code, 400)
        self.assertIn("descripcion", r.data)
        self.assertIn("cantidad", r.data)

    def test_sin_acceso_a_troqueles_403(self):
        c = self._c(self.estaciones)
        self.assertEqual(c.post(URL, {"descripcion": "x", "cantidad": "1"}, format="json").status_code, 403)
        self.assertEqual(c.get(URL).status_code, 403)
        self.assertEqual(APIClient().get(URL).status_code, 401)

    def test_no_se_edita_ni_borra(self):
        s = SalidaInventario.objects.create(descripcion="Caucho", cantidad="2", operador=self.troq)
        c = self._c(self.admin)
        self.assertEqual(c.patch(f"{URL}{s.id}/", {"cantidad": "3"}, format="json").status_code, 405)
        self.assertEqual(c.delete(f"{URL}{s.id}/").status_code, 405)

    def test_listado_reciente_primero_y_busqueda(self):
        a = SalidaInventario.objects.create(descripcion="Caucho negro", cantidad="1", operador=self.troq)
        b = SalidaInventario.objects.create(descripcion="Madera MDF", cantidad="2", operador=self.troq)
        r = self._c(self.admin).get(URL)
        self.assertEqual([x["id"] for x in r.data["results"]], [b.id, a.id])
        r = self._c(self.troq).get(URL + "?search=caucho")
        self.assertEqual([x["id"] for x in r.data["results"]], [a.id])
