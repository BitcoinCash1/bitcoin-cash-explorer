import bitcoinClient from '../../api/bitcoin/bitcoin-client';
import blocks from '../../api/blocks';
import mining from '../../api/mining/mining';
import config from '../../config';
import repository from '../../repositories/BlocksRepository';
import type { RpcBatchOutcome } from '../../rpc-api/jsonrpc';
import shutdown from '../../utils/shutdown';

const hashAt = (height: number) => height.toString(16).padStart(64, '0');
const heights = Array.from({ length: 10 }, (_, i) => i + 1);
const txids = ['coinbase', 'transaction'];

function blockIndexingFixture(staleHeight?: number) {
  jest.spyOn(repository, '$blockCountBetweenHeight').mockResolvedValue(0);
  jest.spyOn(repository, '$getMissingBlocksBetweenHeights').mockResolvedValue(heights);
  const validate = jest.spyOn(repository, '$validateChain').mockResolvedValue(true);
  const hashes = jest
    .spyOn(bitcoinClient, 'batch')
    .mockImplementation(async (calls) =>
      calls.map(({ params: [height] }) => ({ ok: true, result: hashAt(Number(height)) }))
    );
  const getBlock = jest.spyOn(bitcoinClient, 'getBlock').mockImplementation(async (hash) => {
    const height = parseInt(String(hash), 16);
    return { hash, height, confirmations: height === staleHeight ? -1 : 1, time: 100, tx: txids };
  });
  const activeHash = jest
    .spyOn(bitcoinClient, 'getBlockHash')
    .mockImplementation(async (height) => hashAt(Number(height)));
  const transactions = jest.spyOn(blocks as any, '$getTransactionsExtended').mockResolvedValue([]);
  jest.spyOn(blocks as any, '$getBlockExtended').mockImplementation(async (block) => block);
  const save = jest.spyOn(repository, '$saveBlockInDatabase').mockResolvedValue(undefined);
  return { hashes, getBlock, activeHash, transactions, save, validate };
}

function coinstatsFixture() {
  jest
    .spyOn(repository, '$getBlocksMissingCoinStatsIndex')
    .mockResolvedValue(heights.map((height) => ({ height, hash: hashAt(height) })));
  const stats = jest.spyOn(bitcoinClient, 'batch').mockImplementation(async (calls) =>
    calls.map(({ params: [, height] }) => ({
      ok: true,
      result: {
        height,
        bestblock: hashAt(Number(height) === 2 ? 99 : Number(height)),
        txouts: Number(height) * 2,
        block_info: { prevout_spent: 0.00000003 },
      },
    }))
  );
  const update = jest.spyOn(repository, '$updateCoinStatsIndexData').mockResolvedValue(undefined);
  return { stats, update };
}

const originalIndexingAmount = config.EXPLORER.INDEXING_BLOCKS_AMOUNT;
beforeEach(() => {
  config.EXPLORER.INDEXING_BLOCKS_AMOUNT = 10;
  jest.spyOn(bitcoinClient, 'getBlockchainInfo').mockResolvedValue({ blocks: 10 });
});

afterEach(() => {
  config.EXPLORER.INDEXING_BLOCKS_AMOUNT = originalIndexingAmount;
  shutdown.stopping = false;
  jest.restoreAllMocks();
});

test('block indexing saves in height order and passes verbosity-1 transaction IDs to hydration', async () => {
  const { hashes, getBlock, transactions, save, validate } = blockIndexingFixture();
  await expect(blocks.$generateBlockDatabase()).resolves.toBe(true);
  expect(hashes.mock.calls.map(([batch]) => batch.length)).toEqual([8, 2]);
  expect(hashes.mock.calls.flatMap(([batch]) => batch)).toEqual(
    heights.map((height) => ({ method: 'getblockhash', params: [height] }))
  );
  expect(getBlock.mock.calls).toEqual(heights.map((height) => [hashAt(height), 1]));
  expect(transactions.mock.calls).toEqual(heights.map((height) => [hashAt(height), height, 100, true, txids, true]));
  expect(save.mock.calls.map(([block]) => block.id)).toEqual(heights.map(hashAt));
  expect(validate).toHaveBeenCalledTimes(1);
});

test('block indexing stops at a prefetched hash that left the active chain', async () => {
  const { hashes, getBlock, transactions, save } = blockIndexingFixture(2);
  await expect(blocks.$generateBlockDatabase()).resolves.toBe(false);
  expect(hashes).toHaveBeenCalledTimes(1);
  expect(getBlock.mock.calls).toEqual([
    [hashAt(1), 1],
    [hashAt(2), 1],
  ]);
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(save.mock.calls.map(([block]) => block.id)).toEqual([hashAt(1)]);
});

test('block indexing checks that a prepared block is still canonical before saving it', async () => {
  const { activeHash, transactions, save } = blockIndexingFixture();
  activeHash.mockResolvedValueOnce(hashAt(99));
  await expect(blocks.$generateBlockDatabase()).resolves.toBe(false);
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});

test('coinstats backfill writes matching hashes in order across batches and skips a replaced block', async () => {
  const { stats, update } = coinstatsFixture();
  await mining.$indexCoinStatsIndex();
  expect(stats.mock.calls.map(([batch]) => batch.length)).toEqual([8, 2]);
  expect(stats.mock.calls.flatMap(([batch]) => batch)).toEqual(
    heights.map((height) => ({ method: 'gettxoutsetinfo', params: ['none', height] }))
  );
  expect(update.mock.calls).toEqual(
    heights.filter((height) => height !== 2).map((height) => [hashAt(height), height * 2, 3])
  );
});

test.each(['shutdown', 'item error'])('coinstats backfill keeps prior writes and stops after %s', async (reason) => {
  const { stats, update } = coinstatsFixture();
  if (reason === 'shutdown') {
    update.mockImplementationOnce(async () => shutdown.stop());
    await mining.$indexCoinStatsIndex();
  } else {
    const getStats = stats.getMockImplementation()!;
    const error = Object.assign(new Error('index unavailable'), { code: -8 });
    stats.mockImplementationOnce(async (calls) => {
      const replies: RpcBatchOutcome[] = await getStats(calls);
      replies[1] = { ok: false, error };
      return replies;
    });
    await expect(mining.$indexCoinStatsIndex()).rejects.toBe(error);
  }
  expect(stats).toHaveBeenCalledTimes(1);
  expect(update.mock.calls).toEqual([[hashAt(1), 2, 3]]);
});
