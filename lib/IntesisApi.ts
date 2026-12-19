/*
 * Based on IntesisACWM API client by Ramón Baas (MIT License).
 * Communicates with the local Intesis AirConWithMe web server over HTTP (/api.cgi).
 */

import http from 'http';
import IntesisApiError from './IntesisApiError';

export { IntesisApiError };

export interface IntesisDeviceInfo {
  wlanAPMAC?: string;
  wlanSTAMAC?: string;
  wlanLNK?: number;
  wlanIP?: string;
  sn?: string;
  fwVersion?: string;
  deviceModel?: string;
  ownSSID?: string;
  [key: string]: unknown;
}

export interface IntesisDataPoint {
  uid: number;
  value: number;
  status?: number;
}

interface IntesisResponseData {
  info?: IntesisDeviceInfo;
  id?: { sessionID: string };
  config?: Record<string, unknown>;
  dp?: { datapoints: unknown[] };
  dpval?: IntesisDataPoint[];
}

interface IntesisApiResponse {
  success: boolean;
  data?: IntesisResponseData;
  error?: {
    code?: number;
    message?: string;
  };
  code?: number;
}

export function normalizeMac(mac: unknown): string {
  return typeof mac === 'string' ? mac.replace(/[^0-9a-f]/gi, '').toLowerCase() : '';
}

export default class IntesisApi {
  private static readonly REQUEST_TIMEOUT_MS = 5000;
  private readonly ip: string;
  private readonly auto: boolean;
  private username: string = 'admin';
  private password: string = 'admin';
  private session: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(ip: string, auto = true) {
    this.ip = ip;
    this.auto = auto;
  }

  /**
   * Serialize all requests to the Intesis module so its embedded single-threaded
   * web server is not hit with concurrent /api.cgi calls.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private sendRawRequest(cmd: string, data: Record<string, unknown> | null): Promise<IntesisApiResponse> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        command: cmd,
        data,
      });

      const options: http.RequestOptions = {
        hostname: this.ip,
        path: '/api.cgi',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: IntesisApi.REQUEST_TIMEOUT_MS,
      };

      const req = http.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err) => reject(err));
        res.on('end', () => {
          let result: IntesisApiResponse;
          try {
            result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as IntesisApiResponse;
          } catch {
            reject(new IntesisApiError('Not a valid JSON response', undefined, res.statusCode));
            return;
          }

          result.code = res.statusCode;
          resolve(result);
        });
      });

      req.on('timeout', () => req.destroy(new Error('Request timed out')));
      req.on('error', (err) => reject(err));
      req.write(payload);
      req.end();
    });
  }

  private async executeCommand(
    cmd: string,
    data: Record<string, unknown> | null,
    retried = false,
  ): Promise<IntesisApiResponse> {
    const result = await this.sendRawRequest(cmd, data);
    if (result.success) {
      return result;
    }

    // Session expired (code 1): automatically re-authenticate once and retry
    if (
      this.auto
      && !retried
      && cmd !== 'login'
      && cmd !== 'logout'
      && result.error?.code === 1
    ) {
      await this.performLogin(this.username, this.password);
      const retryData = data ? { ...data, sessionID: this.session } : { sessionID: this.session };
      return this.executeCommand(cmd, retryData, true);
    }

    throw new IntesisApiError(
      result.error?.message ?? 'Unknown Intesis API error',
      result.error?.code,
      result.code,
    );
  }

  private async performLogin(username: string, password: string): Promise<IntesisApiResponse> {
    const result = await this.executeCommand('login', {
      username,
      password,
    });

    const sessionID = result.data?.id?.sessionID;
    if (!sessionID) {
      throw new IntesisApiError('Missing session ID in login response', undefined, result.code);
    }

    this.username = username;
    this.password = password;
    this.session = sessionID;
    return result;
  }

  public getInfo(): Promise<IntesisDeviceInfo> {
    return this.enqueue(async () => {
      const result = await this.executeCommand('getinfo', null);
      if (!result.data?.info) {
        throw new IntesisApiError('Missing device info in response', undefined, result.code);
      }
      return result.data.info;
    });
  }

  public login(username: string, password: string): Promise<IntesisApiResponse> {
    return this.enqueue(() => this.performLogin(username, password));
  }

  public logout(): Promise<void> {
    return this.enqueue(async () => {
      const { session } = this;
      this.session = null;
      if (!session) {
        return;
      }
      await this.executeCommand('logout', { sessionID: session });
    });
  }

  public getSession(): string | null {
    return this.session;
  }

  public getCurrentConfig(): Promise<Record<string, unknown>> {
    return this.enqueue(async () => {
      const result = await this.executeCommand('getcurrentconfig', { sessionID: this.session });
      if (!result.data?.config) {
        throw new IntesisApiError('Missing config in response', undefined, result.code);
      }
      return result.data.config;
    });
  }

  public getAvailableDataPoints(): Promise<unknown[]> {
    return this.enqueue(async () => {
      const result = await this.executeCommand('getavailabledatapoints', { sessionID: this.session });
      if (!Array.isArray(result.data?.dp?.datapoints)) {
        throw new IntesisApiError('Missing datapoints in response', undefined, result.code);
      }
      return result.data.dp.datapoints;
    });
  }

  public getDataPointValue(uid?: number | 'all'): Promise<IntesisDataPoint[]> {
    return this.enqueue(async () => {
      const result = await this.executeCommand('getdatapointvalue', {
        sessionID: this.session,
        uid: uid ?? 'all',
      });
      if (!Array.isArray(result.data?.dpval)) {
        throw new IntesisApiError('Unexpected datapoint response', undefined, result.code);
      }
      return result.data.dpval;
    });
  }

  public setDataPointValue(uid: number, value: number): Promise<IntesisApiResponse> {
    return this.enqueue(() => this.executeCommand('setdatapointvalue', {
      sessionID: this.session,
      uid,
      value,
    }));
  }

  public identify(): Promise<IntesisApiResponse> {
    return this.enqueue(() => this.executeCommand('identify', { sessionID: this.session }));
  }

  public reboot(): Promise<IntesisApiResponse> {
    return this.enqueue(() => this.executeCommand('reboot', { sessionID: this.session }));
  }
}
