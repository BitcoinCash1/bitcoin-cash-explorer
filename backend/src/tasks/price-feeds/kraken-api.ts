import logger from '../../logger';
import PricesRepository, { ApiPrice, MAX_PRICES } from '../../repositories/PricesRepository';
import { query } from '../../utils/axios-query';
import priceUpdater, { PriceFeed, PriceHistory } from '../price-updater';

type Currency = Exclude<keyof ApiPrice, 'time'>;
type WeeklyPrices = Map<Currency, { open: number; close: number }>;
type KrakenAsset = 'BCH' | 'BTC';
type KrakenHistory = { result?: Record<string, (number | string)[][]>; error?: string[] };

const WEEK_SECONDS = 7 * 24 * 60 * 60;
// Timestamp of block 478558, the last block shared by BCH and BTC.
const LAST_SHARED_BLOCK_TIME = 1501593374;
const KRAKEN_API = 'https://api.kraken.com/0/public';
const ADJACENT_BACKFILL_OFFSETS = [-86400, -3600, 3600, 86400];

function matchesPrice(stored: number, price: number): boolean {
  // MariaDB renders the stored FLOAT rounded to six significant digits.
  return Math.abs(stored - price) <= price * 1e-5;
}

class KrakenApi implements PriceFeed {
  public name = 'Kraken';
  public currencies: Currency[] = ['USD', 'EUR', 'GBP', 'AUD', 'JPY'];

  private async $fetchCandles(
    asset: KrakenAsset,
    currency: Currency,
    interval: number
  ): Promise<(number | string)[][] | undefined> {
    const url = `${KRAKEN_API}/OHLC?interval=${interval}&assetVersion=1&pair=${asset}${currency}`;
    const response = (await query(url)) as KrakenHistory | undefined;
    const rows = response?.result?.[`${asset}/${currency}`];
    return !response?.error?.length && Array.isArray(rows) && rows.length ? rows : undefined;
  }

  public async $fetchPrice(currency): Promise<number> {
    const ticker = `BCH${currency}`;
    const response = await query(`${KRAKEN_API}/Ticker?pair=${ticker}`);
    if (
      response &&
      response['result'] &&
      response['result'][ticker] &&
      response['result'][ticker]['c'] &&
      response['result'][ticker]['c'].length > 0
    ) {
      return parseInt(response['result'][ticker]['c'][0], 10);
    } else {
      return -1;
    }
  }

  public async $fetchRecentPrice(currencies: string[], type: 'hour' | 'day'): Promise<PriceHistory> {
    const priceHistory: PriceHistory = {};

    for (const currency of this.currencies) {
      if (!currencies.includes(currency)) {
        continue;
      }

      const pricesRaw = (await this.$fetchCandles('BCH', currency, 60)) ?? [];

      for (const price of pricesRaw) {
        if (priceHistory[price[0]] === undefined) {
          priceHistory[price[0]] = priceUpdater.getEmptyPricesObj();
        }
        priceHistory[price[0]][currency] = price[1];
      }
    }

    return priceHistory;
  }

  /**
   * Fetch weekly price and save it into the database
   */
  public async $insertHistoricalPrice(existingPriceTimes?: Set<number>): Promise<void> {
    existingPriceTimes ??= await PricesRepository.$getPricesTimes();

    const priceHistory: PriceHistory = {};
    // BTC provides the historical fiat value of the shared chain before the split.
    // Incomplete BTC data can only defer repairs to that part of the history.
    const sharedChainRepairs = await this.$collectWeeklyHistory('BTC', existingPriceTimes, priceHistory);
    const bchRepairs = await this.$collectWeeklyHistory('BCH', existingPriceTimes, priceHistory);

    for (const time in priceHistory) {
      if (priceHistory[time].USD === -1) {
        delete priceHistory[time];
        continue;
      }
      const timestamp = parseInt(time, 10);
      await PricesRepository.$savePrices(timestamp, priceHistory[time]);
      existingPriceTimes.add(timestamp);
    }

    if (Object.keys(priceHistory).length > 0) {
      logger.info(`Inserted ${Object.keys(priceHistory).length} Kraken weekly price rows into db`, logger.tags.mining);
    }

    const repairs = new Map([...sharedChainRepairs, ...bchRepairs]);
    if (repairs.size) {
      await this.$repairWeeklyPrices(repairs);
    }
  }

  private async $collectWeeklyHistory(
    asset: KrakenAsset,
    existingPriceTimes: ReadonlySet<number>,
    priceHistory: PriceHistory
  ): Promise<Map<number, WeeklyPrices>> {
    const repairs = new Map<number, WeeklyPrices>();
    const sharedChain = asset === 'BTC';
    let complete = true;

    for (const currency of this.currencies) {
      const rows = await this.$fetchCandles(asset, currency, 10080);
      if (!rows) {
        complete = false;
        continue;
      }

      for (const [index, candle] of rows.entries()) {
        const time = Number(candle?.[0]);
        if (!Number.isSafeInteger(time) || time <= 0) {
          complete = false;
          continue;
        }
        // The first BCH market candle may have a bucket timestamp before the split.
        const belongsToAsset = sharedChain ? time <= LAST_SHARED_BLOCK_TIME : time > LAST_SHARED_BLOCK_TIME;
        if (!belongsToAsset) {
          continue;
        }

        if (!existingPriceTimes.has(time)) {
          const open = Number(candle[1]);
          if (!(open > 0 && open <= MAX_PRICES[currency])) {
            complete = false;
            continue;
          }
          priceHistory[time] ??= priceUpdater.getEmptyPricesObj();
          priceHistory[time][currency] = open;
          continue;
        }

        // Skip in-progress candles, BTC closes after the split, and finer-grained history.
        if (
          index === rows.length - 1 ||
          (sharedChain && time + WEEK_SECONDS > LAST_SHARED_BLOCK_TIME) ||
          ADJACENT_BACKFILL_OFFSETS.some((offset) => existingPriceTimes.has(time + offset))
        ) {
          continue;
        }
        const open = Number(candle[1]);
        const close = Number(candle[4]);
        if (!(open > 0 && open <= MAX_PRICES[currency] && close > 0 && close <= MAX_PRICES[currency])) {
          complete = false;
          continue;
        }

        let prices = repairs.get(time);
        if (!prices) {
          prices = new Map();
          repairs.set(time, prices);
        }
        prices.set(currency, { open, close });
      }
    }

    return complete ? repairs : new Map();
  }

  private async $repairWeeklyPrices(candidates: Map<number, WeeklyPrices>): Promise<void> {
    const rows = await PricesRepository.$getWeeklyPriceRows([...candidates.keys()]);
    let repaired = 0;
    for (const row of rows) {
      const direct = candidates.get(Number(row.time))!;
      const changes = new Map<Currency, number>();
      for (const [currency, { open, close }] of direct) {
        const stored = Number(row[currency]);
        if (stored > 0 && matchesPrice(stored, close) && !matchesPrice(stored, open)) {
          changes.set(currency, open);
        }
      }
      if (changes.size && (await PricesRepository.$repairWeeklyPrice(row, changes, new Set(direct.keys())))) {
        repaired++;
      }
    }
    if (repaired) {
      logger.notice(`Corrected ${repaired} Kraken weekly prices to their candle opens`, logger.tags.mining);
    }
  }
}

export default KrakenApi;
