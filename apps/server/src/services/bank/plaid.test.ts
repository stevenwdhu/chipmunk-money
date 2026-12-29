import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { recurringCreateSchema } from '@chipmunk/shared'
import type { Account, ActivityPage, BankConnection, PendingCheck, Settings, SyncResult, TransactionPage } from '@chipmunk/shared'
import { createApp } from '../../app'
import { bankAccounts, bankConnections, bankTransactions } from '../../db/schema'
import { makeAccount, testStorage } from '../../test/helpers'
import { createRecurring, getRecurring } from '../recurring'
import { purgeDeleted } from '../transactions'
import { applyRemoteTransactions } from './apply'
import { aiConfig, getAppSetting, sealStoredSecrets, setAppSetting } from '../settings'
import { plaidCategory } from './plaid'

type Json = any // eslint-disable-line @typescript-eslint/no-explicit-any

// A fake Plaid ---------------------------------------------------------------------

interface FakeTx {
  transaction_id: string
  account_id: string
  amount: number
  date: string
  authorized_date?: string | null
  name: string
  merchant_name?: string | null
  pending: boolean
  pending_transaction_id?: string | null
}
interface Batch {
  added?: FakeTx[]
  modified?: FakeTx[]
  removed?: Array<{ transaction_id: string; account_id: string }>
}

const plaidTx = (id: string, account: string, date: string, amount: number, merchant: string, extra: Partial<FakeTx> = {}): FakeTx => ({
  transaction_id: id,
  account_id: account,
  amount,
  date,
  authorized_date: date,
  name: merchant.toUpperCase(),
  merchant_name: merchant,
  pending: false,
  ...extra,
})

function fakePlaid() {
  const state = {
    /** Each call to /transactions/sync hands out the next batch; the cursor counts what's been handed out. */
    batches: [] as Batch[],
    error: null as string | null,
    requests: [] as Array<{ path: string; body: Json }>,
    removed: [] as string[],
    /** What /transactions/get lists: everything the bank has now, of which it sends the account's in the dates asked for. */
    listed: [] as FakeTx[],
    listError: null as string | null,
  }
  const accounts = [
    { account_id: 'acc-chq', name: 'Chequing', mask: '1234', type: 'depository', subtype: 'checking', balances: { current: 1500.25, available: 1400, iso_currency_code: 'CAD' } },
    { account_id: 'acc-visa', name: 'Visa', mask: '9876', type: 'credit', subtype: 'credit card', balances: { current: 250.5, available: 4749.5, iso_currency_code: 'CAD' } },
  ]
  const error = (status: number, code: string, message: string) =>
    Response.json({ error_type: 'ITEM_ERROR', error_code: code, error_message: message, display_message: null }, { status })
  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body ?? '{}'))
    state.requests.push({ path: url.pathname, body })
    if (url.origin !== 'https://sandbox.plaid.com') return new Response('', { status: 404 })
    if (body.client_id !== 'cid' || body.secret !== 'sek-123456') return error(400, 'INVALID_API_KEYS', 'invalid client_id or secret provided')
    switch (url.pathname) {
      case '/link/token/create':
        return Response.json({ link_token: 'link-sandbox-1', expiration: '2026-10-03T22:00:00Z' })
      case '/item/public_token/exchange':
        return body.public_token === 'public-sandbox-td' ? Response.json({ access_token: 'access-td', item_id: 'item-td' }) : error(400, 'INVALID_PUBLIC_TOKEN', 'bad token')
      case '/accounts/get':
        if (state.error) return error(400, state.error, 'the login details of this item have changed')
        return Response.json({ accounts, item: { item_id: 'item-td', institution_id: 'ins_td' } })
      case '/institutions/get_by_id':
        return Response.json({ institution: { institution_id: 'ins_td', name: 'TD Canada Trust' } })
      case '/transactions/sync': {
        const at = Number(body.cursor ?? 0)
        const batch = state.batches[at]
        if (!batch) return Response.json({ added: [], modified: [], removed: [], next_cursor: String(at), has_more: false })
        return Response.json({
          added: batch.added ?? [],
          modified: batch.modified ?? [],
          removed: batch.removed ?? [],
          next_cursor: String(at + 1),
          has_more: at + 1 < state.batches.length,
        })
      }
      case '/transactions/get': {
        if (state.listError) return error(400, state.listError, 'the requested product is not yet ready')
        const o = body.options
        const all = state.listed.filter((t) => o.account_ids.includes(t.account_id) && t.date >= body.start_date && t.date <= body.end_date)
        return Response.json({
          accounts: accounts.filter((a) => o.account_ids.includes(a.account_id)),
          transactions: all.slice(o.offset, o.offset + o.count),
          total_transactions: all.length,
        })
      }
      case '/item/remove':
        state.removed.push(body.access_token)
        return Response.json({})
      default:
        return new Response('', { status: 404 })
    }
  }) as typeof globalThis.fetch
  return { state, fetch: fakeFetch }
}

async function setup() {
  const plaid = fakePlaid()
  const storage = testStorage({ fetch: plaid.fetch })
  const app = createApp(storage, { trustedHeader: null })
  const api = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api/v1${url}`, {
      method,
      headers: { 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as Json }
  }
  const ctx = storage.registry.defaultContext()
  const keys = () => api('PATCH', '/settings', { plaid: { clientId: 'cid', secret: 'sek-123456', environment: 'sandbox' } })
  const connect = async () => (await api('POST', '/bank/plaid/connections', { publicToken: 'public-sandbox-td' })).body as BankConnection
  const remote = (conn: BankConnection, id: string) => conn.accounts.find((a) => a.remoteId === id)!
  const link = (accountId: number, bankAccountId: string, syncFrom?: string) =>
    api('PUT', `/ledgers/personal/accounts/${accountId}/bank`, { bankAccountId, ...(syncFrom ? { syncFrom } : {}) })
  const sync = async (id: string) => (await api('POST', `/bank/connections/${id}/sync`)).body as SyncResult
  const transactions = async (accountId: number) =>
    ((await api('GET', `/ledgers/personal/transactions?limit=500&accountId=${accountId}`)).body as TransactionPage).items
  return { plaid, storage, api, ctx, keys, connect, remote, link, sync, transactions }
}

describe('Plaid', () => {
  it('names its categories, and says when it is sure of them', () => {
    expect(plaidCategory({ primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_GAS', confidence_level: 'VERY_HIGH' })).toEqual({
      name: 'Transportation › Gas',
      confident: true,
    })
    expect(plaidCategory({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT', confidence_level: 'LOW' })).toEqual({
      name: 'Food and drink › Restaurant',
      confident: false,
    })
    expect(plaidCategory({ primary: 'INCOME', detailed: 'INCOME', confidence_level: 'HIGH' })).toEqual({ name: 'Income', confident: true })
    expect(plaidCategory(null)).toBeUndefined()
  })

  it('keeps Plaid’s secret and AI keys encrypted at rest', async () => {
    const { api, storage, keys } = await setup()
    const settings = (await keys()).body as Settings
    expect(settings.bank.plaid).toEqual({ clientId: 'cid', hasSecret: true, secretHint: '••••3456', environment: 'sandbox', source: 'settings', configured: true })
    expect(JSON.stringify(settings)).not.toContain('sek-123456')
    expect(getAppSetting<{ secret: string }>(storage.app, 'plaid', { secret: '' }).secret).toMatch(/^v1:/)
    // Leaving the secret out keeps it.
    expect(((await api('PATCH', '/settings', { plaid: { clientId: 'cid2', environment: 'production' } })).body as Settings).bank.plaid).toMatchObject({
      clientId: 'cid2',
      hasSecret: true,
      environment: 'production',
    })

    await api('PATCH', '/settings', { ai: { primary: { kind: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-ant-1234' } } })
    expect(getAppSetting<{ apiKey: string }>(storage.app, 'ai.primary', { apiKey: '' }).apiKey).toMatch(/^v1:/)
    expect(aiConfig(storage.app, 'primary')?.apiKey).toBe('sk-ant-1234')
    // A key saved before keys were encrypted is encrypted at startup and still works.
    setAppSetting(storage.app, 'ai.fallback', { kind: 'openai', model: 'gpt-5-mini', baseUrl: null, apiKey: 'sk-old-5678' })
    sealStoredSecrets(storage.app)
    expect(getAppSetting<{ apiKey: string }>(storage.app, 'ai.fallback', { apiKey: '' }).apiKey).toMatch(/^v1:/)
    expect(aiConfig(storage.app, 'fallback')?.apiKey).toBe('sk-old-5678')

    // Delete removes just the secret or key; the rest stays.
    const noSecret = await api('PATCH', '/settings', { plaid: { clientId: 'cid2', environment: 'production', secret: null } })
    expect((noSecret.body as Settings).bank.plaid).toMatchObject({ clientId: 'cid2', hasSecret: false, configured: false })
    const noKey = await api('PATCH', '/settings', { ai: { primary: { kind: 'anthropic', model: 'claude-opus-5-5', baseUrl: null, apiKey: null } } })
    expect((noKey.body as Settings).ai.primary).toMatchObject({ kind: 'anthropic', model: 'claude-opus-5-5', hasApiKey: false })
  })

  it('connects a bank in Plaid Link and syncs what changed, keeping your edits', async () => {
    const { api, plaid, keys, connect, remote, link, sync, transactions, ctx, storage } = await setup()
    // Plaid's endpoints wait for its keys.
    expect((await api('POST', '/bank/plaid/link-token', {})).status).toBe(400)
    await keys()

    const token = (await api('POST', '/bank/plaid/link-token', {})).body
    expect(token.linkToken).toBe('link-sandbox-1')
    const linkRequest = plaid.state.requests.find((r) => r.path === '/link/token/create')!.body
    expect(linkRequest).toMatchObject({ products: ['transactions'], country_codes: ['CA', 'US'], transactions: { days_requested: 730 } })

    const conn = await connect()
    expect(conn).toMatchObject({ provider: 'plaid', name: 'TD Canada Trust', status: 'ok', needsSignIn: false })
    // A card's balance is what's owed, as a negative balance like everywhere in the app.
    expect(conn.accounts.map((a) => [a.name, a.institution, a.balanceMinor, a.availableMinor])).toEqual([
      ['Chequing (1234)', 'TD Canada Trust', 150025, 140000],
      ['Visa (9876)', 'TD Canada Trust', -25050, null],
    ])

    plaid.state.batches = [
      {
        added: [
          plaidTx('t-groc', 'acc-chq', '2026-09-28', 45.67, 'Loblaws'),
          plaidTx('t-pay', 'acc-chq', '2026-10-01', -2500, 'Acme Payroll'),
          plaidTx('p-coffee', 'acc-chq', '2026-10-02', 4.5, 'Starbucks', { pending: true }),
          plaidTx('t-old', 'acc-chq', '2026-08-01', 9.99, 'Too old'),
          plaidTx('v-1', 'acc-visa', '2026-09-30', 30, 'Indigo'),
        ],
      },
    ]
    const chequing = makeAccount(ctx, 'TD Chequing')
    await link(chequing, remote(conn, 'acc-chq').id, '2026-09-01')
    const first = await sync(conn.id)
    expect(first.accounts).toEqual([expect.objectContaining({ accountName: 'TD Chequing', added: 3, updated: 0, removed: 0, error: null })])
    let txs = await transactions(chequing)
    const payroll = txs[1]!.id
    expect(txs.map((t) => [t.payee, t.amountMinor, t.status, t.externalId])).toEqual([
      ['Starbucks', -450, 'pending', 'p-coffee'],
      ['Acme Payroll', 250000, 'cleared', 't-pay'],
      ['Loblaws', -4567, 'cleared', 't-groc'],
    ])

    // You note the coffee; then it posts (replacing the pending one), the groceries change and one goes away.
    await api('PATCH', `/ledgers/personal/transactions/${txs[0]!.id}`, { notes: 'with Sam' })
    plaid.state.batches.push({
      added: [plaidTx('t-coffee', 'acc-chq', '2026-10-02', 4.75, 'Starbucks', { pending_transaction_id: 'p-coffee' })],
      modified: [plaidTx('t-groc', 'acc-chq', '2026-09-28', 46, 'Loblaws')],
      removed: [
        { transaction_id: 'p-coffee', account_id: 'acc-chq' },
        { transaction_id: 't-pay', account_id: 'acc-chq' },
      ],
    })
    const second = await sync(conn.id)
    expect(second.accounts[0]).toMatchObject({ added: 0, updated: 2, removed: 1 })
    txs = await transactions(chequing)
    expect(txs.map((t) => [t.payee, t.amountMinor, t.status, t.externalId, t.notes])).toEqual([
      ['Starbucks', -475, 'cleared', 't-coffee', 'with Sam'],
      ['Loblaws', -4600, 'cleared', 't-groc', null],
    ])
    // Only what changed is asked for next time.
    expect(plaid.state.requests.filter((r) => r.path === '/transactions/sync').at(-1)!.body.cursor).toBe('1')
    // Every account's transactions are kept, the unlinked Visa's too, and what Plaid removed is marked.
    const kept = storage.app.db
      .select({ remoteId: bankTransactions.remoteId, removedAt: bankTransactions.removedAt })
      .from(bankTransactions)
      .orderBy(bankTransactions.remoteId)
      .all()
      .map((r) => [r.remoteId, r.removedAt === null ? 0 : 1])
    expect(kept).toEqual([
      ['p-coffee', 1],
      ['t-coffee', 0],
      ['t-groc', 0],
      ['t-old', 0],
      ['t-pay', 1],
      ['v-1', 0],
    ])
    expect((await sync(conn.id)).accounts[0]).toMatchObject({ added: 0, updated: 0, removed: 0 })

    // What Plaid last sent for each, as it sent it: for the id it has now (not the pending coffee's).
    const bankData = async (id: number) => {
      const p = (await api('GET', `/ledgers/personal/transactions/${id}/bank-data`)).body as Json
      return [p.event, p.remoteId, p.payload.amount ?? null, p.payload.pending ?? null]
    }
    expect(await bankData(txs[1]!.id)).toEqual(['changed', 't-groc', 46, false])
    expect(await bankData(txs[0]!.id)).toEqual(['added', 't-coffee', 4.75, false])
    expect(await bankData(payroll)).toEqual(['removed', 't-pay', null, null])
    expect(((await api('GET', `/ledgers/personal/transactions/${txs[1]!.id}/bank-data`)).body as Json).payload).toMatchObject({
      transaction_id: 't-groc',
      merchant_name: 'Loblaws',
      authorized_date: '2026-09-28',
    })

    // Fetching all history asks Plaid from the start again; nothing doubles up or changes.
    const all = (await api('POST', `/bank/connections/${conn.id}/fetch-history`)).body as SyncResult
    expect(all.accounts[0]).toMatchObject({ added: 0, updated: 0, removed: 0 })
    expect(plaid.state.requests.filter((r) => r.path === '/transactions/sync').at(-2)!.body.cursor).toBeUndefined()
    expect(await transactions(chequing)).toHaveLength(2)
    plaid.state.requests.length = 0

    // Linking the card later fetches the login's history again; the chequing account doesn't double up.
    const visa = makeAccount(ctx, 'TD Visa', 'credit')
    await link(visa, remote(conn, 'acc-visa').id, '2026-09-01')
    expect(plaid.state.requests.filter((r) => r.path === '/transactions/sync').length).toBe(0)
    await sync(conn.id)
    expect((await transactions(visa)).map((t) => [t.payee, t.amountMinor])).toEqual([['Indigo', -3000]])
    expect(await transactions(chequing)).toHaveLength(2)

    const activity = (await api('GET', '/ledgers/personal/activity?actor=Plaid%20sync')).body as ActivityPage
    expect(activity.items.map((a) => a.summary)).toContain('Synced TD Chequing from TD Canada Trust: 2 updated, 1 removed')
    const account = (await api('GET', `/ledgers/personal/accounts/${chequing}`)).body as Account
    expect(account.bank).toMatchObject({ provider: 'plaid', name: 'Chequing (1234)' })
  })

  it('leaves a pending charge off its recurring item, and links it when the posted one replaces it', async () => {
    const { plaid, ctx, keys, connect, remote, link, sync, transactions } = await setup()
    await keys()
    const conn = await connect()
    const chequing = makeAccount(ctx, 'TD Chequing')
    const item = createRecurring(ctx, recurringCreateSchema.parse({ payee: 'Netflix', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-10-01' }))
    plaid.state.batches = [{ added: [plaidTx('p-nf', 'acc-chq', '2026-10-01', 15.99, 'Netflix', { pending: true })] }]
    await link(chequing, remote(conn, 'acc-chq').id, '2026-09-01')
    expect((await sync(conn.id)).accounts[0]).toMatchObject({ added: 1 })
    const [pending] = await transactions(chequing)
    expect(pending).toMatchObject({ status: 'pending', amountMinor: -1599, recurringItemId: null })
    expect(getRecurring(ctx, item.id)).toMatchObject({ occurrences: 0, nextDueDate: '2026-10-01' })

    // The posted one replaces it, a cent more: the same row, now the item's payment.
    plaid.state.batches.push({
      added: [plaidTx('t-nf', 'acc-chq', '2026-10-02', 16, 'Netflix', { pending_transaction_id: 'p-nf' })],
      removed: [{ transaction_id: 'p-nf', account_id: 'acc-chq' }],
    })
    expect((await sync(conn.id)).accounts[0]).toMatchObject({ added: 0, updated: 1, removed: 0 })
    expect(await transactions(chequing)).toEqual([expect.objectContaining({ id: pending!.id, status: 'cleared', amountMinor: -1600, externalId: 't-nf', recurringItemId: item.id })])
    expect(getRecurring(ctx, item.id)).toMatchObject({ occurrences: 1, nextDueDate: '2026-11-01' })
  })

  it('leaves an amount or date you corrected alone, until you let syncs update it again', async () => {
    const { plaid, api, ctx, keys, connect, remote, link, sync, transactions } = await setup()
    await keys()
    const conn = await connect()
    plaid.state.batches = [
      {
        added: [
          plaidTx('t-affirm', 'acc-chq', '2026-09-25', -52.50, 'Affirm'),
          plaidTx('p-gas', 'acc-chq', '2026-10-01', 40, 'Shell', { pending: true }),
          plaidTx('t-gone', 'acc-chq', '2026-09-20', 12, 'Gone'),
        ],
      },
    ]
    const chequing = makeAccount(ctx, 'TD Chequing')
    await link(chequing, remote(conn, 'acc-chq').id, '2026-09-01')
    await sync(conn.id)
    const byPayee = async () => new Map((await transactions(chequing)).map((t) => [t.payee, t]))
    let txs = await byPayee()
    expect(txs.get('Affirm')).toMatchObject({ amountMinor: 5250, correctedAt: null })

    // The bank had the sign wrong: you fix it, and correct the gas station's amount and the other one's date.
    const fix = (payee: string, body: object) => api('PATCH', `/ledgers/personal/transactions/${txs.get(payee)!.id}`, body)
    expect((await fix('Affirm', { amountMinor: -5250 })).body.correctedAt).toEqual(expect.any(String))
    await fix('Shell', { amountMinor: -4500 })
    await fix('Gone', { date: '2026-09-21' })
    // Other edits don't count as corrections.
    expect((await fix('Affirm', { notes: 'payment, not a refund' })).body.correctedAt).toEqual(expect.any(String))

    // The bank sends the Affirm one again, posts the gas (under a new id) and removes the third.
    plaid.state.batches.push({
      added: [plaidTx('t-gas', 'acc-chq', '2026-10-02', 41, 'Shell', { pending_transaction_id: 'p-gas' })],
      modified: [plaidTx('t-affirm', 'acc-chq', '2026-09-25', -52.50, 'Affirm')],
      removed: [{ transaction_id: 't-gone', account_id: 'acc-chq' }],
    })
    expect((await sync(conn.id)).accounts[0]).toMatchObject({ added: 0, removed: 0 })
    txs = await byPayee()
    expect(txs.get('Affirm')).toMatchObject({ amountMinor: -5250 })
    expect(txs.get('Shell')).toMatchObject({ amountMinor: -4500, date: '2026-10-01', status: 'cleared', externalId: 't-gas' })
    expect(txs.get('Gone')).toMatchObject({ date: '2026-09-21' })

    // Let syncs update it again: the next time the bank sends it, its amount is the bank's.
    expect((await fix('Affirm', { corrected: false })).body.correctedAt).toBeNull()
    plaid.state.batches.push({ modified: [plaidTx('t-affirm', 'acc-chq', '2026-09-25', 52.50, 'Affirm')] })
    await sync(conn.id)
    expect((await byPayee()).get('Affirm')).toMatchObject({ amountMinor: -5250, correctedAt: null })
    plaid.state.batches.push({ modified: [plaidTx('t-affirm', 'acc-chq', '2026-09-25', 50, 'Affirm')] })
    await sync(conn.id)
    expect((await byPayee()).get('Affirm')).toMatchObject({ amountMinor: -5000 })
  })

  it('asks you to reconnect when the bank wants you to sign in again', async () => {
    const { api, plaid, keys, connect, remote, link, sync, ctx } = await setup()
    await keys()
    const conn = await connect()
    await link(makeAccount(ctx, 'TD Chequing'), remote(conn, 'acc-chq').id)
    plaid.state.error = 'ITEM_LOGIN_REQUIRED'
    const failed = await sync(conn.id)
    expect(failed).toMatchObject({ ok: false, error: expect.stringMatching(/sign in again/) })
    const after = (await api('GET', '/bank/connections')).body[0] as BankConnection
    expect(after).toMatchObject({ status: 'error', needsSignIn: true })

    // Reconnecting opens Link for that bank login.
    await api('POST', '/bank/plaid/link-token', { connectionId: conn.id })
    const update = plaid.state.requests.filter((r) => r.path === '/link/token/create').at(-1)!.body
    expect(update).toMatchObject({ access_token: 'access-td' })
    expect(update).not.toHaveProperty('products')
    plaid.state.error = null
    expect((await sync(conn.id)).ok).toBe(true)
    expect(((await api('GET', '/bank/connections')).body[0] as BankConnection).needsSignIn).toBe(false)
  })

  it('works beside SimpleFIN: an account syncs from one bank account, at either service', async () => {
    const { api, storage, keys, connect, remote, link, ctx } = await setup()
    await keys()
    const conn = await connect()
    // A SimpleFIN connection, with an account at another bank.
    storage.app.db
      .insert(bankConnections)
      .values({ id: 'sf', provider: 'simplefin', name: 'SimpleFIN Bridge', secret: storage.secrets.seal('https://u:p@bridge.test/simplefin') })
      .run()
    storage.app.db.insert(bankAccounts).values({ id: 'sf-chq', connectionId: 'sf', remoteId: 'ACT-1', name: 'Chequing', currency: 'CAD' }).run()
    const chequing = makeAccount(ctx, 'TD Chequing')
    expect((await link(chequing, 'sf-chq', '2026-09-01')).status).toBe(200)

    // Moving it to Plaid: SimpleFIN's account stops feeding it.
    expect((await link(chequing, remote(conn, 'acc-chq').id, '2026-09-01')).status).toBe(200)
    const listed = (await api('GET', '/bank/connections')).body as BankConnection[]
    expect(listed.map((c) => c.provider).sort()).toEqual(['plaid', 'simplefin'])
    expect(listed.flatMap((c) => c.accounts).filter((a) => a.link?.accountId === chequing).map((a) => a.id)).toEqual([remote(conn, 'acc-chq').id])
    // The database holds it to one, too.
    expect(() =>
      storage.app.db.update(bankAccounts).set({ accountId: chequing }).where(eq(bankAccounts.id, 'sf-chq')).run(),
    ).toThrow(/UNIQUE/)
  })
})

describe('checking a pending record with the bank (Plaid)', () => {
  /** A chequing account linked to Plaid, synced once with these transactions. */
  async function linked(added: FakeTx[]) {
    const s = await setup()
    await s.keys()
    const conn = await s.connect()
    const chequing = makeAccount(s.ctx, 'TD Chequing')
    await s.link(chequing, s.remote(conn, 'acc-chq').id, '2026-09-01')
    s.plaid.state.batches = [{ added }]
    await s.sync(conn.id)
    const check = async (id: number) => {
      const res = await s.api('POST', `/ledgers/personal/transactions/${id}/check-pending`)
      return res.status === 200 ? (res.body as PendingCheck) : res
    }
    const rows = async () => (await s.transactions(chequing)).map((t) => [t.id, t.externalId, t.status, t.amountMinor])
    const byBankId = async (externalId: string) => (await s.transactions(chequing)).find((t) => t.externalId === externalId)!
    const listRequests = () => s.plaid.state.requests.filter((r) => r.path === '/transactions/get')
    const checks = async () =>
      ((await s.api('GET', '/ledgers/personal/activity?actor=Plaid%20sync')).body as ActivityPage).items.map((a) => a.summary).filter((x) => x.startsWith('Checked'))
    const on = (day: string) => s.storage.now().setTime(Date.parse(`${day}T18:00:00Z`))
    /** A record as stored, deleted or not. */
    const stored = (id: number) =>
      s.ctx.q.get<Json>('SELECT external_id AS externalId, status, deleted_at AS deletedAt, removed_at AS removedAt FROM transactions WHERE id = @id AND ledger_id = @ledger', { id })
    return { ...s, conn, chequing, check, rows, byBankId, listRequests, checks, on, stored }
  }
  const hold = plaidTx('p-hold', 'acc-chq', '2026-10-01', 1.09, 'Hold', { pending: true })
  const groceries = plaidTx('t-groc', 'acc-chq', '2026-09-30', 45.67, 'Loblaws')

  it('removes one the bank no longer lists, and adds nothing, not even a record that was deleted for good', async () => {
    const { plaid, storage, api, ctx, check, rows, byBankId, listRequests, checks, stored } = await linked([hold, groceries, plaidTx('t-purged', 'acc-chq', '2026-10-01', 12, 'Purged')])
    const pending = await byBankId('p-hold')
    const kept = await byBankId('t-groc')
    await api('DELETE', `/ledgers/personal/transactions/${(await byBankId('t-purged')).id}`)
    purgeDeleted(ctx, -1)
    const before = storage.app.db.select().from(bankConnections).get()!
    const account = storage.app.db.select().from(bankAccounts).where(eq(bankAccounts.remoteId, 'acc-chq')).get()!
    const syncs = plaid.state.requests.filter((r) => r.path === '/transactions/sync').length

    // The bank lists the groceries, the purged one, and one no sync ever brought. Not the hold.
    plaid.state.listed = [groceries, plaidTx('t-purged', 'acc-chq', '2026-10-01', 12, 'Purged'), plaidTx('t-new', 'acc-chq', '2026-10-02', 7, 'Never synced'), plaidTx('v-1', 'acc-visa', '2026-10-01', 1.09, 'Hold')]
    expect(await check(pending.id)).toEqual({ outcome: 'removed', message: 'The bank no longer lists it, so it’s in the trash.' })
    expect(await rows()).toEqual([[kept.id, 't-groc', 'cleared', -4567]])
    // In the trash, as one a sync removed.
    expect(stored(pending.id)).toEqual({ externalId: 'p-hold', status: 'pending', deletedAt: expect.any(String), removedAt: expect.any(String) })

    // Asked for that account, from 3 days before the hold to tomorrow. No sync ran, and the cursor, the sync's time and the balance are as they were.
    expect(listRequests().map((r) => r.body)).toEqual([
      expect.objectContaining({ access_token: 'access-td', start_date: '2026-09-28', end_date: '2026-10-04', options: { account_ids: ['acc-chq'], count: 500, offset: 0 } }),
    ])
    expect(plaid.state.requests.filter((r) => r.path === '/transactions/sync').length).toBe(syncs)
    expect(storage.app.db.select().from(bankConnections).get()).toEqual(before)
    expect(storage.app.db.select().from(bankAccounts).where(eq(bankAccounts.remoteId, 'acc-chq')).get()).toEqual(account)
    expect(await checks()).toEqual(['Checked pending transactions on TD Chequing with TD Canada Trust: 1 removed'])
    // What's kept of the bank account says the hold is gone too.
    const keptHold = storage.app.db.select().from(bankTransactions).where(eq(bankTransactions.remoteId, 'p-hold')).get()!
    expect(keptHold.removedAt).toEqual(expect.any(String))

    // It's in the trash now: asking again is refused, and changes nothing.
    expect(await check(pending.id)).toMatchObject({ status: 400 })
    expect(listRequests()).toHaveLength(1)
  })

  it('clears the same record when a posted one names it, or matches it', async () => {
    const coffee = plaidTx('p-coffee', 'acc-chq', '2026-10-01', 4.5, 'Starbucks', { pending: true })
    const gas = plaidTx('p-gas', 'acc-chq', '2026-10-01', 40, 'Shell', { pending: true })
    const { plaid, api, check, rows, byBankId, checks } = await linked([coffee, gas, groceries])
    const [c, g, kept] = [await byBankId('p-coffee'), await byBankId('p-gas'), await byBankId('t-groc')]
    await api('PATCH', `/ledgers/personal/transactions/${c.id}`, { notes: 'with Sam' })
    // The coffee posted under a new id that names it, the gas under one that doesn't, a day later with the final amount.
    plaid.state.listed = [
      groceries,
      plaidTx('t-coffee', 'acc-chq', '2026-10-01', 4.75, 'Starbucks', { pending_transaction_id: 'p-coffee' }),
      plaidTx('t-gas', 'acc-chq', '2026-10-02', 41.2, 'Shell'),
    ]
    expect(await check(c.id)).toEqual({ outcome: 'posted', message: 'The bank has posted it. It’s cleared now.' })
    expect((await rows()).sort()).toEqual(
      [
        [c.id, 't-coffee', 'cleared', -475],
        [g.id, 't-gas', 'cleared', -4120],
        [kept.id, 't-groc', 'cleared', -4567],
      ].sort(),
    )
    expect((await byBankId('t-coffee')).notes).toBe('with Sam')
    expect(await checks()).toEqual(['Checked pending transactions on TD Chequing with TD Canada Trust: 2 updated'])
    // What the bank sent for it now is the posted one.
    expect(((await api('GET', `/ledgers/personal/transactions/${g.id}/bank-data`)).body as Json).payload).toMatchObject({ transaction_id: 't-gas', pending: false })
  })

  it('leaves one the bank still lists as pending, with the bank’s amount, however long the list is', async () => {
    const { plaid, check, rows, byBankId, listRequests, checks } = await linked([hold, groceries])
    const pending = await byBankId('p-hold')
    const kept = await byBankId('t-groc')
    plaid.state.listed = [groceries, hold]
    expect(await check(pending.id)).toEqual({ outcome: 'pending', message: 'The bank still lists it as pending.' })
    expect(await rows()).toEqual([
      [pending.id, 'p-hold', 'pending', -109],
      [kept.id, 't-groc', 'cleared', -4567],
    ])
    // Nothing changed, so nothing is logged.
    expect(await checks()).toEqual([])

    // It's on the second page of a long list, with a new amount: every page is read before anything is judged.
    plaid.state.listed = [...Array.from({ length: 520 }, (_, i) => plaidTx(`t-${i}`, 'acc-chq', '2026-10-02', 1 + i / 100, `Shop ${i}`)), { ...hold, amount: 1.5 }]
    expect(await check(pending.id)).toMatchObject({ outcome: 'pending' })
    expect(listRequests().slice(1).map((r) => r.body.options.offset)).toEqual([0, 500])
    expect(await rows()).toEqual([
      [pending.id, 'p-hold', 'pending', -150],
      [kept.id, 't-groc', 'cleared', -4567],
    ])
  })

  it('judges nothing when Plaid can’t be asked', async () => {
    const { plaid, api, storage, check, rows, byBankId, checks } = await linked([hold, groceries])
    const pending = await byBankId('p-hold')
    const before = await rows()
    plaid.state.listed = []
    plaid.state.listError = 'PRODUCT_NOT_READY'
    expect(await check(pending.id)).toEqual({ outcome: 'unknown', message: 'the requested product is not yet ready' })
    expect(await rows()).toEqual(before)
    expect(await checks()).toEqual([])
    // The connection isn't marked as failing: its syncs are fine.
    expect(((await api('GET', '/bank/connections')).body[0] as BankConnection).status).toBe('ok')
    expect(storage.app.db.select().from(bankTransactions).where(eq(bankTransactions.remoteId, 'p-hold')).get()!.removedAt).toBeNull()
  })

  it('leaves one you corrected by hand, and one a person deleted stays deleted', async () => {
    const coffee = plaidTx('p-coffee', 'acc-chq', '2026-10-01', 4.5, 'Starbucks', { pending: true })
    const again = plaidTx('p-again', 'acc-chq', '2026-10-01', 4.5, 'Starbucks', { pending: true })
    const { plaid, api, check, rows, byBankId, stored } = await linked([hold, coffee, again])
    const [h, c, a] = [await byBankId('p-hold'), await byBankId('p-coffee'), await byBankId('p-again')]
    await api('PATCH', `/ledgers/personal/transactions/${h.id}`, { amountMinor: -200 })
    await api('DELETE', `/ledgers/personal/transactions/${c.id}`)
    // The bank lists neither hold nor the second coffee. The posted coffee names the one that was deleted, so it isn't the other one's.
    plaid.state.listed = [plaidTx('t-coffee', 'acc-chq', '2026-10-01', 4.5, 'Starbucks', { pending_transaction_id: 'p-coffee' })]
    expect(await check(h.id)).toEqual({ outcome: 'unknown', message: 'You corrected it by hand, so it stays as it is.' })
    expect(await rows()).toEqual([[h.id, 'p-hold', 'pending', -200]])
    // The one a person deleted is as it was. The other is gone from the bank, so the check removed it.
    expect(stored(c.id)).toEqual({ externalId: 'p-coffee', status: 'pending', deletedAt: expect.any(String), removedAt: null })
    expect(stored(a.id)).toEqual({ externalId: 'p-again', status: 'pending', deletedAt: expect.any(String), removedAt: expect.any(String) })
  })

  it('doesn’t judge a record with another service’s id, which Plaid never lists', async () => {
    const { plaid, storage, ctx, chequing, check, rows, byBankId } = await linked([hold])
    // From before the account moved to Plaid: a pending record SimpleFIN brought, under its id.
    applyRemoteTransactions(
      ctx,
      storage.ctxOf,
      chequing,
      [{ remoteId: 'sf-1', date: '2026-10-01', amountMinor: -2500, payee: 'Hotel', description: 'HOTEL', pending: true, raw: { id: 'sf-1' } }],
      { removed: [], floor: null },
      'simplefin',
    )
    const [h, old] = [await byBankId('p-hold'), await byBankId('sf-1')]
    plaid.state.listed = []
    expect(await check(old.id)).toEqual({ outcome: 'unknown', message: 'It didn’t come from Plaid, so Plaid can’t be asked about it.' })
    // Plaid's own hold was asked about, and is gone.
    expect(await rows()).toEqual([[old.id, 'sf-1', 'pending', -2500]])
    expect((await check(h.id)) as Json).toMatchObject({ status: 400 })
  })

  it('refuses a cleared record, one entered by hand, and one whose account isn’t synced', async () => {
    const { api, chequing, check, byBankId, listRequests } = await linked([hold, groceries])
    expect(await check((await byBankId('t-groc')).id)).toMatchObject({ status: 400, body: { error: { message: 'Only a pending transaction that came from a bank sync can be checked with the bank.' } } })
    const mine = (await api('POST', '/ledgers/personal/transactions', { accountId: chequing, date: '2026-10-02', amountMinor: -500, payee: 'Cash', status: 'pending' })).body
    expect(mine.status).toBe('pending')
    expect(await check(mine.id)).toMatchObject({ status: 400 })
    expect(await check(999_999)).toMatchObject({ status: 404 })
    await api('DELETE', `/ledgers/personal/accounts/${chequing}/bank`)
    expect(await check((await byBankId('p-hold')).id)).toMatchObject({ status: 400, body: { error: { message: expect.stringMatching(/isn’t synced with a bank now/) } } })
    expect(listRequests()).toEqual([])
  })

  it('a sync checks an account’s pending records once one is a week old, and not before', async () => {
    const { plaid, conn, sync, rows, byBankId, listRequests, checks, on } = await linked([hold, groceries])
    const pending = await byBankId('p-hold')
    const kept = await byBankId('t-groc')
    // Three days on, Plaid says nothing about the hold, and isn't asked.
    on('2026-10-04')
    expect((await sync(conn.id)).ok).toBe(true)
    expect(listRequests()).toEqual([])
    // A failed check leaves the sync as it was.
    on('2026-10-09')
    plaid.state.listError = 'PRODUCT_NOT_READY'
    expect(await sync(conn.id)).toMatchObject({ ok: true, error: null })
    expect(listRequests()).toHaveLength(1)
    expect(await rows()).toHaveLength(2)
    // Eight days on it's asked, from 3 days before the hold: the bank no longer lists it.
    plaid.state.listError = null
    plaid.state.listed = [groceries]
    expect((await sync(conn.id)).ok).toBe(true)
    expect(listRequests().at(-1)!.body).toMatchObject({ start_date: '2026-09-28', end_date: '2026-10-10', options: { account_ids: ['acc-chq'] } })
    expect(await rows()).toEqual([[kept.id, 't-groc', 'cleared', -4567]])
    expect(await checks()).toEqual(['Checked pending transactions on TD Chequing with TD Canada Trust: 1 removed'])
    expect(pending.status).toBe('pending')
    // With none left pending, the next sync asks nothing more.
    await sync(conn.id)
    expect(listRequests()).toHaveLength(2)
  })

  it('clears one whose posted transaction names it and was authorized days before the pending one’s date', async () => {
    const { plaid, check, rows, byBankId } = await linked([{ ...hold, authorized_date: null }])
    const pending = await byBankId('p-hold')
    expect(pending.date).toBe('2026-10-01')
    // Posted, and dated by when it was authorized: before the days the check judges.
    plaid.state.listed = [plaidTx('t-hold', 'acc-chq', '2026-10-02', 1.09, 'Hold', { authorized_date: '2026-09-28', pending_transaction_id: 'p-hold' })]
    expect(await check(pending.id)).toMatchObject({ outcome: 'posted' })
    expect(await rows()).toEqual([[pending.id, 't-hold', 'cleared', -109]])
    // One that old which names nothing isn't matched by its amount.
    const { plaid: other, check: checkOther, rows: otherRows, byBankId: otherById } = await linked([{ ...hold, authorized_date: null }])
    other.state.listed = [plaidTx('t-else', 'acc-chq', '2026-10-02', 1.09, 'Hold', { authorized_date: '2026-09-28' })]
    expect(await checkOther((await otherById('p-hold')).id)).toMatchObject({ outcome: 'removed' })
    expect(await otherRows()).toEqual([])
  })

  it('leaves one authorized today that the bank dates tomorrow', async () => {
    const late = plaidTx('p-late', 'acc-chq', '2026-10-04', 9, 'Late', { pending: true, authorized_date: '2026-10-03' })
    const { plaid, check, rows, byBankId } = await linked([late])
    const pending = await byBankId('p-late')
    expect(pending.date).toBe('2026-10-03')
    plaid.state.listed = [late]
    expect(await check(pending.id)).toMatchObject({ outcome: 'pending' })
    expect(await rows()).toEqual([[pending.id, 'p-late', 'pending', -900]])
  })

  it('a sync brings back one a check removed when its posted transaction names it, but not one a person deleted', async () => {
    const coffee = plaidTx('p-coffee', 'acc-chq', '2026-10-01', 4.5, 'Starbucks', { pending: true })
    const { plaid, api, conn, sync, check, rows, byBankId } = await linked([{ ...hold, amount: 20 }, coffee])
    const [h, c] = [await byBankId('p-hold'), await byBankId('p-coffee')]
    await api('DELETE', `/ledgers/personal/transactions/${c.id}`)
    // Between the hold dropping and the charge posting, the bank lists neither.
    plaid.state.listed = []
    expect(await check(h.id)).toMatchObject({ outcome: 'removed' })
    expect(await rows()).toEqual([])
    plaid.state.batches.push({
      added: [
        plaidTx('t-hold', 'acc-chq', '2026-10-02', 22, 'Hold', { pending_transaction_id: 'p-hold' }),
        plaidTx('t-coffee', 'acc-chq', '2026-10-02', 4.5, 'Starbucks', { pending_transaction_id: 'p-coffee' }),
      ],
      removed: [{ transaction_id: 'p-hold', account_id: 'acc-chq' }],
    })
    expect((await sync(conn.id)).accounts.find((a) => a.accountId === h.accountId)).toMatchObject({ added: 0, updated: 1 })
    expect(await rows()).toEqual([[h.id, 't-hold', 'cleared', -2200]])
  })
})
