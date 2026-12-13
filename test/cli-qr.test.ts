import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QUIET_ZONE, qrCode, qrLines, qrWidth } from '../src/cli/qr';

/*
 * The QR code `siren login` and `siren signup` draw when no browser opened
 * on this machine, so a person points a phone at the terminal (Alex,
 * 2026-12-12: "needs to be doable browserless too").
 *
 * The reference codes in fixtures/qr-reference.json were made by qrencode
 * 4.1.1 (`qrencode -8 -l M -m 0 -t ASCIIi <text>`), an encoder this
 * package shares no code with. They cover versions 1, 4, 7 and 10, so the
 * alignment patterns, the version bits and every block layout the encoder
 * has are each checked module for module.
 */

interface Reference {
  text: string;
  rows: string[];
}

const references = JSON.parse(readFileSync(new URL('./fixtures/qr-reference.json', import.meta.url), 'utf8')) as Reference[];
const asRows = (text: string, mask?: number) => (qrCode(text, mask) ?? []).map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));

describe('cli qr: the code a phone scans', () => {
  it.each(references.map((reference) => [reference.rows.length, reference] as const))('draws the %i-module code as the reference encoder does, under one of the eight masks', (_size, reference) => {
    const matching = [0, 1, 2, 3, 4, 5, 6, 7].filter((mask) => asRows(reference.text, mask).join('\n') === reference.rows.join('\n'));
    expect(matching).toHaveLength(1);
  });

  it('picks one of the eight masks itself', () => {
    for (const reference of references) {
      const picked = asRows(reference.text).join('\n');
      expect([0, 1, 2, 3, 4, 5, 6, 7].some((mask) => asRows(reference.text, mask).join('\n') === picked)).toBe(true);
    }
  });

  it('answers null for a text longer than it encodes, so the tool prints the link alone', () => {
    expect(qrCode('x'.repeat(213))).not.toBeNull();
    expect(qrCode('x'.repeat(214))).toBeNull();
  });

  it('draws two rows of modules to a line, black on white, inside the quiet zone', () => {
    const modules = qrCode('https://app.sirenaffiliates.com/cli?code=BCDF-GHJK');
    expect(modules).not.toBeNull();
    const lines = qrLines(modules!);
    const width = qrWidth(modules!);
    expect(width).toBe(modules!.length + QUIET_ZONE * 2);
    expect(lines).toHaveLength(Math.ceil(width / 2));
    for (const line of lines) {
      expect(line.startsWith('\u001b[38;5;16m\u001b[48;5;231m')).toBe(true);
      expect(line.endsWith('\u001b[0m')).toBe(true);
      expect([...line.replace(/\u001b\[[0-9;]*m/g, '')]).toHaveLength(width);
    }
    // The quiet zone: the first two lines and the first four columns hold no dark module.
    expect(lines[0]!.replace(/\u001b\[[0-9;]*m/g, '').trim()).toBe('');
    expect(lines[1]!.replace(/\u001b\[[0-9;]*m/g, '').trim()).toBe('');
    expect(lines.every((line) => line.replace(/\u001b\[[0-9;]*m/g, '').startsWith(' '.repeat(QUIET_ZONE)))).toBe(true);
  });

  it('draws back to the same modules', () => {
    const modules = qrCode('https://app.sirenaffiliates.com/cli?code=BCDF-GHJK&signup=1')!;
    const drawn = qrLines(modules).map((line) => [...line.replace(/\u001b\[[0-9;]*m/g, '')]);
    const read = modules.map((row, y) =>
      row.map((_dark, x) => {
        const character = drawn[Math.floor((y + QUIET_ZONE) / 2)]![x + QUIET_ZONE]!;
        return (y + QUIET_ZONE) % 2 === 0 ? character === '█' || character === '▀' : character === '█' || character === '▄';
      }),
    );
    expect(read).toEqual(modules);
  });
});
