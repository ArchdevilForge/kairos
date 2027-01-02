import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UTF8_BOM,
  buildClosedTradesCsv,
  buildCsv,
  buildSymbolStatsCsv,
  buildSyncedTradesCsv,
  buildTradeFillsCsv,
  escapeCsvCell,
  sanitizeCsvFormula,
} from '../src/utils/csvExport.ts';

test('sanitizeCsvFormula prefixes dangerous spreadsheet formula triggers', () => {
  assert.equal(sanitizeCsvFormula('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvFormula('+1+1'), "'+1+1");
  assert.equal(sanitizeCsvFormula('-cmd|calc'), "'-cmd|calc");
  assert.equal(sanitizeCsvFormula('@SUM(1,2)'), "'@SUM(1,2)");
  assert.equal(sanitizeCsvFormula('BTC/USDT'), 'BTC/USDT');
  assert.equal(sanitizeCsvFormula(''), '');
});

test('escapeCsvCell handles RFC 4180 quoting, formula injection, and numbers', () => {
  assert.equal(escapeCsvCell('hello, "world"'), '"hello, ""world"""');
  assert.equal(escapeCsvCell('=HYPERLINK("http://x","click")'), '"\'=HYPERLINK(""http://x"",""click"")"');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvCell(-12.34567, 4), '-12.3457');
  assert.equal(escapeCsvCell(null), '');
});

test('buildCsv emits UTF-8 BOM and CRLF line endings', () => {
  const csv = buildCsv(['a', 'b'], [['=1+1', 'ok,yes']]);
  assert.ok(csv.startsWith(UTF8_BOM));
  assert.equal(csv.slice(1), 'a,b\r\n\'=1+1,"ok,yes"\r\n');
});

test('empty states emit valid header-only CSVs with BOM', () => {
  const tradesCsv = buildSyncedTradesCsv([]);
  assert.ok(tradesCsv.startsWith(UTF8_BOM));
  assert.equal(tradesCsv.trim().split('\r\n').length, 1);

  const fillsCsv = buildTradeFillsCsv([]);
  assert.ok(fillsCsv.startsWith(UTF8_BOM));
  assert.equal(fillsCsv.trim().split('\r\n').length, 1);

  const statsCsv = buildSymbolStatsCsv([]);
  assert.ok(statsCsv.startsWith(UTF8_BOM));
  assert.equal(statsCsv.trim().split('\r\n').length, 1);
});

test('buildSyncedTradesCsv and buildClosedTradesCsv format ISO timestamps and numeric precision', () => {
  const trades = [
    {
      id: 't-1',
      symbol: 'BTC/USDT:USDT',
      direction: 'long',
      position_side: 'LONG',
      margin_mode: 'isolated',
      leverage: 5,
      entry_price: 65000.5,
      exit_price: 66000.25,
      qty: 0.1,
      entry_time_ms: 1700000000000,
      exit_time_ms: 1700003600000,
      realized_pnl: 99.975,
      fee_usd: 5.2,
      funding_usd: -0.5,
      net_pnl: 94.275,
      margin: 1300,
      liq_price: 55000,
      status: 'closed',
      linked_ticket_id: '=EVIL()',
      gate_code: 'PASS',
    },
    {
      id: 't-2',
      symbol: 'ETH/USDT:USDT',
      direction: 'short',
      position_side: 'SHORT',
      margin_mode: 'cross',
      leverage: 3,
      entry_price: 3000,
      exit_price: 0,
      qty: 1,
      entry_time_ms: 1700007200000,
      exit_time_ms: 0,
      realized_pnl: 0,
      fee_usd: 1.5,
      funding_usd: 0,
      net_pnl: -1.5,
      margin: 1000,
      liq_price: 3800,
      status: 'open',
    },
  ];

  const allCsv = buildSyncedTradesCsv(trades);
  const lines = allCsv.slice(1).trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes('BTC/USDT,long,LONG,isolated,closed,5.00,0.100000'));
  assert.ok(lines[1].includes('2023-11-14T22:13:20.000Z'));
  assert.ok(lines[1].includes("'=EVIL()"));

  const closedCsv = buildClosedTradesCsv(trades);
  const closedLines = closedCsv.slice(1).trim().split('\r\n');
  assert.equal(closedLines.length, 2);
  assert.ok(closedLines[1].startsWith('t-1,'));
});

test('buildSymbolStatsCsv exports per-symbol performance rows cleanly', () => {
  const csv = buildSymbolStatsCsv([
    {
      symbol: 'SOL/USDT:USDT',
      closed_count: 4,
      open_count: 1,
      wins: 3,
      win_rate: 0.75,
      realized_pnl_usd: 120.5,
      fee_usd: 4.25,
      funding_usd: -1.1,
      net_pnl_usd: 115.15,
      unrealized_pnl_usd: 12.3,
      total_notional_usd: 5000,
      avg_leverage: 4.5,
      last_time_ms: 1700003600000,
    },
  ]);
  const lines = csv.slice(1).trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith('SOL/USDT,4,1,3,75.00,120.5000,4.2500,-1.1000,115.1500'));
});
