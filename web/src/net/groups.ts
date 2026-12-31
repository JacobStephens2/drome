import { signal } from '@preact/signals'
export interface GroupSummary { id: string; name: string }
export interface ReceivedNudge { fromDisplayName: string; groupName: string }
export const myGroups = signal<GroupSummary[]>([])
export const receivedNudges = signal<ReceivedNudge[]>([])
export function dismissNudge(_nudge: ReceivedNudge): void {}
