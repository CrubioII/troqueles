import { useEffect, useRef } from 'react'

// Page size for infinite-scroll lists: small enough that the first paint is fast.
export const PAGE_SIZE_SCROLL = 20

// Sentinel under a list: when it nears the viewport it asks for the next page.
// Replaces <Paginador> — shows "Mostrando X de N" and loads more on scroll.
export default function ScrollInfinito({ shown, count, page, loading, onPage, noun = 'registros', pageSize = PAGE_SIZE_SCROLL }) {
  const ref = useRef(null)
  const hayMas = shown < count
  const cb = useRef(null)
  cb.current = () => { if (hayMas && !loading) onPage(page + 1) }

  useEffect(() => {
    const el = ref.current
    if (!el || !hayMas) return undefined
    const io = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting) cb.current()
    }, { rootMargin: '400px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hayMas, shown, loading])

  if (!count) return null
  return (
    <div ref={ref} style={{
      padding: '10px 16px', borderTop: '1px solid var(--line)', fontSize: 12,
      color: 'var(--ink-3)', textAlign: 'center',
    }}>
      {hayMas
        ? (loading ? 'Cargando más…' : <button className="btn sm" onClick={() => onPage(page + 1)}>Cargar más</button>)
        : null}
      <div>Mostrando <strong style={{ color: 'var(--ink-2)' }}>{shown}</strong> de <strong style={{ color: 'var(--ink-2)' }}>{count}</strong> {noun}</div>
    </div>
  )
}
