import { timingSafeEqual } from 'crypto';
import { Application, NextFunction, Request, Response } from 'express';

import { SessionLimitError, WhatsAppSessionManager } from '../../application/services/WhatsAppSessionManager';
import { Logger } from '../../infrastructure/logger/Logger';

export interface ApiKeyGuardOptions {
  apiKey: string;
  production: boolean;
}

export const apiKeyMatches = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Only the backend may manage sessions. Without INTERNAL_API_KEY the
 * endpoints are disabled in production and open (with a warning) in dev.
 */
export const apiKeyGuard = ({ apiKey, production }: ApiKeyGuardOptions) => {
  let warned = false;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!apiKey) {
      if (production) {
        res.status(503).json({ error: 'Servicio no configurado (INTERNAL_API_KEY).' });
        return;
      }
      if (!warned) {
        Logger.warn('INTERNAL_API_KEY no configurada: /api/v1/sessions abierto solo en desarrollo.');
        warned = true;
      }
      next();
      return;
    }

    const provided = req.header('x-api-key') ?? '';
    if (!provided || !apiKeyMatches(provided, apiKey)) {
      res.status(401).json({ error: 'No autorizado.' });
      return;
    }

    next();
  };
};

export const registerSessionRoutes = (
  app: Application,
  getManager: () => WhatsAppSessionManager | null,
  guard: ReturnType<typeof apiKeyGuard>,
): void => {
  const withSession = (
    handler: (manager: WhatsAppSessionManager, id: string, req: Request, res: Response) => Promise<void>,
  ) => {
    return (req: Request, res: Response): void => {
      const manager = getManager();
      const id = String(req.params.sessionId ?? '');

      if (!manager) {
        res.status(503).json({ error: 'Gestor de sesiones no disponible.' });
        return;
      }
      if (!WhatsAppSessionManager.isValidId(id)) {
        res.status(400).json({ error: 'Identificador de sesión inválido.' });
        return;
      }

      void handler(manager, id, req, res).catch((error: unknown) => {
        if (error instanceof SessionLimitError) {
          res.status(429).json({ error: error.message });
          return;
        }
        Logger.warn(`Error en sesión ${id}: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: 'Error interno de la sesión.' });
      });
    };
  };

  app.post('/api/v1/sessions/:sessionId/start', guard, withSession(async (manager, id, _req, res) => {
    res.json(await manager.start(id));
  }));

  app.get('/api/v1/sessions/:sessionId', guard, withSession(async (manager, id, _req, res) => {
    const state = manager.get(id);
    if (!state) {
      res.status(404).json({ status: 'disconnected', qr: null, phone: null });
      return;
    }
    res.json(state);
  }));

  app.post('/api/v1/sessions/:sessionId/send', guard, withSession(async (manager, id, req, res) => {
    const { phone, message } = (req.body ?? {}) as { phone?: unknown; message?: unknown };

    if (typeof phone !== 'string' || typeof message !== 'string' || !message.trim() || message.length > 4096) {
      res.status(400).json({ error: 'Se requieren phone y message (máx. 4096 caracteres).' });
      return;
    }

    const outcome = await manager.send(id, phone, message);
    if (outcome.ok) {
      res.json({ success: true, phone: outcome.phone });
      return;
    }

    const status = { INVALID_PHONE: 400, NOT_ON_WHATSAPP: 404, NOT_READY: 409, SEND_FAILED: 502 }[outcome.code];
    res.status(status).json({ error: outcome.message, code: outcome.code });
  }));

  app.post('/api/v1/sessions/:sessionId/logout', guard, withSession(async (manager, id, _req, res) => {
    await manager.logout(id);
    res.json({ success: true });
  }));
};
