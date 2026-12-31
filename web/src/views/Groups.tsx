// Friend groups: ios/Drome/Views/GroupsView.swift. Accountability, not a
// competition: no rankings, no leaderboards, no shaming. Everyone sees each
// other's day, run and checkboxes, and the server sends nothing more.

import { signal } from '@preact/signals'
import { useEffect, useId, useState } from 'preact/hooks'
import { tab } from '../App'
import { addDays, formatDate, wallDate } from '../core/clock'
import type { GroupRef } from '../net/api'
import {
  createGroup,
  inAnyGroup,
  joinByCode,
  lastName,
  leaveGroup,
  loadWebConfig,
  myGroups,
  openGroup,
  refreshGroups,
  waitingGroups,
  webConfig,
  type GroupSummary,
  type WaitingGroup,
} from '../net/groups'
import { qrPath } from '../net/qr'
import { session } from '../net/session'
import { inviteLink } from '../route'
import { inviteCode } from '../setup'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import { GroupDetailView } from './GroupDetail'
import './Groups.css'

const SEES = 'your display name, your day and current run, today’s checkboxes, and whether this week’s extra is done'

export function GroupsView() {
  const id = openGroup.value
  useEffect(() => void refreshGroups(), [])
  useEffect(() => window.scrollTo(0, 0), [id])
  return id ? <GroupDetailView id={id} onBack={() => (openGroup.value = null)} /> : <GroupsList />
}

function GroupsList() {
  const [sheet, setSheet] = useState<'create' | 'join' | null>(null)
  const [line, setLine] = useState<WaitingGroup | null>(null)
  const close = () => setSheet(null)
  return (
    <div class="groups">
      <div class="bar">
        <h1 class="title-inline">Groups</h1>
      </div>
      <div class="list">
        <section>
          <h2 class="section-label list-head">Your groups</h2>
          {inAnyGroup.value ? (
            <div class="list-body">
              {myGroups.value.map((group) => (
                <button key={group.id} type="button" class="list-row" onClick={() => (openGroup.value = group.id)}>
                  <span class="grow">
                    <strong>{group.name}</strong>
                    <span class="foot">{caption(group)}</span>
                  </span>
                  <Icon name="chevron" size={16} class="groups-go" />
                </button>
              ))}
              {waitingGroups.value.map((group) => (
                <button key={group.id} type="button" class="list-row" onClick={() => setLine(group)}>
                  <span class="grow">
                    <strong>{group.name}</strong>
                    <span class="foot">Full right now · you’re next in line for a place</span>
                  </span>
                  <Icon name="chevron" size={16} class="groups-go" />
                </button>
              ))}
            </div>
          ) : (
            <div class="tile stack tight">
              <strong class="groups-lead">Stay accountable with friends</strong>
              <p class="sub">
                You’re not in any group yet. Create one and share the link, or join a friend’s group by code.
              </p>
            </div>
          )}
        </section>
        <section>
          <div class="list-body">
            <button type="button" class="list-row groups-action" onClick={() => setSheet('create')}>
              <Icon name="people" /> Create a group
            </button>
            <button type="button" class="list-row groups-action" onClick={() => setSheet('join')}>
              <Icon name="link" /> Join by code
            </button>
          </div>
          <p class="list-foot">
            Groups are a quiet way to stay accountable together — you see each person’s day and current run, today’s
            checkboxes, and whether this week’s extra is done. No rankings, no competition.
            {!session.value && ' No sign-up needed: your group gets the name you type, and nobody asks for an email.'}
          </p>
        </section>
      </div>
      {sheet === 'create' && <CreateGroupSheet onClose={close} />}
      {sheet === 'join' && <JoinGroupSheet onClose={close} />}
      {line && <WaitingSheet group={line} onClose={() => setLine(null)} />}
    </div>
  )
}

function caption(group: GroupSummary): string {
  const members = group.member_count === 1 ? '1 member' : `${group.member_count} members`
  return group.my_display_name ? `${members} · you’re ${group.my_display_name}` : members
}

// MARK: from Settings

const sheetOpen = signal(false)

/** The Groups row in Settings. */
export function GroupsSection() {
  const count = myGroups.value.length
  const waiting = waitingGroups.value.length
  return (
    <section>
      <h2 class="section-label list-head">Groups</h2>
      <div class="list-body">
        <button type="button" class="list-row" onClick={() => (inAnyGroup.value ? (tab.value = 'groups') : (sheetOpen.value = true))}>
          <span class="groups-lead-icon">
            <Icon name="people" />
          </span>
          <span class="grow">
            Groups
            <span class="foot">
              {count > 1
                ? `You’re in ${count} groups.`
                : count === 1
                  ? 'You’re in 1 group.'
                  : waiting
                    ? 'You’re in line for a group.'
                    : 'Stay accountable with friends. Create a group or join one by code.'}
            </span>
          </span>
          <Icon name="chevron" size={16} class="groups-go" />
        </button>
      </div>
    </section>
  )
}

/** Groups over any screen, for someone who has no Groups tab. */
export function GroupsHost() {
  if (!sheetOpen.value) return null
  const close = () => {
    sheetOpen.value = false
    openGroup.value = null
  }
  return (
    <Sheet title="Groups" full onClose={close} class="groups-sheet">
      <GroupsView />
    </Sheet>
  )
}

// MARK: create

function CreateGroupSheet({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('')
  const [who, setWho] = useState('')
  const [start, setStart] = useState('')
  const [season, setSeason] = useState('')
  const [working, setWorking] = useState(false)
  const [made, setMade] = useState<GroupRef | null>(null)
  useEffect(() => {
    void lastName().then((last) => setWho((typed) => typed || last))
    void loadWebConfig()
  }, [])
  const seasons = (webConfig.value?.seasons ?? []).filter((s) => s.open)
  const chosen = seasons.find((s) => s.id === season)

  const submit = async (event: Event) => {
    event.preventDefault()
    if (working) return
    setWorking(true)
    const group = await createGroup({
      name: name.trim(),
      displayName: who.trim(),
      season: chosen?.id,
      startDate: chosen ? undefined : start || undefined,
    })
    setWorking(false)
    if (group) setMade(group)
  }

  if (made)
    return (
      <Sheet title="Share the link" onClose={onClose} class="groups">
        <div class="stack">
          <p class="groups-made">
            <Icon name="checkCircle" size={20} /> Group created
          </p>
          <Invite code={made.invite_code} name={made.name} />
        </div>
      </Sheet>
    )
  return (
    <Sheet title="New group" closeLabel="Cancel" onClose={onClose} class="groups">
      <form class="list" onSubmit={(event) => void submit(event)}>
        <Field label="Group name" foot="What you’ll all call this group." value={name} onInput={setName} max={60} autoFocus />
        <Field
          label="Your display name"
          foot={`How you’ll appear to this group. The group sees ${SEES} — nothing else.`}
          value={who}
          onInput={setWho}
          max={40}
          autoComplete="given-name"
        />
        {seasons.length > 0 && (
          <fieldset class="groups-seasons">
            <legend class="section-label list-head">Season (optional)</legend>
            <div class="list-body">
              {[{ id: '', name: 'No season', start_date: '' }, ...seasons].map((s) => (
                <label key={s.id} class="list-row">
                  <input type="radio" name="season" checked={season === s.id} onChange={() => setSeason(s.id)} />
                  <span class="grow">
                    {s.name}
                    {s.start_date && <span class="foot">Starts {longDate(s.start_date)}, with a short card each day</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {!chosen && (
          <Field
            label="Start together on (optional)"
            foot="Friends who join before then wait for this Day 1. Leave it empty and everyone starts the day they join. Your own challenge keeps its dates."
            value={start}
            onInput={setStart}
            type="date"
            min={addDays(wallDate(), 1)}
          />
        )}
        <button type="submit" class="btn primary" disabled={working || !name.trim() || !who.trim()}>
          {working ? 'Creating…' : 'Create group'}
        </button>
      </form>
    </Sheet>
  )
}

const longDate = (date: string) => formatDate(date, { month: 'long', day: 'numeric' })

function Field(props: {
  label: string
  foot: string
  value: string
  onInput: (value: string) => void
  type?: 'text' | 'date'
  min?: string
  max?: number
  autoFocus?: boolean
  autoComplete?: string
  class?: string
}) {
  const id = useId()
  return (
    <div>
      <label class="section-label list-head groups-label" for={id}>
        {props.label}
      </label>
      <input
        id={id}
        class={`field ${props.class ?? ''}`}
        type={(props.type ?? 'text') as 'text'}
        min={props.min}
        maxLength={props.max}
        autoFocus={props.autoFocus}
        autoComplete={props.autoComplete ?? 'off'}
        aria-describedby={`${id}-foot`}
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <p class="list-foot" id={`${id}-foot`}>
        {props.foot}
      </p>
    </div>
  )
}

// MARK: join

function JoinGroupSheet({ onClose }: { onClose: () => void }) {
  const [typed, setTyped] = useState('')
  const [who, setWho] = useState('')
  const [working, setWorking] = useState(false)
  useEffect(() => void lastName().then((last) => setWho((name) => name || last)), [])
  const code = inviteCode(typed)
  const submit = async (event: Event) => {
    event.preventDefault()
    if (working || !code) return
    setWorking(true)
    const joined = await joinByCode(code, who.trim())
    setWorking(false)
    if (joined) onClose()
  }
  return (
    <Sheet title="Join a group" closeLabel="Cancel" onClose={onClose} class="groups">
      <form class="list" onSubmit={(event) => void submit(event)}>
        <Field
          label="Invite code"
          foot="The 8-character code a friend shared with you, or the whole link."
          value={typed}
          onInput={setTyped}
          class="groups-code-field"
          autoFocus
        />
        <Field
          label="Your display name"
          foot={`How you’ll appear to this group. The group sees ${SEES} — nothing else.`}
          value={who}
          onInput={setWho}
          max={40}
          autoComplete="given-name"
        />
        <button type="submit" class="btn primary" disabled={working || !code || !who.trim()}>
          {working ? 'Joining…' : 'Join group'}
        </button>
      </form>
    </Sheet>
  )
}

// MARK: waiting for a place

function WaitingSheet({ group, onClose }: { group: WaitingGroup; onClose: () => void }) {
  const [asking, setAsking] = useState(false)
  useEffect(() => void loadWebConfig(), [])
  const free = webConfig.value?.group_pass.enabled ? webConfig.value.group_pass.free_members : null
  return (
    <Sheet title={group.name} onClose={onClose} class="groups">
      <div class="stack">
        <h3 class="groups-lead">You’re in line</h3>
        <p>
          {group.name} is full right now{free ? `: groups are free for up to ${free} people` : ''}. You don’t have to do
          anything, and you won’t be asked to pay. You’ll join by yourself as soon as there’s room
          {free ? ', either because someone leaves or because the person who made the group makes it bigger' : ''}.
        </p>
        <p>Your challenge isn’t waiting. Every day you log counts, and your friends will see it once you’re in.</p>
        <button type="button" class="btn quiet" onClick={() => setAsking(true)}>
          Leave the line
        </button>
      </div>
      {asking && (
        <Dialog
          title={`Stop waiting for ${group.name}?`}
          message="Your challenge carries on. You can come back with the same link."
          actions={[
            {
              label: 'Leave the line',
              kind: 'danger',
              run: () => {
                setAsking(false)
                void leaveGroup(group.id).then((left) => left && onClose())
              },
            },
            { label: 'Cancel', run: () => setAsking(false) },
          ]}
        />
      )}
    </Sheet>
  )
}

// MARK: the invite

/** The link as a big button, a picture to scan and a code to read out. */
export function Invite({ code, name }: { code: string; name: string }) {
  const [copied, setCopied] = useState<'link' | 'code' | null>(null)
  const link = inviteLink(code)
  const message = `Join my 75-day challenge on Drome: ${link}`

  const copy = async (what: 'link' | 'code', text: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      ;(document.querySelector('dialog[open]:last-of-type') ?? document.body).append(area)
      area.select()
      document.execCommand('copy')
      area.remove()
    }
    setCopied(what)
    setTimeout(() => setCopied(null), 2500)
  }
  const share = async () => {
    if (!navigator.share) return copy('link', message)
    try {
      await navigator.share({ text: message })
    } catch (error) {
      if ((error as DOMException).name !== 'AbortError') await copy('link', message)
    }
  }
  const { size, d } = qrPath(link)
  return (
    <section class="groups-invite stack">
      <button type="button" class="btn primary" onClick={() => void share()}>
        <Icon name="share" size={20} />
        {copied === 'link' ? 'Link copied' : 'Share the link'}
      </button>
      <svg
        class="groups-qr"
        viewBox={`0 0 ${size} ${size}`}
        shape-rendering="crispEdges"
        role="img"
        aria-label={`QR code of the invite link to ${name}`}
      >
        <rect width={size} height={size} class="paper" />
        <path d={d} class="dots" />
      </svg>
      <p class="foot groups-scan">Together in one room? Friends can point their camera at this.</p>
      <div class="tile groups-code-row">
        <div class="grow">
          <div class="section-label">Invite code</div>
          <div class="groups-code">{code}</div>
        </div>
        <button
          type="button"
          class="icon-btn"
          aria-label={copied === 'code' ? 'Code copied' : 'Copy invite code'}
          onClick={() => void copy('code', code)}
        >
          <Icon name={copied === 'code' ? 'check' : 'copy'} />
        </button>
      </div>
      <p class="list-foot">Anyone with the link or the code can join {name}. It doesn’t expire.</p>
      <span class="sr" role="status">
        {copied === 'link' ? 'Link copied' : copied === 'code' ? 'Code copied' : ''}
      </span>
    </section>
  )
}
