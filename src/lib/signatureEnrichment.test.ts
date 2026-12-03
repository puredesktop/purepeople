import { describe, expect, it } from 'vitest'
import { emptyPeopleStore, upsertContact } from './contactsModel'
import {
  applySignatureEnrichment,
  computeSignatureDiff,
  lockContactField,
  matchContactForSignature,
  parseEmailSignature,
  undoSignatureEnrichment,
  unlockContactField,
} from './signatureEnrichment'
import type { ContactRecord } from '../types'

describe('parseEmailSignature', () => {
  it('parses the canonical multi-line signature with title, org, phone, email, website, LinkedIn, and city', () => {
    const raw = [
      'Best,',
      'Dr. Maya Lin',
      'VP of Editorial Operations, Meridian Press',
      '+1 (415) 555-0192 | maya.lin@meridianpress.org',
      'https://meridianpress.org | LinkedIn: linkedin.com/in/mayalin',
      'San Francisco, CA',
    ].join('\n')

    const parsed = parseEmailSignature(raw)
    expect(parsed.fullName).toBe('Dr. Maya Lin')
    expect(parsed.title).toBe('VP of Editorial Operations')
    expect(parsed.organization).toBe('Meridian Press')
    expect(parsed.emails).toEqual(['maya.lin@meridianpress.org'])
    expect(parsed.phones).toEqual(['+1 (415) 555-0192'])
    expect(parsed.websites).toEqual([{ label: 'meridianpress.org', url: 'https://meridianpress.org' }])
    expect(parsed.socialLinks).toEqual([
      { label: 'LinkedIn', url: 'https://linkedin.com/in/mayalin' },
    ])
    expect(parsed.location).toBe('San Francisco, CA')
  })

  it('parses pronouns, UK phone, labeled X handle, bare GitHub domain, and international city', () => {
    const raw = [
      'Warm regards,',
      'Sarah Chen, PhD (she/her)',
      'Director of Research | Northstar Labs',
      'M: +44 20 7946 0958 · E: sarah.chen@northstarlabs.org',
      'github.com/sarahchen | X: @sarahchen_ai | https://northstarlabs.org',
      'London, UK',
    ].join('\n')

    const parsed = parseEmailSignature(raw)
    expect(parsed.fullName).toBe('Sarah Chen, PhD')
    expect(parsed.title).toBe('Director of Research')
    expect(parsed.organization).toBe('Northstar Labs')
    expect(parsed.emails).toEqual(['sarah.chen@northstarlabs.org'])
    expect(parsed.phones).toEqual(['+44 20 7946 0958'])
    expect(parsed.websites).toEqual([
      { label: 'northstarlabs.org', url: 'https://northstarlabs.org' },
    ])
    expect(parsed.socialLinks).toEqual(
      expect.arrayContaining([
        { label: 'GitHub', url: 'https://github.com/sarahchen' },
        { label: 'X', url: 'https://x.com/sarahchen_ai' },
      ]),
    )
    expect(parsed.location).toBe('London, UK')
  })

  it('handles two-line title + org format, multiple phones, www URLs, and ZIP code locations', () => {
    const raw = [
      'Cheers,',
      'Alex Rivera',
      'Head of Partnerships',
      'Open Knowledge Foundation',
      'O: (212) 555-0148 | M: (917) 555-0199',
      'alex.rivera@okfn.org · www.okfn.org',
      'New York, NY 10013',
      'CONFIDENTIALITY NOTICE: This email and any attachments are confidential.',
      'Fake Footer Name',
      '+1 (999) 555-9999',
    ].join('\n')

    const parsed = parseEmailSignature(raw)
    expect(parsed.fullName).toBe('Alex Rivera')
    expect(parsed.title).toBe('Head of Partnerships')
    expect(parsed.organization).toBe('Open Knowledge Foundation')
    expect(parsed.phones).toEqual(['(212) 555-0148', '(917) 555-0199'])
    expect(parsed.websites).toEqual([{ label: 'okfn.org', url: 'https://www.okfn.org' }])
    expect(parsed.location).toBe('New York, NY 10013')
    // Disclaimer content must be excluded
    expect(parsed.phones).not.toContain('+1 (999) 555-9999')
  })

  it('handles "Title at Org" pattern and ignores dates, machine emails, and unsafe URL schemes', () => {
    const raw = [
      'Jordan Patel',
      'Senior Editor at Oxford University Press',
      'noreply@oup.com | jordan.patel@oup.com',
      'Date: 2026-12-03 | javascript:alert(1)',
    ].join('\n')

    const parsed = parseEmailSignature(raw)
    expect(parsed.fullName).toBe('Jordan Patel')
    expect(parsed.title).toBe('Senior Editor')
    expect(parsed.organization).toBe('Oxford University Press')
    expect(parsed.emails).toEqual(['jordan.patel@oup.com'])
    expect(parsed.phones).toEqual([])
    expect(parsed.websites).toEqual([])
    expect(parsed.socialLinks).toEqual([])
  })

  it('stays linear-time on large adversarial input (ReDoS resilience)', () => {
    const huge = `${'a'.repeat(5000)}@${'b'.repeat(5000)}\n`.repeat(10)
    const start = performance.now()
    const parsed = parseEmailSignature(huge)
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(200)
    expect(parsed.emails).toEqual([])
  })

  it('does not extract emails from URL query parameters and parses compact E.164 / tight area-code phones without proposing them as orgs', () => {
    const raw = [
      'Jamie Foster',
      'Tel: +14155550192 | M: (415)555-0193',
      'https://example.org/?contact=office@example.org',
    ].join('\n')

    const parsed = parseEmailSignature(raw)
    expect(parsed.emails).toEqual([])
    expect(parsed.phones).toEqual(['+14155550192', '(415)555-0193'])
    expect(parsed.organization).toBeUndefined()
    expect(parsed.websites).toEqual([
      { label: 'example.org', url: 'https://example.org/?contact=office@example.org' },
    ])
  })

  it('strips long URLs (>220 chars) completely so trailing query-param emails are never extracted', () => {
    const longQuery = 'x'.repeat(240)
    const raw = `Jamie Foster\nhttps://example.org/track?token=${longQuery}&contact=office@example.org`
    const parsed = parseEmailSignature(raw)
    expect(parsed.emails).toEqual([])
    expect(parsed.websites).toHaveLength(1)
  })
})

describe('matching, lockedFields diff protection, Apply & Undo lifecycle', () => {
  const sampleRaw = [
    'Best,',
    'Dr. Maya Lin',
    'VP of Editorial Operations, Meridian Press',
    '+1 (415) 555-0192 | maya.lin@meridianpress.org',
    'https://meridianpress.org | LinkedIn: linkedin.com/in/mayalin',
    'San Francisco, CA',
  ].join('\n')

  it('matches contact by email first and falls back to name', () => {
    let store = upsertContact(emptyPeopleStore(), { email: 'maya.lin@meridianpress.org', name: 'Maya' }, 'user').store
    store = upsertContact(store, { email: 'other@example.org', name: 'Alex Rivera' }, 'user').store

    const parsedMaya = parseEmailSignature(sampleRaw)
    const matchByEmail = matchContactForSignature(store, parsedMaya)
    expect(matchByEmail?.matchReason).toBe('email')
    expect(matchByEmail?.contact.id).toBe('maya.lin@meridianpress.org')

    const matchByName = matchContactForSignature(
      store,
      parseEmailSignature('Alex Rivera\nHead of Partnerships\nOpen Knowledge Foundation'),
    )
    expect(matchByName?.matchReason).toBe('name')
    expect(matchByName?.contact.id).toBe('other@example.org')
  })

  it('strictly enforces lockedFields in diff preview and refuses silent overwrite even if passed to apply', () => {
    const contact: ContactRecord = {
      id: 'maya.lin@meridianpress.org',
      name: 'Maya Lin (Curated)',
      emails: ['maya.lin@meridianpress.org'],
      org: 'Meridian Publishing Group',
      sources: [{ app: 'mail', at: '2026-11-01T00:00:00.000Z' }],
      firstSeenAt: '2026-10-01T00:00:00.000Z',
      lastSeenAt: '2026-11-01T00:00:00.000Z',
      seenCount: 3,
      lockedFields: ['name', 'org'],
      updatedAt: '2026-11-01T00:00:00.000Z',
    }
    const otherContact: ContactRecord = {
      id: 'bob@example.org',
      name: 'Bob',
      emails: ['bob@example.org'],
      sources: [],
      firstSeenAt: '2026-10-01T00:00:00.000Z',
      lastSeenAt: '2026-11-01T00:00:00.000Z',
      seenCount: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
    }
    const store = {
      ...emptyPeopleStore('2026-12-01T00:00:00.000Z'),
      contacts: [contact, otherContact],
    }

    const parsed = parseEmailSignature(sampleRaw)
    const diff = computeSignatureDiff(contact, parsed)

    const nameDiff = diff.fields.find(f => f.field === 'name')
    const orgDiff = diff.fields.find(f => f.field === 'org')
    const titleDiff = diff.fields.find(f => f.field === 'title')
    const phoneDiff = diff.fields.find(f => f.field === 'phones')
    const linksDiff = diff.fields.find(f => f.field === 'links')
    const locationDiff = diff.fields.find(f => f.field === 'location')

    expect(nameDiff?.status).toBe('locked')
    expect(nameDiff?.defaultSelected).toBe(false)
    expect(nameDiff?.reason).toContain('Locked')
    expect(orgDiff?.status).toBe('locked')
    expect(orgDiff?.defaultSelected).toBe(false)
    expect(diff.lockedCount).toBe(2)

    expect(titleDiff?.status).toBe('new')
    expect(titleDiff?.defaultSelected).toBe(true)
    expect(phoneDiff?.status).toBe('new')
    expect(linksDiff?.status).toBe('new')
    expect(locationDiff?.status).toBe('new')

    // Attempt to pass locked fields ('name', 'org') along with unlocked fields
    const applied = applySignatureEnrichment(
      store,
      contact.id,
      diff,
      ['name', 'org', 'title', 'phones', 'links', 'location'],
      '2026-12-03T12:00:00.000Z',
    )

    expect(applied.skippedLockedFields).toEqual(['name', 'org'])
    expect(applied.appliedFields).toEqual(['title', 'location', 'phones', 'links'])
    expect(applied.contact.name).toBe('Maya Lin (Curated)')
    expect(applied.contact.org).toBe('Meridian Publishing Group')
    expect(applied.contact.title).toBe('VP of Editorial Operations')
    expect(applied.contact.phones).toEqual(['+1 (415) 555-0192'])
    expect(applied.contact.location).toBe('San Francisco, CA')
    expect(applied.contact.links).toHaveLength(2)
    expect(applied.contact.sources[0]?.app).toBe('signature-enrichment')
    // Structural sharing for untouched contact
    expect(applied.store.contacts[1]).toBe(otherContact)

    // Full Undo restores pre-enrichment fields while preserving intervening edits & locks
    const editedAfterApply = upsertContact(
      applied.store,
      { email: contact.id, notes: 'Met at Frankfurt Book Fair' },
      'user',
      '2026-12-03T12:05:00.000Z',
    ).store
    const undone = undoSignatureEnrichment(editedAfterApply, applied.undoSnapshot, '2026-12-03T12:10:00.000Z')
    expect(undone.contact?.title).toBeUndefined()
    expect(undone.contact?.location).toBeUndefined()
    expect(undone.contact?.phones).toBeUndefined()
    expect(undone.contact?.links).toBeUndefined()
    expect(undone.contact?.notes).toBe('Met at Frankfurt Book Fair')
    expect(undone.contact?.lockedFields).toContain('notes')
    // Undo never overwrites a field that was subsequently edited and locked after Apply
    const editedTitle = upsertContact(
      applied.store,
      { email: contact.id, title: 'SVP Editorial Strategy' },
      'user',
      '2026-12-03T12:06:00.000Z',
    ).store
    const undoneLockedTitle = undoSignatureEnrichment(editedTitle, applied.undoSnapshot, '2026-12-03T12:12:00.000Z')
    expect(undoneLockedTitle.contact?.title).toBe('SVP Editorial Strategy')
    expect(undoneLockedTitle.contact?.location).toBeUndefined()
  })

  it('locks emails on explicit setEmails removal so older signatures cannot silently restore removed aliases', () => {
    let store = upsertContact(emptyPeopleStore(), { email: 'old@example.org', name: 'Ana' }, 'user').store
    store = upsertContact(store, { email: 'old@example.org', setEmails: ['ana@example.org'] }, 'user').store
    expect(store.contacts[0]!.lockedFields).toContain('emails')

    const parsed = parseEmailSignature('Ana\nold@example.org')
    const diff = computeSignatureDiff(store.contacts[0]!, parsed, { allContacts: store.contacts })
    const emailDiff = diff.fields.find(f => f.field === 'emails')
    expect(emailDiff?.status).toBe('locked')
    expect(emailDiff?.defaultSelected).toBe(false)
  })

  it('refuses to assign an email address already owned by another contact', () => {
    let store = upsertContact(emptyPeopleStore(), { email: 'alice@example.org', name: 'Alice' }, 'user').store
    store = upsertContact(store, { email: 'bob@example.org', name: 'Bob' }, 'user').store

    const parsed = parseEmailSignature('Alice\nVP Product, Acme\nbob@example.org | alice.alt@example.org')
    const diff = computeSignatureDiff(store.contacts[0]!, parsed, { allContacts: store.contacts })
    const emailDiff = diff.fields.find(f => f.field === 'emails')
    expect(emailDiff?.arrayValues).toEqual(['alice.alt@example.org'])

    // Even if a stale diff without allContacts is passed, applySignatureEnrichment guards live store ownership
    const staleDiff = computeSignatureDiff(store.contacts[0]!, parsed)
    const applied = applySignatureEnrichment(store, 'alice@example.org', staleDiff, ['emails'])
    expect(applied.contact.emails).toEqual(['alice@example.org', 'alice.alt@example.org'])
    expect(applied.contact.emails).not.toContain('bob@example.org')
  })

  it('allows explicit unlockContactField and lockContactField transitions', () => {
    const store0 = upsertContact(
      emptyPeopleStore(),
      { email: 'maya.lin@meridianpress.org', name: 'Maya', org: 'Old Org' },
      'user',
    ).store
    expect(store0.contacts[0]!.lockedFields).toContain('org')

    const unlocked = unlockContactField(store0, 'maya.lin@meridianpress.org', 'org')
    expect(unlocked.contacts[0]!.lockedFields).not.toContain('org')

    const parsed = parseEmailSignature(sampleRaw)
    const diff = computeSignatureDiff(unlocked.contacts[0]!, parsed)
    expect(diff.fields.find(f => f.field === 'org')?.status).toBe('update')

    const applied = applySignatureEnrichment(unlocked, 'maya.lin@meridianpress.org', diff, ['org'])
    expect(applied.contact.org).toBe('Meridian Press')

    const relocked = lockContactField(applied.store, 'maya.lin@meridianpress.org', 'org')
    expect(relocked.contacts[0]!.lockedFields).toContain('org')
  })
})
