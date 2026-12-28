// 372.ro 공개 API를 천천히 읽어서 data.json과 meta.json을 새로 만든다.
// 실행: node scripts/update-data.mjs            (전체)
//       LIMIT=20 OUT=/tmp/t node scripts/update-data.mjs  (골고루 20종목만 시험)
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const BASE = 'https://372.ro/api/trpc/stock.';
const DELAY = Number(process.env.DELAY_MS || 700); // 요청 사이 쉬는 시간
const LIMIT = Number(process.env.LIMIT || 0);
const OUT = process.env.OUT || '.';
const DAY = 86400000;
const RECENT_DAYS = 8, MIN_PAID_30D = 1_000_000;
const ELIGIBLE_RATIO = 0.4; // 비례 배당: 유통주 중 실제로 배당받는 주식 비율(추정)
const BANK_DAILY_PCT = 0.92;
const MIN_VOLUME = 300; // 누적 거래량이 이보다 적은 종목은 배당 100만원을 넘을 일이 없어서 건너뛴다(요청 절반 절약)
// 사이트에서 써오던 이름을 유지한다(보유 주수가 이름으로 저장돼 있음).
const NAMES = { 61000: '홍련·신살', 61652: '아루·드레스', 61850: '키사키·수영복', 61852: '리오·무장' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function call(name, input) {
  const url = BASE + name + '?batch=1&input=' + encodeURIComponent(JSON.stringify({ 0: { json: input } }));
  for (let attempt = 0; ; attempt++) {
    await sleep(DELAY);
    let status = 0;
    try {
      const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'dividend-board-updater/1.0' }, signal: AbortSignal.timeout(30000) });
      status = r.status;
      if (r.ok) return (await r.json())[0].result.data.json;
    } catch (e) { status = e.message; }
    const refused = [400, 401, 403, 404].includes(status);
    if (refused || attempt >= 3) throw new Error(`${name} 실패 (${status})`);
    await sleep(5000 * 2 ** attempt); // 5초, 10초, 20초
  }
}

// 기준 주수만큼 들고 있을 때의 일주일 예상 배당. equal은 그중 주수와 상관없이 받는 균등 몫
export function weekly({ paid30, minShares, cap, recipients, floatShares, p }) {
  const total = paid30 * 7 / 30;
  const shares = cap > 0 ? Math.min(minShares, cap) : minShares;
  const equal = total / Math.max(recipients, 1);
  // 상한 주수가 있으면 배당받는 주식은 많아야 '인원 × 상한'이다.
  const eligible = Math.min(floatShares * ELIGIBLE_RATIO, cap > 0 ? recipients * cap : Infinity);
  const prorata = total * Math.min(shares / Math.max(eligible, 1), 1);
  return { wk: prorata * p + equal * (1 - p), equal: equal * (1 - p) };
}

// 최근 5번의 받은 인원 중앙값. 규모가 아주 작은 배당(가장 큰 것의 1% 미만)은 인원이 특이해서 뺀다.
export function typicalRecipients(shares, minPart = 0.01) {
  const five = shares.slice(0, 5), top = Math.max(...five.map(x => x.paid));
  const n = five.filter(x => x.paid >= top * minPart).map(x => x.recipientCount).sort((a, b) => a - b);
  const m = n.length >> 1;
  return n.length % 2 ? n[m] : Math.round((n[m - 1] + n[m]) / 2);
}

export const bankRatio = (wk, cost) => wk / 7 / cost * 100 / BANK_DAILY_PCT;

// 비례로 나눠준 비율(0 = 균등, 1 = 비례). 공동기금은 하루에 두 방식으로 따로 주기도 해서,
// 마지막 한 번만 보면 순위가 날마다 뒤집힌다. 최근 5번을 지급액으로 가중평균한다.
export function prorataPart(shares) {
  const part = x => x.allocation === 'equal' ? 0 : x.allocation === 'pro_rata' ? 1 : (x.perShareBp ?? 0) / 10000;
  const five = shares.slice(0, 5), total = five.reduce((a, x) => a + x.paid, 0);
  return total ? five.reduce((a, x) => a + part(x) * x.paid, 0) / total : part(five[0]);
}

export const methodName = p => p < 0.005 ? '균등' : p > 0.995 ? '비례' : '혼합';

const kst = ms => new Date(ms + 9 * 3600000).toISOString();
export const paidAt = s => Date.parse(s.replace(' ', 'T') + '+09:00'); // executedAt은 한국시간

export function buildRow(c, info, last, recipients, p, holders) {
  const price = Number(info.currentPrice), paid30 = Number(info.dividendPaid30d);
  const minShares = Number(last.minShares) || 1, cap = Number(last.maxCountedShares) || 0;
  const cost = minShares * price;
  const { wk, equal } = weekly({ paid30, minShares, cap, recipients, floatShares: Number(info.floatShares), p });
  return [NAMES[c.id] ?? c.canonicalName ?? c.name, c.canonicalGame ?? c.game, price, minShares, cost, Math.round(wk), Math.round(bankRatio(wk, cost) * 100) / 100,
    holders, recipients, methodName(p), cap, Number(last.minHoldDays) || 0,
    last.userId === 0 ? '공동기금' : '개인', last.executedAt.slice(5, 10), paid30, Math.round(equal)];
}

// 중간에 뭔가 크게 어긋났으면 기존 파일을 덮어쓰지 않는다.
export function check(rows, oldCount, errors, scanned) {
  if (errors > scanned * 0.03) throw new Error(`실패가 너무 많음: ${errors}/${scanned}`);
  if (oldCount && rows.length < oldCount * 0.5) throw new Error(`종목 수가 갑자기 줄었음: ${oldCount} → ${rows.length}`);
  for (const r of rows) if (r.length !== 16 || !r[0] || [2, 3, 4, 5, 6, 8, 14, 15].some(i => !Number.isFinite(r[i]))) throw new Error('이상한 줄: ' + JSON.stringify(r));
}

async function main() {
  const now = Date.now();
  let chars = (await call('getCharacters', {})).filter(c => c.totalVolume >= MIN_VOLUME);
  if (LIMIT) { const step = Math.ceil(chars.length / LIMIT); chars = chars.filter((_, i) => i % step === 0); }
  console.log(`확인할 종목 ${chars.length}개`);
  const rows = []; let errors = 0;
  for (const [i, c] of chars.entries()) {
    try {
      const info = await call('getCharacterInfoPanel', { characterId: c.id });
      if (Number(info.dividendPaid30d) >= MIN_PAID_30D) {
        const paid = (await call('getProfitShares', { characterId: c.id, limit: 8 })).filter(x => x.status === 'done' && x.executedAt);
        const last = paid[0];
        if (last && now - paidAt(last.executedAt) <= RECENT_DAYS * DAY) {
          const h = await call('getCharacterShareholders', { characterId: c.id }).catch(() => null);
          rows.push(buildRow(c, info, last, typicalRecipients(paid), prorataPart(paid), h?.holderCount ?? null));
        }
      }
    } catch (e) { errors++; console.log(`${c.name}: ${e.message}`); if (errors > 30 && errors > i * 0.2) throw new Error('연속 실패로 중단'); }
    if (i % 200 === 199) console.log(`${i + 1}/${chars.length}, 배당 종목 ${rows.length}`);
  }
  rows.sort((a, b) => b[6] - a[6]);
  const old = LIMIT ? [] : await readFile(`${OUT}/data.json`, 'utf8').then(JSON.parse).catch(() => []);
  check(rows, old.length, errors, chars.length);
  await writeFile(`${OUT}/data.json`, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  await writeFile(`${OUT}/meta.json`, JSON.stringify({ asof: kst(now).slice(0, 13).replace('T', ' ') + '시', count: rows.length }) + '\n');
  console.log(`완료: ${rows.length}종목, 실패 ${errors}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
