/** Test fixture: a broker config with every limit set, for the unit tests and
 *  the end-to-end run, which override what their case is about. */
import type { Config } from './config.ts';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    secretKey: new Uint8Array(32),
    publicKey: 'f'.repeat(64),
    relays: [],
    codeTtlSeconds: 60,
    codeRetainSeconds: 3600,
    dbPath: ':memory:',
    eventExpirySeconds: 259_140,
    clockSkewSeconds: 30,
    rateMax: 100,
    rateWindowSeconds: 60,
    redeemRateMax: 100,
    redeemRateWindowSeconds: 60,
    mintRateMax: 100,
    mintRateWindowSeconds: 60,
    redeemFailMax: 10,
    unwrapRateMax: 50,
    storeMax: 1000,
    blacklistSeconds: 86_400,
    audit: null,
    logLevel: 'error',
    ...overrides,
  };
}
