import { useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { useGuardedAction, useGuardedNavigate } from '../context/UnsavedChangesContext'
import { Icon } from './Icons'
import { CampanaNotificaciones } from './Notificaciones'
import { useNuevaVersion } from '../lib/useNuevaVersion'
import { puedeEstacion, puedeTroqueles, puedeRemisionesGenerales, puedeFacturacion, soloFacturacion, puedeAlgunaRemision, puedeCotizar } from '../lib/accesoProduccion'

// `estacion`/`troqueles`/`remisionesGenerales`: qué le exige este link al rol
// de producción del Operador (ver back/cotizaciones/roles.py). Sin ninguno de
// los tres, el link queda visible para cualquier autenticado.
const PRODUCCION_SUBLINKS = [
  { label: 'Hub de producción', path: '/produccion', exact: true, icon: <Icon.Progress width="15" height="15" /> },
  // Cadena de producción, en su orden real
  { label: 'Guillotina', path: '/produccion/guillotina', icon: <Icon.Blade width="15" height="15" />, estacion: 'guillotina' },
  { label: 'Impresora', path: '/produccion/impresora', icon: <Icon.Printer width="15" height="15" />, estacion: 'impresora' },
  { label: 'Laminadora', path: '/produccion/laminadora', icon: <Icon.Layers width="15" height="15" />, estacion: 'laminadora' },
  { label: 'Barnizadora', path: '/produccion/barnizadora', icon: <Icon.Drop width="15" height="15" />, estacion: 'barnizadora' },
  { label: 'Troqueladora', path: '/produccion/troqueladora', icon: <Icon.Blade width="15" height="15" />, estacion: 'troqueladora' },
  { label: 'Troqueles', path: '/produccion/troqueles', icon: <Icon.Stamp width="15" height="15" />, troqueles: true },
  { label: 'Remisiones', path: '/produccion/remisiones', icon: <Icon.Send width="15" height="15" />, remisiones: true },
  { label: 'Órdenes (CRUD)', path: '/ordenes', icon: <Icon.Duplicate width="15" height="15" />, remisionesGenerales: true },
]

function puedeLink(link, user) {
  if (link.estacion) return puedeEstacion(user, link.estacion)
  if (link.troqueles) return puedeTroqueles(user)
  if (link.remisionesGenerales) return puedeRemisionesGenerales(user)
  if (link.remisiones) return puedeAlgunaRemision(user)
  return true
}

const NAV_LINKS = [
  {
    label: 'Inicio',
    path: '/',
    exact: true,
    adminOnly: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <path d="M3 12L12 3l9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
        <path d="M5 10v9a1 1 0 001 1h4v-5h4v5h4a1 1 0 001-1v-9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    ),
  },
  {
    label: 'Cotizaciones',
    path: '/cotizaciones',
    cotizaciones: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <rect x="3" y="3" width="14" height="18" rx="2" stroke="currentColor" strokeWidth="1.5"/>
        <path d="M7 8h8M7 12h6M7 16h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
      </svg>
    ),
  },
  {
    label: 'Producción',
    path: '/produccion',
    produccion: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <rect x="2" y="7" width="20" height="13" rx="2" stroke="currentColor" strokeWidth="1.5"/>
        <path d="M7 7V5a2 2 0 014 0v2M13 7V5a2 2 0 014 0v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
        <path d="M6 13h4M6 17h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
      </svg>
    ),
  },
  {
    label: 'Remisiones',
    path: '/remisiones',
    adminOnly: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <path d="M3 6h18M3 12h12M3 18h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
        <circle cx="18" cy="18" r="3.5" stroke="currentColor" strokeWidth="1.5"/>
        <path d="M16.5 18l1 1 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    ),
  },
  {
    label: 'Facturación',
    path: '/facturacion',
    facturacion: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
        <path d="M9 8h6M9 12h6M9 16h3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
      </svg>
    ),
  },
  {
    label: 'Clientes',
    path: '/clientes',
    adminOnly: true,
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <circle cx="9" cy="7" r="3.5" stroke="currentColor" strokeWidth="1.5"/>
        <path d="M2 20c0-4 3.13-7 7-7s7 3 7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
        <path d="M16 11c1.66 0 3 1.34 3 3M19 14c1.1 0 2 .9 2 2s-.9 2-2 2h-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/>
      </svg>
    ),
  },
]

// Desktop sidebar can be collapsed to a narrow icon rail so wide screens
// (the quote editor above all) get the horizontal space back. Remembered per
// browser.
const SIDEBAR_KEY = 'sidebarCollapsed'

function readSidebarCollapsed() {
  try { return localStorage.getItem(SIDEBAR_KEY) === '1' } catch { return false }
}

function NavButton({ link, currentPath, collapsed }) {
  const navigate = useGuardedNavigate()
  const active = link.exact ? currentPath === link.path : currentPath.startsWith(link.path)

  return (
    <button
      onClick={() => navigate(link.path)}
      title={collapsed ? link.label : undefined}
      aria-label={collapsed ? link.label : undefined}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        justifyContent: collapsed ? 'center' : 'flex-start',
        width: '100%', padding: collapsed ? '9px 0' : '8px 10px',
        borderRadius: 6, border: 'none', cursor: 'pointer',
        background: active ? 'var(--accent-soft)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--ink-2)',
        fontWeight: active ? 600 : 400,
        fontSize: 13, textAlign: 'left',
        marginBottom: 1,
        transition: 'background 0.12s, color 0.12s',
      }}
      onMouseEnter={e => { if (!active) e.currentTarget.style.background = 'var(--surface-2)' }}
      onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}
    >
      <span style={{ flexShrink: 0, opacity: active ? 1 : 0.55, display: 'flex' }}>{link.icon}</span>
      {!collapsed && link.label}
    </button>
  )
}

function MobileNavButton({ link, currentPath }) {
  const navigate = useGuardedNavigate()
  const active = link.exact ? currentPath === link.path : currentPath.startsWith(link.path)

  return (
    <button
      className={`app-bottom-nav-btn${active ? ' active' : ''}`}
      onClick={() => navigate(link.path)}
    >
      <span className="ico">{link.icon}</span>
      {link.label}
    </button>
  )
}

function DrawerLink({ link, currentPath, onNavigate, sub }) {
  const navigate = useGuardedNavigate()
  const active = link.exact ? currentPath === link.path : currentPath.startsWith(link.path)

  return (
    <button
      className={`app-drawer-link${active ? ' active' : ''}${sub ? ' sub' : ''}`}
      onClick={() => { navigate(link.path); onNavigate() }}
    >
      <span className="ico">{link.icon}</span>
      {link.label}
    </button>
  )
}

export default function Layout() {
  const { user, logout } = useAuth()
  const guardedAction = useGuardedAction()
  const hayNuevaVersion = useNuevaVersion()
  // Cerrar sesión también saca al usuario de un formulario a medio llenar
  const salir = () => guardedAction(logout)
  const location = useLocation()
  const isAdmin = user?.role === 'admin'
  const navLinks = NAV_LINKS.filter(l => {
    if (l.facturacion) return puedeFacturacion(user)
    if (l.cotizaciones) return puedeCotizar(user)
    if (l.produccion) return !soloFacturacion(user)
    return isAdmin || !l.adminOnly
  })
  const rolLabel = isAdmin ? 'Administrador' : soloFacturacion(user) ? 'Contabilidad' : user?.cotizaciones ? 'Comercial' : 'Operador'
  const subLinks = PRODUCCION_SUBLINKS.filter(l => (isAdmin || !l.adminOnly) && puedeLink(l, user))
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed)
  const toggleCollapsed = () => setCollapsed(c => {
    const next = !c
    try { localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0') } catch { /* private mode */ }
    return next
  })

  useEffect(() => { setDrawerOpen(false) }, [location.pathname])

  useEffect(() => {
    if (!drawerOpen) return
    const onKey = e => { if (e.key === 'Escape') setDrawerOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerOpen])

  return (
    <div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}`} style={{ display: 'flex', minHeight: '100vh', background: 'var(--bg)' }}>

      {/* Sidebar (desktop) */}
      <aside className={`app-sidebar${collapsed ? ' collapsed' : ''}`} style={{
        width: collapsed ? 56 : 210,
        transition: 'width 0.15s ease',
        background: 'var(--surface)',
        borderRight: '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        position: 'sticky',
        top: 0,
        height: '100vh',
        zIndex: 35,
      }}>
        {/* Brand */}
        <div style={{ padding: collapsed ? '18px 0 16px' : '18px 16px 16px', borderBottom: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, justifyContent: collapsed ? 'center' : 'flex-start' }}>
            <div style={{
              width: 30, height: 30, borderRadius: 6,
              background: 'var(--ink)', color: 'var(--bg)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 11, fontWeight: 700, letterSpacing: '-0.02em', flexShrink: 0,
            }}>TI</div>
            {!collapsed && (
              <div>
                <div style={{ fontWeight: 700, fontSize: 13, lineHeight: 1.2 }}>Troqueles INK</div>
                <div style={{ fontSize: 10, color: 'var(--ink-3)', marginTop: 1 }}>Sistema de gestión</div>
              </div>
            )}
          </div>
        </div>

        {/* Collapse / expand handle, sitting on the sidebar's right edge */}
        <button
          type="button"
          className="sidebar-handle"
          onClick={toggleCollapsed}
          title={collapsed ? 'Mostrar menú' : 'Ocultar menú'}
          aria-label={collapsed ? 'Mostrar menú' : 'Ocultar menú'}
          aria-expanded={!collapsed}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"
            style={{ transform: collapsed ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease' }}>
            <path d="M15 6l-6 6 6 6" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </button>

        {/* Nav */}
        <nav style={{ flex: 1, padding: '10px 8px', overflowY: 'auto' }}>
          {navLinks.map(link => (
            <NavButton key={link.path} link={link} currentPath={location.pathname} collapsed={collapsed} />
          ))}
        </nav>

        {/* User + logout */}
        {collapsed ? (
          <div style={{ padding: '10px 8px', borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
            <div style={{ width: '100%' }}>
              <CampanaNotificaciones rail />
            </div>
            <div
              title={`${user?.username ?? ''} · ${rolLabel}`}
              style={{
                width: 26, height: 26, borderRadius: '50%',
                background: 'var(--accent)', color: 'white',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 10, fontWeight: 700,
              }}
            >
              {user?.username?.slice(0, 2).toUpperCase()}
            </div>
            <button
              onClick={salir}
              title="Cerrar sesión"
              aria-label="Cerrar sesión"
              style={{
                width: '100%', padding: '6px 0',
                background: 'transparent', border: '1px solid var(--line)',
                borderRadius: 6, cursor: 'pointer', color: 'var(--ink-3)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--surface-2)' }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
                <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
          </div>
        ) : (
          <div style={{ padding: '12px', borderTop: '1px solid var(--line)' }}>
            <div style={{ marginBottom: 8 }}>
              <CampanaNotificaciones />
            </div>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '8px 10px',
              background: 'var(--surface-2)', borderRadius: 8,
              marginBottom: 8,
            }}>
              <div style={{
                width: 26, height: 26, borderRadius: '50%',
                background: 'var(--accent)', color: 'white',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 10, fontWeight: 700, flexShrink: 0,
              }}>
                {user?.username?.slice(0, 2).toUpperCase()}
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {user?.username}
                </div>
                <div style={{ fontSize: 10, color: 'var(--ink-3)' }}>
                  {rolLabel}
                </div>
              </div>
            </div>
            <button
              onClick={salir}
              style={{
                width: '100%', padding: '6px 10px',
                background: 'transparent', border: '1px solid var(--line)',
                borderRadius: 6, cursor: 'pointer',
                fontSize: 12, color: 'var(--ink-3)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--surface-2)' }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
                <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              Cerrar sesión
            </button>
          </div>
        )}
      </aside>

      {/* Page content */}
      <div className="app-content" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>

        {/* Mobile topbar */}
        <div className="app-mobile-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              className="app-burger-btn"
              onClick={() => setDrawerOpen(true)}
              aria-label="Abrir menú"
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none">
                <path d="M4 6h16M4 12h16M4 18h16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
              </svg>
            </button>
            <div style={{
              width: 26, height: 26, borderRadius: 6,
              background: 'var(--ink)', color: 'var(--bg)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 10, fontWeight: 700, letterSpacing: '-0.02em', flexShrink: 0,
            }}>TI</div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>Troqueles INK</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <CampanaNotificaciones compact />
            <div style={{
              width: 24, height: 24, borderRadius: '50%',
              background: 'var(--accent)', color: 'white',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 9, fontWeight: 700, flexShrink: 0,
            }}>
              {user?.username?.slice(0, 2).toUpperCase()}
            </div>
            <button
              onClick={salir}
              style={{
                padding: 6, background: 'transparent', border: 'none',
                color: 'var(--ink-3)', cursor: 'pointer',
                display: 'flex', alignItems: 'center',
              }}
              aria-label="Cerrar sesión"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
                <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
          </div>
        </div>

        {hayNuevaVersion && (
          <div role="status" style={{
            margin: '8px 16px 0', padding: '10px 14px', borderRadius: 8, fontSize: 13,
            background: 'var(--warn-soft, #fef6e7)', color: 'var(--ink-1)',
            display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap',
          }}>
            <span>Hay una versión nueva de la aplicación. Actualiza para ver todos los campos.</span>
            <button className="btn accent" type="button" onClick={() => window.location.reload()}>Actualizar</button>
          </div>
        )}
        <Outlet />
      </div>

      {/* Bottom nav (mobile) */}
      <nav className="app-bottom-nav">
        {navLinks.map(link => (
          <MobileNavButton key={link.path} link={link} currentPath={location.pathname} />
        ))}
      </nav>

      {/* Guided nav drawer (mobile) */}
      <div
        className={`app-drawer-backdrop${drawerOpen ? ' open' : ''}`}
        onClick={() => setDrawerOpen(false)}
      />
      <aside className={`app-drawer-panel${drawerOpen ? ' open' : ''}`}>
        <div className="app-drawer-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <div style={{
              width: 28, height: 28, borderRadius: 6,
              background: 'var(--ink)', color: 'var(--bg)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 11, fontWeight: 700, letterSpacing: '-0.02em', flexShrink: 0,
            }}>TI</div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 13, lineHeight: 1.2 }}>Troqueles INK</div>
              <div style={{ fontSize: 10, color: 'var(--ink-3)', marginTop: 1 }}>Guía de navegación</div>
            </div>
          </div>
          <button className="app-drawer-close" onClick={() => setDrawerOpen(false)} aria-label="Cerrar menú">
            <Icon.X width="13" height="13" />
          </button>
        </div>

        <nav className="app-drawer-nav">
          {navLinks.map(link => (
            <div key={link.path}>
              <DrawerLink link={link} currentPath={location.pathname} onNavigate={() => setDrawerOpen(false)} />
              {link.path === '/produccion' && (
                <div className="app-drawer-sublist">
                  {subLinks.map(sub => (
                    <DrawerLink key={sub.path} link={sub} currentPath={location.pathname} onNavigate={() => setDrawerOpen(false)} sub />
                  ))}
                </div>
              )}
            </div>
          ))}
        </nav>

        <div className="app-drawer-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <div style={{
              width: 26, height: 26, borderRadius: '50%',
              background: 'var(--accent)', color: 'white',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 10, fontWeight: 700, flexShrink: 0,
            }}>
              {user?.username?.slice(0, 2).toUpperCase()}
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {user?.username}
              </div>
              <div style={{ fontSize: 10, color: 'var(--ink-3)' }}>
                {rolLabel}
              </div>
            </div>
          </div>
          <button className="app-drawer-logout" onClick={salir}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
              <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            Cerrar sesión
          </button>
        </div>
      </aside>
    </div>
  )
}
