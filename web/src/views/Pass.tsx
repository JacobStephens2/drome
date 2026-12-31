// The group pass: one payment by the person who made the group lets it grow
// past the free size, for good. Shown only when the server sells it and this
// group needs it, and only the organizer is ever asked. Joining, starting and
// tracking stay free for everyone, and nobody is turned away meanwhile.

import { signal } from '@preact/signals'
import { useEffect, useState } from 'preact/hooks'
import type { GroupDetail, WebConfig } from '../net/api'
import { buyPass, groupDetails, loadWebConfig, openGroup, passArrives, webConfig } from '../net/groups'
import { takePassReturn } from '../route'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import './Pass.css'

type Terms = WebConfig['group_pass']

export function price({ price_cents, currency }: Pick<Terms, 'price_cents' | 'currency'>): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: price_cents % 100 ? 2 : 0,
  }).format(price_cents / 100)
}

/** What the group's page says about its size. */
export function PassPanel({ detail }: { detail: GroupDetail }) {
  const [open, setOpen] = useState(false)
  useEffect(() => void loadWebConfig(), [])
  const terms = webConfig.value?.group_pass
  const { pass, members, is_organizer } = detail
  if (pass.active && is_organizer)
    return (
      <p class="pass-active">
        <Icon name="checkCircle" size={18} /> Group pass: room for {terms?.max_members ?? 100} people
      </p>
    )
  if (!terms?.enabled || !pass.needed) return null
  const full = members.length >= terms.free_members
  if (!is_organizer)
    return full ? (
      <p class="foot pass-note">
        This group has reached its free size of {terms.free_members}. New friends start on their own and join as soon as
        there’s room.
      </p>
    ) : null
  return (
    <section class={full ? 'banner stack tight' : 'pass-small'}>
      {full ? (
        <>
          <strong>
            {pass.waiting_count === 0
              ? `Your group has reached its free size of ${terms.free_members}`
              : pass.waiting_count === 1
                ? '1 friend is waiting for a place'
                : `${pass.waiting_count} friends are waiting for a place`}
          </strong>
          <p class="foot">
            {pass.waiting_count === 0
              ? 'More friends can still start. They’ll wait for a place in the group.'
              : 'They’ve started on their own. Make room and they join by themselves.'}
          </p>
          <button type="button" class="btn primary" onClick={() => setOpen(true)}>
            Make room for everyone
          </button>
        </>
      ) : (
        <>
          <span class="foot">
            {members.length} of {terms.free_members} free places used
          </span>
          <button type="button" class="btn quiet small" onClick={() => setOpen(true)}>
            Bigger group?
          </button>
        </>
      )}
      {open && <PassSheet detail={detail} terms={terms} onClose={() => setOpen(false)} />}
    </section>
  )
}

function PassSheet({ detail, terms, onClose }: { detail: GroupDetail; terms: Terms; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const cost = price(terms)
  const points = [
    `Your whole group, up to ${terms.max_members} people`,
    'One payment. No subscription, nothing renews',
    'Nobody else pays. Your friends are never asked',
    ...(detail.pass.waiting_count
      ? [detail.pass.waiting_count === 1 ? 'The friend who’s waiting joins right away' : 'The friends who are waiting join right away']
      : []),
  ]
  return (
    <Sheet title="Group pass" onClose={onClose} closeLabel="Close" class="pass">
      <div class="stack">
        <div>
          <p class="pass-price">{cost}</p>
          <p class="sub">once, for {detail.name}</p>
        </div>
        <ul class="stack tight">
          {points.map((point) => (
            <li key={point} class="pass-point">
              <Icon name="check" size={20} /> {point}
            </li>
          ))}
        </ul>
        <button
          type="button"
          class="btn primary"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void buyPass(detail.id).finally(() => setBusy(false))
          }}
        >
          {busy ? 'Opening the payment page…' : `Pay ${cost}`}
        </button>
        <p class="foot">
          You pay on Stripe’s page, and Stripe handles your card. Drome never sees it. Groups of up to{' '}
          {terms.free_members} stay free, and Drome is always free for one person.
        </p>
      </div>
    </Sheet>
  )
}

// MARK: back from Stripe

const back = signal<{ group: string; state: 'confirming' | 'ready' | 'later' } | null>(null)

/** Reads the address once at start. True when the Groups screen should open. */
export function resumePass(): boolean {
  const returned = takePassReturn()
  if (!returned) return false
  openGroup.value = returned.group
  if (returned.outcome === 'ok') back.value = { group: returned.group, state: 'confirming' }
  return true
}

export function PassReturnHost() {
  const now = back.value
  const group = now?.group
  useEffect(() => {
    if (!group) return
    let gone = false
    void passArrives(group, () => gone).then((ready) => {
      if (!gone) back.value = { group, state: ready ? 'ready' : 'later' }
    })
    return () => void (gone = true)
  }, [group])
  if (!now) return null
  const name = groupDetails.value[now.group]?.name ?? 'your group'
  return (
    <Sheet title="Group pass" onClose={() => (back.value = null)} class="pass">
      <div class="stack pass-back" role="status">
        <Icon name={now.state === 'ready' ? 'checkCircle' : 'history'} size={54} class={now.state} />
        <h3 class="pass-title">
          {now.state === 'confirming' ? 'Confirming your payment…' : now.state === 'ready' ? 'There’s room for everyone' : 'Still confirming'}
        </h3>
        <p>
          {now.state === 'confirming'
            ? 'This usually takes a few seconds.'
            : now.state === 'ready'
              ? `Thank you. ${name} can grow to ${webConfig.value?.group_pass.max_members ?? 100} people, and anyone who was waiting is in.`
              : `It’s taking longer than usual. You don’t have to stay here or pay again: ${name} opens up by itself once the payment is confirmed.`}
        </p>
        {now.state !== 'confirming' && (
          <button type="button" class="btn primary" onClick={() => (back.value = null)}>
            Back to the group
          </button>
        )}
      </div>
    </Sheet>
  )
}
