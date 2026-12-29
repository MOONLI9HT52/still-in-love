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
const BANK_DEFAULT = 0.89; // 은행 하루 금리(%)를 못 읽었고 지난 값도 없을 때만 쓴다
const BANK_SOURCE = 'https://saam-gallery.pages.dev/data.json'; // 은행 금리는 372.ro에 공개된 주소를 못 찾아서 여기 앞부분에 적힌 값을 하루 한 번 읽는다
const MAX_COST = 30_000_000; // 기준 주수를 고를 때 이보다 비싼 주수는 보지 않는다
const MIN_VOLUME = 300; // 누적 거래량이 이보다 적은 종목은 배당 100만원을 넘을 일이 없어서 건너뛴다(요청 절반 절약)
// 사이트에서 써오던 이름을 유지한다(보유 주수가 이름으로 저장돼 있음).
const NAMES = { 61000: '홍련·신살', 61652: '아루·드레스', 61850: '키사키·수영복', 61852: '리오·무장' };

// 액면분할 [분할 시각, 배수]. 분할 전 배당의 최소 주수를 지금 주수로 바꾸는 데 쓴다. 새 분할은 스스로 찾고, 여기는 이미 알고 있는 것만 적어 둔 것이다.
const SPLITS = { 61777: [1798059638000, 3], 122222: [1798138832000, 3], 60078: [1797274857000, 3], 122451: [1797361262000, 3] };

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

// 은행 하루 금리(%). 못 읽으면 지난번 값을 그대로 쓴다.
export async function readBank(before) {
  try {
    const r = await fetch(BANK_SOURCE, { headers: { range: 'bytes=0-300' }, signal: AbortSignal.timeout(20000) });
    const v = Number((await r.text()).slice(0, 400).match(/"rate":([\d.]+)/)?.[1]);
    if (r.ok && v >= 0.1 && v <= 5) return v;
  } catch {}
  console.log('은행 금리를 못 읽어서 지난 값을 씀');
  return Number(before) || BANK_DEFAULT;
}

// 372.ro 종목 정보의 거래정지 사유에서 최근 30일 액면분할을 찾는다. 예: '액면분할(1:3) 진행 중'
export function findSplit(until, reason, now) {
  const n = Number(String(reason ?? '').match(/액면분할\s*\(1:(\d+)\)/)?.[1]), t = until ? paidAt(until.slice(0, 19)) : 0; // 시각은 한국시간으로 적혀 있다
  return n > 1 && t <= now && now - t < 30 * DAY ? [t, n] : null;
}

export const bankRatio = (wk, cost, bank) => wk / 7 / cost * 100 / bank;
export const methodName = p => p < 0.05 ? '균등' : p > 0.95 ? '비례' : '혼합';

const kst = ms => new Date(ms + 9 * 3600000).toISOString();
export const paidAt = s => Date.parse(s.replace(' ', 'T') + '+09:00'); // executedAt은 한국시간

const mmdd = t => kst(t).slice(5, 10);
const dayNo = t => Math.floor((t + 9 * 3600000) / DAY);

// 372.ro 배당 기록 → 계산하기 쉬운 모양. net은 실제로 나간 돈, use는 계산에 넣을 돈
export function readRounds(list, split, plans = []) {
  const [cutAt, times] = split ?? [0, 1];
  const R = list.filter(x => x.status === 'done' && x.executedAt && Number(x.paid) > 0 && x.recipientCount > 0).map(x => {
    const t = paidAt(x.executedAt), k = t < cutAt ? times : 1;
    const pro = x.allocation === 'equal' ? 0 : x.allocation === 'pro_rata' ? 1 : (x.perShareBp ?? 0) / 10000;
    // 개인 돈: 회장이나 주주가 자기 돈으로 준 것. 올린 사람이 있어도 fundingId가 있으면 투표로 기금에서 나간 배당이다.
    return { t, own: x.userId !== 0 && !x.fundingId, pro, min: Math.max(1, (Number(x.minShares) || 0) * k), cap: (Number(x.maxCountedShares) || 0) * k, hold: Number(x.minHoldDays) || 0,
      n: x.recipientCount, net: Number(x.paid), use: Number(x.paid), memo: x.memo || '', avg: !!x.avgHoldBasis, top: Number(x.topHolderPct) || 0,
      noShort: !!x.requireNoShort, noLong: !!x.requireNoLong, sold: Number(x.maxSoldPct) || 0 };
  }).sort((a, b) => b.t - a.t);
  // 크리스마스 특별배당은 뺀다. 일주일 전에도 같은 방식으로 나오던 배당이면 그때 금액까지만 넣는다.
  for (const r of R) {
    // 12월 25일 하루만 최소 주수를 낮춘 기금 배당은 지난주 조건과 금액으로 본다.
    const strict = !r.own && kst(r.t).slice(5, 10) === '12-25' && R.find(x => !x.own && x.min > r.min && Math.abs(r.t - x.t - 7 * DAY) < 1.2 * DAY && Math.abs(x.pro - r.pro) < 0.3);
    if (strict) { r.xmas = true; r.use = Math.min(r.net, strict.net); r.min = strict.min; r.cap = strict.cap; continue; }
    const same = R.filter(x => x !== r && x.own === r.own && x.min === r.min && Math.abs(x.pro - r.pro) < 0.3 && !isChristmas(x));
    // 문구가 없어도 12월 25일에 개인이 평소의 두 배 넘게 준 배당은 특별배당으로 본다.
    const gift = r.own && kst(r.t).slice(5, 10) === '12-25' && r.net >= 1e5 && r.net >= 2 * Math.max(0, ...same.map(x => x.net));
    if (!isChristmas(r) && !gift) continue;
    const usual = same.find(x => Math.abs(r.t - x.t - 7 * DAY) < 1.2 * DAY);
    r.xmas = true; r.use = usual ? Math.min(r.net, usual.net) : 0;
  }
  // 기금 배당의 조건이 바뀌었으면(예: 1주부터 → 5주부터) 지난주 것도 지금 조건으로 본다. 일주일 간격으로 이어지는 배당끼리 견준다.
  R.forEach((r, i) => {
    if (r.own || r.top) return;
    const next = [...plans, ...R.slice(0, i)].filter(x => !x.own && !x.top && Math.abs(x.t - r.t - 7 * DAY) < 1.2 * DAY && Math.abs(x.pro - r.pro) < 0.3);
    if (!next.length || next.some(x => (x.was ?? x.min) === r.min)) { const same = next.find(x => x.was === r.min); if (same) { r.was = r.min; r.min = same.min; r.cap = same.cap; } return; }
    const to = next.sort((a, b) => Math.abs(a.min - r.min) - Math.abs(b.min - r.min))[0];
    to.from = r.min;
    if (to.min > r.min) { r.was = r.min; r.min = to.min; r.cap = to.cap; } // 낮아진 조건으로 옛 배당까지 받은 셈 치면 부풀려지므로 높아진 것만 옮긴다
  });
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

// 아직 안 나간 기금 배당: 주주 투표 중이거나 통과돼서 지급을 기다리는 것. 다음 배당의 조건을 미리 알 수 있다.
export function readPlans(votes, now, list = []) {
  // 혼합 배당은 투표에 비례 비율이 안 적혀 있어서, 최소 주수가 같은 지난 기금 배당의 비율을 쓴다.
  const mixed = min => { const H = list.filter(x => x.allocation === 'hybrid' && (x.userId === 0 || x.fundingId)); return ((H.find(x => (x.minShares || 0) === (min || 0)) ?? H[0])?.perShareBp ?? 10000) / 10000; };
  return votes.filter(v => !v.shareId && !v.topHolderPct && (v.status === 'voting' ? v.voteDeadlineMs > now - DAY / 4 : v.status === 'passed' && v.payoutAtMs > now)).map(v => ({
    plan: true, own: false, top: 0, t: v.payoutAtMs || v.voteDeadlineMs, pro: v.allocation === 'equal' ? 0 : v.allocation === 'pro_rata' ? 1 : mixed(v.minShares),
    min: Math.max(1, Number(v.minShares) || 0), cap: Number(v.maxCountedShares) || 0, hold: Number(v.minHoldDays) || 0 }));
}

// 지금 배당컷: 요즘 실제로 배당을 뿌리는 조건들. 다음 배당(투표 중·지급 예정)이 있으면 지난주 같은 배당 대신 그 조건을 쓴다.
// 개인 돈은 매일 나오거나 매주 같은 요일에 꼬박꼬박 나온 것만 친다.
export function currentCuts(R, plans, dailyMin, now) {
  const near = (a, b, days, gap) => Math.abs(Math.abs(a.t - b.t) - days * DAY) < gap * DAY, alike = (a, b) => Math.abs(a.pro - b.pro) < 0.3;
  // 크리스마스에 나온 기금 배당은 전에도 같은 조건으로 나온 적이 있을 때만 친다.
  const usual = r => !r.xmas || !r.own && R.some(x => !x.own && !x.xmas && x.min === r.min && alike(x, r) && r.t - x.t > DAY && r.t - x.t < 21 * DAY);
  const paid = R.filter(r => !r.top && usual(r) && r.net >= 10000), fund = paid.filter(r => !r.own && now - r.t <= 14 * DAY);
  // 매주 비슷한 금액으로 나오는 개인 배당은 최소 주수가 바뀌었어도 가장 최근 조건을 지금 조건으로 본다.
  let gifts = paid.filter(r => r.own && now - r.t <= 7.6 * DAY && ((dailyMin && r.min === dailyMin)
    || paid.some(x => x.own && x.t < r.t && alike(x, r) && near(x, r, 7, 0.7) && Math.abs(Math.log(x.net / r.net)) < 0.5)));
  gifts = gifts.filter(r => !gifts.some(x => x.t > r.t && x.min !== r.min && alike(x, r) && near(x, r, 7, 0.7)));
  let live = fund.filter(r => now - r.t <= 7.6 * DAY);
  if (!live.length && !plans.length && !gifts.length && fund.length) live = fund.filter(r => dayNo(r.t) === dayNo(fund[0].t));
  // 일주일 뒤의 같은 배당이 이미 나왔거나 예정돼 있으면 그쪽 조건이 지금 조건이다.
  live = live.filter(r => ![...plans, ...live].some(x => x !== r && x.t > r.t && alike(x, r) && near(x, r, 7, 1.2)));
  // 매주 이어지는 다른 배당보다 낮은 주수로 혼자 한 번 나온 것은 지금 조건으로 치지 않는다.
  const steady = [...plans, ...gifts, ...live.filter(r => R.some(x => x !== r && !x.own && alike(x, r) && near(x, r, 7, 1.2)))];
  if (steady.length >= 2) { const floor = Math.min(...steady.map(r => r.min)); live = live.filter(r => steady.includes(r) || r.min >= floor); }
  // 기금 배당도 규칙적인 개인 배당도 없으면 가장 최근에 나온 날의 조건을 보여준다.
  if (!plans.length && !live.length && !gifts.length && paid.length) live = paid.filter(r => dayNo(r.t) === dayNo(paid[0].t));
  // 그래도 없으면 크리스마스 배당이라도 가장 최근 것을 보여준다.
  if (!plans.length && !live.length && !gifts.length) { const L = R.filter(r => !r.top && r.net >= 10000).sort((a, b) => b.t - a.t); live = L.filter(r => dayNo(r.t) === dayNo(L[0].t)); }
  const m = new Map();
  for (const r of [...plans, ...live, ...gifts].sort((a, b) => b.t - a.t)) {
    const k = `${r.min}|${r.cap}|${r.pro < 0.05 ? 0 : r.pro > 0.95 ? 1 : 2}|${r.own}`;
    if (!m.has(k)) m.set(k, [r.min, r.cap, r.pro < 0.05 ? 0 : r.pro > 0.95 ? 1 : 2, r.own ? 1 : 0, r.plan ? 1 : 0, mmdd(r.t), r.hold]);
  }
  return [...m.values()].sort((a, b) => a[0] - b[0] || a[2] - b[2]).slice(0, 8);
}

// 호재·악재: 배당 주는 모습이 전보다 좋아졌는지. [방향(1 좋음, -1 나쁨, 0 참고), 무게, 이름, 값들]. 주가 전망이 아니다.
export function moodOf({ R, got, q, cost, wk, last, change, log, holders, today }) {
  const O = [], sum = (a, b) => R.filter(r => r.min <= q && !r.top && today - dayNo(r.t) >= a && today - dayNo(r.t) < b).reduce((x, r) => x + got(r), 0);
  const a = Math.round(sum(8, 15)), b = Math.round(sum(1, 8)), floor = cost * 0.002; // 오늘은 아직 덜 나왔을 수 있어서 뺀다
  // 지난주보다 늘었어도 30일 평균의 절반이 안 되면 좋아졌다고 하지 않는다.
  if (last >= 9) O.push([-1, 2, 'stop', last]);
  else if (R.some(r => (r.xmas || r.once) && r.min <= q && today - dayNo(r.t) < 15)) O.push([0, 0, 'skip']);
  else if (a >= floor && Math.abs(b / a - 1) >= 0.25 && !(b > a && b < wk * 0.5)) O.push([b > a ? 1 : -1, 2, 'pay', a, b]);
  if (change) O.push([change[1] < change[0] ? 1 : -1, 2, 'min', ...change]);
  const old = log.find(x => today - x[0] >= 1); // 적어 둔 것 가운데 가장 오래된 것(최대 7일 전)
  if (old && holders && old[1] >= 10 && Math.abs(holders / old[1] - 1) >= 0.05) O.push([holders > old[1] ? 1 : -1, Math.abs(holders / old[1] - 1) >= 0.1 ? 1 : 0.5, 'crowd', old[1], holders, today - old[0]]);
  const S = O.reduce((x, y) => x + y[0] * y[1], 0), up = O.some(x => x[0] > 0 && x[1] >= 1), down = O.some(x => x[0] < 0 && x[1] >= 1);
  return { v: up && down ? 2 : S >= 1 ? 1 : S <= -1 ? -1 : 0, w: O.map(([d, , ...x]) => [d, ...x]) }; // v: 1 호재, -1 악재, 2 엇갈림
}

export function buildRow(c, info, list, holders, now, { split = null, bank = BANK_DEFAULT, log = [], votes = [] } = {}) {
  split ??= SPLITS[c.id] ?? null;
  const price = Number(info.currentPrice), float = Number(info.floatShares);
  const plans = readPlans(votes, now, list), all = readRounds(list, split, plans);
  const R = all.filter(r => now - r.t <= 30 * DAY), last = R[0];
  // 배당을 시작한 지 얼마 안 된 종목은 그 기간으로 나눈다(적어도 일주일).
  const days = Math.min(30, Math.max(7, (now - all[all.length - 1].t) / DAY));
  // 개인이 딱 한 번 크게 준 돈도 뺀다: 30일 안의 다른 어떤 배당보다 5배 넘게 큰 것. 앞으로도 나온다고 볼 수 없다.
  const big = R.filter(r => r.use).sort((a, b) => b.use - a.use);
  if (big.length >= 3 && big[0].own && big[0].use >= 5 * big[1].use) { big[0].once = true; big[0].use = 0; }
  const T = makeTiers(R, float, days), tiers = T.map(x => x.row);
  const week = R.filter(r => !r.top && now - r.t < 7 * DAY);
  const daily = [...new Set(week.map(r => r.min))].sort((a, b) => a - b).find(m => new Set(week.filter(r => r.min <= m).map(r => dayNo(r.t))).size >= 6) ?? 0;
  const cuts = currentCuts(R, plans, daily, now), line = cuts.length ? cuts[0][0] : 1, change = [...plans, ...R].filter(r => r.from && now - r.t < 8 * DAY).map(r => [r.from, r.min])[0];
  // 기준 주수: 지금 배당컷 가운데 돈 대비 가장 좋은 것. 10% 넘게 좋아질 때만 더 많은 주수를 고른다. 배당컷을 모르면 최근 14일 배당의 최소 주수에서 고른다.
  const live = [...new Set(cuts.length ? cuts.map(x => x[0]) : R.filter(r => !r.top && now - r.t <= 14 * DAY).map(r => r.min))].sort((a, b) => a - b);
  let q = 0, best = 0;
  for (const m of live) {
    const rate = weekly(tiers, m).wk / m;
    if (m * price <= MAX_COST && rate > best * 1.1) { q = m; best = rate; }
  }
  q ||= live[0] ?? Math.max(line, last.min);
  const cost = q * price, w = weekly(tiers, q);
  const mine = R.filter(r => r.min <= q && !r.top && r.use), got = r => r.use * (1 - r.pro) / r.n + r.use * r.pro / (r.n * averageShares(r, float) + r.min) * (r.cap ? Math.min(q, r.cap) : q);
  // 주의 표시에 쓰는 사실들
  const byDay = {}; let sum = 0;
  for (const r of mine) { const v = got(r); byDay[dayNo(r.t)] = (byDay[dayNo(r.t)] || 0) + v; sum += v; }
  const [topDay, topSum] = Object.entries(byDay).sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  const recent = mine.filter(r => now - r.t <= 14 * DAY).reduce((a, r) => a + got(r), 0) / 2;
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
    line, // 지금 배당을 하나라도 받는 데 필요한 주수(배당컷 가운데 가장 낮은 것)
    cuts, // 지금 배당컷 [최소주수, 상한, 0 균등·1 비례·2 혼합, 개인 돈이면 1, 아직 안 나간 다음 배당이면 1, 날짜, 보유일]
    cap: Math.round(price * float), // 시가총액(시장에 풀린 주식)
    split: split && now - split[0] < 30 * DAY ? [mmdd(split[0]), split[1], split[0]] : 0, // 최근 30일 액면분할: [날짜, 몇 주로 나뉘었는지, 시각]
    mood: moodOf({ R, got, q, cost, wk: w.wk, last: mine[0] ? Math.floor((now - mine[0].t) / DAY) : -1, change, log, holders, today: dayNo(now) }),
    log: [...log.filter(x => x[0] !== dayNo(now) && dayNo(now) - x[0] <= 7), ...(holders ? [[dayNo(now), holders]] : [])], // 주주 수 기록 [날짜 번호, 주주 수]
  };
  // 자세히 보기에 쓰는 최근 배당 10번(1만원 미만은 뺀다): [날짜, 개인이면 1, 비례 비율%, 최소주수, 상한, 받은 인원, 나간 돈, 크리스마스면 1, 한 번뿐인 큰 배당이면 2]
  const rounds = R.filter(r => r.net >= 10000).slice(0, 10).map(r => [mmdd(r.t), r.own ? 1 : 0, Math.round(r.pro * 100), r.min, r.cap, r.n, r.net, r.once ? 2 : r.xmas ? 1 : 0]);
  const main = mine[0] ?? last;
  return [NAMES[c.id] ?? c.canonicalName ?? c.name, c.canonicalGame ?? c.game, price, q, cost, Math.round(w.wk), Math.round(bankRatio(w.wk, cost, bank) * 100) / 100,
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
  const old = await readFile(`${OUT}/data.json`, 'utf8').then(JSON.parse).catch(() => []), before = new Map(old.map(r => [r[16], r]));
  const bank = await readBank(await readFile(`${OUT}/meta.json`, 'utf8').then(x => JSON.parse(x).bank).catch(() => 0));
  // 투표 중이거나 지급을 기다리는 배당. 목록은 투표 중인 것부터 나오므로 앞쪽 몇 장만 읽는다. 못 읽어도 지난 배당만으로 계산한다.
  const votes = new Map();
  try {
    for (let page = 0, cursor; page < 5; page++) {
      const x = await call('getProfitShareFundings', cursor ? { limit: 100, cursor } : { limit: 100 });
      for (const v of x.rows) votes.set(v.characterId, [...votes.get(v.characterId) ?? [], v]);
      if (!(cursor = x.nextCursor)) break;
    }
  } catch (e) { console.log('투표 중인 배당을 못 읽음: ' + e.message); }
  const rows = []; let errors = 0;
  for (const [i, c] of chars.entries()) {
    try {
      const info = await call('getCharacterInfoPanel', { characterId: c.id });
      if (Number(info.dividendPaid30d) >= MIN_PAID_30D) {
        const paid = (await call('getProfitShares', { characterId: c.id, limit: 100 })).filter(x => x.status === 'done' && x.executedAt && Number(x.paid) > 0 && x.recipientCount > 0);
        const last = paid[0];
        if (last && now - paidAt(last.executedAt) <= RECENT_DAYS * DAY) {
          // 처음 보는 종목이거나 주가가 뚝 떨어졌으면 액면분할인지 확인한다(다른 종목은 요청을 아낀다).
          const was = before.get(c.id), known = was?.[18]?.split;
          let split = known ? [known[2], known[1]] : null;
          if (!was?.[18]?.log || Number(info.currentPrice) < was[2] * 0.6) {
            const d = await call('getCharacterDetail', { id: c.id }).catch(() => null);
            split = findSplit(d?.character?.tradingHaltUntil, d?.character?.tradingHaltReason, now) ?? split;
          }
          const h = await call('getCharacterShareholders', { characterId: c.id }).catch(() => null);
          rows.push(buildRow(c, info, paid, h?.holderCount ?? null, now, { split, bank, log: was?.[18]?.log ?? [], votes: votes.get(c.id) ?? [] }));
        }
      }
    } catch (e) { errors++; console.log(`${c.name}: ${e.message}`); if (errors > 30 && errors > i * 0.2) throw new Error('연속 실패로 중단'); }
    if (i % 200 === 199) console.log(`${i + 1}/${chars.length}, 배당 종목 ${rows.length}`);
  }
  rows.sort((a, b) => b[6] - a[6]);
  check(rows, LIMIT ? 0 : old.length, errors, chars.length);
  await writeFile(`${OUT}/data.json`, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  await writeFile(`${OUT}/meta.json`, JSON.stringify({ asof: kst(now).slice(0, 13).replace('T', ' ') + '시', count: rows.length, scanned: total, bank }) + '\n');
  console.log(`완료: ${rows.length}종목, 실패 ${errors}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
