import { describe, expect, it, vi } from 'vitest';

import {
  ManagedClient,
  SessionLimitError,
  WhatsAppSessionManager,
} from '../../src/application/services/WhatsAppSessionManager';
import { QrObserverPort } from '../../src/domain/ports/QrObserverPort';
import { SessionRecord, SessionRegistryPort } from '../../src/domain/ports/SessionRegistryPort';
import { apiKeyGuard } from '../../src/presentation/http/sessionRoutes';

class MemoryRegistry implements SessionRegistryPort {
  records = new Map<string, SessionRecord>();
  messages: Array<{ sessionId: string; phone: string; status: string }> = [];
  upsert(record: SessionRecord): void { this.records.set(record.id, record); }
  remove(id: string): void { this.records.delete(id); }
  listLinked(): SessionRecord[] { return [...this.records.values()].filter((r) => r.linked); }
  logMessage(sessionId: string, phone: string, status: 'SENT' | 'FAILED'): void { this.messages.push({ sessionId, phone, status }); }
}

/** Fake client: emits a QR on initialize; `scan()` makes it ready. */
class FakeClient implements ManagedClient {
  ready = false;
  sent: Array<{ chatId: string; message: string }> = [];
  loggedOut = false;
  destroyed = false;
  constructor(readonly id: string, private readonly observer: QrObserverPort, private readonly phone: string) {}
  async initialize(): Promise<void> {
    this.observer.onStatusChanged('qr_pending');
    this.observer.onQrReceived(`QR-${this.id}`);
    await new Promise<void>((resolve) => { this.scan = () => { this.ready = true; this.observer.onStatusChanged('ready'); resolve(); }; });
  }
  scan: () => void = () => undefined;
  isReady(): boolean { return this.ready; }
  async getNumberId(phone: string) { return phone.endsWith('000') ? null : { user: phone, server: 'c.us' }; }
  async sendText(chatId: string, message: string) { this.sent.push({ chatId, message }); }
  async sendMedia(): Promise<void> { /* not used */ }
  async destroy(): Promise<void> { this.destroyed = true; this.ready = false; }
  getOwnPhone(): string { return this.phone; }
  async logout(): Promise<void> { this.loggedOut = true; await this.destroy(); }
}

const setup = (max = 5) => {
  const registry = new MemoryRegistry();
  const clients = new Map<string, FakeClient>();
  const manager = new WhatsAppSessionManager((id, observer) => {
    const client = new FakeClient(id, observer, `57300${clients.size}`);
    clients.set(id, client);
    return client;
  }, registry, max);
  return { manager, registry, clients };
};

describe('WhatsAppSessionManager', () => {
  it('cada sesión tiene su propio QR y estado (aislamiento)', async () => {
    const { manager, clients } = setup();
    const a = await manager.start('vt_store_a');
    const b = await manager.start('vt_store_b');

    expect(a).toMatchObject({ status: 'qr_pending', qr: 'QR-vt_store_a' });
    expect(b).toMatchObject({ status: 'qr_pending', qr: 'QR-vt_store_b' });

    clients.get('vt_store_a')!.scan();
    await vi.waitFor(() => expect(manager.get('vt_store_a')?.status).toBe('ready'));

    expect(manager.get('vt_store_a')).toMatchObject({ qr: null, phone: '573000' });
    expect(manager.get('vt_store_b')?.status).toBe('qr_pending');
  });

  it('envía solo desde la sesión indicada y solo si está lista', async () => {
    const { manager, clients, registry } = setup();
    await manager.start('vt_a');
    await manager.start('vt_b');

    expect(await manager.send('vt_a', '3001234567', 'hola')).toMatchObject({ ok: false, code: 'NOT_READY' });

    clients.get('vt_a')!.scan();
    await vi.waitFor(() => expect(manager.get('vt_a')?.status).toBe('ready'));

    expect(await manager.send('vt_a', '3001234567', 'hola')).toMatchObject({ ok: true });
    expect(clients.get('vt_a')!.sent).toHaveLength(1);
    expect(clients.get('vt_b')!.sent).toHaveLength(0);
    expect(registry.messages.at(-1)).toMatchObject({ sessionId: 'vt_a', status: 'SENT' });

    expect(await manager.send('vt_a', '3001234000', 'hola')).toMatchObject({ ok: false, code: 'NOT_ON_WHATSAPP' });
    expect(await manager.send('vt_a', 'abc', 'hola')).toMatchObject({ ok: false, code: 'INVALID_PHONE' });
    expect(await manager.send('vt_missing', '3001234567', 'hola')).toMatchObject({ ok: false, code: 'NOT_READY' });
  });

  it('start es idempotente y respeta el límite de sesiones', async () => {
    const { manager, clients } = setup(2);
    await manager.start('vt_1');
    await manager.start('vt_1');
    expect(clients.size).toBe(1);

    await manager.start('vt_2');
    await expect(manager.start('vt_3')).rejects.toBeInstanceOf(SessionLimitError);
  });

  it('logout desvincula, olvida la sesión y la quita del registro', async () => {
    const { manager, clients, registry } = setup();
    await manager.start('vt_x');
    clients.get('vt_x')!.scan();
    await vi.waitFor(() => expect(registry.listLinked().map((r) => r.id)).toContain('vt_x'));

    await manager.logout('vt_x');
    expect(clients.get('vt_x')!.loggedOut).toBe(true);
    expect(manager.get('vt_x')).toBeNull();
    expect(registry.listLinked()).toHaveLength(0);
  });

  it('rechaza ids inválidos (traversal / inyección de rutas)', async () => {
    const { manager } = setup();
    for (const id of ['../etc', 'a/b', '', 'x'.repeat(65), 'id with spaces']) {
      expect(WhatsAppSessionManager.isValidId(id)).toBe(false);
      await expect(manager.start(id)).rejects.toThrow();
    }
  });
});

describe('apiKeyGuard', () => {
  const run = (guard: ReturnType<typeof apiKeyGuard>, key?: string) => {
    const res = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json() { return this; } };
    const next = vi.fn();
    guard({ header: () => key } as never, res as never, next);
    return { status: res.statusCode, next: next.mock.calls.length };
  };

  it('exige la clave exacta', () => {
    const guard = apiKeyGuard({ apiKey: 'secret-key', production: true });
    expect(run(guard, 'secret-key')).toEqual({ status: 200, next: 1 });
    expect(run(guard, 'secret-keY')).toEqual({ status: 401, next: 0 });
    expect(run(guard, undefined)).toEqual({ status: 401, next: 0 });
  });

  it('en producción sin clave configurada deshabilita la API', () => {
    expect(run(apiKeyGuard({ apiKey: '', production: true }), 'x')).toEqual({ status: 503, next: 0 });
    expect(run(apiKeyGuard({ apiKey: '', production: false }), undefined)).toEqual({ status: 200, next: 1 });
  });
});

describe('WhatsAppSessionManager · recuperación de navegador obsoleto', () => {
  /** Restored client: credentials stored, becomes ready without QR. */
  class RestoredClient implements ManagedClient {
    ready = false;
    sent: string[] = [];
    destroyed = false;
    constructor(private readonly observer: QrObserverPort, private readonly failWith: string | null) {}
    async initialize(): Promise<void> { this.ready = true; this.observer.onStatusChanged('ready'); }
    isReady(): boolean { return this.ready; }
    async getNumberId(phone: string) { return { user: phone, server: 'c.us' }; }
    async sendText(chatId: string) {
      if (this.failWith) throw new Error(this.failWith);
      this.sent.push(chatId);
    }
    async sendMedia(): Promise<void> { /* not used */ }
    async destroy(): Promise<void> { this.destroyed = true; this.ready = false; }
  }

  const build = (errors: Array<string | null>) => {
    const registry = new MemoryRegistry();
    const created: RestoredClient[] = [];
    const manager = new WhatsAppSessionManager((_id, observer) => {
      const client = new RestoredClient(observer, errors[created.length] ?? null);
      created.push(client);
      return client;
    }, registry);
    return { manager, registry, created };
  };

  it('ante "detached Frame" reinicia la sesión y reintenta una vez', async () => {
    const { manager, created, registry } = build(["Attempted to use detached Frame 'ABC'."]);
    await manager.start('vt_s');
    await vi.waitFor(() => expect(manager.get('vt_s')?.status).toBe('ready'));

    await expect(manager.send('vt_s', '3001234567', 'hola')).resolves.toMatchObject({ ok: true });

    expect(created).toHaveLength(2);
    expect(created[0].destroyed).toBe(true);
    expect(created[1].sent).toHaveLength(1);
    expect(registry.messages.map((m) => m.status)).toEqual(['SENT']);
  });

  it('errores que no son del navegador no reinician la sesión', async () => {
    const { manager, created } = build(['rate-overlimit']);
    await manager.start('vt_s');
    await vi.waitFor(() => expect(manager.get('vt_s')?.status).toBe('ready'));

    await expect(manager.send('vt_s', '3001234567', 'hola')).resolves.toMatchObject({ ok: false, code: 'SEND_FAILED' });
    expect(created).toHaveLength(1);
  });

  it('si tras reiniciar sigue fallando, informa sin bucles', async () => {
    const stale = 'Protocol error (Runtime.callFunctionOn): Session closed.';
    const { manager, created } = build([stale, stale]);
    await manager.start('vt_s');
    await vi.waitFor(() => expect(manager.get('vt_s')?.status).toBe('ready'));

    await expect(manager.send('vt_s', '3001234567', 'hola')).resolves.toMatchObject({ ok: false, code: 'SEND_FAILED' });
    expect(created).toHaveLength(2);
  });
})
