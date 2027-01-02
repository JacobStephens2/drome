// Reading, from ios/Drome/Views/ReadingView.swift: pages today against ten,
// one big +10, other amounts beside it, the current book, and the total. "One
// book at a time" is a gentle nudge, never enforced here.

import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import * as model from '../model'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import { useOneAtATime } from './useOneAtATime'
import './Reading.css'

const GOAL = 10

export function ReadingSheet({ onClose }: { onClose: () => void }) {
  const [custom, setCustom] = useState(5)
  const oneAtATime = useOneAtATime()
  const day = model.today.value?.day
  const pages = day?.reading_pages ?? 0
  const done = !!day?.reading_done

  return (
    <Sheet title="Reading" onClose={onClose}>
      <div class="reading">
        <section class="stack tight" aria-label="Today">
          <h3 class="section-label">Today</h3>
          <p class="reading-count">
            <span class="counter">{pages}</span> of {GOAL} pages
          </p>
          <div class={`reading-bar ${done ? 'done' : ''}`} aria-hidden="true">
            <span style={{ width: `${Math.min(1, pages / GOAL) * 100}%` }} />
          </div>
          <p class={`reading-status num ${done ? 'done' : ''}`} role="status">
            {done ? (
              <>
                <Icon name="checkCircle" size={20} /> Reading done for today
              </>
            ) : (
              `${Math.max(0, GOAL - pages)} to go`
            )}
          </p>
        </section>

        <div class="stack">
          <button type="button" class="btn primary reading-ten" onClick={() => void model.logReading(10)}>
            +10 pages
          </button>
          <div class="reading-custom" role="group" aria-label="Another number of pages">
            <button
              type="button"
              class="reading-step"
              aria-label="Fewer pages"
              disabled={custom <= 1}
              onClick={() => setCustom(Math.max(1, custom - 1))}
            >
              <Icon name="minus" size={18} />
            </button>
            <output class="num" aria-label={`${custom} pages`}>
              {custom}
            </output>
            <button
              type="button"
              class="reading-step"
              aria-label="More pages"
              disabled={custom >= 200}
              onClick={() => setCustom(Math.min(200, custom + 1))}
            >
              <Icon name="plus" size={18} />
            </button>
            <button type="button" class="reading-log num" onClick={() => void model.logReading(custom)}>
              Log {custom}
            </button>
          </div>
          {/* Takes back today's newest entry, one at a time. */}
          {day?.revocable.reading && (
            <button
              type="button"
              class="reading-undo"
              aria-label="Undo last entry of reading"
              onClick={() => oneAtATime(() => model.revokeTask('Reading'))}
            >
              <Icon name="undo" size={18} /> Undo last entry
            </button>
          )}
        </div>

        <hr />
        <Book />

        <section class="stack tight" aria-label="This challenge">
          <h3 class="section-label">This challenge</h3>
          <p class="reading-total">
            <b class="num">{model.summary.value?.total_pages ?? 0}</b> pages read total
          </p>
        </section>
      </div>
    </Sheet>
  )
}

function Book() {
  const title = model.challenge.value?.current_book ?? ''
  const [draft, setDraft] = useState<string | null>(null)
  const field = useRef<HTMLInputElement>(null)
  const edit = useRef<HTMLButtonElement>(null)
  const editing = draft !== null
  const wasEditing = useRef(false)

  // At once, still inside the tap, or an iPhone won't bring up its keyboard.
  useLayoutEffect(() => {
    if (editing) field.current?.focus()
    else if (wasEditing.current) edit.current?.focus()
    wasEditing.current = editing
  }, [editing])

  const save = async () => {
    const next = draft!.trim()
    if (next && next !== title && !(await model.setCurrentBook(next))) return
    setDraft(null)
  }

  return (
    <section class="stack tight" aria-label="Current book">
      <h3 class="section-label">Current book</h3>
      {editing ? (
        <form
          class="row"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <input
            ref={field}
            class="field grow"
            placeholder="Book title"
            aria-label="Book title"
            enterkeyhint="done"
            autocomplete="off"
            value={draft}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              event.preventDefault() // Leaves the title as it was, not the sheet.
              setDraft(null)
            }}
          />
          <button type="submit" class="reading-save">
            Save
          </button>
        </form>
      ) : (
        <div class="row">
          <p class={`grow reading-book ${title ? '' : 'none'}`}>{title || 'No book set'}</p>
          <button
            ref={edit}
            type="button"
            class="icon-btn reading-edit"
            aria-label="Edit book title"
            onClick={() => setDraft(title)}
          >
            <Icon name="pencil" size={20} />
          </button>
        </div>
      )}
      <p class="foot">One book at a time. Finish it, then change the title here.</p>
    </section>
  )
}
