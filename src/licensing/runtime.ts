// Mirrors evolution-go/pkg/core/runtime.go — license lifecycle + Express gate middleware.
//
// Optional bootstrap order when LICENSE_ACTIVATION_ENABLED=true in src/main.ts:
//   1. setDB(prisma)
//   2. const rc = await initializeRuntime({ tier, version })
//   3. app.use(gateMiddleware(rc))   ← before business routers
//   4. registerLicenseRoutes(app, rc)
//   5. startHeartbeat(rc, startedAt)
//   6. process.on('SIGTERM', () => shutdown(rc))

import { Logger } from '@config/logger.config';
import axios from 'axios';
import { createHmac } from 'crypto';
import { NextFunction, Request, Response } from 'express';

import { activateIntegrity } from './integrity';
import { RegisterExchangeResponse, RuntimeContextSnapshot } from './model';
import {
  clearLicenseUnavailableSince,
  loadLicenseUnavailableSince,
  loadOrCreateInstanceID,
  loadRuntimeData,
  saveLicenseUnavailableSince,
  saveRuntimeData,
} from './store';
import { postSigned, postUnsigned, readErrorMessage } from './transport';

const logger = new Logger('Licensing');

const HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes — same as Go.
const LICENSE_OFFLINE_GRACE_MS = 24 * 60 * 60 * 1000;
const LICENSE_RETRY_INITIAL_MS = 60 * 1000;
const LICENSE_RETRY_MAX_MS = 15 * 60 * 1000;
const DOCS_URL = 'https://docs.evolutionfoundation.com.br/licensing';

type AutoRegistrationResult = 'activated' | 'already-active' | 'manual' | 'not-configured' | 'unavailable';

interface InitializeOptions {
  tier?: string;
  version?: string;
}

/**
 * RuntimeContext holds the licensing state. Required by middleware and routes.
 * Mirrors the Go RuntimeContext (atomics replaced with plain fields — Node is single-threaded).
 */
export class RuntimeContext {
  public apiKey = '';
  public instanceId = '';
  public tier: string;
  public version: string;
  public registerUrl = '';
  public registerToken = '';

  private active = false;
  private licenseUnavailableSince = 0;
  private ctxHash: Buffer = Buffer.alloc(32);
  private msgSent = 0;
  private msgRecv = 0;
  private activationQueue: Promise<void> = Promise.resolve();

  constructor(tier: string, version: string) {
    this.tier = tier;
    this.version = version;
  }

  isActive(): boolean {
    return this.active;
  }

  setActive(active: boolean): void {
    this.active = active;
  }

  runActivation<T>(operation: () => Promise<T>): Promise<T> {
    // Keep automatic and manual license writes in order when both are in flight.
    const result = this.activationQueue.then(operation);
    this.activationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  setLicenseUnavailableSince(timestamp: number): void {
    this.licenseUnavailableSince = timestamp;
  }

  clearLicenseUnavailableSince(): void {
    this.licenseUnavailableSince = 0;
  }

  hasPendingLicenseRetry(): boolean {
    return this.licenseUnavailableSince > 0;
  }

  isWithinLicenseOfflineGrace(now = Date.now()): boolean {
    const elapsed = now - this.licenseUnavailableSince;
    return this.hasPendingLicenseRetry() && elapsed >= 0 && elapsed < LICENSE_OFFLINE_GRACE_MS;
  }

  contextHash(): Buffer {
    return this.ctxHash;
  }

  recomputeContextHash(): void {
    // The license API key is a high-entropy secret used as an HMAC key, not a user password.
    this.ctxHash = createHmac('sha256', this.apiKey).update(this.instanceId).digest();
  }

  trackMessageSent(): void {
    this.msgSent += 1;
  }

  trackMessageRecv(): void {
    this.msgRecv += 1;
  }

  collectAndResetSent(): number {
    const v = this.msgSent;
    this.msgSent = 0;
    return v;
  }

  collectAndResetRecv(): number {
    const v = this.msgRecv;
    this.msgRecv = 0;
    return v;
  }

  snapshot(): RuntimeContextSnapshot {
    return {
      active: this.active,
      apiKey: this.apiKey,
      instanceId: this.instanceId,
      tier: this.tier,
      version: this.version,
      registerUrl: this.registerUrl,
    };
  }
}

let globalRC: RuntimeContext | null = null;

/** Globally-callable counters (mirror Go's TrackMessageSent/Recv). */
export function trackMessageSent(): void {
  globalRC?.trackMessageSent();
}
export function trackMessageRecv(): void {
  globalRC?.trackMessageRecv();
}

/**
 * Step-by-step boot:
 *   1. Load or create instance ID (hardware-based, persistent)
 *   2. If license exists in DB → activate locally (works even if licensing server is down)
 *   3. If no license is stored, try silent auto-activation via email
 *   4. On a temporary licensing-server outage, allow a persisted 24-hour grace period
 *      and retry registration in the background. Explicit rejection remains inactive.
 */
export async function initializeRuntime(opts: InitializeOptions = {}): Promise<RuntimeContext> {
  const tier = opts.tier || 'evolution-api';
  const version = opts.version || 'unknown';

  const rc = new RuntimeContext(tier, version);

  // Step 1: Instance ID (hardware-based, persistent across restarts).
  try {
    rc.instanceId = await loadOrCreateInstanceID();
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2021') {
      // Prisma error P2021 = "table does not exist" — almost always means
      // the operator skipped `npm run db:deploy` after upgrading.
      logger.error('╔══════════════════════════════════════════════════════════╗');
      logger.error('║          Database is missing the licensing table          ║');
      logger.error('╚══════════════════════════════════════════════════════════╝');
      logger.error('The RuntimeConfig table was not found in the database.');
      logger.error('Run the migration and restart:');
      logger.error('  npm run db:deploy');
      logger.error(`Docs: ${DOCS_URL}`);
      process.exit(1);
    }
    throw err;
  }

  // Step 2: Try loading existing license from DB.
  const unavailableSince = await loadLicenseUnavailableSince();
  if (unavailableSince) rc.setLicenseUnavailableSince(unavailableSince);

  const stored = await loadRuntimeData();
  if (stored && stored.apiKey) {
    rc.apiKey = stored.apiKey;
    logger.info('Stored license found');

    // License exists → always activate locally. Even if the licensing server is unreachable,
    // the service must keep working.
    rc.recomputeContextHash();
    rc.setActive(true);
    rc.clearLicenseUnavailableSince();
    clearLicenseUnavailableSince().catch((err) => {
      logger.warn(`Could not clear the licensing outage marker: ${readErrorMessage(err)}`);
    });
    activateIntegrity(rc);
    logger.info('License activated successfully');

    // Notify the licensing server async — failure is acceptable (telemetry only).
    activateInstance(rc).catch((err) => {
      logger.warn(`Remote activation notice failed (non-blocking): ${readErrorMessage(err)}`);
    });
  } else {
    // No license in DB — try silent auto-activation via email.
    // EVOLUTION_OPERATOR_EMAIL in .env signals: "this email already registered
    // manually once before, please skip the browser flow".
    const autoResult = await tryAutoRegisterFromEnv(rc);
    if (autoResult === 'activated') {
      logger.info('License activated automatically via EVOLUTION_OPERATOR_EMAIL');
    } else {
      if (autoResult === 'unavailable') {
        await beginLicenseOfflineGrace(rc);
      } else if (autoResult === 'manual') {
        await clearLicenseOfflineGrace(rc);
      }

      printRegistrationBanner(rc);
      rc.setActive(false);

      if (rc.hasPendingLicenseRetry()) {
        if (rc.isWithinLicenseOfflineGrace()) {
          if (autoResult === 'not-configured') {
            logger.warn(
              'A previous licensing-server outage grace period is still active, but background retries require EVOLUTION_OPERATOR_EMAIL.',
            );
          } else {
            logger.warn(
              'Licensing server is temporarily unavailable; API access is allowed for up to 24 hours while activation retries continue.',
            );
          }
        } else {
          logger.error(
            'The 24-hour licensing outage grace period has expired; API access remains blocked while retries continue.',
          );
        }
      } else if (autoResult === 'unavailable') {
        logger.error(
          'The licensing outage grace period could not be saved; API access remains blocked while activation retries continue.',
        );
      }

      if (autoResult === 'unavailable' || (rc.hasPendingLicenseRetry() && autoResult !== 'not-configured')) {
        scheduleAutoRegistrationRetry(rc);
      }
    }
  }

  globalRC = rc;
  return rc;
}

/**
 * tryAutoRegisterFromEnv attempts a silent license activation using only the
 * operator email from EVOLUTION_OPERATOR_EMAIL. The customer must have completed
 * at least one manual registration in the past.
 *
 * Distinguishes temporary server outages from registration failures. A temporary
 * outage can use the bounded offline grace period; explicit failures cannot.
 */
async function tryAutoRegisterFromEnv(rc: RuntimeContext): Promise<AutoRegistrationResult> {
  if (rc.isActive()) return 'already-active';

  const email = (process.env.EVOLUTION_OPERATOR_EMAIL ?? '').trim();
  if (!email) return 'not-configured';

  const payload = {
    email,
    tier: rc.tier,
    version: rc.version,
    instance_id: rc.instanceId,
  };

  let resp;
  try {
    resp = await postUnsigned<{
      status?: string;
      api_key?: string;
      customer_id?: number;
      tier?: string;
    }>('/v1/register/auto', payload);
  } catch (err) {
    if (rc.isActive()) return 'already-active';

    // 404/403/409 indicate that manual registration is needed or the request was rejected.
    // Network errors, rate limits and 5xx responses are temporary outages.
    const msg = readErrorMessage(err);
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;

    if (status === 404) {
      logger.info('Auto-activation skipped — email not registered yet (first time?). Falling back to manual flow.');
      return 'manual';
    } else if (status === 403) {
      logger.warn(`Auto-activation rejected (403): ${msg}. Falling back to manual flow.`);
      return 'manual';
    } else if (status === 409) {
      logger.warn(`Auto-activation rejected (409): ${msg}. Falling back to manual flow.`);
      return 'manual';
    }

    if (axios.isAxiosError(err) && isTemporaryLicenseError(status)) {
      logger.warn(`Auto-activation temporarily unavailable — ${msg}`);
      return 'unavailable';
    }

    logger.warn(`Auto-activation failed without a temporary server error — ${msg}`);
    return 'manual';
  }

  const data = resp.data;
  if (rc.isActive()) return 'already-active';
  if (!data?.api_key) {
    logger.warn('Auto-activation response missing api_key');
    return 'manual';
  }

  return rc.runActivation(async () => {
    if (rc.isActive()) return 'already-active';

    try {
      await saveRuntimeData({
        apiKey: data.api_key,
        tier: rc.tier,
        customerId: data.customer_id ?? 0,
      });
    } catch (err) {
      logger.error(`Auto-activation: could not store the license securely: ${readErrorMessage(err)}`);
      return 'manual';
    }

    rc.apiKey = data.api_key;
    rc.recomputeContextHash();
    rc.setActive(true);
    rc.clearLicenseUnavailableSince();
    await clearLicenseUnavailableSince().catch((err) => {
      logger.warn(`Could not clear the licensing outage marker: ${readErrorMessage(err)}`);
    });
    activateIntegrity(rc);
    return 'activated';
  });
}

function isTemporaryLicenseError(status?: number): boolean {
  return (
    status === undefined ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}

async function beginLicenseOfflineGrace(rc: RuntimeContext): Promise<void> {
  if (rc.hasPendingLicenseRetry()) return;

  const timestamp = Date.now();
  try {
    await saveLicenseUnavailableSince(timestamp);
    rc.setLicenseUnavailableSince(timestamp);
  } catch (err) {
    // If the outage window cannot be persisted, keep the safer fail-closed behavior.
    logger.error(`Could not persist the licensing outage marker; API access remains blocked: ${readErrorMessage(err)}`);
  }
}

async function clearLicenseOfflineGrace(rc: RuntimeContext): Promise<void> {
  rc.clearLicenseUnavailableSince();
  try {
    await clearLicenseUnavailableSince();
  } catch (err) {
    logger.warn(`Could not clear the licensing outage marker: ${readErrorMessage(err)}`);
  }
}

function scheduleAutoRegistrationRetry(rc: RuntimeContext, attempt = 0): void {
  const delay = Math.min(LICENSE_RETRY_INITIAL_MS * 2 ** attempt, LICENSE_RETRY_MAX_MS);
  const retryTimer = setTimeout(async () => {
    if (rc.isActive()) return;

    const result = await tryAutoRegisterFromEnv(rc);
    if (result === 'already-active' || (rc.isActive() && result !== 'activated')) return;

    if (result === 'activated') {
      logger.info('License auto-activation succeeded during a background retry');
      return;
    }
    if (result === 'manual') {
      await clearLicenseOfflineGrace(rc);
      if (rc.isActive()) return;
      logger.error(
        'The licensing server rejected automatic activation; API access is blocked until manual activation.',
      );
      return;
    }
    if (result === 'not-configured') {
      logger.warn('Background license retry stopped because EVOLUTION_OPERATOR_EMAIL is not configured.');
      return;
    }

    if (result === 'unavailable') {
      if (rc.isWithinLicenseOfflineGrace()) {
        logger.warn('License activation retry failed; temporary API access remains available during the grace period.');
      } else {
        logger.error('License activation retry failed after the grace period; API access remains blocked.');
      }
    }

    scheduleAutoRegistrationRetry(rc, attempt + 1);
  }, delay);
  retryTimer.unref();
}

function printRegistrationBanner(rc?: RuntimeContext): void {
  logger.warn('╔══════════════════════════════════════════════════════════╗');
  logger.warn('║              License Registration Required               ║');
  logger.warn('╚══════════════════════════════════════════════════════════╝');
  logger.warn('This Evolution API instance is not activated yet.');
  logger.warn(
    'API endpoints require license activation unless a temporary licensing-server outage grace period is active.',
  );
  logger.warn('');
  logger.warn('To activate:');
  logger.warn('  1. Open the manager at /manager/login on this host');
  logger.warn('  2. Follow the activation flow in the Manager; AUTHENTICATION_API_KEY is only for API access.');
  logger.warn(`  3. Docs: ${DOCS_URL}`);
  if (rc?.instanceId) {
    logger.warn('');
    logger.warn(`Instance ID: ${rc.instanceId}`);
  }
}

function maskKey(key: string): string {
  if (key.length < 12) return '***';
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

/** Validates context. Returns [active, registerUrl]. */
export function validateContext(rc: RuntimeContext | null): [boolean, string] {
  if (!rc) return [false, ''];
  if (!rc.isActive()) return [false, rc.registerUrl];
  // Verify hash integrity.
  const expected = createHmac('sha256', rc.apiKey).update(rc.instanceId).digest();
  const actual = rc.contextHash();
  if (!expected.equals(actual)) return [false, ''];
  return [true, ''];
}

/**
 * Express middleware that blocks all API requests when the license is not active.
 * License routes (/license/*), assets, manager UI, health and websocket always pass.
 */
export function gateMiddleware(rc: RuntimeContext) {
  return (req: Request, res: Response, next: NextFunction) => {
    const path = req.path;

    // Always pass: health, license routes, manager UI, static assets.
    if (
      path === '/' ||
      path === '/health' ||
      path === '/server/ok' ||
      path === '/favicon.ico' ||
      path === '/license/status' ||
      path === '/license/register' ||
      path === '/license/activate' ||
      path.startsWith('/manager') ||
      path.startsWith('/assets') ||
      path.startsWith('/store') ||
      path === '/ws' ||
      /\.(svg|css|js|png|ico|woff2?|ttf|map)$/i.test(path)
    ) {
      return next();
    }

    const [valid] = validateContext(rc);
    if (!valid && !rc.isWithinLicenseOfflineGrace()) {
      const scheme = (req.headers['x-forwarded-proto'] as string) || req.protocol;
      const host = req.headers.host;
      const managerUrl = `${scheme}://${host}/manager/login`;

      return res.status(503).json({
        error: 'service not activated',
        code: 'LICENSE_REQUIRED',
        register_url: managerUrl,
        instance_id: rc.instanceId,
        docs_url: DOCS_URL,
        message: `This Evolution API instance is not activated. Open ${managerUrl} to activate it through the Manager. Docs: ${DOCS_URL}`,
      });
    }

    next();
  };
}

/** Resolves an authorization_code into a real api_key — falls back to the input if exchange fails. */
async function exchangeCode(code: string, instanceId: string): Promise<string | null> {
  try {
    const resp = await postUnsigned<RegisterExchangeResponse>('/v1/register/exchange', {
      authorization_code: code,
      instance_id: instanceId,
    });
    return resp.data?.api_key || null;
  } catch {
    return null;
  }
}

async function resolveApiKey(authCodeOrKey: string, instanceId: string): Promise<string> {
  const exchanged = await exchangeCode(authCodeOrKey, instanceId);
  if (exchanged) return exchanged;
  // Fallback: treat as api_key directly (mirrors Go behaviour).
  return authCodeOrKey;
}

/** Completes activation after the registration callback. */
export async function completeActivation(
  rc: RuntimeContext,
  authCodeOrKey: string,
  tier: string,
  customerId: number,
): Promise<void> {
  const apiKey = await resolveApiKey(authCodeOrKey, rc.instanceId);
  await rc.runActivation(async () => {
    try {
      await saveRuntimeData({ apiKey, tier, customerId });
    } catch (err) {
      logger.error(`Could not store the license securely: ${readErrorMessage(err)}`);
      throw new Error('License could not be stored securely');
    }

    rc.apiKey = apiKey;
    rc.registerUrl = '';
    rc.registerToken = '';
    await activateInstance(rc);

    rc.recomputeContextHash();
    rc.setActive(true);
    await clearLicenseOfflineGrace(rc);
    activateIntegrity(rc);

    logger.info(`License activated (tier: ${tier})`);

    // Send first heartbeat immediately after activation.
    sendHeartbeat(rc, 0).catch((err) => {
      logger.warn(`First heartbeat failed: ${readErrorMessage(err)}`);
    });
  });
}

async function activateInstance(rc: RuntimeContext): Promise<void> {
  const resp = await postSigned<{ status: string }>(
    '/v1/activate',
    { instance_id: rc.instanceId, version: rc.version },
    rc.apiKey,
  );
  if (resp.data?.status !== 'active') {
    throw new Error(`activation returned status: ${resp.data?.status}`);
  }
  logger.info('Licensing server confirmed instance activation');
}

async function sendHeartbeat(rc: RuntimeContext, uptimeSeconds: number): Promise<void> {
  const msgSent = rc.collectAndResetSent();
  const msgRecv = rc.collectAndResetRecv();

  const payload: Record<string, unknown> = {
    instance_id: rc.instanceId,
    uptime_seconds: uptimeSeconds,
    version: rc.version,
  };

  if (msgSent > 0 || msgRecv > 0) {
    const bundle: Record<string, number> = {};
    if (msgSent > 0) bundle.messages_sent = msgSent;
    if (msgRecv > 0) bundle.messages_recv = msgRecv;
    payload.telemetry_bundle = bundle;
  }

  try {
    await postSigned('/v1/heartbeat', payload, rc.apiKey);
  } catch (err) {
    // Re-add counters so they're not lost.
    for (let i = 0; i < msgSent; i++) rc.trackMessageSent();
    for (let i = 0; i < msgRecv; i++) rc.trackMessageRecv();
    throw err;
  }
}

/** Starts the periodic heartbeat. Fire-and-forget — failures never block the service. */
export function startHeartbeat(rc: RuntimeContext, startTime: Date): NodeJS.Timeout {
  return setInterval(async () => {
    if (!rc.isActive()) return;
    const uptime = Math.floor((Date.now() - startTime.getTime()) / 1000);
    try {
      await sendHeartbeat(rc, uptime);
    } catch (err) {
      logger.warn(`Heartbeat failed (non-blocking): ${readErrorMessage(err)}`);
    }
  }, HEARTBEAT_INTERVAL_MS).unref();
}

/** Notifies the licensing server about shutdown. Best-effort. */
export async function shutdown(rc: RuntimeContext | null): Promise<void> {
  if (!rc || !rc.apiKey) return;
  try {
    await postSigned('/v1/deactivate', { instance_id: rc.instanceId }, rc.apiKey);
  } catch {
    // Best-effort.
  }
}

/** Initiates a registration flow with the licensing server. Updates rc.registerUrl. */
export async function initRegistration(rc: RuntimeContext, redirectUri?: string): Promise<string> {
  const payload: Record<string, string> = {
    tier: rc.tier,
    version: rc.version,
    instance_id: rc.instanceId,
  };
  if (redirectUri) payload.redirect_uri = redirectUri;

  const resp = await postUnsigned<{ register_url: string; token: string }>('/v1/register/init', payload);
  rc.registerUrl = resp.data?.register_url ?? '';
  rc.registerToken = resp.data?.token ?? '';
  return rc.registerUrl;
}

/** Handles the activation callback — exchanges code, saves and activates. */
export async function activateWithCode(rc: RuntimeContext, code: string): Promise<void> {
  const exchangeResp = await postUnsigned<RegisterExchangeResponse>('/v1/register/exchange', {
    authorization_code: code,
    instance_id: rc.instanceId,
  });

  const result = exchangeResp.data;
  if (!result?.api_key) {
    throw new Error('Invalid or expired code');
  }

  await completeActivation(rc, result.api_key, result.tier, result.customer_id);
}

/** Convenience helper for routes that need a public-safe view of the runtime. */
export function publicSnapshot(rc: RuntimeContext): {
  status: 'active' | 'inactive';
  instance_id: string;
  api_key?: string;
} {
  const out: { status: 'active' | 'inactive'; instance_id: string; api_key?: string } = {
    status: rc.isActive() ? 'active' : 'inactive',
    instance_id: rc.instanceId,
  };
  if (rc.apiKey) out.api_key = maskKey(rc.apiKey);
  return out;
}

/** Required by Express app.set('licensing', rc) so routes can pull it from req.app.locals. */
export function getRuntimeContext(): RuntimeContext | null {
  return globalRC;
}
