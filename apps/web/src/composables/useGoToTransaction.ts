import { useQueryClient } from '@tanstack/vue-query'
import { useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import type { Transaction } from '@chipmunk/shared'
import { api, errorMessage } from '@/lib/api'
import { currentLedger, ledgerPath, useLedger } from '@/lib/ledger'

/**
 * Goes to a transaction in the list on screen: scrolled to and flashed, without opening it. False
 * when it isn't listed (filtered out, another account's, or further down than has loaded so far).
 */
export function jumpToTransaction(id: number): boolean {
  const row = [...document.querySelectorAll<HTMLElement>(`[data-tx-id="${id}"]`)].find((el) => el.offsetParent !== null)
  if (!row) return false
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  row.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
  const primary = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()
  row.animate([{ backgroundColor: `color-mix(in oklab, ${primary} 18%, transparent)` }, { backgroundColor: 'transparent' }], {
    duration: 1800,
    delay: still ? 0 : 250,
    easing: 'ease-out',
    fill: 'backwards',
  })
  return true
}

/**
 * Goes to a transaction: in the list on screen when it's there, otherwise on the Transactions page,
 * in its month (on its day, in the phone's calendar) with no filters, which scrolls to it once it's
 * listed (`?jump=`, see TransactionTable). `ledger`: the ledger that holds it, by slug, when that
 * isn't this one (a refund's purchase that moved away, say): it opens there. Otherwise it's the
 * caller's LedgerScope's (another ledger's row in a shared account's All ledgers list).
 */
export function useGoToTransaction() {
  const router = useRouter()
  const client = useQueryClient()
  const here = useLedger()
  return async (id: number, ledger?: string) => {
    if (jumpToTransaction(id)) return
    const slug = ledger ?? here()
    try {
      const tx = await client.fetchQuery({
        queryKey: ['l', slug, 'transactions', 'one', id],
        queryFn: () => api.get<Transaction>(ledgerPath(`/transactions/${id}`, slug)),
        staleTime: 5_000,
      })
      await router.push({ name: 'transactions', params: slug !== currentLedger.value ? { ledger: slug } : undefined, query: { month: tx.date.slice(0, 7), day: tx.date, jump: String(id) } })
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
}
