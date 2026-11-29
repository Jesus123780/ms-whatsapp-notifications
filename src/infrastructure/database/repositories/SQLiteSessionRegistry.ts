import Database from 'better-sqlite3';

import { WhatsAppClientStatus } from '../../../domain/ports/QrObserverPort';
import { SessionRecord, SessionRegistryPort } from '../../../domain/ports/SessionRegistryPort';

interface Row {
  id: string;
  phone: string | null;
  last_status: string;
  linked: number;
}

export class SQLiteSessionRegistry implements SessionRegistryPort {
  constructor(private readonly db: Database.Database) {}

  upsert(record: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO wa_sessions (id, phone, last_status, linked, updated_at)
         VALUES (@id, @phone, @lastStatus, @linked, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           phone = COALESCE(excluded.phone, wa_sessions.phone),
           last_status = excluded.last_status,
           linked = excluded.linked,
           updated_at = datetime('now')`,
      )
      .run({ ...record, linked: record.linked ? 1 : 0 });
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM wa_sessions WHERE id = ?').run(id);
  }

  listLinked(): SessionRecord[] {
    const rows = this.db.prepare('SELECT id, phone, last_status, linked FROM wa_sessions WHERE linked = 1').all() as Row[];
    return rows.map((row) => ({
      id: row.id,
      phone: row.phone,
      lastStatus: row.last_status as WhatsAppClientStatus,
      linked: row.linked === 1,
    }));
  }

  logMessage(sessionId: string, phone: string, status: 'SENT' | 'FAILED', error?: string | null): void {
    this.db
      .prepare('INSERT INTO wa_session_messages (session_id, phone, status, error) VALUES (?, ?, ?, ?)')
      .run(sessionId, phone, status, error ?? null);
  }
}
