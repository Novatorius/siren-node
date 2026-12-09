import { AppErrorCode, ErrorCode } from '../errors';
import { clean } from './style';

/** Every code this SDK knows, so a refusal with any other one shows Siren's code and fields. */
export const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set<string>([...Object.values(AppErrorCode), ...Object.values(ErrorCode)]);

/** The most entries of one list, and the most fields, a refusal prints. Fields part with commas, never semicolons. */
const MOST = 10;

/** One field's value as a refusal prints it: text as it is, a list of plain values joined, anything else as JSON. */
function valueText(value: unknown): string {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')) {
    const shown = value.slice(0, MOST).map((item) => clean(String(item)));
    if (value.length > MOST) return `${shown.join(', ')} and ${value.length - MOST} more`;
    return shown.length < 2 ? (shown[0] ?? 'none') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)!}`;
  }
  const json = JSON.stringify(value) ?? String(value);
  return clean(json.length > 200 ? `${json.slice(0, 199)}…` : json);
}

/**
 * What a refusal whose code this SDK doesn't know says beside Siren's
 * message: the code, then each field Siren sent with it, such as a count
 * and the ids of the records that block the change. A field that only
 * repeats the code, such as `reason` or `type`, is left out (review round
 * 11, R11-n5). A newer Siren's code,
 * such as one that names the open requests that hold a change back, reads
 * well before the tool knows it by name. Undefined for a known code and
 * for no code.
 */
export function unknownCodeWords(code: string | undefined, data: unknown): string | undefined {
  if (code === undefined || code === '' || KNOWN_REFUSAL_CODES.has(code)) return undefined;
  const sent = sentWords(code, data);
  return `Siren's code: ${clean(code)}.${sent === undefined ? '' : ` ${sent}`}`;
}

/** The fields Siren sent with a refusal whose code this SDK doesn't know, as "Siren sent count: 2; ...". Undefined otherwise. */
export function unknownCodeFields(code: string | undefined, data: unknown): string | undefined {
  if (code === undefined || code === '' || KNOWN_REFUSAL_CODES.has(code)) return undefined;
  return sentWords(code, data);
}

function sentWords(code: string, data: unknown): string | undefined {
  // Review round 11, R11-n5: any field that only repeats the code is left out, such as a 400's `type`.
  const fields = typeof data === 'object' && data !== null && !Array.isArray(data) ? Object.entries(data as Record<string, unknown>).filter(([, value]) => value !== code && value !== null && value !== undefined) : [];
  const shown = fields.slice(0, MOST).map(([key, value]) => `${clean(key)}: ${valueText(value)}`);
  const rest = fields.length > MOST ? `, and ${fields.length - MOST} more fields` : '';
  return shown.length === 0 ? undefined : `Siren sent ${shown.join(', ')}${rest}.`;
}
