import { WhatsAppClientPort } from '../../domain/ports/WhatsAppClientPort';
import { QrObserverPort, WhatsAppClientStatus } from '../../domain/ports/QrObserverPort';
import { SessionRegistryPort } from '../../domain/ports/SessionRegistryPort';
import { PhoneNumber } from '../../domain/value-objects/PhoneNumber';

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface SessionState {
  status: WhatsAppClientStatus;
  qr: string | null;
  phone: string | null;
}

export type ManagedClient = WhatsAppClientPort & {
  getOwnPhone?(): string | null;
  logout?(): Promise<void>;
};

export type ClientFactory = (sessionId: string, observer: QrObserverPort) => ManagedClient;

export type SendOutcome =
  | { ok: true; phone: string }
  | { ok: false; code: 'INVALID_PHONE' | 'NOT_READY' | 'NOT_ON_WHATSAPP' | 'SEND_FAILED'; message: string };

interface ManagedSession extends SessionState {
  client: ManagedClient | null;
  starting: Promise<void> | null;
}

export class SessionLimitError extends Error {
  constructor(limit: number) {
    super(`Se alcanzó el máximo de ${limit} sesiones activas.`);
    this.name = 'SessionLimitError';
  }
}

/**
 * Independent WhatsApp sessions keyed by an opaque id chosen by the backend.
 *
 * The microservice is tenant-agnostic: authorization (which user/store owns
 * which session) lives in the backend, which is the only caller (x-api-key).
 */
export class WhatsAppSessionManager {
  private readonly sessions = new Map<string, ManagedSession>();

  constructor(
    private readonly createClient: ClientFactory,
    private readonly registry: SessionRegistryPort,
    private readonly maxSessions = 20,
  ) {}

  static isValidId(id: unknown): id is string {
    return typeof id === 'string' && SESSION_ID_PATTERN.test(id);
  }

  private assertId(id: string): void {
    if (!WhatsAppSessionManager.isValidId(id)) {
      throw new Error('Identificador de sesión inválido.');
    }
  }

  get(id: string): SessionState | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    return { status: session.status, qr: session.qr, phone: session.phone };
  }

  activeCount(): number {
    return [...this.sessions.values()].filter((session) => session.client !== null).length;
  }

  private observerFor(id: string, session: ManagedSession): QrObserverPort {
    return {
      onQrReceived: (qr) => {
        session.qr = qr;
      },
      onStatusChanged: (status) => {
        session.status = status;
        if (status === 'ready' || status === 'authenticated') session.qr = null;
        if (status === 'ready') session.phone = session.client?.getOwnPhone?.() ?? session.phone;
        this.registry.upsert({
          id,
          phone: session.phone,
          lastStatus: status,
          linked: status === 'ready' || status === 'authenticated' || this.isLinked(id),
        });
      },
    };
  }

  private isLinked(id: string): boolean {
    return this.registry.listLinked().some((record) => record.id === id);
  }

  /**
   * Starts (idempotently) a session. Resolves as soon as there is a QR or
   * the session is ready, so the caller can render the QR immediately.
   */
  async start(id: string): Promise<SessionState> {
    this.assertId(id);

    let session = this.sessions.get(id);

    if (session?.client && session.status !== 'disconnected') {
      return this.get(id)!;
    }

    if (!session) {
      if (this.activeCount() >= this.maxSessions) throw new SessionLimitError(this.maxSessions);
      session = { status: 'connecting', qr: null, phone: null, client: null, starting: null };
      this.sessions.set(id, session);
    }

    const current = session;
    current.status = 'connecting';
    current.qr = null;
    current.client = this.createClient(id, this.observerFor(id, current));

    current.starting = current.client
      .initialize()
      .catch(async () => {
        // QR not scanned in time or auth failure: release the browser.
        await current.client?.destroy().catch(() => undefined);
        current.client = null;
        current.status = 'disconnected';
        current.qr = null;
      })
      .finally(() => {
        current.starting = null;
      });

    await this.waitForQrOrReady(current, 15_000);
    return this.get(id)!;
  }

  private async waitForQrOrReady(session: ManagedSession, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (session.qr || session.status === 'ready' || session.status === 'disconnected') return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Restores previously linked sessions after a restart. */
  async restore(): Promise<void> {
    for (const record of this.registry.listLinked()) {
      if (this.activeCount() >= this.maxSessions) break;
      void this.start(record.id).catch(() => undefined);
    }
  }

  async send(id: string, phone: string, message: string): Promise<SendOutcome> {
    this.assertId(id);

    let target: PhoneNumber;
    try {
      target = PhoneNumber.create(phone);
    } catch (error) {
      return { ok: false, code: 'INVALID_PHONE', message: error instanceof Error ? error.message : 'Número inválido.' };
    }

    const first = await this.trySend(id, target, message);
    if (first.ok || !first.stale) return first.outcome;

    // WhatsApp Web reloaded inside the browser (detached frame / closed
    // target): the client still says "ready" but is dead. Restart it with
    // the stored credentials (no QR) and retry once.
    const recovered = await this.restart(id);
    if (!recovered) {
      this.registry.logMessage(id, target.value, 'FAILED', first.detail.slice(0, 250));
      return { ok: false, code: 'NOT_READY', message: 'La sesión de WhatsApp se reinició y no volvió a conectarse. Revisa la vinculación.' };
    }

    const retry = await this.trySend(id, target, message);
    if (!retry.ok) this.registry.logMessage(id, target.value, 'FAILED', retry.detail.slice(0, 250));
    return retry.outcome;
  }

  /** Browser-level failures that a fresh client fixes. */
  static isStaleBrowserError(detail: string): boolean {
    return /detached Frame|Session closed|Target closed|Execution context was destroyed|Protocol error|page has been closed/i.test(detail);
  }

  private async trySend(
    id: string,
    target: PhoneNumber,
    message: string,
  ): Promise<{ ok: true; outcome: SendOutcome } | { ok: false; stale: boolean; detail: string; outcome: SendOutcome }> {
    const session = this.sessions.get(id);

    if (!session?.client || session.status !== 'ready' || !session.client.isReady()) {
      const outcome: SendOutcome = { ok: false, code: 'NOT_READY', message: 'La sesión de WhatsApp no está conectada.' };
      return { ok: false, stale: false, detail: 'NOT_READY', outcome };
    }

    try {
      const numberId = await session.client.getNumberId(target.value);
      if (!numberId) {
        this.registry.logMessage(id, target.value, 'FAILED', 'NOT_ON_WHATSAPP');
        return { ok: true, outcome: { ok: false, code: 'NOT_ON_WHATSAPP', message: 'El número no tiene WhatsApp.' } };
      }

      await session.client.sendText(target.chatId, message);
      this.registry.logMessage(id, target.value, 'SENT');
      return { ok: true, outcome: { ok: true, phone: target.formatted } };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const stale = WhatsAppSessionManager.isStaleBrowserError(detail);
      if (!stale) this.registry.logMessage(id, target.value, 'FAILED', detail.slice(0, 250));
      return { ok: false, stale, detail, outcome: { ok: false, code: 'SEND_FAILED', message: 'No fue posible enviar el mensaje.' } };
    }
  }

  /** Destroys the dead client and starts a new one; true when it is ready again. */
  private async restart(id: string, timeoutMs = 45_000): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;

    const dead = session.client;
    session.client = null;
    session.status = 'disconnected';
    session.qr = null;
    await dead?.destroy().catch(() => undefined);

    try {
      await this.start(id);
    } catch {
      return false;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = this.sessions.get(id);
      if (current?.status === 'ready' && current.client?.isReady()) return true;
      // A QR means the stored credentials were lost: needs a human.
      if (!current?.client || current.status === 'disconnected' || current.qr) return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }

  /** Unlinks the device and forgets the session. */
  async logout(id: string): Promise<void> {
    this.assertId(id);
    const session = this.sessions.get(id);

    if (session?.client) {
      if (session.client.logout) {
        await session.client.logout().catch(() => undefined);
      } else {
        await session.client.destroy().catch(() => undefined);
      }
    }

    this.sessions.delete(id);
    this.registry.remove(id);
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map((session) => session.client?.destroy().catch(() => undefined)),
    );
    this.sessions.clear();
  }
}
