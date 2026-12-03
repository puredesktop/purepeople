// The single bridge surface for PurePeople. Components never call
// `bridge.call` directly; every shell capability this app uses is a named
// helper here, and method names always come from `PLATFORM_BRIDGE_METHODS`.
import { bridge } from '@purescience/platform-ui/bridge/client'
import {
  clearPlatformContext,
  publishContext,
} from '@purescience/platform-ui/bridge/context'
import { PLATFORM_BRIDGE_METHODS } from '@purescience/platform-ui/bridge/methods'
import type { PeopleStore } from '../types'
import { normalizePeopleStore } from './contactsModel'
import {
  serializeOpenRecordContext,
  type OpenRecordContext,
} from './openRecordContext'

export { bridge }

export function isStandaloneDevMode(): boolean {
  return import.meta.env.DEV && window.parent === window
}

const STANDALONE_STORE_KEY = 'purepeople.store.v1'

export function readStandaloneStore(): PeopleStore {
  const raw = window.localStorage.getItem(STANDALONE_STORE_KEY)
  return normalizePeopleStore(raw ? JSON.parse(raw) : null)
}

export function writeStandaloneStore(store: PeopleStore): void {
  window.localStorage.setItem(STANDALONE_STORE_KEY, JSON.stringify(store))
}

export async function publishOpenRecordContext(
  context: OpenRecordContext,
): Promise<void> {
  if (isStandaloneDevMode()) return
  await publishContext({
    attachments: [
      {
        type: 'file',
        mimeType: 'application/json',
        name: `PurePeople open ${context.kind}.json`,
        source: {
          type: 'data',
          encoding: 'text',
          data: serializeOpenRecordContext(context),
        },
      },
    ],
  })
}

export async function clearOpenRecordContext(): Promise<void> {
  if (isStandaloneDevMode()) return
  await clearPlatformContext()
}

/**
 * Save text to a user-chosen file via the native save dialog. Returns the
 * chosen path, or null when cancelled/unavailable (standalone dev falls
 * back to a browser download).
 */
export async function saveTextFileAs(
  defaultName: string,
  content: string,
): Promise<string | null> {
  if (isStandaloneDevMode()) {
    const url = URL.createObjectURL(
      new Blob([content], { type: 'text/csv;charset=utf-8' }),
    )
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = defaultName
    anchor.click()
    URL.revokeObjectURL(url)
    return defaultName
  }
  const result = (await bridge.call(PLATFORM_BRIDGE_METHODS.DIALOG_SAVE_FILE, [
    {
      defaultName,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    },
  ])) as { path?: string | null } | null
  const path = result?.path ?? null
  if (!path) return null
  await bridge.call(PLATFORM_BRIDGE_METHODS.FS_WRITE, [path, content])
  return path
}

/**
 * Queue a "start an email to these people" intent in PureMail's storage
 * (the calendar-invite-intents pattern in reverse) and front the mail
 * app. PureMail sweeps the file and opens a compose with To prefilled.
 */
const MAIL_APP_SLUG = 'mail'
const COMPOSE_INTENTS_FILE = 'compose-intents.json'

export interface MailComposeDraftPayload {
  subject?: string
  body?: string
}

export interface QueuedCheckInDraft {
  id: string
  contactId: string
  to: { name: string; email: string }
  subject: string
  body: string
  queuedAt: string
  delivery: 'puremail-intent' | 'local-outbox' | 'local-outbox-deferred'
}

const DRAFT_OUTBOX_KEY = 'purepeople.checkin-draft-outbox.v1'

export function readCheckInDraftOutbox(): QueuedCheckInDraft[] {
  try {
    const raw = window.localStorage.getItem(DRAFT_OUTBOX_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function removeCheckInDraftOutbox(id: string): QueuedCheckInDraft[] {
  const next = readCheckInDraftOutbox().filter(item => item.id !== id)
  try {
    window.localStorage.setItem(DRAFT_OUTBOX_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota / privacy mode errors in non-persistent frames.
  }
  return next
}

function hasPendingRichDraft(entries: Record<string, unknown> | undefined): boolean {
  if (!entries) return false
  return Object.values(entries).some(raw => {
    if (!raw || typeof raw !== 'object') return false
    const entry = raw as { subject?: unknown; body?: unknown }
    return Boolean(
      (typeof entry.subject === 'string' && entry.subject.trim()) ||
        (typeof entry.body === 'string' && entry.body.trim()),
    )
  })
}

export async function requestMailCompose(
  recipients: { name: string; email: string }[],
): Promise<void> {
  if (isStandaloneDevMode() || recipients.length === 0) return
  const { appSlug } = await bridge.waitForReady()
  const id = `people_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  // One shared file, which Mail and other copies also write: if it changed since the read, nothing is written and this reads again.
  for (let attempt = 0; ; attempt++) {
    const existing = (await bridge.call(
      PLATFORM_BRIDGE_METHODS.STORAGE_READ_JSON,
      [{ appSlug: MAIL_APP_SLUG, fileName: COMPOSE_INTENTS_FILE }],
    )) as { value?: { entries?: Record<string, unknown> }; version?: string | null } | null
    if (hasPendingRichDraft(existing?.value?.entries)) {
      throw new Error('A personalized draft is still waiting in PureMail. Open or clear it in PureMail before starting another email.')
    }
    const entries = {
      ...(existing?.value?.entries ?? {}),
      [id]: { id, at: new Date().toISOString(), from: appSlug, to: recipients },
    }
    const written = (await bridge.call(PLATFORM_BRIDGE_METHODS.STORAGE_WRITE_JSON, [
      {
        appSlug: MAIL_APP_SLUG,
        fileName: COMPOSE_INTENTS_FILE,
        value: { entries },
        ...(existing?.version !== undefined ? { ifMatch: existing.version } : {}),
      },
    ])) as { conflict?: boolean } | null
    if (!written?.conflict) break
    if (attempt >= 4) throw new Error('The email could not be started: PureMail kept changing its file. Try again.')
  }
  await bridge.call(PLATFORM_BRIDGE_METHODS.WORKSPACE_OPEN_APP, [
    { appSlug: MAIL_APP_SLUG, resourceId: `compose/${id}` },
  ])
}

/**
 * Write a personalized single-recipient check-in draft to PureMail's compose
 * intent file ONLY when no other unconsumed compose intent is pending.
 * PureMail merges all pending entries in compose-intents.json into a single
 * draft's To list, so refusing to append when another entry is pending
 * guarantees recipients from separate check-ins are never combined.
 */
async function tryWriteIsolatedCheckInComposeIntent(
  recipient: { name: string; email: string },
  draft: MailComposeDraftPayload,
): Promise<boolean> {
  if (isStandaloneDevMode() || !recipient.email.trim()) return false
  const { appSlug } = await bridge.waitForReady()
  const id = `people_checkin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  for (let attempt = 0; ; attempt++) {
    const existing = (await bridge.call(
      PLATFORM_BRIDGE_METHODS.STORAGE_READ_JSON,
      [{ appSlug: MAIL_APP_SLUG, fileName: COMPOSE_INTENTS_FILE }],
    )) as { value?: { entries?: Record<string, unknown> }; version?: string | null } | null
    const pendingEntries = existing?.value?.entries ?? {}
    if (Object.keys(pendingEntries).length > 0) {
      return false
    }
    const entries = {
      [id]: {
        id,
        at: new Date().toISOString(),
        from: appSlug,
        to: [recipient],
        ...(draft.subject ? { subject: draft.subject } : {}),
        ...(draft.body ? { body: draft.body } : {}),
      },
    }
    const written = (await bridge.call(PLATFORM_BRIDGE_METHODS.STORAGE_WRITE_JSON, [
      {
        appSlug: MAIL_APP_SLUG,
        fileName: COMPOSE_INTENTS_FILE,
        value: { entries },
        ...(existing?.version !== undefined ? { ifMatch: existing.version } : {}),
      },
    ])) as { conflict?: boolean } | null
    if (!written?.conflict) break
    if (attempt >= 4) return false
  }
  await bridge.call(PLATFORM_BRIDGE_METHODS.WORKSPACE_OPEN_APP, [
    { appSlug: MAIL_APP_SLUG, resourceId: `compose/${id}` },
  ])
  return true
}

/**
 * Queue a check-in draft to PureMail's compose outbox (desktop) or local-only
 * draft outbox (standalone dev or when another PureMail compose intent is
 * still unconsumed). Never silently sends an email and never merges recipients
 * across separate personalized drafts.
 */
export async function queueCheckInDraftOutbox(input: {
  contactId: string
  to: { name: string; email: string }
  subject: string
  body: string
}): Promise<QueuedCheckInDraft> {
  const queuedAt = new Date().toISOString()
  const id = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let delivery: QueuedCheckInDraft['delivery'] = 'local-outbox'
  if (!isStandaloneDevMode() && input.to.email.trim()) {
    const handedOff = await tryWriteIsolatedCheckInComposeIntent(input.to, {
      subject: input.subject,
      body: input.body,
    })
    delivery = handedOff ? 'puremail-intent' : 'local-outbox-deferred'
  }
  const entry: QueuedCheckInDraft = {
    id,
    contactId: input.contactId,
    to: input.to,
    subject: input.subject,
    body: input.body,
    queuedAt,
    delivery,
  }
  try {
    const existing = readCheckInDraftOutbox()
    window.localStorage.setItem(DRAFT_OUTBOX_KEY, JSON.stringify([entry, ...existing].slice(0, 50)))
  } catch {
    // Ignore storage quota / privacy mode errors in non-persistent frames.
  }
  return entry
}

/** Retry handing a previously deferred local check-in draft to PureMail once PureMail's queue is clear. */
export async function retryCheckInDraftToPureMail(
  id: string,
): Promise<QueuedCheckInDraft | null> {
  const existing = readCheckInDraftOutbox()
  const target = existing.find(item => item.id === id)
  if (!target) return null
  if (isStandaloneDevMode() || !target.to.email.trim()) return target
  const handedOff = await tryWriteIsolatedCheckInComposeIntent(target.to, {
    subject: target.subject,
    body: target.body,
  })
  const updated: QueuedCheckInDraft = {
    ...target,
    delivery: handedOff ? 'puremail-intent' : 'local-outbox-deferred',
  }
  try {
    window.localStorage.setItem(
      DRAFT_OUTBOX_KEY,
      JSON.stringify(existing.map(item => (item.id === id ? updated : item))),
    )
  } catch {
    // Ignore storage quota / privacy mode errors in non-persistent frames.
  }
  return updated
}

/**
 * Open a list in PureOutreach, which brings its people in to be worked. False when PureOutreach is not on this desktop.
 */
export async function openListInOutreach(listId: string): Promise<boolean> {
  if (isStandaloneDevMode()) return false
  try {
    await bridge.call(PLATFORM_BRIDGE_METHODS.WORKSPACE_OPEN_APP, [
      { appSlug: 'outreach', resourceId: `people-list/${encodeURIComponent(listId)}` },
    ])
    return true
  } catch (error) {
    console.error('[purepeople] could not open PureOutreach', error)
    return false
  }
}

/**
 * Hand a request to the drawer's assistant as a message in this app's
 * conversation, then show the drawer. PurePeople never calls a model; the
 * assistant reads the people with its own tools. False when the shell
 * cannot take a message, so the caller can only open the drawer.
 */
export async function askDrawer(content: string): Promise<boolean> {
  if (isStandaloneDevMode()) return false
  try {
    const { appSlug } = await bridge.waitForReady()
    const snapshot = await bridge.call<{ id?: string; sessionId?: string }>(PLATFORM_BRIDGE_METHODS.ASSISTANTS_SESSIONS_OPEN, [appSlug])
    const sessionId = snapshot?.id ?? snapshot?.sessionId ?? null
    if (!sessionId) return false
    await bridge.call(PLATFORM_BRIDGE_METHODS.WORKSPACE_UPDATE_CURRENT_TAB, [{ sessionId }]).catch(() => undefined)
    await bridge.call(PLATFORM_BRIDGE_METHODS.ASSISTANTS_MESSAGES_SEND, [{ id: sessionId, input: { content } }])
    await bridge.call(PLATFORM_BRIDGE_METHODS.WORKSPACE_TOGGLE_AGENT_DRAWER, [{ open: true }]).catch(() => undefined)
    return true
  } catch (error) {
    console.error('[purepeople] could not hand the request to the assistant', error)
    return false
  }
}

/** Put text on the clipboard through the shell (a frame's own clipboard access can be blocked). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (isStandaloneDevMode()) { await navigator.clipboard.writeText(text); return true }
    const result = await bridge.call<{ ok: boolean }>(PLATFORM_BRIDGE_METHODS.CLIPBOARD_WRITE, [text])
    return result?.ok !== false
  } catch (error) {
    console.error('[purepeople] could not copy', error)
    return false
  }
}
