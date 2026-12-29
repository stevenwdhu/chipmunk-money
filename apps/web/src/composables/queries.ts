import { computed, shallowRef, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { keepPreviousData, useInfiniteQuery, type QueryClient, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/vue-query'
import { UNGROUPED_COLOR } from '@chipmunk/shared'
import type {
  Account,
  AccountCreate,
  AccountSharing,
  AccountSharingSet,
  AccountTransactionPage,
  ActivityPage,
  AiJobStatus,
  AiRecord,
  AiRetry,
  ApiKey,
  ApiKeyCreate,
  ApiKeyCreated,
  AccountBankLink,
  AccountBankPreview,
  AccountBankSwitch,
  BankConnection,
  BankPayload,
  BankConnectionCreate,
  SyncResult,
  AccountUpdate,
  AiUsage,
  ChatgptModel,
  ChatgptStatus,
  BalancePoint,
  BalanceUpdate,
  BulkUpdate,
  Category,
  CategoryCreate,
  CategoryGroup,
  CategoryJoinItem,
  CategoryList,
  CategoryMergeResult,
  CategorySharing,
  CategoryAmount,
  CategorySuggestion,
  CategoryUpdate,
  ImportBatch,
  Label,
  LabelCategories,
  LabelCreate,
  LabelUpdate,
  PlaidConnect,
  PlaidLinkToken,
  PlaidLinkTokenRequest,
  ImportCommitInput,
  LinkableBankAccount,
  LinkPreview,
  ImportPreviewInput,
  ImportPreviewRow,
  ImportResult,
  Institution,
  InstitutionUpdate,
  Ledger,
  LedgerAction,
  LedgerActionResult,
  LedgerAnswers,
  LedgerCreate,
  LedgerQuestions,
  LedgerUpdate,
  LedgerUpdateResult,
  MoveResult,
  MonthSummary,
  NetWorthReport,
  PayeeChoice,
  PayeeNamePreview,
  PayeeNamePreviewQuery,
  PayeeNameRule,
  PayeeNameRuleCreate,
  PayeeTidyPreview,
  PayeeTidyStatus,
  PayeeNameRuleUpdate,
  PayeeRename,
  PayeeWordingsName,
  PayeeChoiceUpdate,
  PayeeRule,
  PayeeTotal,
  PeriodSummary,
  RecurringCreate,
  RecurringItem,
  RecurringPaymentCandidate,
  LinkCandidate,
  LinkedTransaction,
  LinkKind,
  TransactionLinksSet,
  TransactionLinksSetTogether,
  RecurringStatus,
  RecurringUpdate,
  ReviewRule,
  ReviewRuleCreate,
  Settings,
  SettingsUpdate,
  SetupStatus,
  SharingChange,
  SplitResult,
  SuggestCategoryInput,
  SwitchResult,
  Tag,
  Transaction,
  TransactionCreate,
  TransactionDays,
  TransactionListItem,
  TransactionMove,
  TransactionPage,
  TransactionQuery,
  TransactionSpan,
  TransactionSplitSet,
  TransactionUpdate,
  TransferCandidate,
  TrendReport,
  CustomReport,
  CustomReportCreate,
  CustomReportUpdate,
  PayeeSearchResult,
  PendingCheck,
  ReportPurchases,
  UpcomingPayment,
  WealthsimpleConnect,
  WealthsimpleConnectResult,
} from '@chipmunk/shared'
import { api } from '@/lib/api'
import { currentLedger, ledgerApi, ledgerPath, useLedger } from '@/lib/ledger'
import { toListRow, type ListRow } from '@/lib/sharing'
import { acrossName, hintCategory } from '@/lib/transfer'

/** Query keys that aren't one ledger's. */
const appKeys = {
  settings: ['settings'] as const,
  ledgers: ['ledgers'] as const,
  aiUsage: ['ai-usage'] as const,
  /** Payee names: your rules and AI tidying (app-wide). */
  payeeNames: ['payee-names'] as const,
  chatgpt: ['chatgpt'] as const,
  /** The shared category list (App settings → Categories). */
  sharedCategories: ['shared-categories'] as const,
  apiKeys: ['api-keys'] as const,
  bank: ['bank'] as const,
}

/** Query keys of one ledger's data. Keyed by the ledger's slug so caches for different ledgers never mix. */
const keysOf = (slug: () => string) => {
  const lk = (...parts: string[]) => ['l', slug(), ...parts]
  return {
    ledger: () => lk(),
    accounts: () => lk('accounts'),
    categories: () => lk('categories'),
    tags: () => lk('tags'),
    payees: () => lk('payees'),
    reviewRules: () => lk('review-rules'),
    transactions: () => lk('transactions'),
    summary: () => lk('summary'),
    reports: () => lk('reports'),
    /** Under reports, so whatever refreshes reports refreshes what a report says is missing. */
    customReports: () => lk('reports', 'custom'),
    recurring: () => lk('recurring'),
    aiStatus: () => lk('ai-status'),
    setup: () => lk('setup'),
    importBatches: () => lk('import-batches'),
    activity: () => lk('activity'),
  }
}

const scopeOf = (slug: () => string) => ({ slug, lapi: ledgerApi(slug), keys: { ...appKeys, ...keysOf(slug) } })

/**
 * The ledger a composable works in (a LedgerScope above, else the one the app shows), its client and
 * its keys. There's no module-level `lapi` or ledger `keys` in this file, so one that forgets this doesn't compile.
 */
const useScope = () => scopeOf(useLedger())

/** The ledger the app shows, for what's called outside a component. */
const current = scopeOf(() => currentLedger.value)
const currentKeys = current.keys
export { currentKeys as keys }

/** Refreshes one ledger's data after a change there (useInvalidateLedger). */
function invalidateIn(qc: QueryClient, ledger: string) {
  const keys = keysOf(() => ledger)
  // Not the ledger on screen: its lists (an All ledgers list) are refreshed before the change is done.
  const foreign = ledger !== currentLedger.value
  const others =
    foreign || qc.getQueryData<Account[]>(keys.accounts())?.some((a) => a.sharing)
      ? qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'l' && q.queryKey[1] !== ledger })
      : undefined
  return Promise.all([
    foreign ? others : undefined,
    qc.invalidateQueries({ queryKey: keys.transactions() }),
    qc.invalidateQueries({ queryKey: keys.accounts() }),
    qc.invalidateQueries({ queryKey: keys.summary() }),
    qc.invalidateQueries({ queryKey: keys.reports() }),
    qc.invalidateQueries({ queryKey: keys.recurring() }),
    qc.invalidateQueries({ queryKey: keys.tags() }),
    qc.invalidateQueries({ queryKey: keys.payees() }),
  ])
}

/**
 * Anything that changes money moves these views. With a shared account in this ledger, a change here
 * moves the other ledgers' parts, totals and all-ledgers lists too, so what they have is marked
 * stale. None of it is on screen, so nothing is asked for until one of them is opened.
 * It takes no arguments: it's passed as `onSuccess`, which is called with the answer.
 */
export function useInvalidateLedger() {
  const qc = useQueryClient()
  const { slug } = useScope()
  return () => invalidateIn(qc, slug())
}

/** What a ledger asks before it's deleted, erased or archived, and what that would do (useLedgerQuestions). */
const isQuestions = (key: readonly unknown[]) => key[0] === 'l' && key[2] === 'questions'

/**
 * What changes more than one ledger refreshes everything: a move, a split, a change to how an
 * account is shared, and deleting, erasing or archiving a ledger. All but a ledger's questions,
 * which are asked each time their dialog opens: asked again here, after the action they were for,
 * they'd be about a ledger that may be gone.
 */
export function useInvalidateAll() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ predicate: (q) => !isQuestions(q.queryKey) })
}

/** The same request as a dry run: the server works it all out, answers it, and changes nothing. */
const dry = (path: string) => `${path}?dryRun=true`

// Settings ------------------------------------------------------------------

export function useSettings() {
  return useQuery({ queryKey: appKeys.settings, queryFn: () => api.get<Settings>('/settings'), staleTime: 60_000 })
}

/** The fallback AI provider becomes the primary one, and the primary the fallback, keys and all. */
export function useSwapAiProviders() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.post<Settings>('/settings/ai/swap'),
    onSuccess: (data) => qc.setQueryData(appKeys.settings, data),
  })
}

export function useUpdateSettings() {
  const { keys } = useScope()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: SettingsUpdate) => api.patch<Settings>('/settings', input),
    onSuccess: (data, input) => {
      qc.setQueryData(keys.settings, data)
      // Dates (and so totals) move with the time zone and the week start; other settings don't touch them.
      if (input.timezone !== undefined || input.firstDayOfWeek !== undefined) {
        qc.invalidateQueries({ queryKey: keys.summary() })
        qc.invalidateQueries({ queryKey: keys.reports() })
      }
    },
  })
}

/**
 * Signing in with ChatGPT, for the provider that uses your ChatGPT plan: its status (checked every
 * 2 seconds while `waiting` for a sign-in in another tab), the models the plan offers, and signing
 * in and out.
 */
export function useChatgpt(waiting: MaybeRefOrGetter<boolean>) {
  const qc = useQueryClient()
  const status = useQuery({
    queryKey: appKeys.chatgpt,
    queryFn: () => api.get<ChatgptStatus>('/settings/ai/chatgpt'),
    refetchInterval: computed(() => (toValue(waiting) ? 2000 : false)),
  })
  const models = useQuery({
    queryKey: [...appKeys.chatgpt, 'models'],
    queryFn: () => api.get<ChatgptModel[]>('/settings/ai/chatgpt/models'),
    enabled: computed(() => !!status.data.value?.signedIn && status.data.value.planUsage),
    staleTime: 5 * 60_000,
    retry: false,
  })
  return {
    status,
    models,
    start: useMutation({ mutationFn: () => api.post<{ url: string }>('/settings/ai/chatgpt/sign-in') }),
    finish: useMutation({
      mutationFn: (url: string) => api.post<ChatgptStatus>('/settings/ai/chatgpt/finish', { url }),
      onSuccess: (s) => qc.setQueryData(appKeys.chatgpt, s),
    }),
    signOut: useMutation({
      mutationFn: () => api.del<{ note: string | null }>('/settings/ai/chatgpt'),
      onSuccess: () => qc.invalidateQueries({ queryKey: appKeys.chatgpt }),
    }),
  }
}

/** What AI was asked to do. Checked often while a failed request is being asked again. */
export function useAiUsage() {
  return useQuery({
    queryKey: appKeys.aiUsage,
    queryFn: () => api.get<AiUsage>('/ai/usage'),
    refetchInterval: (q) => (q.state.data?.retrying ? 1500 : false),
  })
}

/**
 * Asks AI again about one failed request, or every one that can be retried, in the background
 * (see useAiUsage). The usage is read again whatever the answer: a request that was refused may have
 * been answered or stopped being needed since it was listed.
 */
export function useAiRetryMutations() {
  const qc = useQueryClient()
  const started = () => {
    // What shows AI at work elsewhere: a ledger's categorizing and the naming of payees.
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'l' && q.queryKey[2] === 'ai-status' })
    void qc.invalidateQueries({ queryKey: [...appKeys.payeeNames, 'tidy'] })
  }
  const onSettled = () => qc.invalidateQueries({ queryKey: appKeys.aiUsage })
  return {
    one: useMutation({
      mutationFn: (record: Pick<AiRecord, 'id' | 'ledgerSlug'>) => api.post<AiRetry>(ledgerPath(`/ai/usage/${record.id}/retry`, record.ledgerSlug)),
      onSuccess: started,
      onSettled,
    }),
    all: useMutation({ mutationFn: () => api.post<AiRetry>('/ai/usage/retry'), onSuccess: started, onSettled }),
  }
}

// Accounts ------------------------------------------------------------------

export function useAccounts() {
  const { lapi, keys } = useScope()
  const q = useQuery({ queryKey: computed(() => keys.accounts()), queryFn: () => lapi.get<Account[]>('/accounts') })
  const byId = computed(() => new Map((q.data.value ?? []).map((a) => [a.id, a])))
  const active = computed(() => (q.data.value ?? []).filter((a) => !a.archived))
  /** The open accounts this ledger looks after: its own, and the shared ones it's the home of (CSV and the bank go there). */
  const managed = computed(() => active.value.filter(managedHere))
  return { ...q, byId, active, managed }
}

/**
 * The accounts of the caller's other ledgers that this ledger doesn't have, under the first ledger
 * that has each: to choose or name a transfer's other side there. Asked for only while `on`.
 */
export function useOtherAccounts(on: MaybeRefOrGetter<boolean> = true) {
  const { all } = useLedgers()
  const own = useAccounts()
  const { slug } = useScope()
  const ledgers = computed(() => all.value.filter((l) => l.slug !== slug()))
  const lists = useQueries({
    // That ledger's own key, so whatever refreshes its accounts refreshes these.
    queries: computed(() => ledgers.value.map((l) => ({ queryKey: ['l', l.slug, 'accounts'], queryFn: () => api.get<Account[]>(ledgerPath('/accounts', l.slug)), enabled: toValue(on) }))),
  })
  const byLedger = computed(() => {
    const seen = new Set(own.byId.value.keys())
    return ledgers.value.map((ledger, i) => ({ ledger, accounts: (lists.value[i]?.data ?? []).filter((a) => !seen.has(a.id) && !!seen.add(a.id)) }))
  })
  const byId = computed(() => new Map(byLedger.value.flatMap((g) => g.accounts.map((account) => [account.id, { account, ledger: g.ledger }] as const))))
  return { byLedger, byId }
}

/** A transfer's other account by name: this ledger's, or with its ledger when another ledger holds the other side ("Joint · Family"). */
export function useTransferAccountName(across: MaybeRefOrGetter<boolean>) {
  const { byId } = useAccounts()
  const others = useOtherAccounts(across)
  return (tx: Pick<Transaction, 'transferAccountId' | 'transferLedger'>) => {
    const id = tx.transferAccountId ?? -1
    return acrossName(byId.value.get(id)?.name ?? others.byId.value.get(id)?.account.name, tx.transferLedger)
  }
}

/** This ledger is the account's home, or the only ledger that has it. */
export const managedHere = (a: Pick<Account, 'sharing'>) => !a.sharing || a.sharing.isHome

export function useAccountMutations() {
  const { lapi } = useScope()
  const invalidate = useInvalidateLedger()
  const invalidateAll = useInvalidateAll()
  return {
    create: useMutation({ mutationFn: (input: AccountCreate) => lapi.post<Account>('/accounts', input), onSuccess: invalidate }),
    update: useMutation({
      mutationFn: ({ id, ...input }: AccountUpdate & { id: number }) => lapi.patch<Account>(`/accounts/${id}`, input),
      onSuccess: invalidate,
    }),
    // A split-off account leaves its bank ids with the account it came from, in another ledger.
    remove: useMutation({ mutationFn: (id: number) => lapi.del(`/accounts/${id}`), onSuccess: invalidateAll }),
    setBalance: useMutation({
      mutationFn: ({ id, ...input }: BalanceUpdate & { id: number }) => lapi.post<Account>(`/accounts/${id}/balance`, input),
      onSuccess: invalidate,
    }),
    deleteSnapshot: useMutation({
      mutationFn: ({ id, snapshotId }: { id: number; snapshotId: number }) => lapi.del(`/accounts/${id}/snapshots/${snapshotId}`),
      onSuccess: invalidate,
    }),
  }
}

/** Institutions sit under the accounts key: adding or moving an account can create one or change its count. */
export function useInstitutions() {
  const { lapi, keys } = useScope()
  const q = useQuery({ queryKey: computed(() => [...keys.accounts(), 'institutions']), queryFn: () => lapi.get<Institution[]>('/institutions') })
  const byId = computed(() => new Map((q.data.value ?? []).map((i) => [i.id, i])))
  return { ...q, byId }
}

/** Accounts under their institutions, in the institutions' order. */
export function useGroupedAccounts(accounts: MaybeRefOrGetter<Account[]>) {
  const { data } = useInstitutions()
  return computed(() => {
    const order = new Map((data.value ?? []).map((i, n) => [i.id, n]))
    const groups = new Map<number, { id: number; name: string; accounts: Account[] }>()
    for (const a of toValue(accounts)) {
      const g = groups.get(a.institutionId) ?? { id: a.institutionId, name: a.institution, accounts: [] }
      g.accounts.push(a)
      groups.set(a.institutionId, g)
    }
    const rank = (id: number) => order.get(id) ?? Number.MAX_SAFE_INTEGER
    return [...groups.values()].sort((x, y) => rank(x.id) - rank(y.id))
  })
}

export function useInstitutionMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const invalidate = () => qc.invalidateQueries({ queryKey: keys.accounts() })
  return {
    update: useMutation({
      mutationFn: ({ id, ...input }: InstitutionUpdate & { id: number }) => lapi.patch<Institution>(`/institutions/${id}`, input),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: ({ id, moveTo }: { id: number; moveTo?: number }) => lapi.del(`/institutions/${id}${moveTo ? `?moveTo=${moveTo}` : ''}`),
      onSuccess: invalidate,
    }),
    reorder: useMutation({ mutationFn: (ids: number[]) => lapi.post<Institution[]>('/institutions/reorder', { ids }), onSuccess: invalidate }),
  }
}

/** An account's recorded balances. They're its home's: a ledger it's shared with doesn't ask (`enabled`). */
export function useSnapshots(accountId: MaybeRefOrGetter<number>, enabled: MaybeRefOrGetter<boolean> = true) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.accounts(), toValue(accountId), 'snapshots']),
    queryFn: () =>
      lapi.get<Array<{ id: number; date: string; balanceMinor: number; source: string }>>(
        `/accounts/${toValue(accountId)}/snapshots`,
      ),
    enabled: computed(() => toValue(enabled)),
  })
}

/** What recording a balance would give, with nothing recorded: the account as it would be. */
export function previewBalance({ id, ...input }: BalanceUpdate & { id: number }) {
  return current.lapi.post<Account>(dry(`/accounts/${id}/balance`), input)
}

// Shared accounts -------------------------------------------------------------

/**
 * How an account is shared: its home, the ledger that carries its opening balance, and each ledger
 * that has it with what it holds and its balance on it. Asked in the account's home only (a ledger
 * it's shared with gets a 409), so `enabled` says when.
 */
export function useAccountSharing(accountId: MaybeRefOrGetter<number | null>, enabled: MaybeRefOrGetter<boolean> = true) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.accounts(), toValue(accountId), 'sharing']),
    queryFn: () => lapi.get<AccountSharing>(`/accounts/${toValue(accountId)}/sharing`),
    enabled: computed(() => toValue(accountId) !== null && toValue(enabled)),
    retry: false,
  })
}

/** What a change to how an account is shared would do, with nothing changed. */
export function previewAccountSharing(id: number, input: AccountSharingSet, client = current.lapi) {
  return client.put<SharingChange>(dry(`/accounts/${id}/sharing`), input)
}

/**
 * The same, kept while the dialog shows it, so each choice's answer is asked for once (nothing
 * while `input` is null). Under the accounts key: whatever changes a balance asks again.
 */
export function useAccountSharingPreview(accountId: MaybeRefOrGetter<number | null>, input: MaybeRefOrGetter<AccountSharingSet | null>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.accounts(), toValue(accountId), 'sharing', 'preview', toValue(input)]),
    queryFn: () => previewAccountSharing(toValue(accountId)!, toValue(input)!, lapi),
    enabled: computed(() => toValue(accountId) !== null && toValue(input) !== null),
    retry: false,
  })
}

/**
 * Changes which ledgers have an account and which one is its home. It doesn't wait for the refresh:
 * this ledger may no longer have the account, and the page that showed it goes elsewhere first.
 */
export function useSetAccountSharing() {
  const { slug, lapi, keys } = useScope()
  const invalidateAll = useInvalidateAll()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...input }: AccountSharingSet & { id: number }) => lapi.put<SharingChange>(`/accounts/${id}/sharing`, input),
    onSuccess: (r, { id }) => {
      // Its page and dialog are still up: what they asked about the account is forgotten, so the refresh doesn't ask again (404).
      // Its list of transactions too: refreshed, it would be empty and ask for each row it had (a 404 each).
      if (![r.sharing.home, ...r.sharing.members].some((l) => l.slug === slug())) {
        qc.removeQueries({ queryKey: [...keys.accounts(), id] })
        qc.removeQueries({ queryKey: [...keys.transactions(), 'list'], predicate: (q) => String((q.queryKey[4] as { accountId?: unknown } | undefined)?.accountId) === String(id) })
      }
      void invalidateAll()
    },
  })
}

/** A move goes through the ledger that holds the transactions: `from`, by slug, or this one (the scope's, for useMoveTransactions). */
export type MoveInput = TransactionMove & { from?: string }

/** What moving transactions to another ledger would let go of and match there, with nothing moved. */
export function previewMove({ from, ...input }: MoveInput) {
  return api.post<MoveResult>(dry(ledgerPath('/transactions/move', from)), input)
}

/**
 * Transactions that just moved to another ledger. A list that keeps a row that stops matching
 * (useTransactions with `keep`) lets these go instead of asking for each one where it no longer is.
 * One is forgotten here once a list has it again (moved back, say).
 */
const movedAway = new Set<number>()

/** What's asked of one transaction by its id (useTransaction, its bank data, its links and what it could link to). */
const ONE_ROW = new Set(['one', 'bank-data', 'links', 'link-candidates'])

/**
 * Moves transactions to another ledger that has their account. Before everything is refreshed, what
 * was asked of each one by its id is dropped (an editor still open on it asks nothing more), and the
 * lists are told to let them go: refreshed where they were, each would be a 404.
 */
export function useMoveTransactions() {
  const qc = useQueryClient()
  const invalidateAll = useInvalidateAll()
  const { slug } = useScope()
  return useMutation({
    mutationFn: ({ from, ...input }: MoveInput) => api.post<MoveResult>(ledgerPath('/transactions/move', from ?? slug()), input),
    onSuccess: (_r, { ids }) => {
      for (const id of ids) movedAway.add(id)
      qc.removeQueries({
        predicate: ({ queryKey: k }) => k[0] === 'l' && k[2] === 'transactions' && ONE_ROW.has(k[3] as string) && k.slice(4).some((id) => ids.includes(id as number)),
      })
      return invalidateAll()
    },
  })
}

/** What splitting a card payment between the ledgers would give each, with nothing changed. */
export function previewSplit({ id, ...input }: TransactionSplitSet & { id: number }, client = current.lapi) {
  return client.put<SplitResult>(dry(`/transactions/${id}/split`), input)
}

/** Splits a card payment between the ledgers that have its account. No shares: the split is undone. */
export function useSplitTransaction() {
  const { lapi } = useScope()
  return useMutation({
    mutationFn: ({ id, ...input }: TransactionSplitSet & { id: number }) => lapi.put<SplitResult>(`/transactions/${id}/split`, input),
    onSuccess: useInvalidateAll(),
  })
}

/**
 * A shared account's transactions in every ledger that has it, newest first, a page at a time
 * (`rows`, as the transactions list reads them), each with the ledger that holds it and the
 * account's total after it. Under the transactions key, so it refreshes with them.
 */
export function useAccountTransactions(
  accountId: MaybeRefOrGetter<number>,
  range: MaybeRefOrGetter<{ from?: string; to?: string }> = {},
  opts: { pageSize?: number; enabled?: MaybeRefOrGetter<boolean> } = {},
) {
  const { lapi, keys } = useScope()
  const pageSize = opts.pageSize ?? 100
  const q = useInfiniteQuery({
    queryKey: computed(() => [...keys.transactions(), 'account', toValue(accountId), toValue(range), pageSize]),
    queryFn: ({ pageParam }) =>
      lapi.get<AccountTransactionPage>(`/accounts/${toValue(accountId)}/transactions`, { ...toValue(range), limit: pageSize, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
  const rows = computed<ListRow[]>(() => (q.data.value?.pages.flatMap((p) => p.items) ?? []).map((row) => toListRow(row, toValue(accountId))))
  return { ...q, rows, kept: computed(() => new Set<number>()) }
}

// Categories & tags -----------------------------------------------------------

/** `ledger`: this ledger's categories (as it uses them). `shared`: the shared list in App settings. */
export type CategoryScope = 'ledger' | 'shared'

export function useCategories(scope: CategoryScope = 'ledger') {
  const { lapi, keys } = useScope()
  const q = useQuery({
    queryKey: computed(() => (scope === 'shared' ? [...keys.sharedCategories] : keys.categories())),
    queryFn: () => (scope === 'shared' ? api.get<CategoryList>('/categories') : lapi.get<CategoryList>('/categories')),
    staleTime: 5 * 60_000,
  })
  const categories = computed(() => q.data.value?.categories ?? [])
  const groups = computed(() => q.data.value?.groups ?? [])
  const byId = computed(() => new Map(categories.value.map((c) => [c.id, c])))
  /** Active categories grouped for pickers, in display order. */
  const grouped = computed(() => {
    const active = categories.value.filter((c) => !c.archived)
    const out = groups.value
      .map((g) => ({ group: g as CategoryGroup | null, categories: active.filter((c) => c.groupId === g.id) }))
      .filter((g) => g.categories.length)
    const loose = active.filter((c) => c.groupId === null)
    if (loose.length) out.push({ group: null, categories: loose })
    return out
  })
  /** Your category labels, in their order. */
  const labels = computed(() => q.data.value?.labels ?? [])
  /** A category's colour: its group's (categories have none of their own), or neutral without a group. */
  const groupColors = computed(() => new Map(groups.value.map((g) => [g.id, g.color])))
  const colorOf = (c: { groupId: number | null } | undefined | null) => (c ? (c.groupId !== null && groupColors.value.get(c.groupId)) || UNGROUPED_COLOR : undefined)
  /** This ledger uses the shared list (its categories are only turned on and off here). */
  const shared = computed(() => q.data.value?.shared ?? false)
  return { ...q, categories, groups, byId, grouped, labels, colorOf, shared }
}

/** The category lists of these ledgers, by slug: for a list with rows of several (a shared account's All ledgers list). */
export function useCategoriesIn(slugs: MaybeRefOrGetter<string[]>) {
  const lists = useQueries({
    // Each ledger's own key, so its pickers and these share one answer.
    queries: computed(() => toValue(slugs).map((s) => ({ queryKey: ['l', s, 'categories'], queryFn: () => api.get<CategoryList>(ledgerPath('/categories', s)), staleTime: 5 * 60_000 }))),
  })
  return computed(() => new Map(toValue(slugs).map((s, i) => [s, lists.value[i]?.data?.categories])))
}

/**
 * Changes to categories: this ledger's own list (`ledger`), or the shared list (`shared`), which
 * every ledger that uses it follows, so everything refreshes after.
 */
export function useCategoryMutations(scope: CategoryScope = 'ledger') {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const client = scope === 'shared' ? api : lapi
  const invalidate = () => {
    if (scope === 'shared') return void qc.invalidateQueries()
    qc.invalidateQueries({ queryKey: keys.categories() })
    qc.invalidateQueries({ queryKey: keys.summary() })
    qc.invalidateQueries({ queryKey: keys.reports() })
  }
  /** Transactions and recurring payments lose (or change) their category too. */
  const invalidateUses = () => {
    invalidate()
    qc.invalidateQueries({ queryKey: keys.transactions() })
    qc.invalidateQueries({ queryKey: keys.recurring() })
  }
  return {
    create: useMutation({ mutationFn: (input: CategoryCreate) => client.post<Category>('/categories', input), onSuccess: invalidate }),
    update: useMutation({
      mutationFn: ({ id, ...input }: CategoryUpdate & { id: number; archived?: boolean }) => client.patch<Category>(`/categories/${id}`, input),
      onSuccess: invalidate,
    }),
    remove: useMutation({ mutationFn: (id: number) => client.del(`/categories/${id}`), onSuccess: invalidateUses }),
    /** Moves a category's transactions and recurring payments to another, then deletes it. */
    merge: useMutation({
      mutationFn: ({ id, into }: { id: number; into: number }) => client.post<CategoryMergeResult>(`/categories/${id}/merge`, { into }),
      onSuccess: invalidateUses,
    }),
    createGroup: useMutation({
      mutationFn: (input: { name: string; color?: string }) => client.post<CategoryGroup>('/category-groups', input),
      onSuccess: invalidate,
    }),
    updateGroup: useMutation({
      mutationFn: ({ id, ...input }: { id: number; name?: string; color?: string; sort?: number }) =>
        client.patch<CategoryGroup>(`/category-groups/${id}`, input),
      // Its categories' colours change with it, everywhere they show.
      onSuccess: () => {
        invalidate()
        qc.invalidateQueries({ queryKey: keys.transactions() })
      },
    }),
    /** Deletes the group and its categories. */
    removeGroup: useMutation({ mutationFn: (id: number) => client.del(`/category-groups/${id}`), onSuccess: invalidateUses }),
    /** Category ids in their new order (every group's, one after another). */
    reorder: useMutation({ mutationFn: (ids: number[]) => client.post<CategoryList>('/categories/reorder', { ids }), onSuccess: invalidate }),
    reorderGroups: useMutation({ mutationFn: (ids: number[]) => client.post<CategoryList>('/category-groups/reorder', { ids }), onSuccess: invalidate }),
  }
}

/** A ledger that uses the shared list turns its categories on and off, or switches to its own list. */
export function useLedgerCategorySettings() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const invalidateLedger = useInvalidateLedger()
  return {
    /** Turning off one that's used moves its transactions to `moveTo`, or leaves them uncategorized (null). */
    setEnabled: useMutation({
      mutationFn: ({ id, enabled, moveTo }: { id: number; enabled: boolean; moveTo?: number | null }) =>
        lapi.patch<Category>(`/categories/${id}`, { enabled, moveTo }),
      onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: keys.categories() }), invalidateLedger()]),
    }),
    /** Joining the shared list can add categories to it, which every ledger that shares sees. */
    setSharing: useMutation({
      mutationFn: (input: CategorySharing) => lapi.put<CategoryList>('/categories/sharing', input),
      onSuccess: () => qc.invalidateQueries(),
    }),
  }
}

// Payees ---------------------------------------------------------------------

/** Payees you chose to always set to one category, or to always review yourself. */
export function usePayeeRules() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => keys.payees()), queryFn: () => lapi.get<PayeeRule[]>('/payees') })
}

/** What you chose for a payee, and how many of its transactions "always" (this category) would set. */
export function usePayeeChoice(payeeKey: MaybeRefOrGetter<string | null>, categoryId: MaybeRefOrGetter<number | null>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.payees(), 'choice', toValue(payeeKey), toValue(categoryId)]),
    queryFn: () => lapi.get<PayeeChoice>('/payees/choice', { payeeKey: toValue(payeeKey), categoryId: toValue(categoryId) }),
    enabled: computed(() => !!toValue(payeeKey) && !!toValue(categoryId)),
  })
}

/** Choosing "always" also sets the category on the payee's transactions waiting for it. */
export function useSetPayeeChoice() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const invalidateLedger = useInvalidateLedger()
  return useMutation({
    mutationFn: (input: PayeeChoiceUpdate) => lapi.put<PayeeChoice & { updated: number }>('/payees/choice', input),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: keys.payees() }), invalidateLedger()]),
  })
}

/** Your payee name rules (app-wide), in the order they apply. */
export function usePayeeNameRules() {
  return useQuery({ queryKey: appKeys.payeeNames, queryFn: () => api.get<PayeeNameRule[]>('/payees/name-rules') })
}

/** What a change to the payee name rules would make, before it's saved. */
export function previewPayeeNames(input: PayeeNamePreviewQuery) {
  return api.post<PayeeNamePreview>('/payees/name-rules/preview', input)
}

/** AI tidying of payee names: on or off, its background run, and every payee it named. Checked often while it runs. */
export function usePayeeTidy() {
  return useQuery({
    queryKey: [...appKeys.payeeNames, 'tidy'],
    queryFn: () => api.get<PayeeTidyStatus>('/payees/tidy'),
    refetchInterval: (q) => (q.state.data?.running ? 1500 : false),
  })
}

/** AI names a batch of 20 payees (from 0, the messiest first), to see what it does before it names the rest. */
export function previewPayeeTidy(page = 0) {
  return api.post<PayeeTidyPreview>('/payees/tidy/preview', { page })
}

/**
 * Changing what payees are called: renaming one, your rules, or AI tidying. Every transaction's payee
 * name can change with them, in every ledger, so they refresh.
 */
export function usePayeeNameMutations() {
  const { lapi } = useScope()
  const qc = useQueryClient()
  const onSuccess = () => qc.invalidateQueries()
  type Changed = { changed: number }
  return {
    rename: useMutation({ mutationFn: (input: PayeeRename) => lapi.post<{ rule: PayeeNameRule | null } & Changed>('/payees/rename', input), onSuccess }),
    /** Payees as sent, from the tidied payees: one name for them all, by one rule. */
    nameWordings: useMutation({ mutationFn: (input: PayeeWordingsName) => api.post<{ rule: PayeeNameRule | null } & Changed>('/payees/wordings/name', input), onSuccess }),
    create: useMutation({ mutationFn: (input: PayeeNameRuleCreate) => api.post<{ rule: PayeeNameRule } & Changed>('/payees/name-rules', input), onSuccess }),
    update: useMutation({
      mutationFn: ({ id, ...input }: PayeeNameRuleUpdate & { id: number }) => api.patch<{ rule: PayeeNameRule } & Changed>(`/payees/name-rules/${id}`, input),
      onSuccess,
    }),
    remove: useMutation({ mutationFn: (id: number) => api.del<Changed>(`/payees/name-rules/${id}`), onSuccess }),
    order: useMutation({ mutationFn: (ids: number[]) => api.put<Changed>('/payees/name-rules/order', { ids }), onSuccess }),
    tidy: useMutation({ mutationFn: (enabled: boolean) => api.put<PayeeTidyStatus>('/payees/tidy', { enabled }), onSuccess }),
    tidyAgain: useMutation({ mutationFn: (originals: string[]) => api.post<PayeeTidyStatus>('/payees/tidy/again', { originals }), onSuccess }),
  }
}

/** Before a ledger with its own list joins the shared one: its categories the shared list doesn't have by name. */
export function useCategorySharingPreview(enabled: MaybeRefOrGetter<boolean>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.categories(), 'sharing']),
    queryFn: () => lapi.get<{ shared: boolean; differing: CategoryJoinItem[] }>('/categories/sharing'),
    enabled: computed(() => toValue(enabled)),
  })
}

/** Category labels. Lists filtered by a label change with them, so those refresh too. */
export function useLabelMutations(scope: CategoryScope = 'ledger') {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const client = scope === 'shared' ? api : lapi
  const invalidate = () => {
    if (scope === 'shared') return void qc.invalidateQueries()
    qc.invalidateQueries({ queryKey: keys.categories() })
    qc.invalidateQueries({ queryKey: keys.summary() })
    qc.invalidateQueries({ queryKey: keys.reports() })
    qc.invalidateQueries({ queryKey: keys.transactions() })
  }
  return {
    create: useMutation({ mutationFn: (input: LabelCreate) => client.post<Label>('/labels', input), onSuccess: invalidate }),
    update: useMutation({
      mutationFn: ({ id, ...input }: LabelUpdate & { id: number }) => client.patch<Label>(`/labels/${id}`, input),
      onSuccess: invalidate,
    }),
    remove: useMutation({ mutationFn: (id: number) => client.del(`/labels/${id}`), onSuccess: invalidate }),
    apply: useMutation({
      mutationFn: ({ id, ...input }: LabelCategories & { id: number }) => client.post<Label>(`/labels/${id}/categories`, input),
      onSuccess: invalidate,
    }),
  }
}

export function useTags() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => keys.tags()), queryFn: () => lapi.get<Array<Tag & { count: number }>>('/tags') })
}

export function useTagMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: keys.tags() })
    qc.invalidateQueries({ queryKey: keys.transactions() })
    qc.invalidateQueries({ queryKey: keys.reports() })
  }
  return {
    update: useMutation({
      mutationFn: ({ id, ...input }: { id: number; name?: string; color?: string | null }) => lapi.patch<Tag>(`/tags/${id}`, input),
      onSuccess: invalidate,
    }),
    remove: useMutation({ mutationFn: (id: number) => lapi.del(`/tags/${id}`), onSuccess: invalidate }),
  }
}

/** The ledger's review rules: bank and file records whose payee has one of these texts are left for you to file. */
export function useReviewRules() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => keys.reviewRules()), queryFn: () => lapi.get<ReviewRule[]>('/review-rules') })
}

/** Records already there keep what they have, so only the list refreshes. */
export function useReviewRuleMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const onSuccess = () => qc.invalidateQueries({ queryKey: keys.reviewRules() })
  return {
    create: useMutation({ mutationFn: (input: ReviewRuleCreate) => lapi.post<ReviewRule>('/review-rules', input), onSuccess }),
    remove: useMutation({ mutationFn: (id: number) => lapi.del(`/review-rules/${id}`), onSuccess }),
  }
}

// Transactions ----------------------------------------------------------------

export type TransactionFilters = Omit<TransactionQuery, 'cursor' | 'limit'>

/**
 * Transactions matching the filters, a page at a time: `rows`. With `keep`, one you change that stops
 * matching (a category set while filtered by another, say) stays where it was, as it is now, until the
 * filters change: so you can see what you did, and undo it. `kept`: those rows' ids.
 */
export function useTransactions(filters: MaybeRefOrGetter<TransactionFilters>, pageSize = 100, opts: { keep?: boolean } = {}) {
  const { lapi, keys } = useScope()
  const q = useInfiniteQuery({
    queryKey: computed(() => [...keys.transactions(), 'list', toValue(filters), pageSize]),
    queryFn: ({ pageParam }) =>
      lapi.get<TransactionPage>('/transactions', {
        ...(toValue(filters) as Record<string, string | number | boolean | undefined>),
        limit: pageSize,
        cursor: pageParam ?? undefined,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  })
  const fresh = () => q.data.value?.pages.flatMap((p) => p.items) ?? []
  if (!opts.keep) return { ...q, rows: computed(fresh), kept: computed(() => new Set<number>()) }

  const rows = shallowRef<TransactionListItem[]>([])
  const kept = shallowRef(new Map<number, TransactionListItem>())
  let key: string | null = null
  // The rows are this filter's own, not the last one's kept on screen while it loads.
  let settled = false
  watch(
    [() => q.data.value, () => JSON.stringify(toValue(filters)), () => q.isPlaceholderData.value],
    ([, k, placeholder]) => {
      const now = fresh()
      if (k !== key || !settled) {
        key = k
        settled = !placeholder
        kept.value = new Map()
        rows.value = now
        return
      }
      const ids = new Set(now.map((t) => t.id))
      for (const id of ids) movedAway.delete(id)
      // One that moved to another ledger isn't kept: it's no longer this ledger's to show or ask for.
      const next = new Map([...kept.value].filter(([id]) => !ids.has(id) && !movedAway.has(id)))
      const gone = rows.value.filter((t) => !ids.has(t.id) && !next.has(t.id) && !movedAway.has(t.id))
      for (const t of gone) next.set(t.id, t)
      kept.value = next
      rows.value = withKept(rows.value, now, next)
      // Each one as it is now; one that was deleted goes.
      for (const t of gone) {
        lapi
          .get<Transaction>(`/transactions/${t.id}`)
          .then((got) => {
            if (key !== k || !kept.value.has(t.id)) return
            // Its running balance, as it was: what changed (a category, a note) doesn't move it.
            const latest = { ...got, balanceAfterMinor: t.balanceAfterMinor }
            kept.value = new Map(kept.value).set(t.id, latest)
            rows.value = rows.value.map((r) => (r.id === t.id ? latest : r))
          })
          .catch(() => {
            if (key !== k) return
            const rest = new Map(kept.value)
            rest.delete(t.id)
            kept.value = rest
            rows.value = rows.value.filter((r) => r.id !== t.id)
          })
      }
    },
    { immediate: true },
  )
  return { ...q, rows, kept: computed(() => new Set(kept.value.keys())) }
}

/** The fresh rows, with each kept one after the row it followed before (first, when none of those is left). */
function withKept(before: TransactionListItem[], now: TransactionListItem[], kept: Map<number, TransactionListItem>): TransactionListItem[] {
  const ids = new Set(now.map((t) => t.id))
  const after = new Map<number | null, TransactionListItem[]>()
  let anchor: number | null = null
  for (const t of before) {
    if (ids.has(t.id)) anchor = t.id
    else if (kept.has(t.id)) after.set(anchor, [...(after.get(anchor) ?? []), kept.get(t.id)!])
  }
  return [...(after.get(null) ?? []), ...now.flatMap((t) => [t, ...(after.get(t.id) ?? [])])]
}

/** What its current sync service last sent for a transaction, as it sent it (id null: don't fetch). */
export function useBankData(id: MaybeRefOrGetter<number | null>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'bank-data', toValue(id)]),
    queryFn: () => lapi.get<BankPayload | null>(`/transactions/${toValue(id)}/bank-data`),
    enabled: computed(() => toValue(id) !== null),
  })
}

/** Asks the bank about a pending transaction (its id). It settles the account's other pending ones too, or syncs the connection, so everything refreshes as after a sync. */
export function useCheckPendingMutation() {
  const { lapi } = useScope()
  const qc = useQueryClient()
  return useMutation({ mutationFn: (id: number) => lapi.post<PendingCheck>(`/transactions/${id}/check-pending`), onSettled: () => qc.invalidateQueries() })
}

/** One transaction (such as the purchase a refund is for); nothing while `id` is null. `ledger`: the ledger that holds it when that isn't this one (a transfer's other side). */
export function useTransaction(id: MaybeRefOrGetter<number | null>, ledger?: MaybeRefOrGetter<string | undefined>) {
  const here = useLedger()
  const slug = () => toValue(ledger) ?? here()
  return useQuery({
    queryKey: computed(() => ['l', slug(), 'transactions', 'one', toValue(id)]),
    queryFn: () => api.get<Transaction>(ledgerPath(`/transactions/${toValue(id)}`, slug())),
    enabled: computed(() => toValue(id) !== null),
    retry: false,
  })
}

/**
 * What a transaction could be linked to, likely ones first: for money in, purchases (a refund) or bills
 * (a payback); for a bill, money in that paid it back. Around its date, or, searched with `q` or in some
 * `categories`, at any date (nothing while `id` is null).
 */
export function useLinkCandidates(
  id: MaybeRefOrGetter<number | null>,
  kind: MaybeRefOrGetter<LinkKind>,
  q: MaybeRefOrGetter<string>,
  categories: MaybeRefOrGetter<Array<number | 'none'>> = [],
) {
  const { lapi, keys } = useScope()
  const categoryId = () => toValue(categories).join(',') || undefined
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'link-candidates', toValue(id), toValue(kind), toValue(q), categoryId()]),
    // From the key, not the refs: a refetch as the picker closes is still about the transaction it was open for.
    queryFn: ({ queryKey }) => {
      const [of, as, text, cats] = queryKey.slice(-4) as [number, LinkKind, string, string | undefined]
      return lapi.get<LinkCandidate[]>(`/transactions/${of}/link-candidates`, { kind: as, q: text || undefined, categoryId: cats })
    },
    enabled: computed(() => toValue(id) !== null),
    placeholderData: keepPreviousData,
  })
}

/** The records that could be a transfer's other side, for the transfer as it is typed (nothing while `query` is null). */
export function useTransferCandidates(
  query: MaybeRefOrGetter<{ accountId: number; ownAccountId: number; amountMinor: number; side: 'in' | 'out'; date: string; feeMinor?: number; discountMinor?: number; exceptId?: number; near?: boolean } | null>,
) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'transfer-candidates', toValue(query)]),
    queryFn: () => lapi.get<TransferCandidate[]>('/transactions/transfer-candidates', toValue(query)!),
    enabled: computed(() => toValue(query) !== null),
    placeholderData: keepPreviousData,
  })
}

/** A transaction's refunds and paybacks, each with the transaction on its other side (nothing while `id` is null). */
export function useLinkedTransactions(id: MaybeRefOrGetter<number | null>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'links', toValue(id)]),
    queryFn: () => lapi.get<LinkedTransaction[]>(`/transactions/${toValue(id)}/links`),
    enabled: computed(() => toValue(id) !== null),
  })
}

/** Several transactions' refunds and paybacks, in one list (the same as one's, for one). */
export function useLinkedTransactionsOf(ids: MaybeRefOrGetter<number[]>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'links', ...toValue(ids)]),
    queryFn: () => Promise.all(toValue(ids).map((id) => lapi.get<LinkedTransaction[]>(`/transactions/${id}/links`))).then((lists) => lists.flat()),
    enabled: computed(() => toValue(ids).length > 0),
  })
}

/** The days in `from`..`to` that have transactions under the list's filters, for the calendar's dots. */
export function useTransactionDays(filters: MaybeRefOrGetter<TransactionFilters>, opts: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'days', toValue(filters)]),
    queryFn: () => lapi.get<TransactionDays>('/transactions/days', toValue(filters) as Record<string, string | number | boolean | undefined>),
    enabled: computed(() => toValue(opts.enabled) ?? true),
    placeholderData: keepPreviousData,
  })
}

/** The earliest and latest transaction dates (refreshed whenever transactions change). */
export function useTransactionSpan() {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.transactions(), 'span']),
    queryFn: () => lapi.get<TransactionSpan>('/transactions/span'),
    staleTime: 60_000,
  })
}

/** The ledger that holds it, when a list shows rows of several (a shared account's All ledgers list). */
export type Held = { ledger?: string }

export function useTransactionMutations() {
  const { slug, lapi, keys } = useScope()
  const invalidate = useInvalidateLedger()
  const qc = useQueryClient()
  const invalidateHeld = (_d: unknown, v: Held) => invalidateIn(qc, v.ledger ?? slug())
  return {
    create: useMutation({
      mutationFn: (input: TransactionCreate) => lapi.post<Transaction>('/transactions', input),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ledger, ...input }: TransactionUpdate & { id: number } & Held) =>
        api.patch<Transaction>(ledgerPath(`/transactions/${id}`, ledger ?? slug()), input),
      onSuccess: invalidateHeld,
    }),
    remove: useMutation({ mutationFn: (id: number) => lapi.del(`/transactions/${id}`), onSuccess: invalidate }),
    restore: useMutation({
      mutationFn: (id: number) => lapi.post<Transaction>(`/transactions/${id}/restore`),
      onSuccess: invalidate,
    }),
    accept: useMutation({
      mutationFn: ({ id, ledger }: { id: number } & Held) => api.post<Transaction>(ledgerPath(`/transactions/${id}/accept-suggestion`, ledger ?? slug())),
      onSuccess: invalidateHeld,
    }),
    bulk: useMutation({
      mutationFn: ({ ledger, ...input }: BulkUpdate & Held) => api.post<{ updated: number }>(ledgerPath('/transactions/bulk', ledger ?? slug()), input),
      onSuccess: invalidateHeld,
    }),
    /** AI looks at these transactions' categories again, in the background (see useAiJobStatus). */
    askAiAgain: useMutation({
      mutationFn: (ids: number[]) => lapi.post<AiJobStatus>('/categorize/again', { ids }),
      onSuccess: (status) => {
        qc.setQueryData(keys.aiStatus(), status)
        return invalidate()
      },
    }),
    /** Replaces what a transaction pays back (or what paid it back). Reports change with it, so the ledger refreshes. */
    setLinks: useMutation({
      mutationFn: ({ id, links }: { id: number } & TransactionLinksSet) => lapi.put<Transaction>(`/transactions/${id}/links`, { links }),
      onSuccess: invalidate,
    }),
    /** Sets what several money in pays back, all at once (a few people paying back the same bills). */
    setLinksTogether: useMutation({
      mutationFn: (input: TransactionLinksSetTogether) => lapi.put<Transaction[]>('/transactions/links', input),
      onSuccess: invalidate,
    }),
  }
}

export function suggestCategory(input: SuggestCategoryInput, client = current.lapi) {
  return client.post<CategorySuggestion>('/categorize/suggest', input)
}

export function useAiJobStatus(enabled: MaybeRefOrGetter<boolean>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => keys.aiStatus()),
    queryFn: () => lapi.get<AiJobStatus>('/categorize/status'),
    enabled: computed(() => toValue(enabled)),
    refetchInterval: (q) => (q.state.data?.running ? 1500 : false),
  })
}

/** The AI runs of these ledgers, in their order: asked from a list with rows of several, and watched while each runs. */
export function useAiJobsIn(slugs: MaybeRefOrGetter<string[]>) {
  return useQueries({
    queries: computed(() =>
      toValue(slugs).map((s) => ({
        queryKey: ['l', s, 'ai-status'],
        queryFn: () => api.get<AiJobStatus>(ledgerPath('/categorize/status', s)),
        refetchInterval: (q: { state: { data?: AiJobStatus } }) => (q.state.data?.running ? 1500 : false),
      })),
    ),
  })
}

// Reports ---------------------------------------------------------------------

export function useSummary(month: MaybeRefOrGetter<string>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.summary(), toValue(month)]),
    queryFn: () => lapi.get<MonthSummary>('/reports/summary', { month: toValue(month) }),
    placeholderData: keepPreviousData,
  })
}

/** A report's filter (ReportFilter as JSON), left out for everything. */
type Filtered = { filter?: string }

export function useTrend(
  params: MaybeRefOrGetter<{ end: string; months: number; groupBy: 'category' | 'group' } & Filtered>,
  opts: { enabled?: MaybeRefOrGetter<boolean> } = {},
) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'trend', toValue(params)]),
    queryFn: () => lapi.get<TrendReport>('/reports/trend', toValue(params)),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

export function useIncomeVsExpense(params: MaybeRefOrGetter<{ end: string; months: number }>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'income-vs-expense', toValue(params)]),
    queryFn: () =>
      lapi.get<Array<{ month: string; incomeMinor: number; spentMinor: number; netMinor: number }>>(
        '/reports/income-vs-expense',
        toValue(params),
      ),
    placeholderData: keepPreviousData,
  })
}

export function useByCategory(
  params: MaybeRefOrGetter<{ from: string; to: string; kind?: 'expense' | 'income' } & Filtered>,
  opts: { enabled?: MaybeRefOrGetter<boolean> } = {},
) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'by-category', toValue(params)]),
    queryFn: () => lapi.get<CategoryAmount[]>('/reports/by-category', toValue(params)),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

/** Income, spending by group and category, and transfers for a period; no dates means all time. */
export function usePeriodSummary(range: MaybeRefOrGetter<{ from?: string; to?: string } & Filtered>, opts: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'period', toValue(range)]),
    queryFn: () => lapi.get<PeriodSummary>('/reports/period', toValue(range)),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

export function usePayees(params: MaybeRefOrGetter<{ from: string; to: string; limit?: number } & Filtered>, opts: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'payees', toValue(params)]),
    queryFn: () => lapi.get<PayeeTotal[]>('/reports/payees', toValue(params)),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

export function useTagTotals(params: MaybeRefOrGetter<{ from: string; to: string } & Filtered>, opts: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'tags', toValue(params)]),
    queryFn: () =>
      lapi.get<Array<{ tagId: number; name: string; color: string | null; spentMinor: number; incomeMinor: number; count: number }>>(
        '/reports/tags',
        toValue(params),
      ),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

/** The biggest purchases a filter counts (by your share), or what it filters out. */
export function useReportPurchases(
  params: MaybeRefOrGetter<{ from: string; to: string; side?: 'spending' | 'income'; set?: 'counted' | 'filtered-out'; limit?: number } & Filtered>,
  opts: { enabled?: MaybeRefOrGetter<boolean> } = {},
) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'purchases', toValue(params)]),
    queryFn: () => lapi.get<ReportPurchases>('/reports/purchases', toValue(params)),
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
  })
}

/** Payees by name (`q`), or just these keys (to name the ones a filter has), most used first. */
export function usePayeeSearch(params: MaybeRefOrGetter<{ q?: string; keys?: string[]; limit?: number }>, opts: { enabled?: MaybeRefOrGetter<boolean> } = {}) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.payees(), 'search', toValue(params)]),
    queryFn: () => {
      const p = toValue(params)
      return lapi.get<PayeeSearchResult[]>('/payees/search', { q: p.q, keys: p.keys && JSON.stringify(p.keys), limit: p.limit })
    },
    placeholderData: keepPreviousData,
    enabled: computed(() => toValue(opts.enabled) ?? true),
    staleTime: 60_000,
  })
}

// Custom reports ----------------------------------------------------------------

export function useCustomReports() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => [...keys.customReports(), 'list']), queryFn: () => lapi.get<CustomReport[]>('/custom-reports') })
}

/** One report (none for null). A 404 isn't retried: the page goes back to Everything. */
export function useCustomReport(id: MaybeRefOrGetter<number | null>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.customReports(), 'one', toValue(id)]),
    queryFn: () => lapi.get<CustomReport>(`/custom-reports/${toValue(id)}`),
    enabled: computed(() => toValue(id) !== null),
    retry: (count, err) => (err as { status?: number }).status !== 404 && count < 2,
  })
}

export function useCustomReportMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const settle = (r?: CustomReport) => {
    if (r) qc.setQueryData([...keys.customReports(), 'one', r.id], r)
    return qc.invalidateQueries({ queryKey: [...keys.customReports(), 'list'] })
  }
  return {
    create: useMutation({ mutationFn: (input: CustomReportCreate) => lapi.post<CustomReport>('/custom-reports', input), onSuccess: settle }),
    update: useMutation({
      mutationFn: ({ id, ...input }: CustomReportUpdate & { id: number }) => lapi.patch<CustomReport>(`/custom-reports/${id}`, input),
      onSuccess: settle,
    }),
    reorder: useMutation({
      mutationFn: (ids: number[]) => lapi.put<CustomReport[]>('/custom-reports/order', { ids }),
      onSuccess: (list) => qc.setQueryData([...keys.customReports(), 'list'], list),
    }),
    remove: useMutation({
      mutationFn: (id: number) => lapi.del(`/custom-reports/${id}`),
      onSuccess: (_d, id) => {
        qc.removeQueries({ queryKey: [...keys.customReports(), 'one', id] })
        return settle()
      },
    }),
  }
}

export function useNetWorth(months: MaybeRefOrGetter<number>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.reports(), 'net-worth', toValue(months)]),
    queryFn: () => lapi.get<NetWorthReport>('/reports/net-worth', { months: toValue(months) }),
    placeholderData: keepPreviousData,
  })
}

// Recurring -------------------------------------------------------------------

export function useRecurring(status?: MaybeRefOrGetter<RecurringStatus | undefined>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.recurring(), 'list', toValue(status) ?? 'all']),
    queryFn: () => lapi.get<RecurringItem[]>('/recurring', { status: toValue(status) }),
  })
}

export function useUpcoming(days: MaybeRefOrGetter<number>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.recurring(), 'upcoming', toValue(days)]),
    queryFn: () => lapi.get<UpcomingPayment[]>('/recurring/upcoming', { days: toValue(days) }),
  })
}

/** A recurring item's payments, newest first: the linked ones, or for a suggestion, the ones the scan found. */
export function useRecurringPayments(id: MaybeRefOrGetter<number>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.recurring(), 'payments', toValue(id)]),
    queryFn: () => lapi.get<Transaction[]>(`/recurring/${toValue(id)}/transactions`),
  })
}

/**
 * Payments to add to a recurring item at their own amount, like a plan's down payment: from around its
 * dates, or with `q`, any that match (nothing while `id` is null).
 */
export function useRecurringPaymentCandidates(id: MaybeRefOrGetter<number | null>, q: MaybeRefOrGetter<string>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.recurring(), 'payment-candidates', toValue(id), toValue(q)]),
    queryFn: () => lapi.get<RecurringPaymentCandidate[]>(`/recurring/${toValue(id)}/payment-candidates`, { q: toValue(q) || undefined }),
    enabled: computed(() => toValue(id) !== null),
  })
}

export function useRecurringMutations() {
  const { lapi } = useScope()
  const invalidate = useInvalidateLedger()
  return {
    create: useMutation({ mutationFn: (input: RecurringCreate) => lapi.post<RecurringItem>('/recurring', input), onSuccess: invalidate }),
    update: useMutation({
      mutationFn: ({ id, ...input }: RecurringUpdate & { id: number }) => lapi.patch<RecurringItem>(`/recurring/${id}`, input),
      onSuccess: invalidate,
    }),
    confirm: useMutation({ mutationFn: (id: number) => lapi.post<RecurringItem>(`/recurring/${id}/confirm`), onSuccess: invalidate }),
    dismiss: useMutation({ mutationFn: (id: number) => lapi.post<RecurringItem>(`/recurring/${id}/dismiss`), onSuccess: invalidate }),
    /** A payment from another payee is the item's: its payee is added to the item. */
    linkPayment: useMutation({
      mutationFn: ({ id, transactionId }: { id: number; transactionId: number }) => lapi.post<RecurringItem>(`/recurring/${id}/link-payment`, { transactionId }),
      onSuccess: invalidate,
    }),
    /** A payment at its own amount (a plan's down payment, say): the item's amount stays. */
    addPayment: useMutation({
      mutationFn: ({ id, transactionId }: { id: number; transactionId: number }) => lapi.post<RecurringItem>(`/recurring/${id}/add-payment`, { transactionId }),
      onSuccess: invalidate,
    }),
    notPayment: useMutation({
      mutationFn: ({ id, transactionId }: { id: number; transactionId: number }) => lapi.post<RecurringItem>(`/recurring/${id}/not-payment`, { transactionId }),
      onSuccess: invalidate,
    }),
    remove: useMutation({ mutationFn: (id: number) => lapi.del(`/recurring/${id}`), onSuccess: invalidate }),
    detect: useMutation({ mutationFn: () => lapi.post<{ created: number }>('/recurring/detect'), onSuccess: invalidate }),
  }
}

export function useAccountHistory(accountId: MaybeRefOrGetter<number>, months: MaybeRefOrGetter<number>) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.accounts(), toValue(accountId), 'history', toValue(months)]),
    queryFn: () =>
      lapi.get<BalancePoint[]>(`/accounts/${toValue(accountId)}/history`, {
        months: toValue(months),
      }),
    placeholderData: keepPreviousData,
  })
}

export function useImportBatches() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => keys.importBatches()), queryFn: () => lapi.get<ImportBatch[]>('/import/batches') })
}

export function useImportMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const invalidate = useInvalidateLedger()
  return {
    preview: useMutation({
      mutationFn: (input: ImportPreviewInput) => lapi.post<ImportPreviewRow[]>('/import/preview', input),
    }),
    commit: useMutation({
      mutationFn: (input: ImportCommitInput) => lapi.post<ImportResult & { batchId: number }>('/import/commit', input),
      onSuccess: () => {
        invalidate()
        qc.invalidateQueries({ queryKey: keys.importBatches() })
        qc.invalidateQueries({ queryKey: keys.aiStatus() })
      },
    }),
  }
}

// Setup (welcome screen) ---------------------------------------------------------

export function useSetupStatus(enabled: MaybeRefOrGetter<boolean> = true) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => keys.setup()),
    queryFn: () => lapi.get<SetupStatus>('/setup'),
    staleTime: Infinity,
    enabled: computed(() => toValue(enabled)),
  })
}

export function useSetupMutations() {
  const { lapi } = useScope()
  // Everything changes after any of these, so refetch all data.
  const refreshAll = useInvalidateAll()
  return {
    start: useMutation({ mutationFn: () => lapi.post<SetupStatus>('/setup/start'), onSuccess: refreshAll }),
    demo: useMutation({
      mutationFn: () => lapi.post<{ transactions: number; recurringSuggestions: number }>('/setup/demo'),
      onSuccess: refreshAll,
    }),
    /** With the answers to what the ledger asks first, when it has a shared account (useLedgerQuestions). */
    erase: useMutation({
      mutationFn: (answers: LedgerAnswers | void) => lapi.post<LedgerActionResult>('/erase', { confirm: 'erase', answers: answers ?? undefined }),
      onSuccess: refreshAll,
    }),
  }
}

// Ledgers -------------------------------------------------------------------------

export function useLedgers() {
  const here = useLedger()
  const q = useQuery({ queryKey: appKeys.ledgers, queryFn: () => api.get<Ledger[]>('/ledgers'), staleTime: 30_000 })
  const all = computed(() => q.data.value ?? [])
  const active = computed(() => all.value.filter((l) => !l.archived))
  /** The ledger the app is showing (a LedgerScope's, inside one). */
  const current = computed(() => all.value.find((l) => l.slug === here()))
  return { ...q, all, active, current }
}

export function useLedgerMutations() {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: appKeys.ledgers })
  const refreshAll = useInvalidateAll()
  return {
    create: useMutation({ mutationFn: (input: LedgerCreate) => api.post<Ledger>('/ledgers', input), onSuccess: refresh }),
    /** Archiving a ledger that has a shared account takes `answers`, and changes other ledgers. */
    update: useMutation({
      mutationFn: ({ id, ...input }: LedgerUpdate & { id: string }) => api.patch<LedgerUpdateResult>(`/ledgers/${id}`, input),
      onSuccess: (_d, input) => (input.archived === undefined ? refresh() : refreshAll()),
    }),
    /** Deleting one that has a shared account takes `answers`, and changes other ledgers. */
    remove: useMutation({
      mutationFn: ({ id, confirm, answers }: { id: string; confirm: string; answers?: LedgerAnswers }) =>
        api.del<LedgerActionResult>(`/ledgers/${id}`, { confirm, answers }),
      // Nothing of the deleted ledger is asked for again (it would answer 404): what's cached of it is
      // only marked stale, and the page goes to another ledger.
      onSuccess: (_d, { id }) => {
        const slug = qc.getQueryData<Ledger[]>(appKeys.ledgers)?.find((l) => l.id === id)?.slug
        const gone = (key: readonly unknown[]) => key[0] === 'l' && key[1] === slug
        void qc.invalidateQueries({ predicate: (q) => gone(q.queryKey), refetchType: 'none' })
        return qc.invalidateQueries({ predicate: (q) => !isQuestions(q.queryKey) && !gone(q.queryKey) })
      },
    }),
  }
}

/**
 * What must be answered before a ledger (by slug) is deleted, erased or archived, what happens
 * without a choice, and why it can't be done at all. All empty for a ledger with no shared account.
 */
export function useLedgerQuestions(ledger: MaybeRefOrGetter<string | null>, action: MaybeRefOrGetter<LedgerAction>, enabled: MaybeRefOrGetter<boolean> = true) {
  return useQuery({
    queryKey: computed(() => ['l', toValue(ledger), 'questions', toValue(action)]),
    queryFn: () => api.get<LedgerQuestions>(ledgerPath('/questions', toValue(ledger)!), { action: toValue(action) }),
    enabled: computed(() => toValue(ledger) !== null && toValue(enabled)),
    // Asked each time: what the ledgers hold may have changed.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
}

/** The same, asked once: whether archiving a ledger has anything to ask or say before it's done. */
export const askLedger = (ledger: string, action: LedgerAction) => api.get<LedgerQuestions>(ledgerPath('/questions', ledger), { action })

/**
 * What deleting, erasing or archiving a ledger would do with these answers, in words, in every
 * ledger it touches. Nothing changes and no copy is saved.
 */
export function previewLedgerAction(ledger: Pick<Ledger, 'id' | 'slug' | 'name'>, action: LedgerAction, answers: LedgerAnswers = {}): Promise<{ changes: string[]; dryRun: boolean }> {
  if (action === 'delete') return api.del<LedgerActionResult>(dry(`/ledgers/${ledger.id}`), { confirm: ledger.name, answers })
  if (action === 'erase') return api.post<LedgerActionResult>(dry(ledgerPath('/erase', ledger.slug)), { confirm: 'erase', answers })
  return api.patch<LedgerUpdateResult>(dry(`/ledgers/${ledger.id}`), { archived: true, answers })
}

// API keys ------------------------------------------------------------------------

export function useApiKeys() {
  return useQuery({ queryKey: appKeys.apiKeys, queryFn: () => api.get<ApiKey[]>('/api-keys') })
}

export function useApiKeyMutations() {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: appKeys.apiKeys })
  return {
    create: useMutation({ mutationFn: (input: ApiKeyCreate) => api.post<ApiKeyCreated>('/api-keys', input), onSuccess: refresh }),
    revoke: useMutation({ mutationFn: (id: string) => api.del(`/api-keys/${id}`), onSuccess: refresh }),
  }
}

// Activity ------------------------------------------------------------------------

export function useActivity(filters: MaybeRefOrGetter<{ actor?: string; entity?: string }>) {
  const { lapi, keys } = useScope()
  return useInfiniteQuery({
    queryKey: computed(() => [...keys.activity(), toValue(filters)]),
    queryFn: ({ pageParam }) => lapi.get<ActivityPage>('/activity', { ...toValue(filters), cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
}

export function useActivityActors() {
  const { lapi, keys } = useScope()
  return useQuery({ queryKey: computed(() => [...keys.activity(), 'actors']), queryFn: () => lapi.get<string[]>('/activity/actors') })
}

// Bank sync -----------------------------------------------------------------------

export function useBankConnections(enabled: MaybeRefOrGetter<boolean> = true) {
  return useQuery({
    queryKey: appKeys.bank,
    queryFn: () => api.get<BankConnection[]>('/bank/connections'),
    enabled: computed(() => toValue(enabled)),
  })
}

export function useBankMutations() {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: appKeys.bank })
  // A sync can touch any ledger's accounts, transactions and reports.
  const refreshAll = () => qc.invalidateQueries()
  return {
    connect: useMutation({ mutationFn: (input: Omit<BankConnectionCreate, 'provider'>) => api.post<BankConnection>('/bank/connections', input), onSuccess: refresh }),
    /** Plaid Link's token, to add a bank or (with a connection) sign in to it again. */
    plaidLinkToken: useMutation({ mutationFn: (input: PlaidLinkTokenRequest) => api.post<PlaidLinkToken>('/bank/plaid/link-token', input) }),
    plaidConnect: useMutation({ mutationFn: (input: PlaidConnect) => api.post<BankConnection>('/bank/plaid/connections', input), onSuccess: refresh }),
    /** Signing in again catches up its accounts, which can touch any ledger. */
    wealthsimpleConnect: useMutation({
      mutationFn: (input: WealthsimpleConnect) => api.post<WealthsimpleConnectResult>('/bank/wealthsimple/connections', input),
      onSuccess: refreshAll,
    }),
    rename: useMutation({ mutationFn: ({ id, name }: { id: string; name: string }) => api.patch<BankConnection>(`/bank/connections/${id}`, { name }), onSuccess: refresh }),
    remove: useMutation({ mutationFn: (id: string) => api.del(`/bank/connections/${id}`), onSuccess: refreshAll }),
    sync: useMutation({ mutationFn: (id: string) => api.post<SyncResult>(`/bank/connections/${id}/sync`), onSettled: refreshAll }),
    /** A sync of all the history the provider gives, not just what's new. */
    fetchHistory: useMutation({ mutationFn: (id: string) => api.post<SyncResult>(`/bank/connections/${id}/fetch-history`), onSettled: refreshAll }),
  }
}

/** Bank accounts this ledger can sync from (for switching an account to synced). */
export function useLinkableBankAccounts(enabled: MaybeRefOrGetter<boolean> = true) {
  const { lapi, keys } = useScope()
  return useQuery({
    queryKey: computed(() => [...keys.accounts(), 'bank']),
    queryFn: () => lapi.get<LinkableBankAccount[]>('/bank-accounts'),
    enabled: computed(() => toValue(enabled)),
  })
}

/** Switching an account between synced and manual. */
export function useAccountBankMutations() {
  const { lapi, keys } = useScope()
  const qc = useQueryClient()
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: keys.accounts() }), qc.invalidateQueries({ queryKey: keys.bank })])
  return {
    /** It takes the bank account's kept transactions straight away, so everything refreshes. */
    link: useMutation({
      mutationFn: ({ id, ...input }: AccountBankLink & { id: number }) => lapi.put<Account>(`/accounts/${id}/bank`, input),
      onSuccess: () => qc.invalidateQueries(),
    }),
    unlink: useMutation({ mutationFn: (id: number) => lapi.del<Account>(`/accounts/${id}/bank`), onSuccess: refresh }),
    /**
     * The account's transactions next to the bank account's kept ones, to review before switching.
     * Nothing changes, and their connections don't sync on their own until `endReview`.
     */
    preview: useMutation({
      mutationFn: ({ id, ...input }: AccountBankPreview & { id: number }) => lapi.post<LinkPreview>(`/accounts/${id}/bank/preview`, input),
    }),
    endReview: useMutation({ mutationFn: (id: number) => lapi.del(`/accounts/${id}/bank/preview`) }),
    /** Switching as reviewed changes transactions, so everything refreshes. */
    switchTo: useMutation({
      mutationFn: ({ id, ...input }: AccountBankSwitch & { id: number }) =>
        lapi.post<{ account: Account; result: SwitchResult }>(`/accounts/${id}/bank/switch`, input),
      onSuccess: () => qc.invalidateQueries(),
    }),
  }
}

/** The category a record is shown under: its own, or for one that looks like a transfer the transfer category suggested for it (lib/transfer hintCategory). */
export function useShownCategory() {
  const { byId: accounts } = useAccounts()
  const { categories } = useCategories()
  return (tx: Pick<Transaction, 'transferHint' | 'categoryId' | 'amountMinor' | 'bankCategory' | 'accountId'>) =>
    tx.transferHint ? hintCategory(tx, categories.value, accounts.value.get(tx.accountId)?.type) : tx.categoryId
}
