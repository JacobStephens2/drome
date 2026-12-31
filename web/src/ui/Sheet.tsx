// Sheets and alerts on the browser's own <dialog>: it keeps focus inside,
// closes on Escape and hides the page behind from screen readers.

import type { ComponentChildren } from 'preact'
import { useEffect, useId, useRef } from 'preact/hooks'

/** Shows a <dialog> as a modal for as long as its component is mounted. */
export function useModal(onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const dialog = ref.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    const cancel = (event: Event) => {
      event.preventDefault()
      close.current()
    }
    dialog.addEventListener('cancel', cancel)
    return () => {
      dialog.removeEventListener('cancel', cancel)
      dialog.close()
      opener?.focus?.({ preventScroll: true })
    }
  }, [])
  return ref
}

/** A sheet from the bottom, the iPhone's `.sheet`. `full` covers the screen. */
export function Sheet(props: {
  title: string
  onClose: () => void
  children: ComponentChildren
  /** The closing button's word. The iPhone says "Done" or "Cancel". */
  closeLabel?: string
  /** A button on the left of the title. */
  left?: ComponentChildren
  full?: boolean
  /** Hides the title bar (the title still names the sheet for screen readers). */
  bare?: boolean
  class?: string
}) {
  const ref = useModal(props.onClose)
  const id = useId()
  const pull = useRef<{ y: number; at: number } | null>(null)

  const move = (event: TouchEvent) => {
    const y = event.touches[0]!.clientY - pull.current!.y
    if (y > 0) ref.current!.style.transform = `translateY(${y}px)`
  }
  const end = (event: TouchEvent) => {
    const began = pull.current!
    const y = event.changedTouches[0]!.clientY - began.y
    pull.current = null
    if (y > 120 || (y > 40 && performance.now() - began.at < 250)) props.onClose()
    else if (ref.current) ref.current.style.transform = ''
  }

  return (
    <dialog
      ref={ref}
      class={`sheet ${props.full ? 'full' : ''} ${props.class ?? ''}`}
      aria-labelledby={id}
      onClick={(event) => event.target === ref.current && props.onClose()}
    >
      <div class="sheet-in">
        {props.bare ? (
          <h2 id={id} class="sr">
            {props.title}
          </h2>
        ) : (
          <div
            class="sheet-bar"
            onTouchStart={(event) => {
              if (!props.full) pull.current = { y: event.touches[0]!.clientY, at: performance.now() }
            }}
            onTouchMove={(event) => pull.current && move(event)}
            onTouchEnd={(event) => pull.current && end(event)}
          >
            <span class="left">{props.left}</span>
            <h2 id={id}>{props.title}</h2>
            <button type="button" onClick={props.onClose}>
              {props.closeLabel ?? 'Done'}
            </button>
          </div>
        )}
        {props.children}
      </div>
    </dialog>
  )
}

export interface DialogAction {
  label: string
  run: () => void
  kind?: 'primary' | 'danger' | 'outline'
}

/** An alert or a confirmation. The last action is the safe one: Escape runs it. */
export function Dialog(props: {
  title: string
  message?: ComponentChildren
  actions: DialogAction[]
  children?: ComponentChildren
}) {
  const id = useId()
  const ref = useModal(() => props.actions[props.actions.length - 1]!.run())
  return (
    <dialog ref={ref} class="dialog" role="alertdialog" aria-labelledby={id} aria-describedby={`${id}-m`}>
      <h2 id={id}>{props.title}</h2>
      {props.message && <p id={`${id}-m`}>{props.message}</p>}
      {props.children}
      <div class="actions">
        {props.actions.map((action) => (
          <button key={action.label} type="button" class={`btn ${action.kind ?? 'outline'}`} onClick={action.run}>
            {action.label}
          </button>
        ))}
      </div>
    </dialog>
  )
}
