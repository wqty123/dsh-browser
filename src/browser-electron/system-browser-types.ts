import type { HeadlessMode as SettingsHeadlessMode } from '../browser/settings.ts'

/** Whether a launched browser gets a window; the settings contract owns the vocabulary. */
export type HeadlessMode = SettingsHeadlessMode
