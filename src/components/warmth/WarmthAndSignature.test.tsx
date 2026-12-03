import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeopleShell } from '../PeopleShell'
import { emptyPeopleStore } from '../../lib/contactsModel'
import type { PeopleStore, PeopleUpdate } from '../../types'

const bridgeMocks = vi.hoisted(() => ({
  copyText: vi.fn(async () => true),
  queueCheckInDraftOutbox: vi.fn(async (input: { contactId: string; to: { name: string; email: string }; subject: string; body: string }) => ({
    id: 'draft_1',
    ...input,
    queuedAt: '2026-12-03T12:00:00.000Z',
    delivery: 'local-outbox' as const,
  })),
  readCheckInDraftOutbox: vi.fn(() => []),
}))

vi.mock('@purescience/platform-ui/bridge/react/heldCommand', () => ({ useHeldCommand: () => {} }))
vi.mock('@purescience/platform-ui/bridge/react/usePlatformAgentTools', () => ({ usePlatformAgentTools: () => {} }))
vi.mock('../../lib/peopleBridge', () => ({
  askDrawer: vi.fn(),
  clearOpenRecordContext: vi.fn(async () => {}),
  copyText: bridgeMocks.copyText,
  isStandaloneDevMode: () => true,
  openListInOutreach: vi.fn(async () => false),
  publishOpenRecordContext: vi.fn(async () => {}),
  queueCheckInDraftOutbox: bridgeMocks.queueCheckInDraftOutbox,
  readCheckInDraftOutbox: bridgeMocks.readCheckInDraftOutbox,
  removeCheckInDraftOutbox: vi.fn(() => []),
  retryCheckInDraftToPureMail: vi.fn(async () => null),
  requestMailCompose: vi.fn(async () => {}),
  saveTextFileAs: vi.fn(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}

function seedStore(): PeopleStore {
  return {
    ...emptyPeopleStore(),
    contacts: [
      {
        id: 'maya.lin@meridianpress.org',
        name: 'Maya Lin',
        emails: ['maya.lin@meridianpress.org'],
        org: 'Meridian Publishing',
        isVip: true,
        cadenceDays: 30,
        lockedFields: ['org'],
        sources: [{ app: 'mail', at: daysAgo(47), context: 'Editorial summit follow-up' }],
        firstSeenAt: daysAgo(180),
        lastSeenAt: daysAgo(47),
        seenCount: 12,
        updatedAt: daysAgo(47),
      },
      {
        id: 'elena@openpress.org',
        name: 'Elena Rostova',
        emails: ['elena@openpress.org'],
        org: 'OpenPress',
        title: 'Managing Director',
        isVip: true,
        cadenceDays: 30,
        sources: [{ app: 'calendar', at: daysAgo(5), context: 'Weekly sync' }],
        firstSeenAt: daysAgo(90),
        lastSeenAt: daysAgo(5),
        seenCount: 9,
        updatedAt: daysAgo(5),
      },
    ],
  }
}

let host: HTMLDivElement
let root: Root

const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => {
    element!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

const byText = (selector: string, needle: string) =>
  [...host.querySelectorAll<HTMLElement>(selector)].find(el =>
    el.textContent?.trim().includes(needle),
  )

const byExactText = (selector: string, exact: string) =>
  [...host.querySelectorAll<HTMLElement>(selector)].find(el =>
    el.textContent?.trim() === exact,
  )

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  bridgeMocks.copyText.mockClear()
  bridgeMocks.queueCheckInDraftOutbox.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('Warmth Radar & Signature Enrich UI flows', () => {
  it('opens Warmth Radar, flags cooling VIP, drafts a local check-in, queues to outbox, and logs a touch', async () => {
    let state = seedStore()
    const render = async () => {
      await act(async () => {
        root.render(<PeopleShell store={state} update={update} />)
      })
    }
    const update: PeopleUpdate = async updater => {
      state = updater(state)
      await render()
      return state
    }

    await render()

    // Switch to Warmth tab
    await click(byText('[role="tab"]', 'Warmth'))
    expect(host.textContent).toContain('Warmth Radar')
    expect(host.textContent).toContain('Cooling VIP')
    expect(host.textContent).toContain('30d VIP cadence')

    // Filter to Cooling VIPs
    await click(byText('button', 'Cooling VIPs'))
    const rows = host.querySelectorAll('[role="listitem"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toContain('Maya Lin')

    // Open 1-Click Check-In Draft modal
    await click(byText('button', 'Draft Check-In'))
    const dialog = host.querySelector('[role="dialog"][aria-label*="Check-in draft for Maya Lin"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('Local draft only')

    // Queue to PureMail Draft Outbox (never sends automatically)
    await click(byText('[role="dialog"] button', 'Queue to PureMail Draft Outbox'))
    expect(bridgeMocks.queueCheckInDraftOutbox).toHaveBeenCalledTimes(1)
    expect(dialog!.textContent).toContain('PureMail Draft Outbox')

    // Log Touch refreshes warmth
    await click(byText('[role="dialog"] button', 'Log Touch'))
    expect(state.contacts.find(c => c.id === 'maya.lin@meridianpress.org')!.seenCount).toBe(13)
  })

  it('opens Signature Enrich modal, respects lockedFields, applies selected enrichments, and supports full Undo', async () => {
    let state = seedStore()
    const render = async () => {
      await act(async () => {
        root.render(<PeopleShell store={state} update={update} />)
      })
    }
    const update: PeopleUpdate = async updater => {
      state = updater(state)
      await render()
      return state
    }

    await render()

    // Select Maya Lin and open Signature Enrich from Contact Detail header
    await click(byExactText('div', 'Maya Lin'))
    await click(byExactText('[role="button"]', 'Signature Enrich'))

    const modal = host.querySelector('[role="dialog"][aria-label="Local Email Signature Enrichment"]')
    expect(modal).toBeTruthy()

    // Load sample signature preset for Maya Lin
    await click(byText('[role="dialog"] button', 'Editorial VP (Meridian Press)'))

    // Org is locked and protected; title/phone/links/location are ready
    expect(modal!.textContent).toContain('Locked — skipped unless unlocked')
    expect(modal!.textContent).toContain('VP of Editorial Operations')
    expect(modal!.textContent).toContain('San Francisco, CA')

    // Apply selected unlocked fields
    await click(byText('[role="dialog"] button', 'Apply'))

    const updatedMaya = state.contacts.find(c => c.id === 'maya.lin@meridianpress.org')!
    expect(updatedMaya.org).toBe('Meridian Publishing') // lockedField untouched!
    expect(updatedMaya.title).toBe('VP of Editorial Operations')
    expect(updatedMaya.location).toBe('San Francisco, CA')
    expect(updatedMaya.phones).toEqual(['+1 (415) 555-0192'])

    // Click Undo Enrichment and confirm complete restoration
    await click(byText('[role="dialog"] button', 'Undo Enrichment'))
    const restoredMaya = state.contacts.find(c => c.id === 'maya.lin@meridianpress.org')!
    expect(restoredMaya.title).toBeUndefined()
    expect(restoredMaya.location).toBeUndefined()
    expect(restoredMaya.phones).toBeUndefined()
  })
})
