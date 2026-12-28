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
const BANK_DAILY_PCT = Number(process.env.BANK_PCT || 0.8); // 은행 하루 금리(%). 사이트 화면에서도 바꿀 수 있다
const MAX_COST = 30_000_000; // 기준 주수를 고를 때 이보다 비싼 주수는 보지 않는다
const MIN_VOLUME = 300; // 누적 거래량이 이보다 적은 종목은 배당 100만원을 넘을 일이 없어서 건너뛴다(요청 절반 절약)
// 사이트에서 써오던 이름을 유지한다(보유 주수가 이름으로 저장돼 있음).
const NAMES = { 61000: '홍련·신살', 61652: '아루·드레스', 61850: '키사키·수영복', 61852: '리오·무장' };

// 최근 액면분할: 종목 번호 → [분할 시각, 배수]. 분할 전 배당의 최소 주수를 지금 주수로 바꾸는 데 쓴다. 30일이 지나면 지워도 된다.
const SPLITS = { 61777: [1798045200000, 3], 122222: [1798129800000, 3], 60078: [1797265800000, 3], 122451: [1797265800000, 3] };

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

// 최근 5번의 받은 인원 중앙값. 규모가 아주 작은 배당(가장 큰 것의 1% 미만)은 인원이 특이해서 뺀다.
export function typicalRecipients(shares, minPart = 0.01) {
  const five = shares.slice(0, 5), top = Math.max(...five.map(x => x.paid));
  const n = five.filter(x => x.paid >= top * minPart).map(x => x.recipientCount).sort((a, b) => a - b);
  const m = n.length >> 1;
  return n.length % 2 ? n[m] : Math.round((n[m - 1] + n[m]) / 2);
}

export const bankRatio = (wk, cost) => wk / 7 / cost * 100 / BANK_DAILY_PCT;
export const methodName = p => p < 0.05 ? '균등' : p > 0.95 ? '비례' : '혼합';

const kst = ms => new Date(ms + 9 * 3600000).toISOString();
export const paidAt = s => Date.parse(s.replace(' ', 'T') + '+09:00'); // executedAt은 한국시간

const mmdd = t => kst(t).slice(5, 10);
const dayNo = t => Math.floor((t + 9 * 3600000) / DAY);
const median = a => { const b = [...a].sort((x, y) => x - y); return b.length ? b[(b.length - 1) >> 1] : 0; };

// 372.ro 배당 기록 → 계산하기 쉬운 모양. net은 실제로 나간 돈, use는 계산에 넣을 돈
export function readRounds(list, id) {
  const [cutAt, times] = SPLITS[id] ?? [0, 1];
  const R = list.filter(x => x.status === 'done' && x.executedAt && Number(x.paid) > 0 && x.recipientCount > 0).map(x => {
    const t = paidAt(x.executedAt), k = t < cutAt ? times : 1;
    const pro = x.allocation === 'equal' ? 0 : x.allocation === 'pro_rata' ? 1 : (x.perShareBp ?? 0) / 10000;
    return { t, own: x.userId !== 0, pro, min: Math.max(1, (Number(x.minShares) || 0) * k), cap: (Number(x.maxCountedShares) || 0) * k, hold: Number(x.minHoldDays) || 0,
      n: x.recipientCount, net: Number(x.paid), use: Number(x.paid), memo: x.memo || '', avg: !!x.avgHoldBasis, top: Number(x.topHolderPct) || 0,
      noShort: !!x.requireNoShort, noLong: !!x.requireNoLong, sold: Number(x.maxSoldPct) || 0 };
  }).sort((a, b) => b.t - a.t);
  // 크리스마스 특별배당은 뺀다. 일주일 전에도 같은 방식으로 나오던 배당이면 그때 금액까지만 넣는다.
  for (const r of R) {
    const same = R.filter(x => x !== r && x.own === r.own && x.min === r.min && Math.abs(x.pro - r.pro) < 0.3 && !isChristmas(x));
    // 문구가 없어도 12월 25일에 개인이 평소의 두 배 넘게 준 배당은 특별배당으로 본다.
    const gift = r.own && kst(r.t).slice(5, 10) === '12-25' && r.net >= 1e5 && r.net >= 2 * Math.max(0, ...same.map(x => x.net));
    if (!isChristmas(r) && !gift) continue;
    const usual = same.find(x => Math.abs(r.t - x.t - 7 * DAY) < 1.2 * DAY);
    r.xmas = true; r.use = usual ? Math.min(r.net, usual.net) : 0;
  }
  return R;
}
const isChristmas = r => { const d = kst(r.t).slice(5, 10); return d >= '12-24' && d <= '12-27' && /크리스마스|성탄|산타|메리|christmas|x-?mas|🎄/i.test(r.memo); };

// 비례 배당에서 받는 사람 한 명이 평균 몇 주를 인정받는지. 보유 주수는 소수에게 몰려 있어서(파레토 분포) 그 모양으로 어림한다.
// 보유 분포가 알려진 90여 종목의 비례 배당 415번과 맞춰 본 값: 보통 1.2배 안쪽, 열에 아홉은 2배 안쪽 차이.
export function averageShares({ min, cap, n }, floatShares) {
  const top = Math.max(cap || Math.max(min * 20, floatShares * 0.05), min);
  const shape = min * (1 + ((top / min) ** 0.4 - 1) / 0.4);
  return Math.min(shape, Math.max(min, 0.4 * floatShares / n));
}

// 최근 30일 배당을 조건(최소 주수, 상한, 재원)이 같은 것끼리 묶는다. 금액은 모두 일주일 평균.
// [최소주수, 상한주수, 균등으로 받는 돈, 비례로 1주당 받는 돈, 비례로 받을 수 있는 최대, 횟수, 개인 돈이면 1, 보유일, 마지막 지급일]
export function makeTiers(R, floatShares, days) {
  const m = new Map();
  for (const r of R) {
    if (!r.use || r.top) continue; // top: 최대주주 몇 %에게만 주는 배당
    const k = `${r.min}|${r.cap}|${r.own}`;
    const g = m.get(k) ?? { min: r.min, cap: r.cap, own: r.own, eq: 0, per: 0, lim: 0, times: 0, hold: 0, last: 0 };
    const pool = r.use * r.pro;
    g.eq += r.use * (1 - r.pro) / r.n;
    g.per += pool / (r.n * averageShares(r, floatShares) + r.min);
    g.lim += pool * 0.15; // 한 사람이 비례 몫의 15% 넘게 가져가는 일은 드물다
    g.times++; if (r.t > g.last) { g.last = r.t; g.hold = r.hold; }
    m.set(k, g);
  }
  const w = 7 / days, r2 = x => Math.round(x * 100) / 100;
  return [...m.values()].map(g => ({ last: g.last, row: [g.min, g.cap, r2(g.eq * w), r2(g.per * w), Math.round(g.lim * w), g.times, g.own ? 1 : 0, g.hold, mmdd(g.last)] })).sort((a, b) => a.row[0] - b.row[0]);
}

// q주를 갖고 있으면 일주일에 얼마 받는지
export function weekly(tiers, q) {
  let equal = 0, prorata = 0, own = 0, times = 0;
  for (const [min, cap, eq, per, lim, n, isOwn] of tiers) {
    if (min > q) continue;
    const p = Math.min(per * (cap ? Math.min(q, cap) : q), lim);
    equal += eq; prorata += p; times += n; if (isOwn) own += eq + p;
  }
  return { wk: equal + prorata, equal, prorata, own, times };
}

export function buildRow(c, info, list, holders, now) {
  const price = Number(info.currentPrice), float = Number(info.floatShares);
  const all = readRounds(list, c.id);
  const R = all.filter(r => now - r.t <= 30 * DAY), last = R[0];
  // 배당을 시작한 지 얼마 안 된 종목은 그 기간으로 나눈다(적어도 일주일).
  const days = Math.min(30, Math.max(7, (now - all[all.length - 1].t) / DAY));
  // 개인이 딱 한 번 크게 준 돈도 뺀다: 30일 안의 다른 어떤 배당보다 5배 넘게 큰 것. 앞으로도 나온다고 볼 수 없다.
  const big = R.filter(r => r.use).sort((a, b) => b.use - a.use);
  if (big.length >= 3 && big[0].own && big[0].use >= 5 * big[1].use) { big[0].once = true; big[0].use = 0; }
  const T = makeTiers(R, float, days), tiers = T.map(x => x.row);
  // 기준 주수: 최근 14일 안에 나온 배당의 최소 주수 가운데 돈 대비 가장 좋은 것. 10% 넘게 좋아질 때만 더 많은 주수를 고른다.
  const live = [...new Set(R.filter(r => !r.top && now - r.t <= 14 * DAY).map(r => r.min))].sort((a, b) => a - b);
  let q = 0, best = 0;
  for (const m of live) {
    const rate = weekly(tiers, m).wk / m;
    if (m * price <= MAX_COST && rate > best * 1.1) { q = m; best = rate; }
  }
  q ||= live[0] ?? last.min;
  const cost = q * price, w = weekly(tiers, q);
  const mine = R.filter(r => r.min <= q && !r.top && r.use), got = r => r.use * (1 - r.pro) / r.n + r.use * r.pro / (r.n * averageShares(r, float) + r.min) * (r.cap ? Math.min(q, r.cap) : q);
  // 주의 표시에 쓰는 사실들
  const byDay = {}; let sum = 0;
  for (const r of mine) { const v = got(r); byDay[dayNo(r.t)] = (byDay[dayNo(r.t)] || 0) + v; sum += v; }
  const [topDay, topSum] = Object.entries(byDay).sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  const recent = mine.filter(r => now - r.t <= 14 * DAY).reduce((a, r) => a + got(r), 0) / 2;
  const week = R.filter(r => !r.top && now - r.t < 7 * DAY);
  const daily = [...new Set(week.map(r => r.min))].sort((a, b) => a - b).find(m => new Set(week.filter(r => r.min <= m).map(r => dayNo(r.t))).size >= 6) ?? 0;
  const facts = {
    n: mine.length, // 이 주수로 30일 동안 받을 수 있던 횟수
    day: daily, // 매일 배당이면 받는 데 필요한 주수
    top: sum ? Math.round(topSum / sum * 100) : 0, topAt: sum ? mmdd(topDay * DAY) : '', // 하루에 가장 많이 몰린 비율(%)
    own: w.wk ? Math.round(w.own / w.wk * 100) : 0, // 개인 돈 비율(%)
    last: mine[0] ? Math.floor((now - mine[0].t) / DAY) : -1, // 받을 수 있던 마지막 배당이 며칠 전인지
    now: w.wk && days >= 21 ? Math.round(recent / w.wk * 100) : 100, // 최근 2주가 30일 평균의 몇 %인지
    xmas: Math.round(R.reduce((a, r) => a + (r.xmas ? r.net - r.use : 0), 0)), // 계산에서 뺀 크리스마스 배당
    once: R.reduce((a, r) => a + (r.once ? r.net : 0), 0), // 계산에서 뺀, 딱 한 번 크게 나온 개인 돈
    cond: [mine.some(r => r.noShort) && '숏', mine.some(r => r.noLong) && '신용', Math.min(...mine.filter(r => r.sold).map(r => r.sold), 999)].filter(x => x && x !== 999),
    avg: mine.some(r => r.avg && r.pro) ? 1 : 0, // 비례 몫을 평균 보유로 세는 배당이 있음
  };
  // 자세히 보기에 쓰는 최근 배당 10번(1만원 미만은 뺀다): [날짜, 개인이면 1, 비례 비율%, 최소주수, 상한, 받은 인원, 나간 돈, 크리스마스면 1, 한 번뿐인 큰 배당이면 2]
  const rounds = R.filter(r => r.net >= 10000).slice(0, 10).map(r => [mmdd(r.t), r.own ? 1 : 0, Math.round(r.pro * 100), r.min, r.cap, r.n, r.net, r.once ? 2 : r.xmas ? 1 : 0]);
  const main = mine[0] ?? last;
  return [NAMES[c.id] ?? c.canonicalName ?? c.name, c.canonicalGame ?? c.game, price, q, cost, Math.round(w.wk), Math.round(bankRatio(w.wk, cost) * 100) / 100,
    holders, typicalRecipients(list.filter(x => x.status === 'done' && x.executedAt)), methodName(w.wk ? w.prorata / w.wk : main.pro), main.cap, main.hold,
    w.own * 2 > w.wk ? '개인' : '공동기금', mmdd(last.t), Number(info.dividendPaid30d), Math.round(w.equal), c.id, tiers.filter(t => t[2] >= 1 || t[3] * t[0] >= 1), facts, rounds];
}

// 중간에 뭔가 크게 어긋났으면 기존 파일을 덮어쓰지 않는다.
export function check(rows, oldCount, errors, scanned) {
  if (errors > scanned * 0.03) throw new Error(`실패가 너무 많음: ${errors}/${scanned}`);
  if (oldCount && rows.length < oldCount * 0.5) throw new Error(`종목 수가 갑자기 줄었음: ${oldCount} → ${rows.length}`);
  for (const r of rows) if (r.length !== 20 || !r[0] || [2, 3, 4, 5, 6, 8, 14, 15].some(i => !Number.isFinite(r[i]))) throw new Error('이상한 줄: ' + JSON.stringify(r));
}

async function main() {
  const now = Date.now();
  const everyone = await call('getCharacters', {}), total = everyone.length;
  let chars = everyone.filter(c => c.totalVolume >= MIN_VOLUME);
  if (LIMIT) { const step = Math.ceil(chars.length / LIMIT); chars = chars.filter((_, i) => i % step === 0); }
  console.log(`확인할 종목 ${chars.length}개`);
  const rows = []; let errors = 0;
  for (const [i, c] of chars.entries()) {
    try {
      const info = await call('getCharacterInfoPanel', { characterId: c.id });
      if (Number(info.dividendPaid30d) >= MIN_PAID_30D) {
        const paid = (await call('getProfitShares', { characterId: c.id, limit: 100 })).filter(x => x.status === 'done' && x.executedAt && Number(x.paid) > 0 && x.recipientCount > 0);
        const last = paid[0];
        if (last && now - paidAt(last.executedAt) <= RECENT_DAYS * DAY) {
          const h = await call('getCharacterShareholders', { characterId: c.id }).catch(() => null);
          rows.push(buildRow(c, info, paid, h?.holderCount ?? null, now));
        }
      }
    } catch (e) { errors++; console.log(`${c.name}: ${e.message}`); if (errors > 30 && errors > i * 0.2) throw new Error('연속 실패로 중단'); }
    if (i % 200 === 199) console.log(`${i + 1}/${chars.length}, 배당 종목 ${rows.length}`);
  }
  rows.sort((a, b) => b[6] - a[6]);
  const old = LIMIT ? [] : await readFile(`${OUT}/data.json`, 'utf8').then(JSON.parse).catch(() => []);
  check(rows, old.length, errors, chars.length);
  await writeFile(`${OUT}/data.json`, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  await writeFile(`${OUT}/meta.json`, JSON.stringify({ asof: kst(now).slice(0, 13).replace('T', ' ') + '시', count: rows.length, scanned: total, bank: BANK_DAILY_PCT }) + '\n');
  console.log(`완료: ${rows.length}종목, 실패 ${errors}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
