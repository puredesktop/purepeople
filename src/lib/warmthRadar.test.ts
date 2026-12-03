import { describe, expect, it } from 'vitest'
import { emptyPeopleStore } from './contactsModel'
import {
  assessContactWarmth,
  buildWarmthRadar,
  generateCheckInDraft,
  isContactVip,
  logContactTouch,
  resolveExpectedCadence,
  setContactCadence,
  setContactVip,
} from './warmthRadar'
import type { ContactRecord, EncounterRecord, PeopleStore } from '../types'

const NOW = '2026-12-03T12:00:00.000Z'

function daysAgoIso(days: number): string {
  return new Date(Date.parse(NOW) - days * 86_400_000).toISOString()
}

function makeContact(overrides: Partial<ContactRecord> & { id: string; name: string }): ContactRecord {
  const email = overrides.emails?.[0] ?? `${overrides.id}@example.org`
  const lastSeenAt = overrides.lastSeenAt ?? daysAgoIso(5)
  return {
    emails: [email],
    sources: [{ app: 'mail', at: lastSeenAt }],
    firstSeenAt: daysAgoIso(120),
    lastSeenAt,
    seenCount: 4,
    updatedAt: lastSeenAt,
    ...overrides,
  }
}

describe('warmthRadar scoring & cadences', () => {
  it('resolves VIP status from explicit isVip flag and vip tag fallback', () => {
    const tagged = makeContact({ id: 'a', name: 'Tagged VIP', tags: ['Board', 'VIP'] })
    const explicitOff = makeContact({ id: 'b', name: 'Demoted', tags: ['vip'], isVip: false })
    const regular = makeContact({ id: 'c', name: 'Regular' })

    expect(isContactVip(tagged)).toBe(true)
    expect(isContactVip(explicitOff)).toBe(false)
    expect(isContactVip(regular)).toBe(false)
  })

  it('resolves cadences across custom, VIP default, customer default, and standard default', () => {
    const custom = makeContact({ id: 'a', name: 'A', isVip: true, cadenceDays: 14 })
    const vip = makeContact({ id: 'b', name: 'B', isVip: true })
    const customer = makeContact({
      id: 'c',
      name: 'C',
      customer: { status: 'Customer', nextAction: 'Send renewal' },
    })
    const inactiveCustomer = makeContact({
      id: 'd',
      name: 'D',
      customer: { status: 'Inactive' },
    })
    const regular = makeContact({ id: 'e', name: 'E' })

    expect(resolveExpectedCadence(custom)).toEqual({ days: 14, source: 'custom' })
    expect(resolveExpectedCadence(vip)).toEqual({ days: 30, source: 'vip-default' })
    expect(resolveExpectedCadence(customer)).toEqual({ days: 45, source: 'customer-default' })
    expect(resolveExpectedCadence(inactiveCustomer)).toEqual({ days: 90, source: 'default' })
    expect(resolveExpectedCadence(regular)).toEqual({ days: 90, source: 'default' })
  })

  it('scores recency monotonically from warm -> steady -> cooling -> cold and never hides overdue contacts behind frequency bonus', () => {
    const daysSeries = [0, 5, 14, 24, 30, 31, 47, 65, 120]
    const assessments = daysSeries.map(days =>
      assessContactWarmth(
        makeContact({
          id: `c-${days}`,
          name: `Contact ${days}`,
          isVip: true,
          cadenceDays: 30,
          seenCount: 80,
          lastSeenAt: daysAgoIso(days),
          sources: [{ app: 'mail', at: daysAgoIso(days) }],
        }),
        { now: NOW },
      ),
    )

    // Strictly non-increasing warmth score as days grow
    for (let i = 1; i < assessments.length; i += 1) {
      expect(assessments[i]!.warmthScore).toBeLessThanOrEqual(assessments[i - 1]!.warmthScore)
    }

    // Specific tier expectations
    expect(assessments[0]!.tier).toBe('warm') // 0d
    expect(assessments[1]!.tier).toBe('warm') // 5d
    expect(assessments[4]!.tier).toBe('steady') // 30d (on cadence limit)
    expect(assessments[5]!.tier).toBe('cooling') // 31d (1d overdue -> immediately cooling!)
    expect(assessments[5]!.isCoolingVip).toBe(true)
    expect(assessments[5]!.frequencyBonus).toBe(0)
    expect(assessments[6]!.tier).toBe('cooling') // 47d
    expect(assessments[6]!.decayReason).toBe('Last touched 47d ago · 30d VIP cadence (17d overdue)')
    expect(assessments[7]!.tier).toBe('cold') // 65d
    expect(assessments[7]!.isCoolingVip).toBe(true)
    expect(assessments[8]!.warmthScore).toBe(0)
  })

  it('incorporates cross-app encounters for latest touch recency and context', () => {
    const contact = makeContact({
      id: 'maya',
      name: 'Dr. Maya Lin',
      emails: ['maya.lin@meridianpress.org'],
      isVip: true,
      lastSeenAt: daysAgoIso(50),
      sources: [{ app: 'mail', at: daysAgoIso(50), context: 'Old email' }],
    })
    const encounters: EncounterRecord[] = [
      {
        id: 'enc-1',
        kind: 'meeting',
        sourceApp: 'calendar',
        subject: 'Q4 Editorial Advisory Call',
        at: daysAgoIso(4),
        emails: ['maya.lin@meridianpress.org'],
        count: 1,
      },
    ]

    const result = assessContactWarmth(contact, { now: NOW, encounters })
    expect(result.daysSinceLastTouch).toBe(4)
    expect(result.tier).toBe('warm')
    expect(result.isCoolingVip).toBe(false)
    expect(result.lastTouchContext).toBe('Q4 Editorial Advisory Call')
  })

  it('orders Cooling VIPs first, computes KPI summary, and filters accurately', () => {
    const store: PeopleStore = {
      ...emptyPeopleStore(NOW),
      contacts: [
        makeContact({ id: 'warm-reg', name: 'Warm Regular', lastSeenAt: daysAgoIso(3) }),
        makeContact({ id: 'cool-reg', name: 'Cooling Regular', cadenceDays: 30, lastSeenAt: daysAgoIso(42) }),
        makeContact({
          id: 'cool-vip',
          name: 'Cooling VIP',
          isVip: true,
          cadenceDays: 30,
          lastSeenAt: daysAgoIso(47),
        }),
        makeContact({
          id: 'cold-vip',
          name: 'Cold VIP',
          isVip: true,
          cadenceDays: 14,
          lastSeenAt: daysAgoIso(40),
        }),
        makeContact({
          id: 'warm-vip',
          name: 'Warm VIP',
          isVip: true,
          cadenceDays: 30,
          lastSeenAt: daysAgoIso(6),
        }),
      ],
    }

    const allRadar = buildWarmthRadar(store, { now: NOW, filter: 'all' })
    expect(allRadar.all[0]!.contact.id).toBe('cold-vip')
    expect(allRadar.all[1]!.contact.id).toBe('cool-vip')
    expect(allRadar.all[2]!.contact.id).toBe('cool-reg')
    expect(allRadar.summary.vipCount).toBe(3)
    expect(allRadar.summary.coolingVipCount).toBe(2)
    expect(allRadar.summary.coolingCount).toBe(2) // cool-vip + cool-reg
    expect(allRadar.summary.coldCount).toBe(1) // cold-vip
    expect(allRadar.summary.warmCount).toBe(2)
    expect(allRadar.summary.averageWarmth).toBeGreaterThan(0)

    const onlyCoolingVips = buildWarmthRadar(store, { now: NOW, filter: 'cooling_vips' })
    expect(onlyCoolingVips.filtered.map(item => item.contact.id)).toEqual(['cold-vip', 'cool-vip'])

    const onlyWarm = buildWarmthRadar(store, { now: NOW, filter: 'warm' })
    expect(onlyWarm.filtered.map(item => item.contact.id)).toContain('warm-vip')
    expect(onlyWarm.filtered.map(item => item.contact.id)).toContain('warm-reg')

    const searched = buildWarmthRadar(store, { now: NOW, filter: 'all', query: 'cooling vip' })
    expect(searched.filtered.map(item => item.contact.id)).toEqual(['cool-vip'])
  })
})

describe('check-in draft generation & store mutations', () => {
  it('generates personalized local drafts referencing first name (stripping honorific), org, and last touch context', () => {
    const contact = makeContact({
      id: 'maya',
      name: 'Dr. Maya Lin',
      org: 'Meridian Press',
      title: 'VP of Editorial Operations',
      isVip: true,
      cadenceDays: 30,
      lastSeenAt: daysAgoIso(47),
      sources: [{ app: 'mail', at: daysAgoIso(47), context: 'Autumn Monograph Series' }],
    })
    const assessment = assessContactWarmth(contact, { now: NOW })

    const warmDraft = generateCheckInDraft(assessment, { tone: 'warm', now: NOW })
    expect(warmDraft.to).toEqual({ name: 'Dr. Maya Lin', email: 'maya@example.org' })
    expect(warmDraft.subject).toContain('Autumn Monograph Series')
    expect(warmDraft.body).toContain('Hi Maya,')
    expect(warmDraft.body).toContain('Meridian Press')
    expect(warmDraft.body).toContain('Autumn Monograph Series')

    const conciseDraft = generateCheckInDraft(assessment, { tone: 'concise', now: NOW })
    expect(conciseDraft.body).toContain('15 minutes')

    const execDraft = generateCheckInDraft(assessment, { tone: 'executive', now: NOW })
    expect(execDraft.subject).toContain('Meridian Press')
    expect(execDraft.body).toContain('priorities for the quarter')
  })

  it('toggles VIP, adjusts cadence, and logs a touch while preserving structural sharing on untouched rows', () => {
    const alice = makeContact({ id: 'alice', name: 'Alice', lastSeenAt: daysAgoIso(50), isVip: false })
    const bob = makeContact({ id: 'bob', name: 'Bob', lastSeenAt: daysAgoIso(10) })
    const store: PeopleStore = { ...emptyPeopleStore(NOW), contacts: [alice, bob] }

    const s1 = setContactVip(store, 'alice', true, NOW)
    expect(s1.contacts[0]!.isVip).toBe(true)
    expect(s1.contacts[1]).toBe(bob) // structural sharing preserved

    const s2 = setContactCadence(s1, 'alice', 14, NOW)
    expect(s2.contacts[0]!.cadenceDays).toBe(14)
    expect(s2.contacts[1]).toBe(bob)

    const s3 = logContactTouch(s2, 'alice', 'Coffee catch-up', NOW)
    expect(s3.contacts[0]!.lastSeenAt).toBe(NOW)
    expect(s3.contacts[0]!.seenCount).toBe(alice.seenCount + 1)
    expect(s3.contacts[0]!.sources[0]).toEqual({ app: 'user', at: NOW, context: 'Coffee catch-up' })
    expect(s3.contacts[1]).toBe(bob)

    const refreshed = assessContactWarmth(s3.contacts[0]!, { now: NOW })
    expect(refreshed.tier).toBe('warm')
    expect(refreshed.daysSinceLastTouch).toBe(0)
  })

  it('ignores non-interaction source stamps (signature-enrichment, agent, ordinary user edits) so warmth does not falsely reset', () => {
    const coldContact = makeContact({
      id: 'cold-vip',
      name: 'Cold VIP',
      isVip: true,
      cadenceDays: 30,
      lastSeenAt: daysAgoIso(65),
      sources: [
        { app: 'signature-enrichment', at: NOW, context: 'Enriched from email signature' },
        { app: 'user', at: NOW }, // ordinary profile edit without touch context
        { app: 'agent', at: NOW },
        { app: 'mail', at: daysAgoIso(65), context: 'Autumn planning' },
      ],
    })
    const assessed = assessContactWarmth(coldContact, { now: NOW })
    expect(assessed.daysSinceLastTouch).toBe(65)
    expect(assessed.tier).toBe('cold')
    expect(assessed.isCoolingVip).toBe(true)
    expect(assessed.lastTouchContext).toBe('Autumn planning')
  })

  it('never leaks internal customer.nextAction reminders into recipient-facing check-in drafts', () => {
    const contact = makeContact({
      id: 'lead',
      name: 'Taylor Brooks',
      org: 'Example Press',
      lastSeenAt: daysAgoIso(52),
      sources: [{ app: 'mail', at: daysAgoIso(52) }],
      customer: {
        status: 'Lead',
        nextAction: 'Ask finance for bottom-line pricing before call',
      },
    })
    const assessed = assessContactWarmth(contact, { now: NOW })
    expect(assessed.lastTouchContext).toBeUndefined()
    const draft = generateCheckInDraft(assessed, { tone: 'warm', now: NOW })
    expect(draft.subject).not.toContain('bottom-line pricing')
    expect(draft.body).not.toContain('bottom-line pricing')
  })

  it('ignores CSV import lastSeenAt timestamps when real interaction sources exist', () => {
    const importedToday = makeContact({
      id: 'csv-contact',
      name: 'CSV Overdue VIP',
      isVip: true,
      cadenceDays: 30,
      lastSeenAt: NOW, // stamped by a metadata-only CSV import
      sources: [
        { app: 'import', at: NOW },
        { app: 'mail', at: daysAgoIso(52), context: 'Editorial review' },
      ],
    })
    const assessed = assessContactWarmth(importedToday, { now: NOW })
    expect(assessed.daysSinceLastTouch).toBe(52)
    expect(assessed.tier).toBe('cooling')
    expect(assessed.isCoolingVip).toBe(true)
  })
})
