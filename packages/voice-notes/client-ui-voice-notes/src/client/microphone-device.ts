/** Browser microphone preference shared by every voice control. */
import { createLocalSnapshotStore } from './local-store.ts'

/** The input device the user picked; an empty id follows the system default. */
export interface MicrophoneDevice {
  readonly id: string
  readonly label: string
  readonly groupId: string
}

/** Create the shared preference store (remembered device survives reloads). */
export function createMicrophoneDeviceStore() {
  let remembered = ''
  try { remembered = window.localStorage.getItem('vn-mic-device') ?? '' } catch { /* storage unavailable */ }
  return createLocalSnapshotStore<MicrophoneDevice>({ id: remembered, label: '', groupId: '' })
}
