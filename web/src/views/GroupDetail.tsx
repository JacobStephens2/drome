// One group: ios/Drome/Views/GroupDetailView.swift. Every member shows only
// what the server sends: a name, a day, a run, seven done-or-not dots and one
// star for the weekly extra, whose name is never told. A nudge is a wave
// hello, never a poke, and there is no ranking anywhere.

import { useEffect, useMemo, useState } from 'preact/hooks'
import {
  groupDetails,
  leaveGroup,
  loadGroup,
  nudge,
  wasNudged,
  type GroupDetail,
  type GroupMember,
  type MemberTasks,
} from '../net/groups'
import { dayItIs } from '../backup'
import { formatDate } from '../core/clock'
import { challenge } from '../model'
import { Icon } from '../ui/Icon'
import { Dialog } from '../ui/Sheet'
import { Invite } from './Groups'
import { PassPanel } from './Pass'
import './GroupDetail.css'

export function GroupDetailView({ id, onBack }: { id: string; onBack: () => void }) {
  const [failed, setFailed] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const detail = groupDetails.value[id]
  const cutoff = challenge.value?.day_cutoff_minutes ?? 240
  const day = useMemo(() => dayItIs(cutoff), [cutoff])
  const load = async () => {
    setFailed(false)
    setFailed(!(await loadGroup(id)))
  }
  useEffect(() => {
    void load()
    const minute = setInterval(() => document.visibilityState === 'visible' && void loadGroup(id), 60_000)
    return () => clearInterval(minute)
  }, [id])

  return (
    <div class="group">
      <div class="bar">
        <button type="button" class="icon-btn group-back" aria-label="Back to groups" onClick={onBack}>
          <Icon name="back" />
        </button>
        <h1 class="title-inline">{detail?.name ?? 'Group'}</h1>
        <span class="icon-btn" aria-hidden="true" />
      </div>
      {detail ? (
        <div class="list">
          {detail.start_date && detail.start_date > day && (
            <p class="banner group-start">
              Everyone starts together on {formatDate(detail.start_date)}.
            </p>
          )}
          <PassPanel detail={detail} />
          <Members detail={detail} />
          <Invite code={detail.invite_code} name={detail.name} />
          <section>
            <div class="list-body">
              <button type="button" class="list-row group-leave" onClick={() => setLeaving(true)}>
                Leave group
              </button>
            </div>
            <p class="list-foot">
              Leaving stops you sharing progress with this group. Your challenge and history in this browser are
              untouched.
            </p>
          </section>
        </div>
      ) : failed ? (
        <div class="tile stack tight">
          <strong>Couldn’t load this group</strong>
          <p class="foot">Check your connection and try again.</p>
          <button type="button" class="btn outline small group-retry" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : (
        <p class="tile sub" role="status">
          Loading group…
        </p>
      )}
      {leaving && (
        <Dialog
          title={`Leave ${detail?.name ?? 'this group'}?`}
          message="You’ll stop seeing each other’s progress. You can re-join anytime with the invite link."
          actions={[
            {
              label: 'Leave group',
              kind: 'danger',
              run: () => {
                setLeaving(false)
                void leaveGroup(id).then((left) => left && onBack())
              },
            },
            { label: 'Cancel', run: () => setLeaving(false) },
          ]}
        />
      )}
    </div>
  )
}

function Members({ detail }: { detail: GroupDetail }) {
  const { members, pass } = detail
  return (
    <section>
      <h2 class="section-label list-head">{members.length === 1 ? '1 member' : `${members.length} members`}</h2>
      <ul class="list-body">
        {members.map((member) => (
          <Member key={member.member_handle} member={member} group={detail.id} />
        ))}
      </ul>
      <p class="list-foot">
        Dots, in order: water, outdoor workout, second workout, reading, diet, no junk or alcohol, photo. The star is
        this week’s extra.
        {pass.waiting_count > 0 &&
          ` ${pass.waiting_count === 1 ? '1 friend has' : `${pass.waiting_count} friends have`} started and ${pass.waiting_count === 1 ? 'is' : 'are'} waiting for a place.`}
      </p>
    </section>
  )
}

function Member({ member, group }: { member: GroupMember; group: string }) {
  const { tasks } = member
  // The raw day can fall before Day 1. Never show "Day 0".
  const day = member.day_index ?? 0
  const run = member.current_run ?? 0
  return (
    <li class="group-member">
      <div class="row">
        <strong class="group-name">{member.display_name || 'Member'}</strong>
        {member.is_self && <span class="group-you">you</span>}
        <span class="grow" />
        {!member.is_self && <NudgeButton member={member} group={group} />}
      </div>
      {member.is_active && tasks ? (
        <>
          <p class="group-day num">
            <b>{day >= 1 ? `Day ${day}` : 'Starting soon'}</b>
            {day >= 1 && <span class="foot">{run === 1 ? '1-day run' : `${run}-day run`}</span>}
          </p>
          <Dots tasks={tasks} weekly={member.weekly_extra_done ?? false} />
        </>
      ) : (
        <p class="foot">Hasn’t started a challenge yet.</p>
      )}
    </li>
  )
}

const DOTS: [keyof MemberTasks, string][] = [
  ['water', 'Water'],
  ['outdoor_workout', 'Outdoor workout'],
  ['second_workout', 'Indoor or Outdoor'],
  ['reading', 'Reading'],
  ['diet', 'Diet'],
  ['no_junk', 'No junk or alcohol'],
  ['photo', 'Progress photo'],
]

function Dots({ tasks, weekly }: { tasks: MemberTasks; weekly: boolean }) {
  const say = (label: string, done: boolean) => `${label}: ${done ? 'done' : 'not done'}`
  return (
    <div class="group-dots">
      {DOTS.map(([key, label]) => (
        <span
          key={key}
          class={`group-dot ${tasks[key] ? 'on' : ''}`}
          role="img"
          title={say(label, tasks[key])}
          aria-label={say(label, tasks[key])}
        />
      ))}
      <span class="group-rule" />
      <svg
        class={`group-star ${weekly ? 'on' : ''}`}
        viewBox="0 0 24 24"
        role="img"
        aria-label={say('Weekly extra', weekly)}
      >
        <title>{say('Weekly extra', weekly)}</title>
        <path d="M12 2.8l2.8 5.9 6.4.9-4.6 4.5 1.1 6.4L12 17.4l-5.700 3.100 1.100-6.400L2.800 9.600l6.400-.9z" />
      </svg>
    </div>
  )
}

function NudgeButton({ member, group }: { member: GroupMember; group: string }) {
  const [busy, setBusy] = useState(false)
  const done = wasNudged(member.member_handle)
  return (
    <button
      type="button"
      class={`capsule group-nudge ${done ? 'done' : ''}`}
      disabled={done || busy}
      aria-label={`${done ? 'Nudged' : 'Nudge'} ${member.display_name}`}
      onClick={() => {
        setBusy(true)
        void nudge(group, member.member_handle).finally(() => setBusy(false))
      }}
    >
      {done ? <Icon name="check" size={15} /> : <span aria-hidden="true">👋</span>} {done ? 'Nudged' : 'Nudge'}
    </button>
  )
}
