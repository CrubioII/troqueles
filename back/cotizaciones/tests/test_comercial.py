"""Comercial (PerfilOperador.es_comercial): the Cotizaciones module without being Admin.

Creates, edits, sends and converts quotes; everything else Admin-only (Facturación,
Clientes, Admin remisiones) stays closed. Production access comes from the
other role flags.
"""
from django.contrib.auth.models import User
from django.test import TestCase
from rest_framework.test import APIClient

from cotizaciones.models import Cliente, Cotizacion, PerfilOperador


def _api(user):
    c = APIClient()
    c.force_authenticate(user=user)
    return c


class ComercialTestCase(TestCase):
    def setUp(self):
        self.u_com = User.objects.create_user("comercial_t", password="x")
        PerfilOperador.objects.create(user=self.u_com, es_comercial=True, es_general=True)
        self.u_op = User.objects.create_user("op_com_t", password="x")
        PerfilOperador.objects.create(user=self.u_op, es_general=True)
        self.c_com = _api(self.u_com)
        self.c_op = _api(self.u_op)
        self.cliente = Cliente.objects.create(nombre="Cliente Com", email="c@test.com")

    def _payload(self):
        return {"cliente": self.cliente.id, "referencia": "CAJA", "cantidad": 1000, "fecha": "2026-12-14"}

    def test_claims(self):
        me = self.c_com.get("/api/auth/me/").data
        self.assertTrue(me["cotizaciones"])
        self.assertFalse(me["facturacion"])
        self.assertEqual(me["role"], "operador")
        self.assertIn("impresora", me["estaciones"])
        self.assertFalse(self.c_op.get("/api/auth/me/").data["cotizaciones"])

    def test_comercial_crea_edita_y_cambia_estado(self):
        resp = self.c_com.post("/api/cotizaciones/", self._payload(), format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        cid = resp.data["id"]
        resp = self.c_com.patch(f"/api/cotizaciones/{cid}/", {"referencia": "CAJA 2"}, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        resp = self.c_com.patch(f"/api/cotizaciones/{cid}/estado/", {"estado": "aprobada"}, format="json")
        self.assertEqual(resp.status_code, 200, resp.data)
        resp = self.c_com.post(f"/api/cotizaciones/{cid}/crear_op/", {}, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        self.assertEqual(Cotizacion.objects.get(id=cid).estado, "convertida")

    def test_operador_sigue_sin_cotizar(self):
        resp = self.c_op.post("/api/cotizaciones/", self._payload(), format="json")
        self.assertEqual(resp.status_code, 403)

    def test_comercial_no_entra_a_facturacion(self):
        resp = self.c_com.get("/api/facturas/")
        self.assertEqual(resp.status_code, 403)

    def test_comercial_usa_documento_cliente(self):
        """'Enviar al cliente' (documento cliente) is part of quoting: open to the Comercial."""
        cot = self.c_com.post("/api/cotizaciones/", self._payload(), format="json").data
        resp = self.c_com.get("/api/documentos/siguiente_numero/")
        self.assertEqual(resp.status_code, 200, resp.data)
        resp = self.c_com.post("/api/documentos/", {
            "fecha": "2026-12-15", "cliente": self.cliente.id,
            "items": [{"cotizacion": cot["id"], "referencia": "CAJA", "cantidad": 1000,
                       "especificaciones": ["Papel Propalcote 300 g", "  ", "UV total"]}],
        }, format="json")
        self.assertEqual(resp.status_code, 201, resp.data)
        self.assertEqual(resp.data["items"][0]["especificaciones"], ["Papel Propalcote 300 g", "UV total"])
        resp = self.c_com.get(f"/api/documentos/{resp.data['id']}/")
        self.assertEqual(resp.status_code, 200)

    def test_operador_sin_documento_cliente(self):
        self.assertEqual(self.c_op.get("/api/documentos/").status_code, 403)
