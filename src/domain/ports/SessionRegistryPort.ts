import { WhatsAppClientStatus } from './QrObserverPort';

export interface SessionRecord {
  id: string;
  phone: string | null;
  lastStatus: WhatsAppClientStatus;
  /** True once the device was linked (credentials exist). */
  linked: boolean;
}

export interface SessionRegistryPort {
  upsert(record: SessionRecord): void;
  remove(id: string): void;
  listLinked(): SessionRecord[];
  logMessage(sessionId: string, phone: string, status: 'SENT' | 'FAILED', error?: string | null): void;
}
