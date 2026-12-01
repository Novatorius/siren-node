import { FORMATTED_SUFFIX, moneyFields, moneyText } from './money';
import type { CurrencyDefinitions } from './money';

/*
 * Money in a record command's answer, as Journal 34604 asks (review round 2,
 * C2-5 and C2-29): every amount in --json is Siren's integer beside its
 * currency and a formatted amount, and no field in --json is an empty
 * object. Siren names an amount's currency in several ways, such as
 * obligationAwardType beside a conversion's amount or units on a program,
 * so --json adds `currency` beside an amount whose record names it another
 * way. A program's fixed payouts sit in incentiveTypeArgs, in the program's
 * units, so --json adds a `payouts` object at the top, each payout as
 * {amount, currency, formatted}, and leaves incentiveTypeArgs as Siren sent
 * it, apart from writing a whole-number string as the number, so it can be
 * sent back unchanged.
 */

/** The fixed payout settings of a program, in its units. */
const PAYOUT_KEYS = ['payoutPerTransaction', 'payoutPerProduct', 'payoutPerLead'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A whole number from Siren's number or digit string, or undefined. */
function whole(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** A program's payouts, each as {amount, currency, formatted}, or undefined when it has none. */
function payoutsOf(record: Record<string, unknown>, definitions: CurrencyDefinitions): Record<string, unknown> | undefined {
  const args = record.incentiveTypeArgs;
  if (!isObject(args) || typeof record.units !== 'string') return undefined;
  const found: Record<string, unknown> = {};
  for (const key of PAYOUT_KEYS) {
    const amount = whole(args[key]);
    if (amount === undefined) continue;
    found[key] = { amount, currency: record.units, formatted: moneyText(amount, record.units, definitions) ?? null };
  }
  return Object.keys(found).length === 0 ? undefined : found;
}

/** `value` for --json: each amount with its currency, a program's payouts, and every empty object as null. */
export function pairedForJson<T>(value: T, definitions: CurrencyDefinitions): T {
  if (Array.isArray(value)) return value.map((member) => pairedForJson(member, definitions)) as T;
  if (!isObject(value)) return value;
  if (Object.keys(value).length === 0) return null as T;
  const currencyOf = new Map(moneyFields(value).map(({ key, currencyKey }) => [key, currencyKey]));
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (key === 'incentiveTypeArgs' && isObject(member)) {
      out[key] = Object.keys(member).length === 0 ? null : Object.fromEntries(Object.entries(member).map(([name, one]) => [name, PAYOUT_KEYS.includes(name) ? (whole(one) ?? one) : pairedForJson(one, definitions)]));
    } else out[key] = pairedForJson(member, definitions);
    const currencyKey = currencyOf.get(key);
    // The currency right after the amount and its text, where the record names it by another key.
    if (currencyKey !== undefined && currencyKey !== 'currency' && !('currency' in value)) {
      const formatted = `${key}${FORMATTED_SUFFIX}`;
      if (formatted in value) out[formatted] = value[formatted];
      out.currency = value[currencyKey];
    }
  }
  const payouts = payoutsOf(value, definitions);
  if (payouts !== undefined && !('payouts' in value)) out.payouts = payouts;
  return out as T;
}

/** `record` for a person to read: a program's payouts as money in its units, such as $5.00 USD. */
export function payoutsAsMoney<T>(value: T, definitions: CurrencyDefinitions): T {
  if (Array.isArray(value)) return value.map((member) => payoutsAsMoney(member, definitions)) as T;
  if (!isObject(value)) return value;
  const payouts = payoutsOf(value, definitions);
  if (payouts === undefined) return value;
  const args = { ...(value.incentiveTypeArgs as Record<string, unknown>) };
  for (const [key, one] of Object.entries(payouts)) args[key] = (one as { formatted: string | null }).formatted ?? args[key];
  return { ...value, incentiveTypeArgs: args };
}

/** True when the answer holds a program with a fixed payout. */
export function holdsPayouts(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsPayouts);
  if (!isObject(value)) return false;
  return payoutsOf(value, undefined) !== undefined || (Array.isArray(value.items) && value.items.some(holdsPayouts));
}
