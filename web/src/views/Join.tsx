// The invite page, drome.day/j/#CODE: a stranger on a phone, one name, one tap,
// Day 1. It is usable before anything has loaded, and the tap saves the
// challenge in this browser first, so no network can stand in the way. The
// group hears about it in the background (net/groups.ts).

import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { dayItIs } from '../backup'
import { boot, phase } from '../boot'
import { formatDate, wallDate } from '../core/clock'
import { challenge, today } from '../model'
import { api, ApiError, type Invite } from '../net/api'
import { acceptInvite, lastName, loadWebConfig, myGroups, webConfig } from '../net/groups'
import { freshDraft } from '../setup'
import { Jerome } from '../ui/Jerome'
import './Join.css'

type Lookup = { at: 'asking' } | { at: 'found'; invite: Invite } | { at: 'unknown' } | { at: 'offline' }

export function JoinView({ code, onDone }: { code: string; onDone: () => void }) {
  const [lookup, setLookup] = useState<Lookup>({ at: 'asking' })
  const [name, setName] = useState('')
  const [working, setWorking] = useState(false)
  const [problem, setProblem] = useState('')
  const accepting = useRef(false)
  const field = useRef<HTMLInputElement>(null)

  const ask = () =>
    api.invite(code).then(
      (invite) => {
        setLookup({ at: 'found', invite })
        if (invite.season) void loadWebConfig()
      },
      (error) => setLookup({ at: error instanceof ApiError && error.status === 404 ? 'unknown' : 'offline' }),
    )
  useEffect(() => {
    void ask()
    addEventListener('online', ask)
    return () => removeEventListener('online', ask)
  }, [code])
  // Someone who has done this before does not type their name again.
  useEffect(() => void lastName().then((last) => setName((typed) => typed || last)), [])

  // The core did not download and the person is waiting for it.
  const stuck = phase.value.at === 'unreachable'
  useEffect(() => {
    if (stuck && working) {
      setWorking(false)
      setProblem('Drome didn’t finish loading. Check your connection and try again.')
    }
  }, [stuck, working])

  const invite = lookup.at === 'found' ? lookup.invite : null
  const running = challenge.value
  // The day it is by the core's count: before 4 AM it is still yesterday.
  const loaded = phase.value.at === 'ready'
  const day = useMemo(() => (loaded ? dayItIs(freshDraft().dayCutoffMinutes) : wallDate()), [loaded])
  const already = myGroups.value.some((group) => group.invite_code === code)
  const waits = !running && invite?.start_date && invite.start_date > day ? invite.start_date : null
  const season = webConfig.value?.seasons.find((s) => s.id === invite?.season)

  const start = async (event: Event) => {
    event.preventDefault()
    if (working) return
    if (!name.trim()) {
      setProblem('Type your first name, so your friends know it’s you.')
      field.current?.focus()
      return
    }
    setProblem('')
    setWorking(true)
    if (stuck) void boot()
    if (accepting.current) return // Still waiting for the core from the last tap.
    accepting.current = true
    const done = await acceptInvite(code, name.trim(), {
      startDate: invite?.start_date ?? null,
      season: invite?.season ?? null,
    }).catch((error) => {
      console.error(error)
      setProblem('Something went wrong. Please try again.')
      return null
    })
    accepting.current = false
    setWorking(false)
    if (done) onDone()
  }

  if (lookup.at === 'unknown' || already)
    return (
      <main class="screen join">
        <Jerome fill={0.35} class="join-jerome" decorative />
        <h1 class="title">{already ? `You’re already in ${invite?.group_name ?? 'this group'}` : 'This invite doesn’t work'}</h1>
        <p class="join-lead">
          {already
            ? 'Nothing to do here. Your days and your group are right where you left them.'
            : 'The group may be gone, or a letter got lost on the way. Ask your friend to send the link again, or start without a group. You can join one any time.'}
        </p>
        <button type="button" class="btn primary" onClick={onDone}>
          {already ? 'Open Drome' : running ? 'Back to my days' : 'Start on my own'}
        </button>
      </main>
    )

  return (
    <main class="screen join">
      <Jerome fill={0.55} class="join-jerome" decorative />
      <h1 class="title">You’re invited to a 75-day challenge</h1>
      <div class="join-who" aria-live="polite">
        {invite ? (
          <p class="join-lead">
            {invite.organizer_name ? <strong>{invite.organizer_name}</strong> : 'A friend'} wants you in{' '}
            <strong>{invite.group_name}</strong>
            {invite.member_count > 1 && `, with ${invite.member_count} people so far`}.
          </p>
        ) : (
          <p class="join-lead">
            {lookup.at === 'asking'
              ? 'A friend wants you in their group.'
              : 'We can’t reach the group right now. You can start anyway, and you’ll be added as soon as there’s a connection.'}
          </p>
        )}
      </div>
      {running ? (
        <p class="join-what">
          You’re on Day {today.value?.day_index}. Your challenge stays exactly as it is; your friends will see how it’s
          going.
        </p>
      ) : (
        <p class="join-what">
          Each day: a gallon of water, two workouts, ten pages, your own diet rule and a photo. Check them off here.
          Nothing to install, no account.
        </p>
      )}
      {waits && (
        <p class="banner join-start">
          Everyone starts together on {formatDate(waits)}
          {season && `: ${season.name}`}.
        </p>
      )}
      {invite?.full && (
        <p class="banner join-start">
          This group is full right now. {running ? 'You’ll be first to hear' : 'Start on your own today, and you’ll join'}{' '}
          {running ? 'when there’s room.' : 'your friends the moment there’s room.'}
        </p>
      )}
      <form class="stack tight" onSubmit={(event) => void start(event)} noValidate>
        <label class="section-label" for="join-name">
          Your first name
        </label>
        <input
          ref={field}
          id="join-name"
          class="field"
          autoComplete="given-name"
          autoCapitalize="words"
          enterKeyHint="go"
          maxLength={40}
          placeholder="First name"
          value={name}
          aria-invalid={problem ? true : undefined}
          aria-describedby="join-problem"
          onInput={(event) => {
            setName(event.currentTarget.value)
            setProblem('')
          }}
        />
        <p id="join-problem" class="join-problem" role="alert">
          {problem}
        </p>
        <button type="submit" class="btn primary" disabled={working}>
          {working ? 'One moment…' : running ? 'Join the group' : waits ? 'Count me in' : 'Start Day 1'}
        </button>
      </form>
      <p class="foot join-sees">
        Your group sees your name, your day and whether each task is done or not done. Never amounts, notes or photos.
      </p>
      {!running && (
        <p class="foot join-sees">This program is intense — its own creator says consult a physician first.</p>
      )}
    </main>
  )
}
