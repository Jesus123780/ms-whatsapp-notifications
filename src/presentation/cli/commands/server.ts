import { loadConfig } from '../../../infrastructure/config/env';
import { WhatsAppWebClient } from '../../../infrastructure/whatsapp/WhatsAppWebClient';
import { HttpServer } from '../../http/HttpServer';
import { SQLiteDatabase } from '../../../infrastructure/database/SQLiteDatabase';
import { SQLiteCampaignRepository } from '../../../infrastructure/database/repositories/SQLiteCampaignRepository';
import { SQLiteMessageJobRepository } from '../../../infrastructure/database/repositories/SQLiteMessageJobRepository';
import { Logger } from '../../../infrastructure/logger/Logger';
import { APP_NAME } from '../../../shared/constants/messages';
import { WhatsAppSessionManager } from '../../../application/services/WhatsAppSessionManager';
import { SQLiteSessionRegistry } from '../../../infrastructure/database/repositories/SQLiteSessionRegistry';

let isShuttingDown = false;
let activeClient: WhatsAppWebClient | null = null;

async function main(): Promise<void> {
  const config = loadConfig();

  // Prevent unhandled errors from crashing the server
  process.on('uncaughtException', (error) => {
    Logger.warn(`Error no controlado: ${error.message}`);
  });
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    Logger.warn(`Promise rechazada: ${message}`);
  });

  Logger.header(APP_NAME);
  Logger.info('Modo: HTTP Server + WhatsApp');
  Logger.blank();

  // Initialize database
  const database = new SQLiteDatabase();
  const campaignRepo = new SQLiteCampaignRepository(database.getConnection());
  const messageJobRepo = new SQLiteMessageJobRepository(database.getConnection());

  const sessionManager = new WhatsAppSessionManager(
    (sessionId, observer) => new WhatsAppWebClient({
      clientId: sessionId,
      qrObservers: [observer],
      printQrToTerminal: false,
      initTimeoutMs: config.sessionQrTimeoutMs,
    }),
    new SQLiteSessionRegistry(database.getConnection()),
    config.maxSessions,
  );

  const httpServer = new HttpServer({
    internalApiKey: config.internalApiKey,
    production: config.nodeEnv === 'production',
    port: config.httpPort,
    corsOrigin: config.corsOrigin,
    minDelayMs: config.minDelayBetweenMessagesMs,
    maxDelayMs: config.maxDelayBetweenMessagesMs,
    maxMessagesPerRun: config.maxMessagesPerRun,
  });

  httpServer.setDependencies({
    getWhatsAppClient: () => activeClient,
    messageJobRepo,
    campaignRepo,
    sessionManager,
  });

  await httpServer.start();

  // Tenant sessions linked before the restart.
  void sessionManager.restore();

  const shutdown = (): void => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    Logger.blank();
    Logger.info('Cerrando...');
    // Close every tenant browser before exiting to avoid orphan Chromium processes.
    void Promise.allSettled([sessionManager.shutdown(), activeClient?.destroy(), httpServer.stop()]).then(() => {
      database.close();
      Logger.success('Servidor cerrado correctamente');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Launched by the desktop app (POS_WHATSAPP_BOOT_ID): it keeps our stdin open.
  // When it closes the pipe (orderly stop on every OS) or dies, shut down too.
  if (process.env.POS_WHATSAPP_BOOT_ID) {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.on('error', shutdown);
    process.stdin.resume();
  }

  Logger.blank();
  Logger.info('Inicializando WhatsApp...');
  Logger.info('Escanea el QR desde tu app React o desde la terminal.');
  Logger.blank();

  await connectionLoop(config.whatsappClientId, httpServer);
}

async function connectionLoop(clientId: string, httpServer: HttpServer): Promise<void> {
  while (!isShuttingDown) {
    const whatsAppClient = new WhatsAppWebClient({
      clientId,
      qrObservers: [httpServer],
      printQrToTerminal: !process.env.POS_WHATSAPP_BOOT_ID,
    });

    activeClient = whatsAppClient;

    try {
      await whatsAppClient.initialize();
      Logger.blank();
      Logger.success('Sesión activa. El servidor HTTP sigue corriendo.');

      await waitForDisconnect(whatsAppClient);

      Logger.warn('Sesión WhatsApp desconectada. Reconectando...');
    } catch (error) {
      if (whatsAppClient.isReady()) {
        await waitForDisconnect(whatsAppClient);
        Logger.warn('Sesión WhatsApp desconectada. Reconectando...');
      } else {
        const message = error instanceof Error ? error.message : String(error);
        Logger.warn(`WhatsApp no se conectó: ${message}`);
      }
    }

    activeClient = null;

    if (isShuttingDown) break;

    try {
      await whatsAppClient.destroy();
    } catch {
      // Ignore destroy errors
    }

    Logger.info('Generando nuevo QR en 2 segundos...');
    Logger.blank();
    await delay(2_000);
  }
}

function waitForDisconnect(client: WhatsAppWebClient): Promise<void> {
  return new Promise((resolve) => {
    const check = setInterval(() => {
      if (!client.isReady() || isShuttingDown) {
        clearInterval(check);
        resolve();
      }
    }, 2000);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  Logger.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
