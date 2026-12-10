import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { describe, expect, it } from 'vitest'
import type { ApiKeyCreated } from '@chipmunk/shared'
import { createApp } from './app'
import { startDemo } from './services/setup'
import { categoryId, fileLegacy, testStorage } from './test/helpers'

type Json = any // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const storage = testStorage()
  startDemo(storage.registry.defaultContext())
  const app = createApp(storage, { trustedHeader: null })
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: { 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return (res.status === 204 ? undefined : await res.json()) as Json
  }
  const key = async (name: string, scopes: string[], ledgers?: string[]) =>
    ((await api('POST', '/api-keys', { name, scopes, ledgers })) as ApiKeyCreated).key
  const connect = async (apiKey: string) => {
    const client = new Client({ name: 'test-agent', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${apiKey}` } },
      fetch: async (url, init) => app.request(String(url), init),
    })
    await client.connect(transport)
    return client
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as Json
    return { text: res.content.map((c: Json) => c.text).join('\n') as string, data: res.structuredContent as Json, isError: !!res.isError }
  }
  return { storage, app, api, key, connect, call }
}

describe('MCP server', () => {
  it('needs an API key', async () => {
    const { app } = await setup()
    const res = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('Bearer')
    const bad = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer cm_nope' }, body: '{}' })
    expect(bad.status).toBe(401)
  })

  it('serves clients on the 2025 protocol too', async () => {
    const { app, key } = await setup()
    const auth = `Bearer ${await key('Legacy agent', ['read'])}`
    const rpc = async (body: object, extra: Record<string, string> = {}) => {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      // Either a JSON body or a single SSE event.
      return JSON.parse(text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as Json
    }
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old-agent', version: '1' } },
    })
    expect(init.result.serverInfo.name).toBe('chipmunk')
    expect(init.result.instructions).toContain('ledger')
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'mcp-protocol-version': '2025-06-18' })
    expect(list.result.tools.map((t: Json) => t.name)).toContain('get_month_summary')
  })

  it('lists only the tools a key may use', async () => {
    const { key, connect } = await setup()
    const names = async (k: string) => (await (await connect(k)).listTools()).tools.map((t) => t.name)
    const read = await names(await key('Reader', ['read']))
    const write = await names(await key('Writer', ['write']))
    const admin = await names(await key('Admin', ['admin']))

    expect(read).toContain('search_transactions')
    expect(read).not.toContain('add_transactions')
    expect(write).toEqual(expect.arrayContaining(['add_transactions', 'set_categories', 'list_review_queue', 'sync_banks']))
    expect(read).not.toContain('sync_banks')
    expect(write).not.toContain('create_ledger')
    expect(admin).toEqual(expect.arrayContaining(['create_ledger', 'archive_ledger', 'share_account']))
    // Sharing an account is for a full-access key. Moving and splitting are writes, and the all-ledgers list a read.
    expect(write).toEqual(expect.arrayContaining(['move_transactions', 'split_transaction']))
    expect(write).not.toContain('share_account')
    expect(read).toContain('list_account_transactions')
    expect(read).not.toContain('move_transactions')
    // Destructive admin actions stay in the app.
    for (const hidden of ['erase_ledger', 'restore_backup', 'delete_ledger', 'create_api_key']) expect(admin).not.toContain(hidden)

    const writer = await connect(await key('Writer 2', ['write']))
    expect((await writer.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(['monthly-review', 'review-queue'])
    const reader = await connect(await key('Reader 2', ['read']))
    expect((await reader.listPrompts()).prompts.map((p) => p.name)).toEqual(['monthly-review'])
  })

  it('lets an agent work the review queue and add transactions, logged under its name', async () => {
    const { key, connect, call, api } = await setup()
    const agent = await connect(await key('Budget bot', ['write']))

    const queue = await call(agent, 'list_review_queue')
    expect(queue.isError).toBe(false)
    expect(queue.data.suggested.length).toBeGreaterThan(0)
    expect(queue.data.categories.flatMap((g: Json) => g.categories)).toContain('Groceries')
    // The demo's record that looks like a transfer waits in the queue with no suggestion to accept.
    const [first, ...rest] = (queue.data.suggested as Json[]).filter((t) => !t.transferHint)

    // Recategorize one suggestion by name, dry run first.
    const dry = await call(agent, 'set_categories', { assignments: [{ id: first.id, category: 'groceries' }], dryRun: true })
    expect(dry.data).toMatchObject({ dryRun: true, updated: 1 })
    expect((await call(agent, 'get_transaction', { id: first.id })).data.transaction.needsReview).toBe(true)
    const set = await call(agent, 'set_categories', { assignments: [{ id: first.id, category: 'Groceries' }] })
    expect(set.data.changes[0]).toMatchObject({ id: first.id, to: 'Groceries' })
    expect(set.text).toContain('→ Groceries')

    if (rest.length) {
      const accepted = await call(agent, 'accept_suggestions', { ids: rest.map((t) => t.id) })
      expect(accepted.data.accepted).toBe(rest.length)
    }
    expect((await call(agent, 'list_review_queue')).data.suggested.map((t: Json) => t.transferHint)).toEqual([true])

    // Add transactions by account name, with dollars; the externalId makes a retry harmless.
    const accounts = (await call(agent, 'list_accounts')).data.accounts as Json[]
    const card = accounts.find((a) => a.type === 'credit')
    const batch = {
      transactions: [
        { account: card.name, date: '2026-10-03', amount: -18.5, payee: 'Farmers market', category: 'Groceries', externalId: 'rcpt-1' },
        { account: card.id, amount: -4.25, payee: 'Bus fare', externalId: 'rcpt-2', tags: ['commute'] },
      ],
    }
    const added = await call(agent, 'add_transactions', batch)
    expect(added.data.added.map((t: Json) => [t.payee, t.amountMinor, t.amount, t.category])).toEqual([
      ['Farmers market', -1850, '-$18.50', 'Groceries'],
      ['Bus fare', -425, '-$4.25', null], // a new payee with no history stays uncategorized
    ])
    expect(added.data.added[1]).toMatchObject({ date: '2026-10-03', tags: ['commute'] })
    const again = await call(agent, 'add_transactions', batch)
    expect(again.data).toMatchObject({ added: [], alreadyThere: [expect.anything(), expect.anything()] })

    expect((await call(agent, 'sync_banks')).text).toMatch(/No bank accounts are set up/)

    // Accounts go under an institution, by name.
    const visa = await call(agent, 'create_account', { name: 'Visa', type: 'credit', institution: 'american express' })
    expect(visa.data.account.institution).toBe('American Express')
    expect((await call(agent, 'rename_institution', { institution: 'american', newName: 'Amex' })).text).toBe('Renamed American Express to Amex.')
    expect((await call(agent, 'list_accounts')).text).toContain('Visa at Amex (credit)')

    // Mistakes come back as tool errors the agent can act on.
    const wrong = await call(agent, 'set_categories', { assignments: [{ id: first.id, category: 'Snacks' }] })
    expect(wrong.isError).toBe(true)
    expect(wrong.text).toMatch(/no category called “Snacks”.*Groceries/)

    const activity = (await api('GET', '/ledgers/personal/activity?actor=Budget%20bot&limit=200')).items as Json[]
    expect(activity.map((a) => a.action)).toEqual(expect.arrayContaining(['bulk_update', 'create']))
    expect(activity.filter((a) => a.action === 'create' && a.entity === 'transaction').map((a) => a.summary)).toEqual([
      'Added Bus fare -$4.25 on 2026-10-03',
      'Added Farmers market -$18.50 on 2026-10-03',
    ])
  })

  it('splits a transaction into categories, shows the parts, and undoes it', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Agent', ['write']))
    const added = await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -80.5, payee: 'Superstore', category: 'Groceries' }] })
    const id = added.data.added[0].id as number
    // Not the split between ledgers, and listed apart from it.
    const tools = (await agent.listTools()).tools
    expect(tools.find((t) => t.name === 'split_by_category')?.description).toContain('This is not split_transaction')

    const split = await call(agent, 'split_by_category', { id, parts: [{ category: 'Groceries', amount: -62.1 }, { category: 'Dine out', amount: -18.4, note: 'hot food' }] })
    expect(split.isError).toBe(false)
    expect(split.text).toContain('split by category: Groceries -$62.10, Dine out -$18.40')
    expect(split.data.transaction).toMatchObject({
      category: 'Groceries',
      parts: [
        { category: 'Groceries', amountMinor: -6210, amount: '-$62.10', note: null },
        { category: 'Dine out', amountMinor: -1840, amount: '-$18.40', note: 'hot food' },
      ],
    })
    const found = await call(agent, 'search_transactions', { query: 'Superstore' })
    expect(found.data.transactions[0].parts).toHaveLength(2)
    // What doesn't add up is refused in plain words.
    const bad = await call(agent, 'split_by_category', { id, parts: [{ category: 'Groceries', amount: -62.1 }, { category: null, amount: -18 }] })
    expect([bad.isError, bad.text]).toEqual([true, expect.stringContaining('The parts add up to -$80.10, not -$80.50.')])
    // One category undoes it, and so does an empty list.
    expect((await call(agent, 'update_transaction', { id, category: 'Dine out' })).data.transaction).toMatchObject({ category: 'Dine out', parts: null })
    await call(agent, 'split_by_category', { id, parts: [{ category: 'Groceries', amount: -62.1 }, { category: 'Dine out', amount: -18.4 }] })
    const undone = await call(agent, 'split_by_category', { id, parts: [] })
    expect(undone.text).toContain('Undid the split by category')
    expect(undone.data.transaction).toMatchObject({ category: 'Groceries', parts: null })
    // A read-only key doesn't have the tool.
    const reader = await connect(await key('Reader', ['read']))
    expect((await reader.listTools()).tools.map((t) => t.name)).not.toContain('split_by_category')
  })

  it('makes a transfer with a fee, shows both sides, and makes it an expense again', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Agent', ['write']))
    const added = await call(agent, 'add_transactions', {
      transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -1001.5, payee: 'To TFSA', transferAccount: 'Wealthsimple TFSA', transferFee: 1.5 }],
    })
    const out = added.data.added[0]
    expect(out).toMatchObject({ isTransfer: true, transferAccount: 'Wealthsimple TFSA', transferWaiting: false, transferFeeMinor: 150, transferFee: '$1.50', transferDiscountMinor: 0 })
    expect(added.text).toContain('transfer to Wealthsimple TFSA · including fee $1.50')
    // The TFSA isn't synced, so the app added its side, without the fee.
    const other = (await call(agent, 'search_transactions', { query: 'To TFSA', account: 'Wealthsimple TFSA' })).data.transactions[0]
    expect(other).toMatchObject({ amountMinor: 100_000, transferAccount: 'TD Chequing', transferFeeMinor: 0 })
    // A discount on the other side changes its total, and the side entered here follows.
    const discounted = await call(agent, 'update_transaction', { id: out.id, pairDiscount: 5 })
    expect(discounted.isError).toBe(false)
    expect((await call(agent, 'get_transaction', { id: other.id })).data.transaction).toMatchObject({ amountMinor: 100_500, transferDiscount: '$5.00' })
    // A category that counts makes it an expense: the side entered here goes.
    const expense = (await call(agent, 'update_transaction', { id: out.id, category: 'Groceries' })).data.transaction
    expect(expense).toMatchObject({ isTransfer: false, transferAccount: null, transferFeeMinor: 0, amountMinor: -100_150 })
    expect((await call(agent, 'get_transaction', { id: other.id })).isError).toBe(true)
  })

  it('chooses which record is a transfer’s other side, or none of them', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Agent', ['write']))
    const tfsa = (amount: number, payee: string) => call(agent, 'add_transactions', { transactions: [{ account: 'Wealthsimple TFSA', date: '2026-10-02', amount, payee }] })
    const wrong = (await tfsa(250, 'Deposit A')).data.added[0]
    const right = (await tfsa(250, 'Deposit B')).data.added[0]
    const add = (more: object) => call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -250, payee: 'To TFSA', transferAccount: 'Wealthsimple TFSA', ...more }] })
    const side = async (id: number) => (await call(agent, 'get_transaction', { id })).data.transaction
    // None of them: the app adds a record there and leaves both alone.
    expect((await add({ transferNew: true })).data.added[0]).toMatchObject({ isTransfer: true, transferWaiting: false })
    expect(await side(wrong.id)).toMatchObject({ transferAccount: null })
    expect(await side(right.id)).toMatchObject({ transferAccount: null })
    // Choosing one bonds that one, not the nearest.
    const out = (await add({ transferPair: right.id })).data.added[0]
    expect(await side(right.id)).toMatchObject({ isTransfer: true, transferAccount: 'TD Chequing' })
    expect(await side(wrong.id)).toMatchObject({ transferAccount: null })
    // Both at once is refused.
    expect((await call(agent, 'update_transaction', { id: out.id, transferPair: wrong.id, transferNew: true })).isError).toBe(true)
  })

  it('shows a recurring transfer, and leaves it out of the upcoming total', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Agent', ['write']))
    const item = (await call(agent, 'create_recurring', { payee: 'To TFSA', name: 'Saving', amount: -250, cadence: 'monthly', nextDate: '2026-10-02', account: 'TD Chequing' })).data
    // A transfer whose payee isn't the item's is offered and added by hand: it stays a transfer.
    const sent = (await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -250, payee: 'Pay myself', transferAccount: 'Wealthsimple TFSA' }] })).data.added[0]
    const candidates = await call(agent, 'recurring_payment_candidates', { id: item.id, search: 'Pay myself' })
    expect(candidates.data.candidates.map((c: Json) => c.transaction.id)).toEqual([sent.id])
    expect((await call(agent, 'add_recurring_payment', { id: item.id, transactionId: sent.id })).isError).toBe(false)
    expect((await call(agent, 'get_transaction', { id: sent.id })).data.transaction).toMatchObject({ isTransfer: true, category: 'Transfer', name: 'Saving' })

    const listed = await call(agent, 'list_recurring', {})
    expect(listed.data.items.find((r: Json) => r.id === item.id)).toMatchObject({ transfer: true })
    expect(listed.text).toMatch(/#\d+ To TFSA \(Saving\) -\$250\.00 monthly, next \S+ · active · transfer/)
    const upcoming = await call(agent, 'upcoming_payments', { days: 366 })
    const payments = upcoming.data.payments as Json[]
    expect(payments.filter((p) => p.payee === 'To TFSA').every((p) => p.transfer)).toBe(true)
    expect(upcoming.data.total.minor).toBe(payments.filter((p) => !p.transfer).reduce((s, p) => s + p.amountMinor, 0))
    expect(upcoming.text).toContain('To TFSA (Saving) -$250.00 (transfer, not in the total)')
  })

  it('speaks of a category’s kind, the Exclude from totals switch, “not a transfer any more” and the review rules', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Agent', ['write']))
    // Kinds, on the tools that list, add and change categories.
    const listed = (await call(agent, 'list_categories', {})).data.groups.flatMap((g: Json) => g.categories) as Json[]
    expect(listed.find((c) => c.name === 'Transfer')).toMatchObject({ kind: 'transfer', excludeFromTotals: true, isIncome: false })
    expect(listed.find((c) => c.name === 'Salary')).toMatchObject({ kind: 'income', isIncome: true })
    const made = (await call(agent, 'create_category', { name: 'Loan repayment', kind: 'transfer' })).data.category
    expect(made).toMatchObject({ kind: 'transfer', excludeFromTotals: true })
    expect((await call(agent, 'update_category', { category: made.id, kind: 'expense' })).data.category).toMatchObject({ kind: 'expense', excludeFromTotals: false, isIncome: false })

    // The switch is its own: it doesn't set the kind, and a record in an excluded category follows it.
    const work = (await call(agent, 'create_category', { name: 'Work trips', kind: 'expense', excludeFromTotals: true })).data.category
    expect(work).toMatchObject({ kind: 'expense', excludeFromTotals: true })
    const trip = await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -120, payee: 'Hotel', category: 'Work trips' }] })
    expect(trip.data.added[0]).toMatchObject({ counting: 'category', counted: false, notCounted: false })
    expect(trip.text).toContain('excluded from totals')
    expect((await call(agent, 'update_transaction', { id: trip.data.added[0].id, counting: 'include' })).data.transaction).toMatchObject({ counting: 'include', counted: true })
    expect((await call(agent, 'update_category', { category: work.id, excludeFromTotals: false })).data.category).toMatchObject({ kind: 'expense', excludeFromTotals: false })

    // Excluded by hand, the older `notCounted` way, when adding and changing. A transfer category on a record with no other account is refused.
    const added = await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -900, payee: 'Sofa for mum', notCounted: true }] })
    const gift = added.data.added[0]
    expect(gift).toMatchObject({ notCounted: true, counting: 'exclude', counted: false, transferHint: false })
    expect(added.text).toContain('excluded from totals')
    expect((await call(agent, 'update_transaction', { id: gift.id, notCounted: false })).data.transaction).toMatchObject({ notCounted: false, counting: 'category', counted: true })
    const refused = await call(agent, 'update_transaction', { id: gift.id, category: 'Transfer' })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('A transfer category is for a transfer. Make this a transfer with its other account')

    // `transferOutside`: a transfer with an account not in Chipmunk, in a transfer category, out of totals by its category. `false` makes it an expense again.
    const away = await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -500, payee: 'To Mum’s bank', transferOutside: true }] })
    expect(away.data.added[0]).toMatchObject({ transferOutside: true, isTransfer: false, transferAccount: null, category: 'Transfer', counted: false })
    expect(away.text).toContain('transfer with an account not in Chipmunk')
    expect(away.text).not.toContain('excluded from totals')
    expect((await call(agent, 'update_transaction', { id: gift.id, transferOutside: true })).data.transaction).toMatchObject({ transferOutside: true, category: 'Transfer' })
    expect((await call(agent, 'update_transaction', { id: gift.id, transferOutside: false })).data.transaction).toMatchObject({ transferOutside: false, category: null })

    // `transferAccount: null`: not a transfer any more. The side the app added goes, and this one is an expense with no category.
    const sent = (await call(agent, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-02', amount: -300, payee: 'To TFSA', transferAccount: 'Wealthsimple TFSA' }] })).data.added[0]
    expect(sent).toMatchObject({ isTransfer: true, category: 'Transfer' })
    expect((await call(agent, 'update_transaction', { id: sent.id, transferAccount: null })).data.transaction).toMatchObject({ isTransfer: false, transferAccount: null, category: null, amountMinor: -30_000 })

    // Review rules.
    const rule = (await call(agent, 'add_review_rule', { pattern: 'e-transfer' })).data.rule
    expect((await call(agent, 'list_review_rules', {})).data.rules).toEqual([{ id: rule.id, pattern: 'e-transfer' }])
    expect((await call(agent, 'add_review_rule', { pattern: 'E-Transfer' })).isError).toBe(true)
    expect((await call(agent, 'delete_review_rule', { id: rule.id })).isError).toBe(false)
    expect((await call(agent, 'list_review_rules', {})).data.rules).toEqual([])
    // A key that only reads can list them, not change them.
    const reader = await connect(await key('Reader', ['read']))
    const tools = (await reader.listTools()).tools.map((t) => t.name)
    expect(tools).toContain('list_review_rules')
    expect(tools).not.toContain('add_review_rule')
  })

  it('answers questions with summaries and reports', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Reader', ['read']))
    const summary = await call(agent, 'get_month_summary', { month: '2026-09' })
    expect(summary.data).toMatchObject({ ledger: 'personal', month: '2026-09' })
    expect(summary.data.spent.formatted).toMatch(/^\$[\d,]+\.\d\d$/)
    expect(summary.text).toContain('2026-09: spent $')

    const found = await call(agent, 'search_transactions', { query: 'netflix', limit: 3 })
    expect(found.data.transactions.length).toBeGreaterThan(0)
    expect(found.data.transactions.every((t: Json) => /netflix/i.test(t.payee))).toBe(true)

    for (const [name, args] of [
      ['get_net_worth', {}],
      ['spending_by_category', { from: '2026-09-01', to: '2026-09-30' }],
      ['spending_trend', { months: 3 }],
      ['top_payees', { limit: 5 }],
      ['income_vs_spending', { months: 3 }],
      ['list_recurring', {}],
      ['upcoming_payments', {}],
      ['list_categories', {}],
      ['list_tags', {}],
      ['list_ledgers', {}],
    ] as const) {
      const r = await call(agent, name, args)
      expect(r.isError, `${name}: ${r.text}`).toBe(false)
      expect(r.text.length, name).toBeGreaterThan(0)
    }

    const resources = (await agent.listResources()).resources.map((r) => r.uri)
    expect(resources).toEqual(expect.arrayContaining(['ledger://personal/categories', 'ledger://personal/accounts']))
    const cats = await agent.readResource({ uri: 'ledger://personal/categories' })
    expect(JSON.parse((cats.contents[0] as Json).text).groups.length).toBeGreaterThan(3)

    const prompt = await agent.getPrompt({ name: 'monthly-review', arguments: { month: '2026-09' } })
    expect((prompt.messages[0]!.content as Json).text).toContain('get_month_summary')
    expect((prompt.messages[0]!.content as Json).text).toContain('get_report')
  })

  it('runs a saved report, or one with its own filter', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Reader', ['read']))
    const listed = await call(agent, 'list_custom_reports', {})
    expect(listed.data.reports).toEqual([expect.objectContaining({ name: 'Everyday spending', range: 'Last 12 months', warnings: [] })])
    expect(listed.text).toContain('Everyday spending: Spending: Filter out #trip-japan · Filter out one-time charges of $1,000 or more')

    const everything = await call(agent, 'get_report', {})
    const everyday = await call(agent, 'get_report', { report: 'everyday spending' })
    expect(everyday.isError, everyday.text).toBe(false)
    expect(everyday.data).toMatchObject({ report: 'Everyday spending', range: 'Last 12 months', warnings: [] })
    expect(everyday.data.spent.minor + everyday.data.filteredOut.spent.minor).toBe(everything.data.spent.minor)
    expect(everyday.data.filteredOut.biggest[0].why.length).toBeGreaterThan(0)
    expect(everyday.text).toMatch(/^Everyday spending, Last 12 months \(.+\): spent \$/)

    // Its own conditions, added to the report's.
    const lessGroceries = await call(agent, 'get_report', { report: 'Everyday spending', spending: { filterOut: [{ categories: ['Groceries'] }] }, range: '3m', compare: 'last-year' })
    expect(lessGroceries.data.filter).toContain('Filter out Groceries')
    expect(lessGroceries.data.comparison).toMatchObject({ range: expect.stringContaining('–') })
    const onlyNetflix = await call(agent, 'get_report', { spending: { only: { payees: ['Netflix'] } } })
    expect(onlyNetflix.isError, onlyNetflix.text).toBe(false)
    expect(onlyNetflix.data.spent.minor).toBeGreaterThan(0)

    // By a category's group and labels: Food without its wants is the groceries.
    const groceries = await call(agent, 'get_report', { spending: { only: { categories: ['Groceries'] } } })
    const food = await call(agent, 'get_report', { spending: { only: { groups: ['food'] }, filterOut: [{ labels: ['Wants'] }] } })
    expect(food.isError, food.text).toBe(false)
    expect(food.data).toMatchObject({ filter: 'Spending: Only the Food group · Filter out the Wants label', spent: groceries.data.spent })
    const unlabelled = await call(agent, 'get_report', { spending: { only: { labels: ['none'] }, filterOut: [{ groups: ['Food', 'none'], atLeast: 100 }] } })
    expect(unlabelled.data.filter).toBe('Spending: Only charges with no label · Filter out charges of $100 or more in the Food group or no group')

    for (const [args, says] of [
      [{ report: 'Nope' }, 'no custom report “Nope”'],
      [{ spending: { only: { tags: ['nope'] } } }, 'no tag “nope”'],
      [{ spending: { only: { groups: ['Nope'] } } }, 'no category group called “Nope”'],
      [{ spending: { filterOut: [{ labels: ['Nope'] }] } }, 'no label called “Nope”'],
      [{ spending: { only: { payees: ['No such payee'] } } }, 'no payee called'],
      [{ range: 'forever' }, "isn't a range"],
    ] as const) {
      const r = await call(agent, 'get_report', args)
      expect(r.isError).toBe(true)
      expect(r.text).toContain(says)
    }

    // The other report tools and search take a report too.
    const all = await call(agent, 'spending_by_category', { from: '2026-01-01', to: '2026-10-31' })
    const some = await call(agent, 'spending_by_category', { from: '2026-01-01', to: '2026-10-31', report: 'Everyday spending' })
    expect(some.data.total.minor).toBeLessThan(all.data.total.minor)
    for (const name of ['spending_trend', 'top_payees', 'income_vs_spending']) {
      const r = await call(agent, name, { report: 'Everyday spending', spending: { filterOut: [{ categories: ['Groceries'] }] } })
      expect(r.isError, `${name}: ${r.text}`).toBe(false)
    }
    const trip = await call(agent, 'search_transactions', { report: 'Everyday spending', filteredOut: true, query: 'japan', limit: 5 })
    expect(trip.isError, trip.text).toBe(false)
  })

  it('saves, changes and deletes a custom report', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Writer', ['read', 'write']))
    const saved = await call(agent, 'save_custom_report', { name: 'No groceries', report: 'Everyday spending', spending: { filterOut: [{ categories: ['Groceries'] }] }, range: '6m' })
    expect(saved.isError, saved.text).toBe(false)
    expect(saved.data).toMatchObject({ name: 'No groceries', created: true })
    expect(saved.data.filter).toContain('Filter out #trip-japan')
    expect(saved.data.filter).toContain('Filter out Groceries')
    expect((await call(agent, 'save_custom_report', { name: 'no groceries' })).text).toContain('already a report called “No groceries”')
    const changed = await call(agent, 'save_custom_report', { name: 'No groceries', replace: true, spending: { only: { categories: ['Groceries'] } } })
    expect(changed.data).toMatchObject({ created: false, filter: 'Spending: Only Groceries' })
    expect((await call(agent, 'get_report', { report: 'No groceries' })).data.range).toBe('Last 6 months')
    expect((await call(agent, 'delete_custom_report', { report: 'No groceries' })).text).toContain('Deleted the custom report No groceries')
    expect((await call(agent, 'list_custom_reports', {})).data.reports.map((r: Json) => r.name)).toEqual(['Everyday spending'])
  })

  it('keeps a key to its ledgers and uses its ledger by default', async () => {
    const { key, connect, call, api } = await setup()
    await api('POST', '/ledgers', { name: 'Family', start: 'empty' })
    const agent = await connect(await key('Family bot', ['write'], ['family']))

    const ledgers = await call(agent, 'list_ledgers')
    expect(ledgers.data.ledgers.map((l: Json) => l.slug)).toEqual(['family'])
    expect((await call(agent, 'list_accounts')).data.ledger).toBe('family')
    const other = await call(agent, 'list_accounts', { ledger: 'personal' })
    expect(other.isError).toBe(true)
    expect(other.text).toContain('Family (family)')
  })

  it('previews an import before committing it', async () => {
    const { key, connect, call } = await setup()
    const agent = await connect(await key('Importer', ['write']))
    const rows = [
      { date: '2026-10-02', payee: 'NEW CAFE 123', amount: -6.5, externalId: 'x1' },
      { date: '2026-10-02', payee: 'ANOTHER SHOP', amount: -20, externalId: 'x2' },
    ]
    const preview = await call(agent, 'import_transactions', { account: 'TD Chequing', rows })
    expect(preview.data).toMatchObject({ committed: false, newRows: 2, duplicates: 0 })
    expect(preview.text).toContain('confirm: true')
    const done = await call(agent, 'import_transactions', { account: 'TD Chequing', rows, confirm: true })
    expect(done.data).toMatchObject({ committed: true, newRows: 2 })
    const again = await call(agent, 'import_transactions', { account: 'TD Chequing', rows, confirm: true })
    expect(again.data).toMatchObject({ committed: true, newRows: 0, duplicates: 2 })
  })

  it('lists a shared account’s transactions in every ledger with their tags and a transfer’s other account and ledger', async () => {
    const { key, connect, call, api } = await setup()
    await api('POST', '/ledgers', { name: 'Family' })
    const admin = await connect(await key('Admin', ['admin']))
    const visa = ((await call(admin, 'list_accounts')).data.accounts as Json[]).find((a) => a.type === 'credit')
    await call(admin, 'share_account', { account: visa.id, ledgers: ['personal', 'family'] })
    await call(admin, 'add_transactions', { ledger: 'family', transactions: [{ account: visa.id, date: '2026-10-05', amount: -40, payee: 'Zoo', tags: ['trip'] }] })
    await call(admin, 'add_transactions', { transactions: [{ account: 'TD Chequing', date: '2026-10-05', amount: -200, payee: 'Pay the card', transferAccount: visa.id }] })
    const listed = await call(admin, 'list_account_transactions', { account: visa.id, from: '2026-10-05', to: '2026-10-05' })
    const rows = listed.data.transactions as Json[]
    expect(rows.find((t) => t.payee === 'Zoo')).toMatchObject({ ledger: 'family', tags: ['trip'], isTransfer: false, transferAccount: null, transferLedger: null })
    expect(rows.find((t) => t.amountMinor === 20_000)).toMatchObject({ ledger: 'personal', tags: [], isTransfer: true, transferAccount: 'TD Chequing', transferLedger: 'personal' })
    expect(listed.text).toContain('· family · uncategorized · #trip ·')
    expect(listed.text).toContain('· transfer from TD Chequing in personal ·')
  })

  it('lists a shared account’s transactions to a key for some of its ledgers with only those ledgers’ rows and balances', async () => {
    const { key, connect, call, api } = await setup()
    await api('POST', '/ledgers', { name: 'Family' })
    await api('POST', '/ledgers', { name: 'Cottage' })
    const admin = await connect(await key('Admin', ['admin']))
    const visa = ((await call(admin, 'list_accounts')).data.accounts as Json[]).find((a) => a.type === 'credit')
    await call(admin, 'share_account', { account: visa.id, ledgers: ['personal', 'family', 'cottage'] })
    await call(admin, 'add_transactions', { ledger: 'family', transactions: [{ account: visa.id, date: '2026-10-05', amount: -40, payee: 'Zoo' }] })
    await call(admin, 'add_transactions', { ledger: 'cottage', transactions: [{ account: visa.id, date: '2026-10-05', amount: -30, payee: 'Hidden' }] })
    const day = { account: visa.id, from: '2026-10-05', to: '2026-10-05' }
    expect(((await call(admin, 'list_account_transactions', day)).data.transactions as Json[]).map((t) => t.payee).sort()).toEqual(['Hidden', 'Zoo'])

    const two = await connect(await key('Two ledgers', ['read'], ['personal', 'family']))
    const listed = await call(two, 'list_account_transactions', day)
    expect(listed.isError).toBe(false)
    expect((listed.data.transactions as Json[]).map((t) => [t.payee, t.ledger])).toEqual([['Zoo', 'family']])
    expect(listed.text).not.toContain('Hidden')
    // Its balances and the account's total count Personal and Family only.
    const part = async (ledger: string) => ((await call(two, 'list_accounts', { ledger })).data.accounts as Json[]).find((a) => a.id === visa.id)
    const [personal, family] = [await part('personal'), await part('family')]
    expect(personal.sharing.totalBalanceMinor).toBe(personal.balanceMinor + family.balanceMinor)
    expect(family.sharing.totalBalanceMinor).toBe(personal.sharing.totalBalanceMinor)
    const newest = ((await call(two, 'list_account_transactions', { account: visa.id, limit: 1 })).data.transactions as Json[])[0]
    expect(newest.balanceAfterMinor).toBe(personal.sharing.totalBalanceMinor)
  })

  it('archives a shared account’s home only once its question is answered, and refuses what a key for one ledger can’t reach', async () => {
    const { storage, key, connect, call, api } = await setup()
    await api('POST', '/ledgers', { name: 'Family' })
    const admin = await connect(await key('Admin', ['admin']))
    const visa = ((await call(admin, 'list_accounts')).data.accounts as Json[]).find((a) => a.type === 'credit')
    expect(visa.sharing).toBeNull()
    // Sharing is changed in the home, with ledgers given by name or slug.
    const shared = await call(admin, 'share_account', { account: visa.id, ledgers: ['personal', 'Family'] })
    expect(shared.isError).toBe(false)
    expect(shared.data).toMatchObject({ home: 'personal', added: ['family'], ledgers: [{ ledger: 'personal' }, { ledger: 'family', transactionCount: 0, balanceMinor: 0 }] })
    expect(shared.text).toContain(`${visa.name} is shared by Personal (${visa.balance}), Family ($0.00): ${visa.balance} in all. Its home is Personal.`)
    expect((await call(admin, 'share_account', { ledger: 'family', account: visa.id, ledgers: ['family'] })).text).toBe(`${visa.name}’s home is Personal. Its sharing is changed there.`)
    expect((await call(admin, 'share_account', { account: 'TD Chequing', ledgers: ['personal', 'family'] })).text).toBe('Only credit cards can be shared for now, and TD Chequing isn’t one.')
    expect((await call(admin, 'share_account', { account: visa.id, ledgers: ['personal', 'nowhere'] })).text).toContain('There\'s no ledger called “nowhere”.')

    // The default ledger opens the app, so Family is made the default before Personal is archived.
    const family = ((await api('GET', '/ledgers')) as Json[]).find((l) => l.slug === 'family')
    await api('PATCH', `/ledgers/${family.id}`, { isDefault: true })
    const asked = await call(admin, 'archive_ledger', { ledger: 'personal' })
    expect(asked.isError).toBe(false)
    expect(asked.data).toEqual({
      questions: [{ id: `home:${visa.id}`, text: `${visa.name}’s home is Personal. Which ledger becomes its home?`, note: 'New transactions from sync and CSV go to the new home. Nothing already recorded moves.', options: [{ value: 'family', label: 'Family' }] }],
      notices: asked.data.notices,
      blockers: [],
    })
    expect(asked.data.notices[0]).toContain(`${visa.name}’s opening balance and recorded balances move to Family.`)
    expect(asked.text).toContain(`Personal wasn’t archived. Answer first, in \`answers\`:\nhome:${visa.id}: ${visa.name}’s home is Personal. Which ledger becomes its home? New transactions from sync and CSV go to the new home. Nothing already recorded moves.\n  "family": Family`)
    expect(((await api('GET', '/ledgers')) as Json[]).find((l) => l.slug === 'personal').archived).toBe(false)
    expect((await call(admin, 'archive_ledger', { ledger: 'personal', answers: { [`home:${visa.id}`]: 'nowhere' } })).isError).toBe(true)

    // A key for Personal alone can't answer: applying the answer writes in Family.
    const limited = await connect(await key('Personal only', ['admin'], ['personal']))
    const blocked = await call(limited, 'archive_ledger', { ledger: 'personal' })
    expect(blocked.data.blockers).toHaveLength(1)
    expect(blocked.data.ledger).toBeUndefined()
    expect(blocked.text).toContain('Personal can’t be archived:')
    // Nor stop sharing or list the whole account, and it sees its part beside the total.
    // A move or a split with Family never reaches the server: the tool can't name a ledger the key
    // can't use (the server's own 403s are tested over HTTP).
    const payment = await api('POST', '/ledgers/personal/transactions', { accountId: visa.id, date: '2026-10-01', amountMinor: 10_000, payee: 'PAYMENT THANK YOU' })
    fileLegacy(storage.registry.context('personal'), payment.id)
    const unknown = 'There\'s no ledger called “family”. Ledgers: Personal (personal).'
    expect((await call(limited, 'move_transactions', { ids: [payment.id], to: 'family' })).text).toBe(unknown)
    expect((await call(limited, 'split_transaction', { id: payment.id, shares: [{ ledger: 'family', amount: 1 }] })).text).toBe(unknown)
    // The admin's key splits the same payment, so only the ledger stopped the other.
    expect((await call(admin, 'split_transaction', { ledger: 'personal', id: payment.id, shares: [{ ledger: 'family', amount: 1 }], dryRun: true })).isError).toBe(false)
    // Nor can it name Family to share_account, so that tool never shows it a ledger it can't use.
    expect((await call(limited, 'share_account', { account: visa.id, ledgers: ['personal', 'family'], dryRun: true })).text).toBe(unknown)
    expect((await call(limited, 'share_account', { account: visa.id, ledgers: ['personal'] })).text).toBe(`Not allowed: This key can’t use every ledger that has ${visa.name}, so it can’t stop sharing it with Family. Do it in the app.`)
    expect((await call(limited, 'list_account_transactions', { account: visa.id })).text).toBe(`Not allowed: This key can’t see every ledger that has ${visa.name}`)
    expect(((await call(limited, 'list_accounts')).data.accounts as Json[]).find((a) => a.id === visa.id)).toMatchObject({
      balanceMinor: visa.balanceMinor + 10_000,
      sharing: { home: 'personal', isHome: true, ledgers: ['personal', 'family'], totalBalanceMinor: visa.balanceMinor + 10_000 },
    })

    const done = await call(admin, 'archive_ledger', { ledger: 'personal', answers: { [`home:${visa.id}`]: 'family' } })
    expect(done.isError).toBe(false)
    expect(done.data.ledger).toMatchObject({ slug: 'personal', archived: true })
    expect(done.data.changes[0]).toBe(`Family is ${visa.name}’s home now.`)
    expect(done.text).toContain(`Archived Personal.\nFamily is ${visa.name}’s home now.`)
    expect(((await call(admin, 'list_accounts', { ledger: 'family' })).data.accounts as Json[])[0]).toMatchObject({ id: visa.id, sharing: { home: 'family', isHome: true } })
  })
})
