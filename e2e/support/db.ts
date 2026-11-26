import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The repository root, where `docker compose` finds the stack (and CI's COMPOSE_FILE applies). */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Runs one read-only query in the running stack's database (`docker compose exec db psql`), for
 * checks that must not go through the API, such as criterion 12.1's reconciliation. The session is
 * read-only (`default_transaction_read_only`); rows come back as objects (`json_agg`).
 */
export function dbQuery<T>(query: string): T[] {
  const out = execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      '-e',
      'PGOPTIONS=-c default_transaction_read_only=on',
      'db',
      'psql',
      '-U',
      'cip_owner',
      '-d',
      'cip',
      '-q',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `SELECT coalesce(json_agg(q), '[]'::json) FROM (${query}) q`,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(out.trim()) as T[];
}

/** A value for SQL text: digits only (epoch milliseconds) or a UUID, never free text. */
export function sqlLiteral(value: number | string): string {
  const s = String(value);
  if (/^\d{1,16}$/.test(s)) return s;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return `'${s}'`;
  throw new Error(`not a safe SQL literal: ${s}`);
}

/** A decimal or a fixed word for SQL text (`'0.001'`, `'htf_order_block'`), never free text. */
export function sqlWord(value: string): string {
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return `'${value}'`;
  throw new Error(`not a safe SQL word: ${value}`);
}

/**
 * Runs SQL statements that write, in one transaction, in the running stack's database. Only for the
 * test network's local stand-in (Phase 17's spec on the replay stack, which has no Binance market
 * data for the practice trader): the spec stores the decision the practice trader would have made
 * for the test analyst, and the platform does the rest. Never used on the live stack.
 */
export function dbExec(statements: readonly string[]): void {
  execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'cip_owner',
      '-d',
      'cip',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-1',
      '-c',
      statements.join(';\n'),
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
  );
}
