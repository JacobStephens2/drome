// The running app: ios/Drome/RootView.swift in the browser. Tabs, the sheets
// off the day board, the moments, and the alerts that must never be missed.

import { signal } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import type { ShareCardData } from './core/types'
import { flOz } from './core/types'
import * as model from './model'
import { conflictNotice, onForeground } from './net/account'
import { dismissNudge, inAnyGroup, receivedNudges } from './net/groups'
import { AccountSheetHost } from './views/Account'
import { takeWaterShortcut } from './route'
import { Icon, type IconName } from './ui/Icon'
import { Dialog } from './ui/Sheet'
import { CompletionMoment, WeeklyMoment } from './views/CompletionMoment'
import { DayBoard } from './views/DayBoard'
import { DayEditSheet } from './views/DayEditSheet'
import { GroupsHost, GroupsView } from './views/Groups'
import { HistoryView } from './views/History'
import { InstallAfterFirstDay } from './views/Install'
import { AccountAlert, KeepSafeHost, KeepSafeOffer, NoticeToast, offering } from './views/KeepSafe'
import { PassReturnHost, resumePass } from './views/Pass'
import { PhotoSheet } from './views/Photo'
import { ReadingSheet } from './views/Reading'
import { SettingsView } from './views/Settings'
import { ShareCardSheet } from './views/ShareCard'
import { WaterSheet } from './views/Water'
import { WorkoutSheet } from './views/Workout'

export type Tab = 'today' | 'history' | 'groups' | 'settings'
export type TodaySheet =
  | { name: 'water' | 'workouts' | 'reading' | 'photo' | 'yesterday' }
  | { name: 'share'; data: ShareCardData }

export const tab = signal<Tab>('today')
export const sheet = signal<TodaySheet | null>(null)

const closeSheet = () => (sheet.value = null)

export function shareToday(): void {
  const date = model.today.value?.date
  if (!date) return
  try {
    sheet.value = { name: 'share', data: model.shareCard(date) }
  } catch (error) {
    model.report(error)
  }
}

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'today', label: 'Today', icon: 'sun' },
  { id: 'history', label: 'History', icon: 'calendar' },
  { id: 'groups', label: 'Groups', icon: 'people' },
  { id: 'settings', label: 'Settings', icon: 'gear' },
]

export function App() {
  const inGroup = inAnyGroup.value
  const current = tab.value === 'groups' && !inGroup ? 'today' : tab.value

  // Days roll over and other tabs log while this one is in the background.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== 'visible') return
      void model.openStore().catchUp()
      model.refresh()
      onForeground()
    }
    // By the Back button, the page may be the very one that was left.
    const shown = (event: PageTransitionEvent) => event.persisted && back()
    document.addEventListener('visibilitychange', back)
    addEventListener('pageshow', shown)
    const minute = setInterval(() => document.visibilityState === 'visible' && model.refresh(), 60_000)
    return () => {
      document.removeEventListener('visibilitychange', back)
      removeEventListener('pageshow', shown)
      clearInterval(minute)
    }
  }, [])

  // Back from paying for the group: straight to that group.
  useEffect(() => {
    if (resumePass()) tab.value = 'groups'
  }, [])

  // Long-pressing the Home Screen icon offers Water, also while Drome is open.
  useEffect(() => {
    const water = () => {
      if (!takeWaterShortcut() || model.startsInDays.value > 0 || model.isOver.value) return
      tab.value = 'today'
      sheet.value = { name: 'water' }
    }
    water()
    addEventListener('hashchange', water)
    return () => removeEventListener('hashchange', water)
  }, [])

  // A completing log can land while its sheet is up. The moment takes over.
  const completion = model.pendingCompletion.value
  useEffect(() => {
    if (completion) closeSheet()
  }, [completion])
  useEffect(() => window.scrollTo(0, 0), [current])

  return (
    <>
      <main class="screen" id="main">
        {current === 'today' && (
          <>
            <DayBoard />
            <KeepSafeOffer />
            {!offering.value && <InstallAfterFirstDay />}
          </>
        )}
        {current === 'history' && <HistoryView />}
        {current === 'groups' && <GroupsView />}
        {current === 'settings' && <SettingsView />}
      </main>
      <nav class="tabs" aria-label="Main">
        <div role="tablist">
          {TABS.filter((t) => t.id !== 'groups' || inGroup).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={current === t.id}
              onClick={() => (tab.value = t.id)}
            >
              <Icon name={t.icon} />
              {t.label}
            </button>
          ))}
        </div>
      </nav>
      <TodaySheets />
      <AccountSheetHost />
      <GroupsHost />
      <KeepSafeHost />
      <PassReturnHost />
      {completion ? (
        <CompletionMoment {...completion} onDismiss={() => (model.pendingCompletion.value = null)} />
      ) : (
        model.pendingWeekly.value && (
          <WeeklyMoment {...model.pendingWeekly.value} onDismiss={() => (model.pendingWeekly.value = null)} />
        )
      )}
      <Alerts />
      <NudgeBanner />
    </>
  )
}

function TodaySheets() {
  const open = sheet.value
  if (!open) return null
  switch (open.name) {
    case 'water':
      return <WaterSheet onClose={closeSheet} />
    case 'workouts':
      return <WorkoutSheet onClose={closeSheet} />
    case 'reading':
      return <ReadingSheet onClose={closeSheet} />
    case 'photo':
      return <PhotoSheet onClose={closeSheet} />
    case 'yesterday':
      return <DayEditSheet date={model.yesterdayDate()!} onClose={closeSheet} />
    case 'share':
      return <ShareCardSheet data={open.data} onClose={closeSheet} />
  }
}

/** Alerts over everything, one at a time. */
export function Alerts() {
  const error = model.lastError.value
  if (error)
    return (
      <Dialog
        title="That didn’t save"
        message={error}
        actions={[{ label: 'OK', run: () => (model.lastError.value = null), kind: 'primary' }]}
      />
    )
  const chug = model.pendingChug.value
  if (chug) {
    const oz = (ml: number) => Math.round(flOz(ml))
    const limit = oz(chug.threshold_ml)
    return (
      <Dialog
        title={`Over ${limit} oz in an hour`}
        message={`You’ve logged ${oz(chug.trailing_60min_ml)} oz in the last hour; ${oz(chug.add_ml)} oz more puts you past about ${limit} oz within an hour. Kidneys process roughly 27–34 oz an hour — it counts just the same in a while.`}
        actions={[
          { label: 'Log anyway', run: () => void model.confirmPendingWater() },
          { label: 'Wait', run: model.cancelPendingWater, kind: 'primary' },
        ]}
      />
    )
  }
  if (conflictNotice.value)
    return (
      <Dialog
        title="Your challenge changed"
        message="Your account already had an active challenge, so this browser adopted it. Nothing was lost — the challenge that was here is archived, with its days kept."
        actions={[{ label: 'OK', run: () => (conflictNotice.value = false), kind: 'primary' }]}
      />
    )
  return <AccountAlert />
}

/** Quiet and dismissible, and never over a celebration. */
function NudgeBanner() {
  const nudge = receivedNudges.value[0]
  if (model.pendingCompletion.value || model.pendingWeekly.value) return null
  if (!nudge) return <NoticeToast />
  return (
    <div class="nudge" role="status">
      <div class="grow">
        <strong>{nudge.fromDisplayName} nudged you 👋</strong>
        <div class="foot">in {nudge.groupName}</div>
      </div>
      <button type="button" class="icon-btn" aria-label="Dismiss nudge" onClick={() => dismissNudge(nudge)}>
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}
