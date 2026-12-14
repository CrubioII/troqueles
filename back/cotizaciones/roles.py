"""Permisos de producción del Operador, derivados de PerfilOperador.

Fuente única de verdad del mapeo rol → acceso. El Admin (is_staff) siempre
tiene acceso completo y no pasa por PerfilOperador.

Roles (booleanos independientes en PerfilOperador; normalmente un usuario
tiene uno solo, pero nada impide combinarlos):
  es_general      → todas las estaciones de la cadena + Guillotina + módulo
                     Troqueles + remisiones (de cadena y de troquel).
  es_troquelador  → módulo Troqueles (fabricación de molde, formato de
                     cuchillas y remisiones de tareas de troquel puro), pero
                     no remisiones de producción de cadena ni la estación
                     'troqueladora' (esa es la máquina que trocela, no quien
                     fabrica el molde).
  es_estaciones   → Impresora, Laminadora, Barnizadora, Troqueladora y
                     Guillotina (los operadores de planta también cortan).
  es_guillotina   → Guillotina (corte inicial + corte final).
  es_contadora    → módulo Facturación únicamente (no es un rol de producción).
  es_comercial    → módulo Cotizaciones completo (crear, editar, enviar, convertir
                     en OP), con precios. No es un rol de producción: se combina
                     con es_general / es_jefe_produccion para ver Producción.
  es_jefe_produccion → un nivel por debajo del Admin: todo lo de es_general y,
                     además, es el ÚNICO Operador que puede corregir lo que
                     enviaron los demás (editar/anular registros de estación,
                     retirar un formato de cuchillas enviado). Los demás
                     Operadores no pueden tocar un envío una vez hecho.
"""

ROLES_A_ESTACIONES = {
    "es_general": {"guillotina", "guillotina_final", "impresora", "laminadora", "barnizadora", "troqueladora"},
    "es_estaciones": {"guillotina", "guillotina_final", "impresora", "laminadora", "barnizadora", "troqueladora"},
    "es_guillotina": {"guillotina", "guillotina_final"},
    "es_troquelador": set(),
    "es_jefe_produccion": {"guillotina", "guillotina_final", "impresora", "laminadora", "barnizadora", "troqueladora"},
}

CAMPOS_ROL = list(ROLES_A_ESTACIONES)


def _perfil(user):
    return getattr(user, "perfil_operador", None)


def estaciones_permitidas(user):
    """Set de estacion_id (chain.ESTACION_POR_ID) que el usuario puede tocar."""
    if not getattr(user, "is_authenticated", False):
        return set()
    if user.is_staff:
        from . import chain
        return set(chain.ESTACION_POR_ID)
    perfil = _perfil(user)
    if perfil is None:
        return set()
    permitido = set()
    for campo, estaciones in ROLES_A_ESTACIONES.items():
        if getattr(perfil, campo, False):
            permitido |= estaciones
    return permitido


def puede_troqueles(user):
    """Acceso al módulo Troqueles, incluido remisionar tareas de troquel puro."""
    if user.is_staff:
        return True
    perfil = _perfil(user)
    return bool(perfil and (perfil.es_general or perfil.es_troquelador or perfil.es_jefe_produccion))


def puede_remisiones_generales(user):
    """Acceso a la cola de remisiones de OPs de cadena (Producción General)."""
    if user.is_staff:
        return True
    perfil = _perfil(user)
    return bool(perfil and (perfil.es_general or perfil.es_jefe_produccion))


def es_jefe_produccion(user):
    perfil = _perfil(user)
    return bool(perfil and perfil.es_jefe_produccion)


def puede_corregir_registros(user):
    """Edit/undo what users already submitted (station records, sent formatos).

    Only the Admin and the jefe de producción — never a plain Operador, not
    even over his own submissions.
    """
    if not getattr(user, "is_authenticated", False):
        return False
    return bool(user.is_staff or es_jefe_produccion(user))


# Stations where a plain Operador may still fix his OWN submitted record
# (work data only — never undo it, never touch someone else's).
ESTACIONES_EDICION_PROPIA = {"troqueladora"}


def puede_editar_registro(user, registro):
    """Edit one submitted station record: the jefe/Admin any of them; a plain
    Operador only his own, at a station in ESTACIONES_EDICION_PROPIA that he
    has access to."""
    if puede_corregir_registros(user):
        return True
    if not getattr(user, "is_authenticated", False):
        return False
    return (
        registro.operador_id == user.id
        and registro.estacion in ESTACIONES_EDICION_PROPIA
        and registro.estacion in estaciones_permitidas(user)
    )


def puede_facturacion(user):
    """Facturación module: the accountant (es_contadora) and the Admin."""
    if user.is_staff:
        return True
    perfil = _perfil(user)
    return bool(perfil and perfil.es_contadora)


def puede_cotizar(user):
    """Cotizaciones module (create/edit/send/convert to OP): the comercial and the Admin."""
    if not getattr(user, "is_authenticated", False):
        return False
    if user.is_staff:
        return True
    perfil = _perfil(user)
    return bool(perfil and perfil.es_comercial)


def puede_alguna_remision(user):
    return puede_troqueles(user) or puede_remisiones_generales(user)
