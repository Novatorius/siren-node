import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Gives a test run one temporary folder of its own, and deletes it at the end with all the tests left in it. */
export default function setup(): () => void {
  const folder = mkdtempSync(join(tmpdir(), 'siren-node-tests-'));
  process.env.TMPDIR = folder;
  return () => rmSync(folder, { recursive: true, force: true });
}
