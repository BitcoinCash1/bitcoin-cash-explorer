import '@angular/compiler';
import { describe, expect, it } from 'vitest';
import { scriptByteRows } from './script-bytes.component';

describe('scriptByteRows', () => {
  it('aligns literal ASCII and placeholder bytes with the original hex pairs', () => {
    const row = scriptByteRows('6a0446555a0020ff', 0)[0];
    expect(row.offset).toBe('0000');
    expect(row.bytes.map((byte) => byte.hex).join(' ')).toBe(
      '6A 04 46 55 5A 00 20 FF'
    );
    expect(row.bytes.map((byte) => byte.ascii).join('')).toBe('j·FUZ· ·');
  });

  it('uses four bytes per mobile row without changing the page boundary', () => {
    const script = '41'.repeat(256) + '0102030405';
    expect(scriptByteRows(script, 0, 4)).toHaveLength(64);
    expect(
      scriptByteRows(script, 1, 4).map(({ offset, bytes }) => [
        offset,
        bytes.length,
      ])
    ).toEqual([
      ['0100', 4],
      ['0104', 1],
    ]);
  });

  it('pages at exact byte boundaries and preserves offsets', () => {
    const script = '41'.repeat(256) + 'ff';
    expect(scriptByteRows(script, 0)).toHaveLength(32);
    expect(scriptByteRows(script, 1)).toEqual([
      { offset: '0100', bytes: [{ hex: 'FF', ascii: '·', printable: false }] },
    ]);
  });
});
