jest.mock('../../api/memory-cache', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../../api/blocks', () => ({ __esModule: true, default: { getCurrentBlockHeight: () => 1 } }));
jest.mock('../../api/mempool', () => ({ __esModule: true, default: { getMempool: () => ({}) } }));
jest.mock('../../api/bitcoin/bitcoin-api-factory', () => ({ __esModule: true, default: {}, bitcoinCoreApi: {} }));

import express from 'express';
import { createRequire } from 'node:module';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import routes from '../../api/bitcoin/bitcoin.routes';
import api from '../../api/bitcoin/bitcoin-api-factory';
import ElectrumApi from '../../api/bitcoin/electrum-api';
import config from '../../config';
import logger from '../../logger';
import memoryCache from '../../api/memory-cache';

const loadRpcModule = createRequire(__filename);
const { Client } = loadRpcModule('../../rpc-api');
const address = 'qzr2x6zh5q44klrgzdgu96fhe3q77f36hq3vfwvatu';
const good = 'b9090cc660cc106e1ccfd754133c4313c0568bc4bacbfa6bcce3133ff07969fa';
const stale = '8629c27e414c6029bfcacdc69f1be54affe4fca749643c30f561ce14b0e8795f';
const script = '76a91486a36857a02b5b7c681351c2e937cc41ef263ab888ac';
const hash = 'a'.repeat(64);
const nodeError = {
  code: -5,
  message:
    'No such mempool transaction. Use -txindex to enable blockchain transaction queries. Use gettransaction for wallet transactions.',
};
const coinbase = {
  version: 2,
  size: 95,
  locktime: 0,
  vin: [{ coinbase: '510101062f41424c412f', sequence: 4294967295 }],
  vout: [{ value: 50, n: 0, scriptPubKey: { hex: script, type: 'pubkeyhash', address: 'bchreg:' + address } }],
  confirmations: 1,
  blockhash: hash,
  blocktime: 1796754168,
};
const explorer = Object.create(ElectrumApi.prototype);
const snapshot = jest.fn();
let rows: { tx_hash: string; height: number }[];
let missing: boolean;
let server: Server;
let url: string;
let scriptHashUrl: string;
let client: InstanceType<typeof Client>;
const previousBackend = config.EXPLORER.BACKEND;

beforeAll(async () => {
  config.EXPLORER.BACKEND = 'electrum';
  const app = express();
  app.post('/', express.json({ type: () => true }), (req, res) => {
    const { id, params } = req.body;
    const txid = params[0];
    if (txid === stale && missing) {
      res.status(500).json({ id, result: null, error: nodeError });
      return;
    }
    res.json({ id, result: { ...coinbase, txid }, error: null });
  });
  Object.assign(api, {
    $getAddressTransactions: explorer.$getAddressTransactions.bind(explorer),
    $getAddressPage: explorer.$getAddressPage.bind(explorer),
    $getScriptHashTransactions: explorer.$getScriptHashTransactions.bind(explorer),
    $getAddressMempoolTransactions: explorer.$getAddressMempoolTransactions.bind(explorer),
    $getScriptHashMempoolTransactions: explorer.$getScriptHashMempoolTransactions.bind(explorer),
  });
  routes.initRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  url = 'http://127.0.0.1:' + port + config.EXPLORER.API_URL_PREFIX + 'address/' + address + '/';
  scriptHashUrl = 'http://127.0.0.1:' + port + config.EXPLORER.API_URL_PREFIX + 'scripthash/' + hash + '/';
  client = new Client({ host: '127.0.0.1', port });
  Object.assign(explorer, {
    bitcoindClient: {
      validateAddress: async () => ({ isvalid: true, scriptPubKey: script }),
      getRawTransaction: client.getRawTransaction.bind(client),
    },
    paginationKey: async () => ({ key: script }),
    pagination: {
      page: async () => ({ rows: [...rows], snapshotHeight: 1, snapshotHash: hash, complete: true, nextCursor: null }),
    },
    $getBlockHash: snapshot,
    $getScriptHashHistory: async () => [...rows],
  });
});

afterAll(async () => {
  config.EXPLORER.BACKEND = previousBackend;
  client.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  snapshot.mockReset().mockResolvedValue(hash);
  rows = [{ tx_hash: good, height: 2 }];
  missing = true;
});

test.each(['txs', 'transactions'])(
  '%s returns a retryable error for a mixed batch and recovers on retry',
  async (endpoint) => {
    const request = () => fetch(url + endpoint);
    const control = await request();
    expect(control.status).toBe(200);
    expect(JSON.stringify(await control.json())).toContain(good);

    rows.push({ tx_hash: stale, height: 1 });
    const response = await request();
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({
      error: 'Address history temporarily unavailable',
      ...(endpoint === 'transactions' && { code: 'ADDRESS_TRANSACTION_LOOKUP_FAILED' }),
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(stale));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(nodeError.message));

    missing = false;
    const retry = await request();
    expect(retry.status).toBe(200);
    const page = (await retry.json()) as { transactions: { txid: string }[] } | { txid: string }[];
    expect((Array.isArray(page) ? page : page.transactions).map(({ txid }) => txid)).toEqual([good, stale]);
  }
);

test.each(['txs', 'transactions'])('%s does not return an empty success when every lookup fails', async (endpoint) => {
  rows = [{ tx_hash: stale, height: 1 }];
  const response = await fetch(url + endpoint);
  expect(response.status).toBe(503);
  await response.json();
});

test.each([
  ['scripthash history', () => scriptHashUrl + 'txs'],
  ['address mempool', () => url + 'txs/mempool'],
  ['scripthash mempool', () => scriptHashUrl + 'txs/mempool'],
])('%s returns 503 for a missing lookup and recovers on retry', async (_, endpoint) => {
  rows.push({ tx_hash: stale, height: 1 });
  const cache = jest.spyOn(memoryCache, 'get').mockImplementation(() => [...rows]);
  try {
    const response = await fetch(endpoint());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({ error: 'Address history temporarily unavailable' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(stale));
    missing = false;
    const retry = await fetch(endpoint());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual([
      expect.objectContaining({ txid: good }),
      expect.objectContaining({ txid: stale }),
    ]);
  } finally {
    cache.mockRestore();
  }
});

test('changed snapshot takes precedence over a stale transaction', async () => {
  rows.push({ tx_hash: stale, height: 1 });
  snapshot.mockResolvedValue('b'.repeat(64));
  const response = await fetch(url + 'transactions');
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'ADDRESS_SNAPSHOT_CHANGED' });
  expect(logger.warn).not.toHaveBeenCalled();
});

test.each([true, false])('a rollback below the saved height resets pagination (missing tx: %s)', async (missingTx) => {
  if (missingTx) {
    rows.push({ tx_hash: stale, height: 1 });
  }
  snapshot.mockRejectedValue(Object.assign(new Error('Block height out of range'), { code: -8 }));
  const response = await fetch(url + 'transactions');
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'ADDRESS_SNAPSHOT_CHANGED' });
  expect(logger.warn).not.toHaveBeenCalled();
});

test('failed snapshot check retains the original error in the warning', async () => {
  rows.push({ tx_hash: stale, height: 1 });
  snapshot.mockRejectedValue(new Error('Snapshot RPC timeout'));
  await expect(explorer.$getAddressPage(address)).rejects.toMatchObject({ code: 'ADDRESS_TRANSACTION_LOOKUP_FAILED' });
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(nodeError.message));
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Snapshot RPC timeout'));
});

test.each(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET'])(
  'returns a retryable error without a second RPC after %s',
  async (code) => {
    const lookup = jest
      .spyOn(explorer.bitcoindClient, 'getRawTransaction')
      .mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    try {
      const response = await fetch(url + 'transactions');
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('2');
      expect(await response.json()).toMatchObject({ code: 'ADDRESS_TRANSACTION_LOOKUP_FAILED' });
      expect(snapshot).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(code));
    } finally {
      lookup.mockRestore();
    }
  }
);

test('cancellation during the lookup skips the snapshot check and warning', async () => {
  const controller = new AbortController();
  const lookup = jest.spyOn(explorer.bitcoindClient, 'getRawTransaction').mockImplementationOnce(async () => {
    controller.abort();
    throw nodeError;
  });
  try {
    await expect(explorer.$getAddressPage(address, false, undefined, controller.signal)).rejects.toThrow(
      'Request cancelled'
    );
    expect(snapshot).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
});

test.each(['adapter failure', { code: -5 }])('preserves an unusual rejection: %p', async (reason) => {
  const lookup = jest.spyOn(explorer.bitcoindClient, 'getRawTransaction').mockRejectedValueOnce(reason);
  try {
    await expect(explorer.$getRawTransaction(good)).rejects.toBe(reason);
  } finally {
    lookup.mockRestore();
  }
});

test('genesis error still uses the coinbase fallback', async () => {
  const lookup = jest
    .spyOn(explorer.bitcoindClient, 'getRawTransaction')
    .mockRejectedValueOnce(new Error('The genesis block coinbase is not considered an ordinary transaction'));
  const fallback = jest.spyOn(explorer, '$returnCoinbaseTransaction').mockResolvedValueOnce(coinbase);
  try {
    await expect(explorer.$getRawTransaction(good)).resolves.toBe(coinbase);
  } finally {
    fallback.mockRestore();
    lookup.mockRestore();
  }
});

test('fee conversion keeps coinbase and regular fees and rejects empty inputs', async () => {
  const lookup = jest.spyOn(explorer.bitcoindClient, 'getRawTransaction');
  try {
    await expect(explorer.$getRawTransaction(good, false, true)).resolves.toMatchObject({ fee: 0 });
    lookup.mockResolvedValueOnce({ ...coinbase, txid: good, vin: [] });
    await expect(explorer.$getRawTransaction(good, false, true)).rejects.toThrow(
      'Transaction ' + good + ' has no inputs'
    );
    lookup.mockResolvedValueOnce({
      ...coinbase,
      txid: good,
      vin: [{ txid: stale, vout: 0, sequence: 1 }],
      vout: [{ ...coinbase.vout[0], value: 49 }],
    });
    lookup.mockResolvedValueOnce({ ...coinbase, txid: stale });
    await expect(explorer.$getRawTransaction(good, false, true)).resolves.toMatchObject({ fee: 100000000 });
  } finally {
    lookup.mockRestore();
  }
});
