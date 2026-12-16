import { useCallback, useEffect, useRef, useState } from 'react'

// Preguntas de confirmación dentro del propio sistema — nunca window.confirm
// del navegador. `confirmar({...})` devuelve una promesa que resuelve true
// (aceptó) o false (canceló / Escape / clic fuera). Con `options: [{ label, value }]`
// se dibujan botones extra; elegir uno resuelve la promesa con su `value`. Se puede llamar desde
// cualquier parte (componentes o funciones sueltas como lib/clienteDedup.js):
// el <ConfirmProvider> montado en App.jsx es quien dibuja el diálogo.
//
//   if (!(await confirmar({ title: '¿Descartar OP-0012?', message: '…', confirmLabel: 'Descartar', danger: true }))) return

let abrirDialogo = null

export function confirmar(opts) {
  if (!abrirDialogo) return Promise.resolve(false)
  return abrirDialogo(typeof opts === 'string' ? { message: opts } : (opts || {}))
}

function ConfirmDialog({ opts, onClose }) {
  const {
    title = '¿Estás seguro?',
    message = '',
    confirmLabel = 'Aceptar',
    cancelLabel = 'Cancelar',
    danger = false,
    options = [],
  } = opts
  const aceptarRef = useRef(null)

  useEffect(() => {
    aceptarRef.current?.focus()
    const onKey = e => { if (e.key === 'Escape') onClose(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="cot-modal-backdrop"
      style={{ alignItems: 'center', zIndex: 2000 }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(false) }}
    >
      <div className="cot-modal" style={{ maxWidth: 480, marginBottom: 0 }} role="alertdialog" aria-modal="true">
        <div className="cot-modal-header">
          <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
        </div>
        {message && (
          <div className="cot-modal-body" style={{ padding: '20px 24px' }}>
            <p style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--ink-2)', margin: 0, whiteSpace: 'pre-line' }}>
              {message}
            </p>
          </div>
        )}
        <div className="cot-modal-actions">
          <button className="btn ghost" onClick={() => onClose(false)}>{cancelLabel}</button>
          {options.map((opt, i) => (
            <button key={i} className="btn" onClick={() => onClose(opt.value)}>{opt.label}</button>
          ))}
          <button
            ref={aceptarRef}
            className="btn primary"
            style={danger ? { background: 'var(--danger)', borderColor: 'var(--danger)' } : undefined}
            onClick={() => onClose(true)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function ConfirmProvider({ children }) {
  const [pendiente, setPendiente] = useState(null) // { opts, resolve }

  useEffect(() => {
    abrirDialogo = opts => new Promise(resolve => {
      // Una pregunta nueva cierra la anterior como cancelada.
      setPendiente(prev => { prev?.resolve(false); return { opts, resolve } })
    })
    return () => { abrirDialogo = null }
  }, [])

  const cerrar = useCallback(ok => {
    setPendiente(prev => { prev?.resolve(ok); return null })
  }, [])

  return (
    <>
      {children}
      {pendiente && <ConfirmDialog opts={pendiente.opts} onClose={cerrar} />}
    </>
  )
}
