import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';

// docs/RUNBOOK.md §4's most important rule, now enforced in code instead of
// left as tribal knowledge: "never manually set-cursor forward past
// unprocessed payments — that permanently skips real transactions."
function assertNotForward(current: string, target: string): void {
  if (target !== 'now' && !/^\d+$/.test(target)) {
    throw new BadRequestException("cursor must be a Horizon paging token (digits only) or the literal string 'now'");
  }
  if (current === 'now') return; // moving off 'now' to any real position is always backward
  if (target === 'now') {
    throw new BadRequestException("cannot set the cursor to 'now' from a real position — that skips every unprocessed payment since then");
  }
  if (BigInt(target) > BigInt(current)) {
    throw new BadRequestException('cursor can only move backward — this value is ahead of the current position');
  }
}

@Injectable()
export class AdminReconcilerService {
  async status() {
    const { rows } = await pool.query(`SELECT value, updated_at FROM reconciler_state WHERE key = 'cursor'`);
    return rows[0] ?? { value: null, updated_at: null };
  }

  async rewind(target: string) {
    // Read and write under one row lock (#451).
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT value FROM reconciler_state WHERE key = 'cursor' FOR UPDATE`);
      if (rows.length === 0) throw new NotFoundException('reconciler cursor not initialised');
      const current = rows[0].value;
      assertNotForward(current, target);

      const { rows: updated } = await client.query(
        `UPDATE reconciler_state SET value = $1, updated_at = NOW() WHERE key = 'cursor' RETURNING value, updated_at`,
        [target],
      );
      if (updated.length === 0) throw new NotFoundException('reconciler cursor not initialised');
      await client.query('COMMIT');
      return { previous: current, ...updated[0] };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
