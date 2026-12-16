import re
import unicodedata

from django.conf import settings
from django.core.validators import MinValueValidator
from django.db import IntegrityError, models, transaction
from django.utils import timezone


def normalizar_nombre_cliente(nombre):
    """Clave de deduplicación de `Cliente.nombre`: NFC, minúsculas, sin tildes,
    espacios colapsados. Aplicar NFC *antes* de quitar tildes es obligatorio —
    un nombre guardado en NFD (p. ej. "gráficos" con la tilde como carácter
    combinante suelto) y el mismo nombre en NFC deben producir la misma clave,
    o la búsqueda de duplicados falla en silencio (bug real: "conceptos
    gráficos" con count=0 por esta causa)."""
    nfc = unicodedata.normalize("NFC", nombre or "").lower()
    sin_tildes = "".join(
        c for c in unicodedata.normalize("NFD", nfc) if unicodedata.category(c) != "Mn"
    )
    return re.sub(r"\s+", " ", sin_tildes).strip()


def clave_compacta_cliente(nombre):
    """Clave laxa, solo para *detectar* parecidos: la normalizada sin espacios ni
    puntuación. No sirve como clave única — en producción ya conviven filas que
    colisionarían con ella (p. ej. "troqueles ink" y "Troquelesink"), que es
    justamente lo que queremos señalar."""
    return re.sub(r"[^a-z0-9]", "", normalizar_nombre_cliente(nombre))


def _distancia_edicion(a, b, maximo):
    """Levenshtein con corte: devuelve `maximo + 1` en cuanto se pasa del umbral."""
    if abs(len(a) - len(b)) > maximo:
        return maximo + 1
    previa = list(range(len(b) + 1))
    for i, ca in enumerate(a, start=1):
        actual = [i]
        for j, cb in enumerate(b, start=1):
            actual.append(min(
                previa[j] + 1,          # borrado
                actual[j - 1] + 1,      # inserción
                previa[j - 1] + (ca != cb),  # sustitución
            ))
        if min(actual) > maximo:
            return maximo + 1
        previa = actual
    return previa[-1]


def _umbral_distancia(a, b):
    """Cuánto typo tolerar antes de considerar dos nombres 'el mismo'.

    Escalado por longitud: en nombres cortos una sola letra ya cambia el
    cliente ("zorro" vs "toro"), en nombres largos un typo es casi seguro un
    error de digitación ("Prepensa" vs "Preprensa Inalmega")."""
    corto = min(len(a), len(b))
    if corto < 4:
        return 0
    return 1 if corto < 8 else 2


def clientes_similares(nombre, excluir_id=None):
    """Clientes que son 'el mismo nombre con un typo' que `nombre`.

    Alimenta el guard de alta (ClienteViewSet.create) y el modo `--similar` de
    merge_clientes_duplicados. Compara sobre `clave_compacta_cliente`, así que
    también atrapa las variantes que el unique de `nombre_normalizado` deja
    pasar por diferir solo en espacios o puntuación.
    """
    clave = clave_compacta_cliente(nombre)
    if not clave:
        return []
    qs = Cliente.objects.all()
    if excluir_id is not None:
        qs = qs.exclude(pk=excluir_id)
    encontrados = []
    for c in qs:
        otra = clave_compacta_cliente(c.nombre)
        if not otra:
            continue
        if otra == clave:
            encontrados.append((0, c))
            continue
        umbral = _umbral_distancia(clave, otra)
        if umbral and _distancia_edicion(clave, otra, umbral) <= umbral:
            encontrados.append((_distancia_edicion(clave, otra, umbral), c))
    encontrados.sort(key=lambda par: (par[0], par[1].nombre))
    return [c for _, c in encontrados]


class Cliente(models.Model):
    TIPO_CHOICES = [("final", "Cliente Final"), ("terciario", "Cliente Terciario")]

    nombre = models.CharField(max_length=200)
    # Clave de deduplicación, poblada en save() — ver normalizar_nombre_cliente().
    nombre_normalizado = models.CharField(max_length=200, unique=True, editable=False, blank=True, default="")
    email = models.EmailField(blank=True, default='')
    telefono = models.CharField(max_length=30, blank=True, default='')
    nit = models.CharField(max_length=30, blank=True, default='')
    direccion = models.CharField(max_length=300, blank=True, default='')
    ciudad = models.CharField(max_length=120, blank=True, default='')
    tipo = models.CharField(max_length=20, choices=TIPO_CHOICES, default="final")
    # Precios unitarios por concepto de troquel para este cliente (defaults que se
    # aplican al sembrar los costos de cualquier troquel suyo). Clave estable por
    # concepto: cuchilla/grafa/ch/sacabocados/perforaciones/gan y caucho:{tipo}.
    precios_troquel = models.JSONField(default=dict, blank=True)
    creado = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["nombre"]

    def save(self, *args, **kwargs):
        self.nombre_normalizado = normalizar_nombre_cliente(self.nombre)
        super().save(*args, **kwargs)

    def __str__(self):
        return self.nombre


class Papel(models.Model):
    nombre = models.CharField(max_length=100)
    # 0 = no aplica (cartones que se piden por calibre o tipo, no por gramaje)
    gramaje = models.PositiveIntegerField(default=0, help_text="g/m² · 0 si no aplica")
    material = models.CharField(max_length=100, blank=True, default="")
    precio = models.DecimalField(max_digits=10, decimal_places=2, help_text="COP por pliego")
    activo = models.BooleanField(default=True)

    class Meta:
        ordering = ["nombre", "gramaje"]

    def __str__(self):
        txt = f"{self.nombre} {self.gramaje} g" if self.gramaje else self.nombre
        return f"{txt} · {self.material}" if self.material else txt


class Cotizacion(models.Model):
    ESTADO_CHOICES = [
        ("borrador", "Borrador"),
        ("enviada", "Enviada"),
        ("aprobada", "Aprobada"),
        ("rechazada", "Rechazada"),
        ("convertida", "Convertida a OP"),
    ]
    CONDICION_CHOICES = [
        ("mismo", "Mismo día"),
        ("8", "8 días"),
        ("30", "30 días"),
        ("60", "60 días"),
        ("custom", "Personalizado"),
    ]
    TIPO_CLIENTE_CHOICES = [
        ("final", "Cliente Final"),
        ("terciario", "Cliente Terciario"),
    ]
    TIPO_FACTURACION_CHOICES = [
        ("op", "Solo OP"),
        ("remision", "Remisión"),
        ("factura", "Factura"),
    ]

    numero = models.CharField(max_length=20, unique=True, blank=True)
    fecha = models.DateField()
    cliente = models.ForeignKey(Cliente, on_delete=models.PROTECT, related_name="cotizaciones")
    referencia = models.CharField(max_length=300)
    # Tamaño del producto terminado, texto libre ("14cm x 25cm"): es el que ve el
    # cliente, no las dimensiones del molde de la calculadora de papel.
    tamano = models.CharField(max_length=200, blank=True, default="")
    cantidad = models.PositiveIntegerField()
    sobrante = models.PositiveIntegerField(default=0)
    tipo_cliente = models.CharField(max_length=20, choices=TIPO_CLIENTE_CHOICES, default="final")
    estado = models.CharField(max_length=20, choices=ESTADO_CHOICES, default="borrador")

    # Papel
    # Jerarquía: pliego → tamaños (cuadros del molde en el pliego) → unidades
    # (cavidades por tamaño). `cantidad` va en unidades; `sobrante` en tamaños.
    cavidades = models.PositiveIntegerField(default=1, validators=[MinValueValidator(1)])
    molde_ancho = models.DecimalField(max_digits=7, decimal_places=2, default=0)
    molde_alto = models.DecimalField(max_digits=7, decimal_places=2, default=0)
    pliego_tipo = models.CharField(max_length=20, default="70x100")
    pliego_w = models.DecimalField(max_digits=7, decimal_places=2, default=70)
    pliego_h = models.DecimalField(max_digits=7, decimal_places=2, default=100)
    papel = models.ForeignKey(Papel, on_delete=models.PROTECT, null=True, blank=True)
    papel_manual_nombre = models.CharField(max_length=120, blank=True, default="")
    precio_pliego = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    costo_papel_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    corte_inicial_active = models.BooleanField(default=False)
    corte_inicial_precio = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    corte_final_active = models.BooleanField(default=False)
    corte_final_precio = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    # Liquidación overrides (null = usar cálculo automático del front)
    valor_unitario_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    valor_total_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    total_costos_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    subtotal_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)

    margen = models.DecimalField(max_digits=6, decimal_places=2, default=70)

    # Condiciones
    condicion_pago = models.CharField(max_length=20, choices=CONDICION_CHOICES, default="30")
    condicion_custom = models.CharField(max_length=300, blank=True, default="")
    tipo_facturacion = models.CharField(max_length=20, choices=TIPO_FACTURACION_CHOICES, default="factura")
    observaciones = models.TextField(blank=True, default="")

    # Opciones de cobro alternativas para el mismo producto (p. ej. tarifa con o
    # sin suministros del cliente). El PDF cliente muestra un bloque por opción.
    # Shape (definido por el front): {"baseTitulo": str,
    #   "alternativas": [{"titulo": str, "tarifas": {procRowId: tarifa}}]}
    opciones = models.JSONField(default=dict, blank=True)

    creado = models.DateTimeField(auto_now_add=True)
    modificado = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-creado"]

    def save(self, *args, **kwargs):
        is_new = not self.pk
        # Atómico: si el proceso muere entre el INSERT y el UPDATE del numero,
        # quedaría una fila con numero="" que rompe el unique en cada create.
        with transaction.atomic():
            super().save(*args, **kwargs)
            if is_new and not self.numero:
                self.numero = f"COT-{self.pk:04d}"
                Cotizacion.objects.filter(pk=self.pk).update(numero=self.numero)

    def __str__(self):
        return f"{self.numero} · {self.cliente}"


class CotizacionProceso(models.Model):
    """Un proceso de producción activado o no en una cotización."""

    cotizacion = models.ForeignKey(Cotizacion, on_delete=models.CASCADE, related_name="procesos")
    proceso_id = models.CharField(max_length=50)
    active = models.BooleanField(default=False)
    costo = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    costo_override = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    # Campos variables por tipo: tipoLaminado, precioM2, disenador, cantidad, precioUnit, etc.
    extras = models.JSONField(default=dict, blank=True)

    class Meta:
        unique_together = ("cotizacion", "proceso_id")
        ordering = ["proceso_id"]

    def __str__(self):
        return f"{self.cotizacion.numero} · {self.proceso_id}"


class DocumentoCliente(models.Model):
    ESTADO_CHOICES = [("borrador", "Borrador"), ("enviado", "Enviado")]
    CONDICION_CHOICES = Cotizacion.CONDICION_CHOICES

    numero = models.CharField(max_length=20, unique=True, blank=True)
    fecha = models.DateField()
    cliente = models.ForeignKey(Cliente, on_delete=models.PROTECT, related_name="documentos")
    tiempo_entrega = models.CharField(max_length=200, blank=True, default="8 días hábiles")
    condicion_pago = models.CharField(max_length=20, choices=CONDICION_CHOICES, default="30")
    condicion_custom = models.CharField(max_length=300, blank=True, default="")
    nota = models.TextField(blank=True, default="En la presente cotización No incluye el impuesto del IVA, el cliente debe suministrar el diseño de logotipo e impresión.")
    estado = models.CharField(max_length=20, choices=ESTADO_CHOICES, default="borrador")
    creado = models.DateTimeField(auto_now_add=True)
    modificado = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-creado"]

    def save(self, *args, **kwargs):
        is_new = not self.pk
        with transaction.atomic():
            super().save(*args, **kwargs)
            if is_new and not self.numero:
                self.numero = f"DC-{self.pk:04d}"
                DocumentoCliente.objects.filter(pk=self.pk).update(numero=self.numero)

    def __str__(self):
        return f"{self.numero} · {self.cliente}"


class DocumentoClienteItem(models.Model):
    documento = models.ForeignKey(DocumentoCliente, on_delete=models.CASCADE, related_name="items")
    cotizacion = models.ForeignKey(Cotizacion, on_delete=models.SET_NULL, null=True, blank=True, related_name="documento_items")
    referencia = models.CharField(max_length=300)
    descripcion = models.TextField(blank=True, default="")
    tamano_display = models.CharField(max_length=200, blank=True, default="")
    # Lo que lleva el producto, una viñeta por línea ("Papel Propalcote 300 g",
    # "Impresión full color por 2 lados"…). `descripcion` queda como observaciones.
    especificaciones = models.JSONField(default=list, blank=True)
    cantidad = models.PositiveIntegerField(default=0)
    valor_unitario = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    valor_total = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    orden = models.PositiveSmallIntegerField(default=0)

    class Meta:
        ordering = ["orden", "id"]

    def __str__(self):
        return f"{self.documento.numero} · {self.referencia}"


class OrdenProduccion(models.Model):
    """Orden de producción. Espeja la estructura de Cotizacion.

    cotizacion != None => OP creada desde COT: todos los campos quedan
    bloqueados excepto abono/observaciones/fecha (whitelist en serializer).
    cotizacion == None => OP directa, totalmente editable. Sin estados.
    """

    TIPO_CLIENTE_CHOICES = Cliente.TIPO_CHOICES
    CONDICION_PAGO_CHOICES = [
        ("mismo", "Mismo día"),
        ("8", "8 días"),
        ("30", "30 días"),
        ("60", "60 días"),
        ("custom", "Personalizado"),  # solo heredada desde COT
    ]
    TIPO_FACTURACION_CHOICES = Cotizacion.TIPO_FACTURACION_CHOICES
    ORIGEN_CHOICES = [
        ("normal", "Normal"),
        # Created on the fly by a station worker ("+ Registro libre") when the
        # Admin never loaded the job: no prices, quantity = what came out.
        ("registro_libre", "Registro libre"),
    ]

    numero = models.CharField(max_length=20, unique=True, blank=True)
    origen = models.CharField(max_length=20, choices=ORIGEN_CHOICES, default="normal")
    fecha = models.DateField()
    fecha_entrega = models.DateField(null=True, blank=True)
    cotizacion = models.ForeignKey(
        Cotizacion, on_delete=models.SET_NULL, null=True, blank=True, related_name="ordenes"
    )
    cliente = models.ForeignKey(Cliente, on_delete=models.PROTECT, related_name="ordenes")
    referencia = models.CharField(max_length=300)
    tamano = models.CharField(max_length=200, blank=True, default="")
    cantidad = models.PositiveIntegerField()
    sobrante = models.PositiveIntegerField(default=0)
    tipo_cliente = models.CharField(max_length=20, choices=TIPO_CLIENTE_CHOICES, default="final")

    # Papel
    # Jerarquía: pliego → tamaños (cuadros del molde en el pliego) → unidades
    # (cavidades por tamaño). `cantidad` va en unidades; `sobrante` en tamaños.
    cavidades = models.PositiveIntegerField(default=1, validators=[MinValueValidator(1)])
    molde_ancho = models.DecimalField(max_digits=7, decimal_places=2, default=0)
    molde_alto = models.DecimalField(max_digits=7, decimal_places=2, default=0)
    pliego_tipo = models.CharField(max_length=20, default="70x100")
    pliego_w = models.DecimalField(max_digits=7, decimal_places=2, default=70)
    pliego_h = models.DecimalField(max_digits=7, decimal_places=2, default=100)
    papel = models.ForeignKey(Papel, on_delete=models.PROTECT, null=True, blank=True)
    papel_manual_nombre = models.CharField(max_length=120, blank=True, default="")
    precio_pliego = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    costo_papel_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    corte_inicial_active = models.BooleanField(default=False)
    corte_inicial_precio = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    corte_final_active = models.BooleanField(default=False)
    corte_final_precio = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    # Liquidación overrides (null = usar cálculo automático del front)
    valor_unitario_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    valor_total_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    total_costos_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    subtotal_override = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)

    margen = models.DecimalField(max_digits=6, decimal_places=2, default=70)

    abono = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    # Condiciones
    condicion_pago = models.CharField(max_length=20, choices=CONDICION_PAGO_CHOICES, default="mismo")
    condicion_custom = models.CharField(max_length=300, blank=True, default="")
    tipo_facturacion = models.CharField(max_length=20, choices=TIPO_FACTURACION_CHOICES, default="factura")
    observaciones = models.TextField(blank=True, default="")

    # Solicitud del Operador de enviar la remisión cuando aún faltaban precios.
    # La alerta del Admin se computa: solicitada_en != None y costos del troquel en 0.
    remision_solicitada_en = models.DateTimeField(null=True, blank=True)
    remision_solicitada_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_solicitadas",
    )
    # El Operador la descarta de su propia cola de remisionables (no es un
    # delete: la OP sigue intacta, queda a cargo del Admin de ahí en adelante).
    remision_descartada_operador_en = models.DateTimeField(null=True, blank=True)
    # Who discarded it — without this a mistaken discard can't be traced.
    remision_descartada_operador_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_descartadas",
    )

    creado = models.DateTimeField(auto_now_add=True)
    modificado = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-creado"]

    def save(self, *args, **kwargs):
        is_new = not self.pk
        with transaction.atomic():
            super().save(*args, **kwargs)
            if is_new and not self.numero:
                self.numero = f"OP-{self.pk:04d}"
                OrdenProduccion.objects.filter(pk=self.pk).update(numero=self.numero)

    def factura_activa(self):
        """The non-cancelled invoice that bills this OP directly (Facturación
        bills an OP born from a quote before it has a remission), if any."""
        return self.facturas.exclude(estado="cancelada").first()

    def __str__(self):
        return f"{self.numero} · {self.cliente}"


# Campos de la OP cuyas ediciones se auditan (referencia/entrega/cliente).
ORDEN_CAMPOS_AUDITADOS = ("referencia", "fecha_entrega", "cliente")


class OrdenCambio(models.Model):
    """Auditoría de ediciones de campos clave de una OP (quién/cuándo/antes/después)."""

    orden = models.ForeignKey(OrdenProduccion, on_delete=models.CASCADE, related_name="cambios")
    # 'referencia' | 'fecha_entrega' | 'cliente' from the OP form; a readable
    # label ("Cuchilla (cm)", "Impresora · cantidad realizada"…) when the edit
    # came from the remisión preview (origen="vista_previa_remision").
    campo = models.CharField(max_length=80)
    # Readable name of what changed ("Cuchilla (cm)", "Proceso Laminado"…),
    # written by cotizaciones/auditoria.py. Empty on rows older than it: the
    # serializer falls back to a label for `campo`.
    etiqueta = models.CharField(max_length=120, blank=True, default="")
    valor_anterior = models.TextField(blank=True, default="")
    valor_nuevo = models.TextField(blank=True, default="")
    # Prices, rates and commercial terms: shown to the Admin only (the
    # Operador never sees money, not even in the change history).
    dinero = models.BooleanField(default=False)
    # Where the edit was made: "" = OP form; "vista_previa_remision" = the
    # editable remisión preview, which writes straight to the die form,
    # station records and OP so the system matches what gets printed.
    origen = models.CharField(max_length=30, blank=True, default="")
    usuario = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="cambios_orden",
    )
    fecha_hora = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-fecha_hora", "-id"]

    def __str__(self):
        return f"{self.orden.numero} · {self.campo}"


def orden_valor_legible(orden, campo):
    """Valor de `campo` en `orden` como texto legible para la auditoría."""
    if campo == "cliente":
        return orden.cliente.nombre if orden.cliente_id else ""
    valor = getattr(orden, campo)
    return "" if valor is None else str(valor)


def registrar_cambios_orden(orden, previos, user):
    """Diffea los valores previos contra el estado actual de `orden` y crea filas OrdenCambio.

    previos = {campo: valor_legible_anterior}. Solo registra los campos que cambiaron.
    """
    for campo, anterior in previos.items():
        nuevo = orden_valor_legible(orden, campo)
        if str(anterior or "") != str(nuevo or ""):
            OrdenCambio.objects.create(
                orden=orden,
                campo=campo,
                valor_anterior=str(anterior or ""),
                valor_nuevo=str(nuevo or ""),
                usuario=user if getattr(user, "is_authenticated", False) else None,
            )


class OpProceso(models.Model):
    """Un proceso de producción activado o no en una OP. Espeja CotizacionProceso."""

    orden = models.ForeignKey(OrdenProduccion, on_delete=models.CASCADE, related_name="procesos")
    proceso_id = models.CharField(max_length=50)
    active = models.BooleanField(default=False)
    costo = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    costo_override = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    extras = models.JSONField(default=dict, blank=True)
    completado = models.BooleanField(default=False)
    completado_en = models.DateTimeField(null=True, blank=True)
    # Orden de trabajo dentro de la cola: 1 = primero. null = sin prioridad
    # asignada; se ve al final, por fecha de entrega. Toda OP creada entra
    # directamente a la cola de su estación — no hay visibilidad manual.
    prioridad = models.PositiveIntegerField(null=True, blank=True)

    class Meta:
        unique_together = ("orden", "proceso_id")
        ordering = ["proceso_id"]

    def __str__(self):
        return f"{self.orden.numero} · {self.proceso_id}"


class RegistroMaquina(models.Model):
    """Registro de ejecución en una máquina (troquel, guillotina).

    Operador registra descripción y costo; fecha_hora y operador se
    estampan server-side.
    """

    MAQUINA_CHOICES = [
        ("troquel", "Troquel"),
        ("guillotina", "Guillotina"),
    ]

    orden = models.ForeignKey(
        OrdenProduccion, on_delete=models.CASCADE, related_name="registros_maquina",
        null=True, blank=True,
    )
    maquina = models.CharField(max_length=30, choices=MAQUINA_CHOICES)
    descripcion = models.CharField(max_length=300)
    costo = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    fecha_hora = models.DateTimeField(auto_now_add=True)
    operador = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="registros_maquina",
    )

    class Meta:
        ordering = ["-fecha_hora"]

    def __str__(self):
        return f"{self.orden.numero} · {self.maquina} · {self.fecha_hora:%Y-%m-%d %H:%M}"


class RegistroProceso(models.Model):
    """Registro de ejecución de un proceso de la cadena en su estación.

    Log append-only: cada envío del Operador es una fila. Al guardarse marca el
    OpProceso correspondiente como completado, y la OP pasa sola a la cola de la
    estación siguiente (ver chain.py).

    `estacion` es la máquina; `proceso_id` es el OpProceso que cierra — en
    Barnizadora, cuál de los tres UV.
    """

    ESTACION_CHOICES = [
        ("guillotina", "Guillotina · Corte inicial"),
        ("impresora", "Impresora"),
        ("laminadora", "Laminadora"),
        ("barnizadora", "Barnizadora"),
        ("troqueladora", "Troqueladora"),
        ("guillotina_final", "Guillotina · Corte final"),
    ]
    TAMANO_CHOICES = [
        ("pliego", "Pliego completo"),
        ("medio_pliego", "1/2 pliego"),
        ("cuarto_pliego", "1/4 pliego"),
        ("octavo_pliego", "1/8 pliego"),
        ("carta", "Carta"),
        ("media_carta", "1/2 carta"),
        ("cuarto_carta", "1/4 carta"),
        ("otro", "Otro"),
    ]
    TIPO_LAMINADO_CHOICES = [
        ("mate", "Mate"),
        ("brillante", "Brillante"),
        ("metalizado", "Metalizado"),
    ]
    TIPO_METALIZADO_CHOICES = [
        ("plateado", "Plateado"),
        ("dorado", "Dorado"),
        ("rosado", "Rosado"),
        ("otros", "Otros"),
    ]
    TIPO_TRABAJO_CHOICES = [
        ("troquelado", "Troquelado"),
        ("medio_corte", "Medio corte"),
        ("perforado", "Perforado"),
        ("grapado", "Grapado"),
        ("repujado", "Repujado"),
        ("otro", "Otro"),
    ]

    orden = models.ForeignKey(
        OrdenProduccion, on_delete=models.CASCADE, related_name="registros_proceso"
    )
    estacion = models.CharField(max_length=20, choices=ESTACION_CHOICES)
    proceso_id = models.CharField(max_length=50)

    # Cantidad: misma regla en las cuatro máquinas. `cantidad_esperada` es un
    # snapshot al registrar, porque el Admin puede editar la OP después.
    cantidad_realizada = models.PositiveIntegerField(default=0)
    cantidad_esperada = models.PositiveIntegerField(default=0)
    faltante = models.BooleanField(default=False)

    # Tamaño del papel (impresora / laminadora / barnizadora)
    tamano = models.CharField(max_length=20, choices=TAMANO_CHOICES, blank=True, default="")
    tamano_otro = models.CharField(max_length=120, blank=True, default="")

    # Impresora: qué caras se imprimieron y con cuántas tintas cada una.
    # Campos planos, no JSON, para que "cuántos trabajos a 4 tintas" sea consultable.
    tiro_active = models.BooleanField(default=False)
    tiro_colores_num = models.PositiveSmallIntegerField(default=0)
    tiro_colores_desc = models.CharField(max_length=200, blank=True, default="")
    retiro_active = models.BooleanField(default=False)
    retiro_colores_num = models.PositiveSmallIntegerField(default=0)
    retiro_colores_desc = models.CharField(max_length=200, blank=True, default="")

    # Laminadora. Mate/brillante no tienen color; metalizado sí — nunca es un
    # número de tintas, es un tono (plateado/dorado/rosado/otro a especificar).
    tipo_laminado = models.CharField(
        max_length=20, choices=TIPO_LAMINADO_CHOICES, blank=True, default=""
    )
    tipo_metalizado = models.CharField(
        max_length=20, choices=TIPO_METALIZADO_CHOICES, blank=True, default=""
    )
    tipo_metalizado_otro = models.CharField(max_length=120, blank=True, default="")

    # Troqueladora: qué tipo de trabajo salió de la máquina. "otro" se describe
    # a mano en tipo_trabajo_otro.
    tipo_trabajo = models.CharField(
        max_length=20, choices=TIPO_TRABAJO_CHOICES, blank=True, default=""
    )
    tipo_trabajo_otro = models.CharField(max_length=120, blank=True, default="")

    # Material worked (acetato, cartulina, colaminado…), free text and optional.
    # Troqueladora and Guillotina ask for it; before it existed workers typed it
    # into observaciones.
    material = models.CharField(max_length=120, blank=True, default="")

    observaciones = models.TextField(blank=True, default="")
    # Printed wording of this record on the remisión, rewritten on its preview:
    # {"proceso"?: str, "detalle"?: str (one line per row)}. Replaces the text
    # derived from the fields above only on the documents.
    textos_remision = models.JSONField(default=dict, blank=True)
    operador = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="registros_proceso",
    )
    fecha_hora = models.DateTimeField(auto_now_add=True)
    # Monto que el Admin decide cobrar por este registro puntual (no por tipo
    # de proceso en la OP). Editable solo por Admin, vía RegistroProcesoViewSet.
    monto_cobrado = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)

    class Meta:
        # Sin unique_together a propósito: es un log. Si el Admin des-marca un
        # proceso ya registrado, el segundo registro es legítimo.
        ordering = ["-fecha_hora", "-id"]
        indexes = [
            models.Index(fields=["estacion", "-fecha_hora"]),
            models.Index(fields=["orden", "estacion"]),
        ]

    def __str__(self):
        return f"{self.orden.numero} · {self.estacion} · {self.fecha_hora:%Y-%m-%d %H:%M}"


class TroquelModelo(models.Model):
    """Modelo del troquel asociado a una OP. Cargado por el Admin.

    Incluye archivo (diagrama recibido por email), datos técnicos visibles
    al Operador (vista sanitizada) y los CM lineales por tipo de cobro que
    alimentan el cálculo de costos (solo Admin).
    """

    orden = models.OneToOneField(
        OrdenProduccion, on_delete=models.CASCADE, related_name="troquel_modelo",
        null=True, blank=True,
    )
    archivo = models.FileField(upload_to="troquel_modelos/", null=True, blank=True)
    # Datos técnicos (visibles al Operador)
    troquel_numero = models.CharField(max_length=50, blank=True, default="")
    pinza = models.CharField(max_length=100, blank=True, default="")
    madera = models.CharField(max_length=100, blank=True, default="")
    cuchilla_puntos = models.CharField(max_length=100, blank=True, default="")
    material = models.CharField(max_length=100, blank=True, default="")
    espejo = models.BooleanField(default=False)  # "NO hacer espejo" cuando False
    # Anotaciones técnicas (único cuadro libre, visible al Operador)
    instrucciones = models.TextField(blank=True, default="")
    # Instrucción entre paréntesis extraída de la línea "Cliente: xxx (...)" del
    # correo de origen (ver correos/reglas/clientes.py). Distinto de
    # `instrucciones`: esto lo escribe el pipeline de correos, no el Admin.
    nota_cliente = models.CharField(max_length=300, blank=True, default="")
    # CM lineales impresos en el modelo (alimentan cálculo, solo Admin)
    corte_cm = models.DecimalField(max_digits=12, decimal_places=3, default=0)
    score_cm = models.DecimalField(max_digits=12, decimal_places=3, default=0)
    hendido_cm = models.DecimalField(max_digits=12, decimal_places=3, default=0)
    # Precios unitarios por OP (legacy: el costeo ahora usa costos_items)
    precio_corte = models.DecimalField(max_digits=12, decimal_places=4, default=0)
    precio_score = models.DecimalField(max_digits=12, decimal_places=4, default=0)
    precio_hendido = models.DecimalField(max_digits=12, decimal_places=4, default=0)
    precio_caucho = models.DecimalField(max_digits=12, decimal_places=4, default=0)
    # Líneas de costo editables por el Admin, sembradas desde el formato de
    # cuchillas del Operador. Cada línea:
    # {"key", "concepto", "detalle", "unidad", "cantidad", "precio"}
    # (los totales se calculan siempre al vuelo, nunca se almacenan)
    costos_items = models.JSONField(default=list, blank=True)
    creado = models.DateTimeField(auto_now_add=True)
    modificado = models.DateTimeField(auto_now=True)

    def __str__(self):
        ref = self.orden.numero if self.orden else "sin OP"
        return f"Modelo troquel {self.troquel_numero or ''} · {ref}".strip()


class FormatoCuchillas(models.Model):
    """Captura operativa del Operador sobre una OP (formato de cuchillas + tiempos).

    Reemplaza el RegistroMaquina simple para troquel. Varios registros por OP,
    cada uno con fecha/hora y operador estampados server-side (trazabilidad).
    """

    CH_MEDIDA_CHOICES = [(v, v) for v in ["3x3", "4x4", "6x6", "8x8", "10x10"]]
    SAC_MEDIDA_CHOICES = (
        [(str(n), f"{n} (expulsor)") for n in range(1, 11)]
        + [(str(n), f"{n} (tubo)") for n in range(11, 16)]
    )
    PERFO_MEDIDA_CHOICES = [
        (v, v)
        for v in ["1x1", "2x1", "2x2", "3x1", "3x2", "3x3", "4x1", "4x2", "4x3", "4x4", "6x6", "10x10", "GLUE"]
    ]
    CAUCHO_TIPO_CHOICES = [
        ("verde", "Caucho Verde"),
        ("profigumi", "Profigumi"),
        ("blucolan", "Blucolan"),
    ]
    PUNTOS_CHOICES = [("2", "2 puntos"), ("3", "3 puntos")]
    GRAFA_ALTURA_CHOICES = [("23.4", "23,4 mm"), ("23.3", "23,3 mm")]
    CUCHILLA_TIPO_CHOICES = [("doble_bisel", "Doble bisel"), ("bohler", "Bohler")]
    GAN_TIPO_CHOICES = [
        ("ojo_pescado", "Ojo de pescado"),
        ("gancho", "Gancho"),
        ("ventanera", "Ventanera"),
        ("zipper", "Zipper"),
        ("collarin", "Collarín"),
        ("otros", "Otros"),
    ]

    orden = models.ForeignKey(
        OrdenProduccion, on_delete=models.CASCADE, related_name="formatos_cuchillas"
    )
    # Cuchilla/grafa: cm usados + tipo de puntos. Las medidas fijas por tipo
    # (espesor 0,71 mm en 2pt / 1,05 mm en 3pt; altura 23,8 mm salvo grafa 3pt
    # que es 23,0 mm) se muestran en el front; solo la altura de grafa 2pt es
    # elegible (23,4 o 23,3 mm). El tipo de cuchilla (doble bisel / Bohler) es
    # independiente del tipo de puntos y se cobra a precio distinto.
    cuchilla_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    cuchilla_tipo = models.CharField(
        max_length=12, choices=CUCHILLA_TIPO_CHOICES, blank=True, default=""
    )
    cuchilla_puntos = models.CharField(max_length=1, choices=PUNTOS_CHOICES, blank=True, default="")
    grafa_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    grafa_puntos = models.CharField(max_length=1, choices=PUNTOS_CHOICES, blank=True, default="")
    grafa_altura = models.CharField(max_length=5, choices=GRAFA_ALTURA_CHOICES, blank=True, default="")
    # Medio corte: item aparte de la grafa (puede ir con o sin grafa), solo cm.
    medio_corte_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    ch_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    ch_medida = models.CharField(max_length=10, choices=CH_MEDIDA_CHOICES, blank=True, default="")
    sac_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    sac_medida = models.CharField(max_length=5, choices=SAC_MEDIDA_CHOICES, blank=True, default="")
    sac_cantidad = models.PositiveIntegerField(default=0)
    # Filas de sacabocados: [{"medida": "1".."15", "cantidad": <int>}, ...]
    sacabocados = models.JSONField(default=list, blank=True)
    perfo_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    perfo_medida = models.CharField(max_length=10, choices=PERFO_MEDIDA_CHOICES, blank=True, default="")
    # Perforation rows: [{"medida": "2x2", "cm": <number>}, ...].
    perforados = models.JSONField(default=list, blank=True)
    # Desperdicio de cuchilla en cm (misma unidad que cuchilla_cm: total = cuchilla + desperdicio)
    desperdicio_cm = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    # Descripción libre del bloque de madera donde se monta el troquel (medidas,
    # tipo, nota…). Informativo: no entra en el cálculo de costos (ver
    # _build_costos_seed en views.py), por eso se acepta cualquier texto.
    madera = models.CharField(max_length=100, blank=True, default="")
    # Filas de caucho: [{"tipo": "verde"|"profigumi"|"blucolan", "cm": <number>}, ...]
    cauchos = models.JSONField(default=list, blank=True)
    # Filas de gan: [{"tipo": "ojo_pescado"|"gancho"|"ventanera"|"zipper"|"collarin"|"otros", "cantidad": <number>, "detalle"?: str (free text, only for "otros")}, ...]
    gan = models.JSONField(default=list, blank=True)
    # Nota libre del Operador sobre este troquel. Viaja a la remisión: se imprime
    # bajo el bloque de su OP en todos los PDF (operador, cliente y admin).
    observaciones = models.TextField(blank=True, default="")
    # Printed wording of consumption lines, rewritten on the remisión preview:
    # {line key: {"concepto"?: str, "detalle"?: str}} (keys of
    # _build_costos_seed). Display only — quantities and prices still come
    # from the structured fields, so costing is unaffected.
    textos_remision = models.JSONField(default=dict, blank=True)
    # Legacy (solo lectura, formatos anteriores al formulario estructurado)
    dos_puntos = models.BooleanField(default=False)
    tres_puntos = models.BooleanField(default=False)
    perfo = models.BooleanField(default=False)
    ch = models.CharField(max_length=100, blank=True, default="")
    sac = models.CharField(max_length=100, blank=True, default="")
    desperdicio = models.CharField(max_length=200, blank=True, default="")
    gan_legacy = models.CharField(max_length=100, blank=True, default="")
    # Tiempos por fase en minutos enteros (analizable: promedios, sumas, gráficos)
    tiempo_encalado_min = models.PositiveIntegerField(default=0)
    tiempo_encuchillado_min = models.PositiveIntegerField(default=0)
    tiempo_encauchado_min = models.PositiveIntegerField(default=0)
    operador = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="formatos_cuchillas",
    )
    fecha_hora = models.DateTimeField(auto_now_add=True)
    # Aprobación admin: el troquel no se completa (ni genera remisión) hasta aprobar.
    ESTADO_CHOICES = [
        ("pendiente", "Pendiente de aprobación"),
        ("aprobado", "Aprobado"),
        ("devuelto", "Devuelto al operador"),
        ("borrador", "Borrador (envío cancelado)"),
    ]
    estado = models.CharField(max_length=20, choices=ESTADO_CHOICES, default="pendiente")
    devolucion_motivo = models.CharField(max_length=300, blank=True, default="")
    revisado_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="formatos_cuchillas_revisados",
    )
    revisado_en = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-fecha_hora"]

    def __str__(self):
        return f"{self.orden.numero} · cuchillas · {self.fecha_hora:%Y-%m-%d %H:%M}"


class Remision(models.Model):
    """Comprobante de entrega y cobro al cliente, generado al completar una OP.

    Se crea automáticamente cuando la OP llega al 100% (estado=pendiente).
    El dueño la liquida (edita ítems/valores) y la envía por correo a contaduría
    y al cliente; al liquidarse pasa al historial (estado=liquidada).
    Espeja la estructura de DocumentoCliente.
    """

    ESTADO_CHOICES = [
        ("pendiente", "Pendiente"),
        ("liquidada", "Liquidada"),
        ("consolidada", "Consolidada"),
        # Never deleted once numbered: undoing it voids it and keeps its REM-
        # number so the consecutive never loses one (see `anular`).
        ("anulada", "Anulada"),
    ]

    numero = models.CharField(max_length=20, unique=True, blank=True, null=True)
    fecha = models.DateField()
    # Null only on a voided remission: it frees its OP so the OP can get a new
    # one, and keeps the reference in `orden_anulada`.
    orden = models.OneToOneField(
        OrdenProduccion, on_delete=models.PROTECT, related_name="remision",
        null=True, blank=True,
    )
    orden_anulada = models.ForeignKey(
        OrdenProduccion, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_anuladas",
    )
    anulada_en = models.DateTimeField(null=True, blank=True)
    anulada_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_anuladas",
    )
    anulacion_motivo = models.TextField(blank=True, default="")
    cliente = models.ForeignKey(Cliente, on_delete=models.PROTECT, related_name="remisiones")
    # Snapshot editable de datos del cliente impresos en el comprobante
    direccion = models.CharField(max_length=300, blank=True, default="")
    ciudad = models.CharField(max_length=120, blank=True, default="")
    # Internal note (Admin's liquidation screen). Never printed.
    observaciones = models.TextField(blank=True, default="")
    # Observation printed on every PDF of this remisión, typed in the
    # remisión preview before generating it (or by the Admin when liquidating).
    # Separate from `observaciones` so old internal notes never start printing.
    observacion_impresa = models.TextField(blank=True, default="")
    # Client name / NIT / phone as printed on this remisión, when rewritten on
    # the preview. Blank = the client's current data. A snapshot of this
    # document only: the Cliente record (shared by every quote, OP and
    # invoice) is never renamed from a remisión.
    nombre_impreso = models.CharField(max_length=200, blank=True, default="")
    nit_impreso = models.CharField(max_length=50, blank=True, default="")
    telefono_impreso = models.CharField(max_length=50, blank=True, default="")
    estado = models.CharField(max_length=20, choices=ESTADO_CHOICES, default="pendiente")
    # True si la OP tenía un proceso `troquel` (fabricación de molde) activo al
    # generarse esta remisión — permite al Admin distinguir en el listado una
    # remisión de producción completa de una que además incluye troquel.
    tiene_troquel = models.BooleanField(default=False)
    # Interruptor del Admin: si es True, la remisión del Operador muestra los
    # valores monetarios; por defecto la remisión del Operador va sin precios.
    mostrar_valores = models.BooleanField(default=False)
    enviada_en = models.DateTimeField(null=True, blank=True)
    liquidada_en = models.DateTimeField(null=True, blank=True)
    # Momento en que el Operador la generó (descargó el PDF de entrega). Saca sus
    # OPs de la cola de remisionables sin tocar `estado`, que es la máquina del
    # Admin: para liquidarla tiene que seguir en pendiente.
    generada_en = models.DateTimeField(null=True, blank=True)
    generada_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_generadas",
    )
    # Si fue fusionada dentro de otra remisión: estado=consolidada y apunta al destino.
    consolidada_en = models.DateTimeField(null=True, blank=True)
    consolidada_en_remision = models.ForeignKey(
        "self", on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remisiones_consolidadas",
    )
    creado = models.DateTimeField(auto_now_add=True)
    modificado = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-creado"]

    @staticmethod
    def siguiente_numero():
        """The REM- number the next issued remission would take (after the
        highest one issued). Also shown in the remisión preview before it is
        generated — it can still change if someone else issues one first."""
        issued = [
            int(number[4:]) for number in Remision.objects
            .filter(numero__startswith="REM-").values_list("numero", flat=True)
            if number[4:].isdigit()
        ]
        return f"REM-{max(issued, default=0) + 1:04d}"

    def asignar_numero(self):
        """Give this remission its REM- number the first time it is issued
        (Operador generates it, a PDF is produced, or it is sent/liquidated).

        A pending remission is created automatically when its OP hits 100%, and
        many of those are later merged into another one or deleted before
        anyone prints them. Numbering them at creation burnt a number each time
        and left gaps in the sequence, so the number is only taken here, once a
        document actually exists. Idempotent: an issued number never changes.
        """
        if self.numero or self.estado == "consolidada":
            return self.numero
        with transaction.atomic():
            for _ in range(100):
                candidate = Remision.siguiente_numero()
                try:
                    with transaction.atomic():
                        Remision.objects.filter(pk=self.pk).update(numero=candidate)
                    self.numero = candidate
                    return candidate
                except IntegrityError:
                    continue
        raise IntegrityError("Could not allocate a remission number")

    @property
    def pdf_nombre(self):
        return self.nombre_impreso or self.cliente.nombre

    @property
    def pdf_nit(self):
        return self.nit_impreso or self.cliente.nit

    @property
    def pdf_telefono(self):
        return self.telefono_impreso or self.cliente.telefono

    @property
    def op_referencia(self):
        """The OP this remission belongs (or belonged, if voided) to."""
        return self.orden if self.orden_id else self.orden_anulada

    def anular(self, user=None, motivo=""):
        """Void an issued remission instead of deleting it: it keeps its REM-
        number (so the consecutive never skips), its items and its client, and
        releases its OP so a new remission can be made for it. The caller undoes
        any merge first (an anulada never groups others)."""
        self.orden_anulada_id = self.orden_id or self.orden_anulada_id
        self.orden = None
        self.estado = "anulada"
        self.anulada_en = timezone.now()
        self.anulada_por = user if getattr(user, "is_authenticated", False) else None
        self.anulacion_motivo = (motivo or "").strip()
        self.consolidada_en = None
        self.consolidada_en_remision = None
        self.save(update_fields=[
            "orden", "orden_anulada", "estado", "anulada_en", "anulada_por",
            "anulacion_motivo", "consolidada_en", "consolidada_en_remision", "modificado",
        ])

    def factura_activa(self):
        """The non-cancelled invoice that covers this remission, if any. While
        it exists the remission must not be deleted, merged or undone."""
        return self.facturas.exclude(estado="cancelada").first()

    def __str__(self):
        return f"{self.numero} · {self.cliente}"


class RemisionItem(models.Model):
    """Ítem de línea de una remisión: Descripción · Cantidad · Vr. Total."""

    remision = models.ForeignKey(Remision, on_delete=models.CASCADE, related_name="items")
    descripcion = models.TextField(blank=True, default="")
    cantidad = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    valor_total = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    orden = models.PositiveSmallIntegerField(default=0)
    # OP de la que salió el ítem (`orden` es el índice de ordenamiento, no la OP).
    # Sobrevive a la consolidación, y es lo que permite refrescar el valor cobrado
    # cuando el Admin cambia los precios del troquel desde la remisión.
    op = models.ForeignKey(
        OrdenProduccion, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="remision_items",
    )

    class Meta:
        ordering = ["orden", "id"]

    def __str__(self):
        return f"{self.remision.numero} · {self.descripcion[:40]}"


class Notificacion(models.Model):
    """Aviso generado por el flujo de producción, para el Admin o para un
    Operador puntual.

    destinatario=None ⇒ broadcast a todos los admin: la lee cualquiera y queda
    leída para todos (taller de uno o dos admin). destinatario=<user> ⇒ dirigida
    a esa persona (p. ej. el Operador al que le devolvieron un formato): solo
    ella la ve.
    """

    TIPO_CHOICES = [
        ("cantidad_faltante", "Cantidad por debajo de lo esperado"),
        ("formato_devuelto", "Formato de cuchillas devuelto"),
    ]

    tipo = models.CharField(max_length=30, choices=TIPO_CHOICES)
    titulo = models.CharField(max_length=200)
    mensaje = models.TextField(blank=True, default="")
    orden = models.ForeignKey(
        OrdenProduccion, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="notificaciones",
    )
    registro = models.ForeignKey(
        RegistroProceso, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="notificaciones",
    )
    destinatario = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="notificaciones",
    )
    creada_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="notificaciones_creadas",
    )
    leida_en = models.DateTimeField(null=True, blank=True)
    leida_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="notificaciones_leidas",
    )
    creada = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-creada", "-id"]
        indexes = [models.Index(fields=["leida_en", "-creada"])]

    def __str__(self):
        return f"{self.tipo} · {self.titulo[:40]}"


class PerfilOperador(models.Model):
    """Rol de producción del Operador: qué estaciones/módulos puede tocar.

    Se asigna directamente en el admin de Django (inline en el usuario, igual
    que is_staff) — no hay pantalla de gestión de usuarios en el front. El
    Admin (is_staff) siempre tiene acceso completo; este perfil solo limita
    al Operador. Ver cotizaciones/roles.py para el mapeo rol → estaciones.
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="perfil_operador",
    )
    es_general = models.BooleanField("Acceso general (producción + remisión)", default=False)
    es_troquelador = models.BooleanField("Troquelador (módulo Troqueles)", default=False)
    es_estaciones = models.BooleanField(
        "Estaciones (Guillotina, Impresora, Laminadora, Barnizadora, Troqueladora)", default=False,
    )
    es_guillotina = models.BooleanField("Guillotina", default=False)
    # Not a production role: the accountant only works in the Facturación module.
    es_contadora = models.BooleanField("Contadora (módulo Facturación)", default=False)
    # Not a production role: creates/edits/sends quotes (with prices) and turns
    # approved ones into OPs. Production access comes from the other flags.
    es_comercial = models.BooleanField("Comercial (módulo Cotizaciones)", default=False)
    # One level below the Admin: the only Operador who can correct (edit/undo)
    # what other users submitted at the stations. Implies es_general access.
    es_jefe_produccion = models.BooleanField(
        "Jefe de producción (corrige los registros de los demás)", default=False,
    )

    def __str__(self):
        return f"Perfil de {self.user.username}"


class Factura(models.Model):
    """Invoice the accountant registers against one or more issued remissions
    and/or POs born from a quote (billed straight away, see `ordenes`).

    The invoice itself is issued outside this system (DIAN electronic
    invoicing); here the accountant only records its number and grand total
    (no per-item or per-troquel values).

    `consecutivo_dian` is free text typed by the accountant (the DIAN number,
    e.g. "FE-1234"); the system does not generate or sequence it. `codigo`
    exposes it as the invoice's display name.
    A voided invoice is kept as estado=cancelada, and its remissions go back
    to the pending list.
    """

    ESTADO_CHOICES = [
        ("por_cobrar", "Por cobrar"),
        ("pagada", "Pagada"),
        ("cancelada", "Cancelada"),
    ]

    consecutivo_dian = models.CharField(max_length=50)
    fecha = models.DateField()
    cliente = models.ForeignKey(Cliente, on_delete=models.PROTECT, related_name="facturas")
    total = models.DecimalField(max_digits=14, decimal_places=2)
    estado = models.CharField(max_length=20, choices=ESTADO_CHOICES, default="por_cobrar")
    remisiones = models.ManyToManyField(Remision, related_name="facturas", blank=True)
    # OPs born from an approved quote are billable as soon as they exist: they
    # already carry every price, so the accountant does not wait for production
    # nor for a remission. Once an OP is here its remission is not billed again.
    ordenes = models.ManyToManyField(OrdenProduccion, related_name="facturas", blank=True)
    observaciones = models.TextField(blank=True, default="")
    estado_cambiado_en = models.DateTimeField(null=True, blank=True)
    creada_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="facturas_creadas",
    )
    creada = models.DateTimeField(auto_now_add=True)
    modificada = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-id"]

    @property
    def codigo(self):
        return self.consecutivo_dian

    def __str__(self):
        return f"{self.codigo} · {self.cliente}"



class SalidaInventario(models.Model):
    """Insumo que un usuario de Troqueles sacó de la bodega.

    Registro de solo-agregar: la fecha la pone el servidor y el operador sale de
    la sesión — ninguno de los dos se puede escribir ni editar desde la API.
    `cantidad` es texto libre a propósito (en planta escriben "1/2", "3 rollos").
    """

    descripcion = models.TextField()
    cantidad = models.CharField(max_length=100)
    operador = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="salidas_inventario",
    )
    fecha_hora = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        ordering = ["-fecha_hora", "-id"]

    def __str__(self):
        return f"{self.cantidad} · {self.descripcion[:40]}"
