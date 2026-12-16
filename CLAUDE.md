Business Context
Advertising/graphic arts company (boxes, packaging, cards, labels, bags). Core flow: Quote → Production Order → Remissions → Billing.
Business Flow

Client requests product → Quote created (status: draft)
Quote sent to client → status auto-changes to sent
Client approves → Quote locks, converts to Production Order (PO)
Client rejects → status rejected
PO executed incrementally: workers log progress via Remissions
Remissions determine what to charge, when, how much PO remains

Tech Stack

Backend: Django + Django REST Framework (API REST ready) — port 8000
Frontend: React + Vite + React Router (SPA) — port 5173, proxy /api/ → :8000

Dev workflow:
  cd back && .venv/bin/python manage.py runserver
  cd front && npm run dev

Frontend structure: front/src/
  main.jsx → App.jsx (routes) → pages/CotizacionList.jsx | pages/CotizacionEdit.jsx
  components/core.jsx (helpers, catalogs), components/sections.jsx, components/Icons.jsx, components/CotizacionModal.jsx
  api.js (all fetch helpers: getPapeles, getClientes, createCliente, updateCliente, getCotizaciones, getCotizacion, createCotizacion, updateCotizacion, cambiarEstado, enviarCotizacion)

PAPEL_CATALOG fetched from /api/papel/ (not hardcoded). PROCESS_GROUPS and PLIEGO_SIZES static (UI logic).
Quote States
draft → sent → approved (converts to PO) or rejected

approved quotes read-only, cannot be edited

Comercial role (`PerfilOperador.es_comercial`, roles.puede_cotizar, token claim `cotizaciones`, front lib/accesoProduccion.js puedeCotizar): full Cotizaciones module (create, edit, send, change state, crear_op) with prices, without being Admin. Not a production role — combine with es_general/es_jefe_produccion for Producción. Facturación, Clientes, Admin Remisiones and Inicio stay closed

Seguimiento de producción (Cotizaciones › tab "Seguimiento de producción", /cotizaciones?tab=produccion — only there, not on the quote edit screen)
  — For the comercial: how each quote turned into a PO is going — per active process done / en turno / en espera, the quantity each station recorded vs. cantidad (+ sobrante), latest output, delivery date countdown, remisión once issued
  — GET /api/cotizaciones/seguimiento/?estado=en_curso|terminadas|todas&search=&cotizacion= (roles.puede_cotizar). Payload built in back/cotizaciones/seguimiento.py: no money, no station technical data (colors, laminate type, knife format) — troquel is just done / not done
  — Front: components/SeguimientoProduccion.jsx — compact list (OP, COT, cliente, fecha OP, referencia, estado); a click opens the detail (one card per process). "Ver OP →" on a converted quote only shows with puedeRemisionesGenerales

One UV type per order: uvTotal, uvParcial OR uvReserva, never two (chain.UV_PROCESOS / uv_activos)
  — Form: SectionProcesos turns the other UVs off; free record extras picker does the same (RegistroProceso.jsx)
  — Backend: serializers._validar_uv_unico on Cotizacion/OP save (400 on procesos) and RegistroProcesoViewSet.libre. Old records that already had several keep saving as long as they don't add more

Production Orders without money (Operador role)
  — Operador creates POs (direct PO or die task), but never sees or writes money: costs, rates, charge modes, paper prices, margin, totals, abono/saldo and payment terms are stripped on read AND ignored on write
  — Single source of truth: OP_CAMPOS_DINERO / OP_CAMPOS_COMERCIALES / PROCESO_EXTRAS_DINERO in serializers.py; UI side is the `showMoney` prop threaded through components/sections.jsx (shared by CotizacionEdit and OrdenEdit — see front/src/lib/opQuoteShared.js)
  — Write protection is not optional: the Operador's form posts zeros where he saw nothing, so unprotected fields would wipe the Admin's rates on the first autosave
  — He creates and edits **direct POs only** — a PO born from a quote is Admin's (403, and the screen is read-only for him). Deleting POs and the liquidación panel stay Admin-only
  — Die task: "+ Nueva tarea de troquel" in his Troqueles queue (same modal as Admin) creates the PO with `troquel` active and uploads the model — POST /api/troquel-modelos/ is the one non-Admin action on that viewset
  — Quotes stay fully Admin-only. CotizacionEdit has "+ Nueva cotización" in its topbar: flushes autosave and blanks the form in place (no round trip through the list)

Key Entities

Quote: client info, processes, prices, state
Production Order (PO): created from approved quote
Remission: partial production delivery record, linked to PO
Process: each product stage (printing, lamination, die-cut, finishing, etc.)

Cliente model fields: nombre, email, telefono, nit, tipo, creado
  — telefono and nit added in migration 0003
  — On quote save, existing clients silently PATCHed with updated contact fields
  — New clients created with all contact fields (nombre, email, telefono, nit, tipo)

Email sending: POST /api/cotizaciones/{id}/enviar/
  — Accepts: email (primary), extra_emails[] (CC list, not persisted), proc_rows, cost fields
  — Generates PDF via WeasyPrint (pre-warmed on startup to avoid cold-start delay)
  — Returns: { ok, enviado_a: [list of all recipients] }
  — Frontend: CotizacionModal.jsx — primary email pre-filled from clienteEmail, "+ Agregar destinatario" adds per-send extra recipients

Production Chain (Operador machine stations)

Sequential chain of machine stations that a PO's processes flow through, one station at a time: Impresora → Laminadora → Barnizadora → Troqueladora.
  — back/cotizaciones/chain.py is the single source of truth for station order, which proceso_ids belong to each station, and hard-blocking logic (a PO only enters a station's queue once every active process from an earlier station is completed)
  — `troquel` (die model fabrication) is NOT part of the chain — separate formato de cuchillas flow

RegistroProceso model (back/cotizaciones/models.py): append-only log, one row per Operador submission at a station
  — Saving a row marks the matching OpProceso completed=True; the PO then automatically advances to the next station's queue (no Admin action needed)
  — Snapshots cantidad_esperada at submit time since the Admin can edit the PO later
  — API: /api/registros-proceso/ (RegistroProcesoViewSet, back/cotizaciones/views.py) — list/create open to any authenticated user (Operador); raw delete admin-only
  — Correcting a submission (PATCH a record's work data, POST .../anular/, cancelar_envio of a sent formato de cuchillas) is ONLY for the jefe de producción (`PerfilOperador.es_jefe_produccion`, one level below Admin, implies es_general access) and the Admin — a plain Operador gets 403 even on his own records. Helper: roles.puede_corregir_registros / front lib/accesoProduccion.js puedeCorregirRegistros (token claim `corregir_registros`). The jefe can't move a record to another OP/station/process nor touch monto_cobrado
  — GET /api/ordenes/?estacion={id} — a station's queue
  — Queue visibility is never toggled: every PO/process created enters its station's queue directly (there is no `visible_operador` flag — removed in migration 0046)
  — Queue order = `OpProceso.prioridad` (1 = first, null last). Reordered by dragging rows in the UI (`front/src/hooks/useDragOrder.js`), persisted via POST /api/ordenes/procesos/{proceso_id}/prioridades/ or /api/ordenes/estaciones/{estacion_id}/prioridades/ (body `{orden_ids: [...]}`) — admin-only (403 for Operador); the Operador's queue screens (EstacionMaquina.jsx, Troqueles.jsx) render read-only order, no drag handle or priority buttons
  — Frontend: pages/EstacionMaquina.jsx (shared screen for all 4 stations, driven by an `estacion` prop), components/RegistroProceso.jsx (form + history)

Free station record ("+ Registro libre" in EstacionMaquina.jsx, Impresora/Laminadora/Barnizadora/Troqueladora)
  — For jobs the Admin never loaded as an OP. Worker picks or creates the client (components/ClientePicker.jsx — creation goes through the 409 cliente_similar near-duplicate guard), reference, quantity and the station's technical data
  — On "Terminar tarea" asks "¿Esta actividad tiene algún proceso adicional?" listing only the later chain processes (core.jsx `procesosPosteriores`)
  — POST /api/registros-proceso/libre/ (RegistroProcesoViewSet.libre) creates a direct OP with `origen="registro_libre"` (no prices, cantidad = what came out) + its OpProcesos, then reuses the normal record path (`_registrar`)
  — No extras → OP complete → remisión pendiente → shows in Producción › Remisiones (central page, /produccion/remisiones — es_general / Admin) with the "Registro libre" badge; with extras → OP enters the next station's queue
  — Anular the only record of a free OP deletes that OP too
  — Guillotina (corte inicial / corte final, one combined screen) has the same "+ Registro libre" with a "¿Qué corte es?" picker; the old RegistroMaquina loose-cut form (it asked the Operador for a cost) is gone — its history is an Admin-only tab
  — Troqueladora and Guillotina also record `RegistroProceso.material` (free text, optional). A Troqueladora free record without tipo_trabajo gets 400 `app_desactualizada` (sign of a stale bundle)
  — es_estaciones includes Guillotina (plant workers cut too). Station claims live in the JWT: a role change shows in the nav after re-login

Stale bundles: the build publishes /version.json; lib/useNuevaVersion.js (mounted in Layout) shows an "Actualizar" banner and reloads on the next route change when a newer build is out — plant tablets keep the SPA open for days

Operador's remisiones queue (Troqueles.jsx › tab "Remisiones", the pre-generation OP picker — NOT the Historial tab, which stays an unmutable log): each OP has a "Descartar" button
  — `OrdenProduccion.remision_descartada_operador_en` — not a delete: the OP stays intact with its formato de cuchillas aprobado, it just drops out of the Operador's `remisionables_operador` queue; the Admin keeps managing it same as always (unaffected by this flag)
  — GET /api/ordenes/remisionables_operador/ filters it out; POST .../descartar_remisionable_operador/ (body `{orden_id}`) sets the discard timestamp — open to Operador and Admin
  — No undo surfaced yet: once discarded it's Admin's from then on
  — Historial › Remisiones (PDF / Devolver) is untouched by this — it stays a plain log of already-generated remisiones, no discard action there

Inventario de Troqueles (Troqueles.jsx › tab "Inventario", components/InventarioSalidas.jsx): log of supplies taken out of the warehouse
  — SalidaInventario model: descripcion (text), cantidad (free text on purpose — they write "1/2"), operador, fecha_hora
  — operador and fecha_hora are set by the server (session user, auto_now_add) and ignored on write; no edit/delete via API (405)
  — /api/salidas-inventario/ (list/create, ?search=) — only roles.puede_troqueles (troquelador, general, jefe, Admin); the Admin's tab is read-only in the UI

Facturación bills a PO born from a quote right away (no waiting for production, a remisión or a liquidation — crear_op already froze every price)
  — Facturación › Pendientes = issued remisiones + `ordenes` (facturacion_views._ops_pendientes_qs: cotizacion set, no active invoice, no issued/merged remisión yet). Once its remisión is issued, the remisión row takes over
  — `Factura.ordenes` M2M (migration 0083); POST /api/facturas/ takes orden_ids and/or remision_ids. A remisión whose OP is on an active invoice is never pending again
  — An invoiced OP can't be deleted and its remisión can't be merged with others (views._error_op_facturada)

Remisiones are never deleted, only voided (estado `anulada`) — the REM- consecutive must never lose a number
  — REM- number is taken only together with its PDF (views._render_pdf_numerado: number + render in one transaction, a failed PDF gives the number back); the automatic draft created at OP 100% has none, and "Generar remisión" (consolidar_remision_operador) doesn't number either — front api.js generarRemisionConPdf does generate → PDF, and hands the remisión back to the queue if the PDF fails
  — A remisión without number is never listed: not in Remisiones, Facturación nor the Operador's Historial
  — views._retirar_remision is the single path: numbered → Remision.anular (keeps number/items/client, sets orden=None + orden_anulada so the OP can get a new remission); never-issued draft → discarded (no number to lose). DELETE /api/remisiones/{id}/ behaves like POST .../anular/ (body {motivo})
  — Merging keeps an issued source's number (estado consolidada); Admin sees voided ones in Remisiones › Anuladas
  — Facturación › Pendientes lists only issued remisiones, newest number first; the UI sorts by any column

OP traceability (OrdenCambio, back/cotizaciones/auditoria.py): every change tied to an OP records who / when / where / before → after
  — Covered: OP form (all fields + procesos, Admin or Operador), editar-campos, formato de cuchillas (create, every field edit, cancelar_envio, devolver), station records (sent, corrected, anulado), troquel costs, descartar de remisiones, remisión preview corrections
  — Pattern: `antes = auditoria.snapshot_x(obj)` → save → `auditoria.registrar_diff(op, antes, snapshot_x(obj), user, origen)`; one-off actions use `registrar_evento`
  — `OrdenCambio.dinero=True` rows (prices, rates, commercial terms) are filtered out for non-Admin in GET /api/ordenes/{id}/cambios/ (open to production roles)
  — UI: components/OrdenCambios.jsx `OrdenCambiosPanel` under every edit screen (OrdenEdit, TroquelGestion, Troqueles: open OP / Historial edit / Remisiones review)

No browser dialogs: confirmations go through context/ConfirmContext.jsx — `await confirmar({ title, message, confirmLabel, danger })` (never window.confirm/alert/prompt)

Notificacion model: Admin-facing alerts generated by the production flow (currently: cantidad_realizada below cantidad_esperada at a station)
  — destinatario=None means broadcast to all admins (read by any admin marks it read for all); FK exists to target individual admins later without a migration
  — API: /api/notificaciones/ — Frontend: components/Notificaciones.jsx

Conventions

All code in English (variables, functions, comments, endpoints)
REST API follows standard Django REST Framework conventions