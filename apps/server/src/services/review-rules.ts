import type { ReviewRule, ReviewRuleCreate } from '@chipmunk/shared'
import { HTTPException } from 'hono/http-exception'
import { notFound } from '../lib/http'
import type { AppContext } from './context'

const SELECT = 'SELECT id, pattern, created_at AS createdAt FROM review_rules WHERE ledger_id = @ledger'

/**
 * The ledger's review rules, by their text. A record from a bank or a file whose payee as sent has
 * a rule's text in it is left for the person (categorize.ts HELD_FOR_REVIEW says what that means).
 */
export function listReviewRules(ctx: AppContext): ReviewRule[] {
  return ctx.q.all<ReviewRule>(`${SELECT} ORDER BY lower(pattern), id`)
}

/** Adds a rule: 409 when the ledger has that text already, whatever its case. Records already there keep what they have. */
export function addReviewRule(ctx: AppContext, input: ReviewRuleCreate): ReviewRule {
  const pattern = input.pattern.trim()
  if (ctx.q.pluck('SELECT 1 FROM review_rules WHERE ledger_id = @ledger AND lower(pattern) = lower(?)', pattern) !== undefined) {
    throw new HTTPException(409, { message: `This ledger already has a review rule for “${pattern}”.` })
  }
  const id = Number(ctx.q.run('INSERT INTO review_rules (ledger_id, pattern) VALUES (@ledger, ?)', pattern).lastInsertRowid)
  return ctx.q.get<ReviewRule>(`${SELECT} AND id = ?`, id)!
}

/** Deletes a rule, and returns what it was. The records it held are the app's to categorize and link again. */
export function deleteReviewRule(ctx: AppContext, id: number): ReviewRule {
  const rule = ctx.q.get<ReviewRule>(`${SELECT} AND id = ?`, id) ?? notFound('That review rule does not exist')
  ctx.q.run('DELETE FROM review_rules WHERE ledger_id = @ledger AND id = ?', id)
  return rule
}
