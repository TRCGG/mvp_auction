/**
 * 실시간 경매 서버
 *
 * 방 하나 = Durable Object 하나. DO는 단일 스레드로 동작하므로
 * 동시 입찰이 들어와도 순서대로 처리되어 경합이 생기지 않습니다.
 * WebSocket은 Hibernation API를 쓰므로 아무도 입찰하지 않는 동안에는
 * 지속시간 과금이 발생하지 않습니다.
 */

import { RR_DEFAULT, RR_LANES, rrValidate, rrInitState, rrAction, rrConfirmed } from './randpick.js';
import { buildRandpickData, checkRandpickData } from './randpick-fetch.js';

const LINES = ['TOP', 'JGL', 'MID', 'ADC', 'SUP'];
const UNDO_MAX = 8;   // 되돌리기 보관 개수
const ROOM_TTL = 14 * 86400e3;    // 경매방(소개 카드 포함) 보관 기간
const IMG_MAX = 200 * 1024;        // 소개 카드 이미지 한 장 한도 (클라이언트는 1200px·195KB로 줄여 보냄)
// 누구나 방을 만들 수 있으므로 한 곳(IP)에서 24시간 동안 만들 수 있는 방 수를 제한합니다.
// 관리자 로그인 상태로 만드는 방은 세지 않습니다.
const CREATE_MAX = 5;
const CREATE_WINDOW = 24 * 3600e3;
const MY_ROOMS_MAX = 10;          // '내가 만든 방' 최대 개수 = 한 번에 조회하는 방 수(클라이언트 MY_MAX와 같게)
const MY_CHECK_MAX = 20;          // '내가 만든 방' 조회는 한 곳에서 1분에 이만큼까지(방 DO를 깨우는 비용 제한)
const REGISTRY_MAX = 1000;        // 관리자 방 목록이 기억하는 최대 방 수
const RR_REFRESH = 14 * 86400e3;  // 랜랜내 챔피언 데이터 자동 갱신 주기(롤 패치 주기와 같은 2주)
const RR_RETRY = 86400e3;         // 자동 갱신이 실패하면 하루 뒤 다시 시도
const RR_CACHE = 10 * 60e3;       // 방(DO)이 갱신된 데이터를 다시 물어보는 간격
const RR_UPLOAD_MAX = 300 * 1024; // 관리자 '데이터 파일 올리기' 한도
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 0/O/1/I 제외

// 클랜티어 파싱: '1'~'5.9' → 숫자, 아니면 null. (밴드 판정·매물 표기 공용)
const parseGrade = v => {
  const m = String(v ?? '').trim().match(/^([1-5](?:\.\d)?)\s*(?:티어|t)?$/i);
  return m ? Math.round(parseFloat(m[1]) * 10) / 10 : null;
};
// 클랜티어 밴드 0~4 (1→0 … 5→4), 값 없으면 -1. 소수는 같은 밴드(정수부)로 본다.
const gradeBand = g => { const n = Number(g); return (g == null || !Number.isFinite(n) || n < 1) ? -1 : Math.min(4, Math.floor(n) - 1); };

// 팀 인원: 롤이 5:5라 팀장 1명 + 지명 4명으로 고정. 예전 방은 저장된 S.size를 그대로 쓴다.
const TEAM_SIZE = 5;

// 드래프트 규칙은 클랜티어 균형('tier')·클랜점수('score')를 각각 켜고 끌 수 있다(둘 다 끄면 자유).
// 예전 방은 balance에 문자열 하나만 있으므로 그 값도 흡수한다.
const draftHas = (d, rule) => !d ? false
  : Array.isArray(d.rules) ? d.rules.includes(rule)
  : d.balance === rule;

// 클랜점수: 0~999 정수. 클랜티어와 달리 높을수록 강하다.
// 소수를 받지 않는 이유 — 총점 합산에 부동소수 오차가 끼면 동점 타이브레이크가 조용히 깨진다.
// (소수를 넣으려면 총점 계산 전체를 십분위 정수로 바꾼 뒤에만 가능. SCORE_DRAFT_PLAN.md 참조)
const parseScore = v => {
  const m = String(v ?? '').trim().match(/^(\d{1,3})\s*(?:점|p)?$/i);
  return m ? +m[1] : null;
};
// 팀 총점 = 팀장 클랜점수 + 그 팀이 지명한 매물 클랜점수 합. pool을 기준으로 읽는다(teamBands와 동일).
// 정렬 비교자 안에서 팀마다 pool을 훑지 않도록 한 번에 id→총점 맵을 만든다.
const scoreTotals = (teams, pool) => {
  const tot = new Map(teams.map(t => [t.id, t.score || 0]));
  for (const p of pool) if (tot.has(p.teamId)) tot.set(p.teamId, tot.get(p.teamId) + (p.score || 0));
  return tot;
};
// 목표 범위 폭(점) 선택지. 범위 = 예상 평균 총점 ± 폭. 목록에 없는 값은 '범위 없음'.
// 운영 데이터 10판 기준 ±20이면 팀장이 어떻게 고르든 최고-최저 격차가 대략 40점 안에 묶였습니다.
// 폭 W면 격차는 최대 2W까지 허용되므로, 평소 격차(약 40점)보다 넓은 ±30부터는 효과가 없어 빼었습니다.
const BAND_WIDTHS = [15, 20, 25];
// 예상 평균 총점 = (팀장 점수 합 + 지명될 선수 점수 합) ÷ 팀 수.
// 매물이 지명 칸보다 많으면 누가 뽑힐지 모르므로 점수 높은 순으로 칸 수만큼을 뽑힐 선수로 봅니다.
// 경계는 정수로 저장합니다(lo 이상 hi 이하). sum/n이 정수면 나눗셈이 정확해 경계에 오차가 끼지 않습니다.
const scoreBand = (teams, pool, width) => {
  const slots = teams.length * (TEAM_SIZE - 1);
  const top = pool.map(p => p.score || 0).sort((a, b) => b - a).slice(0, slots);
  const sum = teams.reduce((s, t) => s + (t.score || 0), 0) + top.reduce((s, v) => s + v, 0);
  const avg = sum / teams.length;
  return { width, target: avg, avg: Math.round(avg), lo: Math.ceil(avg - width), hi: Math.floor(avg + width) };
};
// 목표 범위 판정용 '시험 배분'. 남은 지명을 끝까지 채워 보고 팀마다 새로 받는 선수 점수 목록을 돌려줍니다.
// 최적 배분을 찾는 건 무거워서 성격이 다른 두 가지 욕심쟁이 배분을 쓰고, 둘 다 범위를 못 지키면
// 맞바꾸기로 보정합니다. 배분 하나만 쓰면 범위를 지킬 길이 있는데도 못 찾아 대부분의 지명이
// 강제로 바뀌는 방이 생깁니다(운영 데이터: 0점 선수가 있는 방은 첫 지명부터 그랬습니다).
//   반환: { got: Map(팀 id → [점수…]), bench: [남는 선수 점수…] }  — 매물이 칸보다 많으면 bench에 남습니다.
// (가) 목표 맞추기: 남은 칸이 가장 많은 팀(동률이면 목표까지 부족분이 큰 팀)이
//     (목표 − 총점) ÷ 남은 칸 에 점수가 가장 가까운 선수를 가져갑니다.
const completeToTarget = (tot, open, rest, target) => {
  tot = new Map(tot); open = new Map(open);
  const left = rest.map(p => p.score || 0);
  const got = new Map([...open.keys()].map(id => [id, []]));
  while (left.length) {
    let best = null;
    for (const [id, n] of open) if (n > 0) {
      const need = (target - tot.get(id)) / n;
      if (!best || n > best.n || (n === best.n && need > best.need)) best = { id, n, need };
    }
    if (!best) break;
    let bi = 0;
    for (let i = 1; i < left.length; i++) if (Math.abs(left[i] - best.need) < Math.abs(left[bi] - best.need)) bi = i;
    const v = left.splice(bi, 1)[0];
    tot.set(best.id, tot.get(best.id) + v); open.set(best.id, best.n - 1); got.get(best.id).push(v);
  }
  return { got, bench: left };
};
// (나) 역순 짝짓기: 한 바퀴마다 남은 칸이 가장 많은 팀들을 고르고, 남은 선수 중 고르게 퍼진
//     그 수만큼의 선수를 뽑아 총점 높은 팀에 낮은 선수를 줍니다.
const completeInverse = (tot, open, rest) => {
  tot = new Map(tot); open = new Map(open);
  let left = rest.map(p => p.score || 0).sort((a, b) => a - b);
  const got = new Map([...open.keys()].map(id => [id, []]));
  while (left.length) {
    const most = Math.max(...open.values());
    if (most <= 0) break;
    const ids = [...open.keys()].filter(id => open.get(id) === most).sort((a, b) => tot.get(b) - tot.get(a));
    const step = left.length / ids.length;
    const at = ids.map((_, i) => Math.min(left.length - 1, Math.floor(i * step + step / 2)));
    ids.forEach((id, i) => {   // at은 점수 오름차순 자리, ids는 총점 내림차순
      const v = left[at[i]];
      tot.set(id, tot.get(id) + v); open.set(id, open.get(id) - 1); got.get(id).push(v);
    });
    const used = new Set(at);
    left = left.filter((_, i) => !used.has(i));
  }
  return { got, bench: left };
};
// 맞바꾸기 보정: 시험 배분에서 두 팀(또는 팀과 남는 선수)이 선수 하나씩을 바꿔
// 범위를 벗어난 양의 합이 줄어들면 바꿉니다. 더 줄일 수 없거나 0이 되면 멈춥니다.
// 이미 지명된 선수는 움직이지 않습니다(새로 받을 선수만 바꿉니다).
//   반환: 팀 id → 최종 총점
const repairBand = (tot, plan, band, skip = new Set()) => {
  const pen = v => Math.max(0, band.lo - v) + Math.max(0, v - band.hi);
  const gs = [...plan.got].map(([id, arr]) => ({ id, arr: arr.slice(), t: tot.get(id) + arr.reduce((s, v) => s + v, 0) }));
  gs.push({ id: null, arr: plan.bench.slice(), t: 0 });   // 남는 선수: 범위 제약 없음
  const free = g => g.id === null || skip.has(g.id);       // 판정에서 뺀 팀도 제약 없음(칸 수는 1:1 교환이라 유지)
  const P = g => free(g) ? 0 : pen(g.t);
  for (let pass = 0; pass < 30; pass++) {
    if (gs.every(g => P(g) === 0)) break;
    let moved = false;
    for (let a = 0; a < gs.length; a++) for (let b = a + 1; b < gs.length; b++) {
      const g = gs[a], h = gs[b];
      for (let i = 0; i < g.arr.length; i++) for (let j = 0; j < h.arr.length; j++) {
        const d = h.arr[j] - g.arr[i];
        if (!d) continue;
        const before = P(g) + P(h);
        const ng = free(g) ? 0 : pen(g.t + d), nh = free(h) ? 0 : pen(h.t - d);
        if (ng + nh < before) {
          [g.arr[i], h.arr[j]] = [h.arr[j], g.arr[i]];
          g.t += d; h.t -= d; moved = true;
        }
      }
    }
    if (!moved) break;
  }
  return new Map(gs.filter(g => g.id !== null).map(g => [g.id, g.t]));
};
const finals = (tot, plan) => new Map([...tot].map(([id, v]) => [id, v + plan.got.get(id).reduce((s, x) => s + x, 0)]));
// 목표 범위 판정. 이 선수를 데려간 뒤에도 '모든 팀'이 범위 안에서 끝나는 배분이 남아 있으면 통과입니다.
// 자기 팀만 보면 안 됩니다 — 남겨 둔 저점·고점 선수를 다른 팀이 먼저 데려가 범위를 크게 벗어납니다.
// 통과하는 선수가 없으면 끝까지 갔을 때 팀 간 차이가 가장 작은 선수만 허용합니다(forced).
// 남은 선수 중 가장 낮은(높은) 점수만 받아도 범위 위(아래)로 벗어나는 팀은 어떻게 해도 범위에 못 들어오므로
// 판정에서 뺍니다(skip). 빼지 않으면 그 한 팀 때문에 모든 후보가 실패해 모든 팀의 지명이 강제로 바뀝니다.
//   tot: 팀 id → 현재 총점, open: 팀 id → 남은 칸, rest: 남은 선수
const bandSkip = (tot, open, rest, band) => {
  const asc = rest.map(p => p.score || 0).sort((a, b) => a - b);
  const sum = arr => arr.reduce((s, v) => s + v, 0);
  const skip = new Set();
  for (const [id, n] of open) {
    const t = tot.get(id);
    if (t + sum(asc.slice(0, n)) > band.hi || t + sum(asc.slice(asc.length - n)) < band.lo) skip.add(id);
  }
  return skip;
};
const bandAllow = (teamId, tot, open, rest, band) => {
  const skip = bandSkip(tot, open, rest, band);
  const kept = m => [...m].filter(([id]) => !skip.has(id)).map(([, v]) => v);
  const inBand = m => kept(m).every(x => x >= band.lo && x <= band.hi);
  const gapOf = m => { const v = kept(m); return v.length ? Math.max(...v) - Math.min(...v) : 0; };
  const res = rest.map(p => {
    const t2 = new Map(tot); t2.set(teamId, t2.get(teamId) + (p.score || 0));
    const o2 = new Map(open); o2.set(teamId, o2.get(teamId) - 1);
    const others = rest.filter(q => q !== p);
    const plans = [completeToTarget(t2, o2, others, band.target), completeInverse(t2, o2, others)];
    let gap = Infinity;
    for (const plan of plans) {
      const f = finals(t2, plan);
      if (inBand(f)) return { id: p.id, ok: true, gap: 0 };
      gap = Math.min(gap, gapOf(f));
    }
    // 둘 다 실패했을 때만 보정합니다(가장 무거운 단계).
    for (const plan of plans) {
      const f = repairBand(t2, plan, band, skip);
      if (inBand(f)) return { id: p.id, ok: true, gap: 0 };
      gap = Math.min(gap, gapOf(f));
    }
    return { id: p.id, ok: false, gap };
  });
  const ok = res.filter(x => x.ok);
  const skipped = [...skip];
  if (ok.length) return { ids: ok.map(x => x.id), forced: false, skipped };
  const least = Math.min(...res.map(x => x.gap));
  return { ids: res.filter(x => x.gap === least).map(x => x.id), forced: true, skipped };
};
// 점수 드래프트 한 라운드의 지명 순서: 총점 오름차순, 동점이면 baseOrder(동점 우선순위).
const scoreOrder = (teams, pool, baseOrder) => {
  const tot = scoreTotals(teams, pool);
  const rank = new Map(baseOrder.map((id, i) => [id, i]));
  return teams.slice()
    .sort((a, b) => tot.get(a.id) - tot.get(b.id) || rank.get(a.id) - rank.get(b.id))
    .map(t => t.id);
};
// 총점이 같은 팀 묶음(2팀 이상)만 골라냅니다. 순서 안에서 baseOrder대로 정렬해 둡니다.
// 이 묶음이 있으면 진행자가 주사위 또는 수동으로 우선순위를 정해야 라운드가 시작됩니다.
const tieGroups = (teams, pool, baseOrder) => {
  const tot = scoreTotals(teams, pool);
  const rank = new Map(baseOrder.map((id, i) => [id, i]));
  const by = new Map();
  for (const t of teams) {
    const k = tot.get(t.id);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(t.id);
  }
  return [...by.entries()]
    .filter(([, ids]) => ids.length > 1)
    .sort((a, b) => a[0] - b[0])                       // 총점 낮은 묶음부터
    .map(([total, ids]) => ({ total, ids: ids.slice().sort((x, y) => rank.get(x) - rank.get(y)) }));
};
// baseOrder에서 주어진 팀들의 자리만 새 순서로 바꿉니다(다른 팀의 상대 우선순위는 유지).
const reprioritize = (baseOrder, ids, ordered) => {
  const slots = baseOrder.map((id, i) => ids.includes(id) ? i : -1).filter(i => i >= 0);
  const out = baseOrder.slice();
  slots.forEach((slot, k) => { out[slot] = ordered[k]; });
  return out;
};
const shuffled = arr => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
// 동점 정리 주사위: 팀마다 1~99를 굴리고 높은 값이 먼저 뽑는다.
// 1~99에서 '중복 없이' 뽑으므로 같은 값이 나와 순서를 못 가리는 일이 없다.
const rollDice = ids => {
  const bag = Array.from({ length: 99 }, (_, i) => i + 1);
  return ids
    .map(id => {
      const k = crypto.getRandomValues(new Uint32Array(1))[0] % bag.length;
      return { id, v: bag.splice(k, 1)[0], by: 'dice' };
    })
    .sort((a, b) => b.v - a.v);
};

const rand = n => Array.from(crypto.getRandomValues(new Uint8Array(n)))
  .map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
const token = () => crypto.randomUUID().replace(/-/g, '');
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/* ── 관리자 인증 (ADMIN_PASSWORD 시크릿 기반 HMAC 토큰) ── */
const enc = new TextEncoder();
const TOKEN_HOURS = 12;

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** 길이가 달라도 시간이 새지 않도록 고정 횟수로 비교합니다 */
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i % a.length || 0) || 0) ^ (b.charCodeAt(i % b.length || 0) || 0);
  }
  return diff === 0;
}
async function issueToken(secret) {
  const exp = Date.now() + TOKEN_HOURS * 3600e3;
  return `${exp}.${await hmac(secret, String(exp))}`;
}
/* 요청한 곳(IP). IPv6는 한 가입자가 /64 대역 전체를 받아 주소를 얼마든지 바꿀 수 있으므로
   앞 64비트만 남겨 한 곳으로 셉니다. IPv4가 IPv6 형태로 온 경우(::ffff:1.2.3.4)는 IPv4로 봅니다.
   방 생성 횟수, 만든 곳 표시, 내가 만든 방 조회 제한이 모두 이 값을 씁니다. */
function clientIp(req) {
  const ip = String(req.headers.get('CF-Connecting-IP') || 'local').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const v4 = ip.match(/^(?:::ffff:|(?:0+:){5}ffff:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[1];
  const [h, t] = ip.split('::');
  const head = h ? h.split(':') : [];
  const tail = t ? t.split(':') : [];
  const full = t === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return full.slice(0, 4).map(x => (parseInt(x, 16) || 0).toString(16)).join(':') + '::/64';
}

/* 같은 곳에서 만든 방 표시: 접속 주소(IP)를 그대로 두지 않고 HMAC으로 바꾼 짧은 값만 목록에 적습니다.
   관리자 화면에서 같은 표시끼리 '같은 곳에서 만든 방'으로 알아볼 수 있습니다. 비밀번호를 바꾸면 표시도 바뀝니다. */
async function sourceTag(ip, env) {
  const h = await hmac(env.ADMIN_PASSWORD || 'lol-auction-src', 'src:' + ip);
  return h.slice(0, 6);
}
// 그룹(클랜 등) 이름: 선택 입력. 앞뒤·연속 공백을 정리하고 20자까지만 받습니다.
const normGroup = g => String(g == null ? '' : g).trim().replace(/\s+/g, ' ').slice(0, 20);

async function checkAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return 'nosecret';
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const [exp, sig] = String(t).split('.');
  if (!exp || !sig || !(Date.now() < +exp)) return false;
  return safeEqual(sig, await hmac(env.ADMIN_PASSWORD, exp));
}
// Response는 전역에서 만들 수 없습니다(Workers 런타임 제약). 호출 시점에 생성합니다.
const noSecret = () => json({
  error: 'ADMIN_PASSWORD가 설정되지 않았습니다. 터미널에서 `npx wrangler secret put ADMIN_PASSWORD` 를 실행하세요.'
}, 503);

const registry = env => env.REGISTRY.get(env.REGISTRY.idFromName('index'));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    /* ── 관리자 ── */
    if (path === '/api/admin/login' && req.method === 'POST') {
      if (!env.ADMIN_PASSWORD) return noSecret();
      let body; try { body = await req.json(); } catch { return json({ error: '잘못된 요청입니다' }, 400); }
      // 미인증 엔드포인트라 입력을 먼저 좁힙니다: 객체·문자열·길이 상한.
      if (!body || typeof body !== 'object' || typeof body.password !== 'string' || body.password.length > 256) {
        return json({ error: '잘못된 요청입니다' }, 400);
      }
      const ip = req.headers.get('CF-Connecting-IP') || 'local';
      const gate = await (await registry(env).fetch('https://do/login-try', {
        method: 'POST', body: JSON.stringify({ ip })
      })).json();
      if (gate.locked) {
        return json({ error: `시도가 너무 많습니다. ${gate.wait}초 뒤에 다시 해주세요.` }, 429);
      }
      await new Promise(r => setTimeout(r, 300)); // 무차별 대입 완화 (잠긴 IP는 대기 없이 반환)
      if (!safeEqual(body.password, env.ADMIN_PASSWORD)) {
        return json({ error: '비밀번호가 맞지 않습니다' }, 401);
      }
      await registry(env).fetch('https://do/login-ok', { method: 'POST', body: JSON.stringify({ ip }) });
      return json({ token: await issueToken(env.ADMIN_PASSWORD), hours: TOKEN_HOURS });
    }

    if (path.startsWith('/api/admin/')) {
      const ok = await checkAdmin(req, env);
      if (ok === 'nosecret') return noSecret();
      if (!ok) return json({ error: '관리자 인증이 필요합니다' }, 401);

      // 랜랜내 챔피언 데이터 관리
      if (path === '/api/admin/rr' && req.method === 'GET') return registry(env).fetch('https://do/rr-status');
      if (path === '/api/admin/rr/refresh' && req.method === 'POST') return registry(env).fetch('https://do/rr-refresh', { method: 'POST' });
      if (path === '/api/admin/rr/reset' && req.method === 'POST') return registry(env).fetch('https://do/rr-reset', { method: 'POST' });
      if (path === '/api/admin/rr/upload' && req.method === 'POST') {
        if (+(req.headers.get('content-length') || 0) > RR_UPLOAD_MAX) return json({ error: '파일이 너무 큽니다' }, 413);
        const body = await req.text();
        if (body.length > RR_UPLOAD_MAX) return json({ error: '파일이 너무 큽니다' }, 413);
        return registry(env).fetch('https://do/rr-upload', { method: 'POST', body });
      }

      if (path === '/api/admin/rooms' && req.method === 'GET') {
        const list = await (await registry(env).fetch('https://do/list')).json();
        // 서브요청 상한(요청당 50)을 지키려 방 조회는 최신 40개로 제한하고,
        // 개별 DO 실패가 전체 500으로 번지지 않도록 각각 감쌉니다.
        const capped = list.slice(0, 40);
        const rooms = await Promise.all(capped.map(async r => {
          try {
            const res = await env.ROOM.get(env.ROOM.idFromName(r.code)).fetch('https://do/admin');
            return res.ok ? { ...r, ...(await res.json()) } : { ...r, missing: true };
          } catch { return { ...r, missing: true }; }
        }));
        return json({ rooms, total: list.length, shown: capped.length });
      }

      const m = path.match(/^\/api\/admin\/room\/([A-Z0-9]{6})$/);
      if (m) {
        const stub = env.ROOM.get(env.ROOM.idFromName(m[1]));
        if (req.method === 'DELETE') {
          try { await stub.fetch('https://do/destroy', { method: 'POST' }); } catch { /* 이미 비어있음 */ }
          await registry(env).fetch('https://do/remove', { method: 'POST', body: JSON.stringify({ code: m[1] }) });
          return json({ ok: true });
        }
        return stub.fetch('https://do/admin');
      }
      return json({ error: '없는 경로입니다' }, 404);
    }

    // 내가 만든 방: 브라우저가 기억한 [방 코드, 진행자 키] 목록으로 각 방의 현재 상태를 돌려줍니다.
    // 진행자 키가 맞는 방만 알려주고, 키·링크는 응답에 싣지 않습니다(키는 이미 브라우저에 있음).
    if (path === '/api/my-rooms' && req.method === 'POST') {
      let body; try { body = await req.json(); } catch { return json({ error: '잘못된 요청입니다' }, 400); }
      const list = Array.isArray(body && body.rooms) ? body.rooms.slice(0, MY_ROOMS_MAX) : [];
      // 로그인 없이 부를 수 있고 한 번에 방 DO를 여러 개 깨우므로, 한 곳에서 부르는 횟수를 제한합니다.
      const gate = await (await registry(env).fetch('https://do/my-try', {
        method: 'POST', body: JSON.stringify({ ip: clientIp(req) })
      })).json();
      if (!gate.ok) return json({ error: '잠시 후 다시 시도해주세요' }, 429);
      const rooms = await Promise.all(list.map(async x => {
        const code = String((x && x.code) || '').toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) return { code, missing: true };
        try {
          const res = await env.ROOM.get(env.ROOM.idFromName(code)).fetch('https://do/admin');
          if (!res.ok) return { code, missing: true };
          const a = await res.json();
          // 키가 다르면 진행자 키가 아닌 값이 저장된 것입니다. 방 정보를 알려주지 않습니다.
          if (!safeEqual(String((x && x.k) || ''), a.hostKey)) return { code, missing: true };
          const { hostKey, viewKey, links, ...info } = a;
          return info;
        } catch { return { code, error: true }; }
      }));
      return json({ rooms });
    }

    // 방 생성 — 누구나. 관리자 로그인이 아니면 한 곳(IP)에서 24시간에 CREATE_MAX개까지.
    if (path === '/api/room' && req.method === 'POST') {
      let cfg;
      try { cfg = await req.json(); } catch { return json({ error: '잘못된 요청입니다' }, 400); }
      const err = validate(cfg);
      if (err) return json({ error: err }, 400);

      // 관리자 화면의 '직접 만들기'는 로그인 정보를 함께 보냅니다. 로그인이 만료됐는데 조용히
      // 일반 생성으로 넘기면 하루 개수에 세어지고 '만든 곳'도 관리자가 아닌 것으로 적히므로 거절합니다.
      let admin = false;
      if (req.headers.has('Authorization')) {
        const a = await checkAdmin(req, env);
        if (a === 'nosecret') return noSecret();
        if (a !== true) return json({ error: '관리자 인증이 필요합니다' }, 401);
        admin = true;
      }
      const ip = clientIp(req);
      let counted = false;   // 생성 횟수를 하나 썼는지(방 만들기에 실패하면 돌려줍니다)
      if (!admin) {
        const gate = await (await registry(env).fetch('https://do/create-try', {
          method: 'POST', body: JSON.stringify({ ip })
        })).json();
        if (!gate.ok) {
          const h = Math.max(1, Math.ceil(gate.wait / 3600e3));
          return json({ error: `하루에 만들 수 있는 방(${CREATE_MAX}개)을 모두 만들었습니다. 약 ${h}시간 뒤에 다시 만들 수 있습니다.` }, 429);
        }
        counted = true;
      }
      const refund = () => counted
        ? registry(env).fetch('https://do/create-refund', { method: 'POST', body: JSON.stringify({ ip }) })
        : Promise.resolve();

      let code, res;
      try {
        // 아주 드물지만 코드가 겹칠 수 있어 몇 번 다시 뽑습니다.
        for (let i = 0; i < 5; i++) {
          code = rand(6);
          res = await env.ROOM.get(env.ROOM.idFromName(code)).fetch('https://do/init', { method: 'POST', body: JSON.stringify({ code, cfg }) });
          if (res.status !== 409) break;
        }
      } catch (e) {
        await refund();
        return json({ error: '방을 만들지 못했습니다. 잠시 후 다시 시도해주세요.' }, 503);
      }
      if (!res.ok) {
        await refund();
        const body = await res.text();
        return new Response(body, { status: res.status, headers: res.headers });
      }
      await registry(env).fetch('https://do/add', {
        method: 'POST',
        body: JSON.stringify({
          code, title: cfg.title || '경매', createdAt: Date.now(),
          group: normGroup(cfg.group), by: admin ? 'admin' : await sourceTag(ip, env)
        })
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    // 랜랜내 챔피언 데이터(라인별 픽률·이름·그림 키). Registry에 저장된 최신 데이터, 없으면 기본값.
    // 갱신이 바로 보이도록 5분만 캐시합니다.
    if (path === '/api/rr/data' && req.method === 'GET') {
      const res = await registry(env).fetch('https://do/rr-data');
      return new Response(res.body, {
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }
      });
    }

    // 방 존재 확인 (코드로 참가할 때)
    const peek = path.match(/^\/api\/room\/([A-Z0-9]{6})$/);
    if (peek && req.method === 'GET') {
      const stub = env.ROOM.get(env.ROOM.idFromName(peek[1]));
      return stub.fetch('https://do/peek');
    }
    // 방 삭제 — 진행자 키를 가진 사람(방을 만든 사람)만. '내가 만든 방'의 삭제 버튼이 씁니다.
    if (peek && req.method === 'DELETE') {
      const stub = env.ROOM.get(env.ROOM.idFromName(peek[1]));
      const res = await stub.fetch('https://do/admin');
      if (!res.ok) return json({ error: '이미 삭제되었거나 보관 기간이 지난 방입니다' }, 404);
      const a = await res.json();
      if (!safeEqual(url.searchParams.get('k') || '', a.hostKey)) return json({ error: '진행자만 삭제할 수 있습니다' }, 403);
      try { await stub.fetch('https://do/destroy', { method: 'POST' }); } catch { /* 이미 비어있음 */ }
      await registry(env).fetch('https://do/remove', { method: 'POST', body: JSON.stringify({ code: peek[1] }) });
      return json({ ok: true });
    }
    // 방 설정 수정 — hostKey 검증과 상태 검사는 DO가 합니다(시작 전에만 허용).
    if (peek && req.method === 'PATCH') {
      let cfg;
      try { cfg = await req.json(); } catch { return json({ error: '잘못된 요청입니다' }, 400); }
      const err = validate(cfg);
      if (err) return json({ error: err }, 400);
      const stub = env.ROOM.get(env.ROOM.idFromName(peek[1]));
      const res = await stub.fetch('https://do/update', {
        method: 'POST',
        body: JSON.stringify({ k: url.searchParams.get('k') || '', cfg })
      });
      if (res.ok) {
        // 관리자 목록의 제목 동기화. /add를 다시 부르면 createdAt이 초기화되므로 전용 경로를 씁니다.
        try {
          await registry(env).fetch('https://do/retitle', {
            method: 'POST', body: JSON.stringify({ code: peek[1], title: String(cfg.title || '경매').slice(0, 40), group: normGroup(cfg.group) })
          });
        } catch { /* 목록 제목 동기화 실패는 치명적이지 않습니다 */ }
      }
      return res;
    }

    // 진행자 전용: 방 안에서 접속 링크 다시 보기 (hostKey 검증은 DO에서)
    const linksM = path.match(/^\/api\/room\/([A-Z0-9]{6})\/links$/);
    if (linksM && req.method === 'GET') {
      const stub = env.ROOM.get(env.ROOM.idFromName(linksM[1]));
      return stub.fetch(`https://do/links?k=${encodeURIComponent(url.searchParams.get('k') || '')}`);
    }

    // 매물 사진 — 진행자가 올리고 방에 접속한 모두가 봅니다
    const img = path.match(/^\/api\/room\/([A-Z0-9]{6})\/img\/(p\d{1,3})$/);
    if (img) {
      const stub = env.ROOM.get(env.ROOM.idFromName(img[1]));
      const qs = `pid=${img[2]}&k=${encodeURIComponent(url.searchParams.get('k') || '')}`;
      if (req.method === 'GET') return stub.fetch(`https://do/img-get?${qs}`);
      if (req.method === 'DELETE') return stub.fetch(`https://do/img-del?${qs}`, { method: 'POST' });
      if (req.method === 'POST') {
        // 본문을 읽기 전에 먼저 거릅니다:
        //   1) 진행자 키가 아예 없으면 인증 실패 — 미인증 대용량 업로드를 막습니다.
        //   2) Content-Length가 한도를 넘으면 본문을 버퍼링하지 않고 즉시 거부.
        if (!url.searchParams.get('k')) return json({ error: '진행자만 소개 카드를 관리할 수 있습니다' }, 403);
        if (+(req.headers.get('content-length') || 0) > IMG_MAX) {
          return json({ error: '이미지가 너무 큽니다 (최대 200KB)' }, 413);
        }
        // 스트림을 그대로 넘기면 DO가 읽지 않고 응답할 때 미처리 예외가 생기므로 여기서 읽습니다.
        const body = await req.arrayBuffer();
        if (body.byteLength > IMG_MAX) return json({ error: '이미지가 너무 큽니다 (최대 200KB)' }, 413);
        return stub.fetch(`https://do/img-put?${qs}`, {
          method: 'POST',
          headers: { 'content-type': req.headers.get('content-type') || '' },
          body
        });
      }
    }

    // WebSocket 접속
    const ws = path.match(/^\/api\/room\/([A-Z0-9]{6})\/ws$/);
    if (ws) {
      const stub = env.ROOM.get(env.ROOM.idFromName(ws[1]));
      return stub.fetch(new Request('https://do/ws' + url.search, req));
    }

    return json({ error: '없는 경로입니다' }, 404);
  }
};

function validate(cfg) {
  if (!cfg || typeof cfg !== 'object') return '설정이 비어 있습니다';
  if (cfg.group != null && typeof cfg.group !== 'string') return '그룹 이름이 올바르지 않습니다';
  if (cfg.title != null && typeof cfg.title !== 'string') return '대회 이름이 올바르지 않습니다';
  if (cfg.mode === 'random') return rrValidate(cfg);
  if (!Array.isArray(cfg.leaders) || cfg.leaders.length < 2) return '팀장을 2명 이상 입력하세요';
  if (cfg.leaders.length > 20) return '팀장은 최대 20명까지입니다';
  // 원소 형태까지 검증해야 init에서 null 참조로 터지지 않습니다.
  if (!cfg.leaders.every(l => l && typeof l === 'object' && String(l.name || '').trim())) {
    return '팀장 이름이 비어 있거나 형식이 올바르지 않습니다';
  }
  if (!Array.isArray(cfg.pool) || !cfg.pool.length) return '선수 명단이 비어 있습니다';
  if (cfg.pool.length > 200) return '선수는 최대 200명까지입니다';
  if (!cfg.pool.every(p => p && typeof p === 'object' && String(p.name || '').trim())) return '닉네임이 빈 참가자가 있습니다';
  // 팀 인원은 롤이 5:5라 5명(팀장 + 4명)으로 고정입니다. cfg.size는 받지 않고 서버가 정합니다.
  if (!(cfg.minBid >= 1 && cfg.minBid <= 100000)) return '최소 입찰 단위는 1~100000이어야 합니다';
  if (!(cfg.base >= 1 && cfg.base <= 100000000)) return '기본 시작 포인트는 1 이상이어야 합니다';
  if (!(cfg.clock >= 5 && cfg.clock <= 300)) return '제한 시간은 5~300초여야 합니다';
  if (cfg.order != null && cfg.order !== 'random' && cfg.order !== 'draw') return '매물 순서 옵션이 올바르지 않습니다';
  // 드래프트 규칙: ['tier','score'] 부분집합만 허용(빈 배열 = 자유).
  if (cfg.rules != null) {
    if (!Array.isArray(cfg.rules) || !cfg.rules.every(r => r === 'tier' || r === 'score')) {
      return '드래프트 규칙 옵션이 올바르지 않습니다';
    }
  }
  return null;
}

/* init()과 update()가 공유하는 빌더들 — 여기 규칙을 바꾸면 생성·수정이 함께 바뀝니다. */
// leaders → teams. keepIds(기존 팀 id 집합)가 주어지면 l.id가 그 안에 있을 때 id를 보존해
// 이미 배포된 팀 링크(auth.teams의 토큰→id 매핑)가 계속 유효하게 합니다. 새 팀은 빈 id를 받습니다.
function buildTeams(cfg, base, keepIds = null) {
  const used = new Set(), claimed = new Set();
  // 신규 팀의 id는 '기존에 존재했던 모든 id'와도 겹치면 안 됩니다. 삭제된 팀의 id를
  // 재사용하면 tokenOf 역맵이 그 팀의 옛 토큰을 신규 팀에 물려줘 폐기가 무효가 됩니다.
  if (keepIds) for (const id of keepIds) used.add(id);
  let n = 0;
  const nextId = () => { while (used.has('t' + n)) n++; const id = 't' + n; used.add(id); return id; };
  return cfg.leaders.map(l => {
    const keep = keepIds && l.id && keepIds.has(l.id) && !claimed.has(l.id);
    if (keep) claimed.add(l.id);
    const start = Math.max(0, l.points == null ? base : l.points | 0);
    return {
      id: keep ? l.id : nextId(),
      name: String(l.name).trim().slice(0, 20) + ' 팀',
      leader: String(l.name).trim().slice(0, 20),
      leaderLine: LINES.includes(l.line) ? l.line : '',
      grade: parseGrade(l.grade),   // 클랜티어 균형에서 팀장이 채우는 밴드
      score: parseScore(l.score),   // 클랜점수 — 팀 총점의 시작값
      start, points: start, players: []
    };
  });
}
// pool 정규화. id는 호출측이 부여합니다(생성은 순번, 수정은 name#tag 매칭으로 기존 id·사진 보존).
function buildPool(cfg) {
  return cfg.pool.slice(0, 200).map(p => ({
    name: String(p.name || '').trim().slice(0, 24),
    tag: String(p.tag || '').trim().replace(/^#/, '').slice(0, 12),
    line: LINES.includes(p.line) ? p.line : '',
    sub: (LINES.includes(p.sub) || p.sub === 'ALL') ? p.sub : '',   // 부포지션: 5라인 또는 전체(ALL)
    tier: String(p.tier || '').trim().slice(0, 20),
    // 클랜티어(주최측이 매긴 실력 티어). 1이 최상위, 1~5 + 소수점 첫째자리(예 1.2·3.4). 없으면 null.
    // 셀 전체가 1~5 숫자일 때만 인정합니다(솔랭티어 텍스트 오독 방지).
    grade: parseGrade(p.grade),
    // 클랜점수(0~999 정수). 지명 순서를 정하는 값. 클랜티어와 별개.
    score: parseScore(p.score),
    champs: (Array.isArray(p.champs) ? p.champs : [])
      .slice(0, 3).map(c => String(c || '').trim().slice(0, 20)).filter(Boolean),
    // 한마디 — 매물 카드에 얹는 본인 한 줄. 최대 20자(예: "준비해주신 운영자모두 고생많으셨습니다").
    msg: String(p.msg || '').trim().replace(/\s+/g, ' ').slice(0, 20),
    status: 'wait', teamId: null, price: 0
  })).filter(p => p.name);
}
// 드래프트 규칙 검증 + draft 골격 생성. 실패하면 {error}, 성공하면 {draft}(경매 모드면 {draft:null}).
function buildDraft(cfg, teams, pool) {
  const mode = cfg.mode === 'draft' ? 'draft' : 'auction';
  if (mode !== 'draft') return { draft: null };
  // 규칙은 독립 토글. 클랜티어 균형은 '무엇을' 뽑을지, 클랜점수는 '누가 언제' 뽑을지를 정한다.
  // 둘 다 켜면 순서는 클랜점수(총점 오름차순), 제약은 클랜티어 밴드 — 서로 다른 축이라 충돌하지 않는다.
  const rules = [];
  if (cfg.rules ? cfg.rules.includes('tier') : cfg.draftBalance === 'tier') rules.push('tier');
  if (cfg.rules ? cfg.rules.includes('score') : cfg.draftBalance === 'score') rules.push('score');
  const picksPerTeam = TEAM_SIZE - 1;
  if (pool.length < teams.length * picksPerTeam) return { error: `드래프트 매물이 부족합니다 (필요 ${teams.length * picksPerTeam}명, 현재 ${pool.length}명)` };
  if (rules.includes('tier')) {
    // 클랜티어 균형: 팀장·참가자 전원 클랜티어 필수 + 각 밴드 매물이 필요 수만큼 있어야 함.
    const noGL = teams.filter(t => gradeBand(t.grade) < 0);
    if (noGL.length) return { error: `팀장 클랜티어(1~5)를 입력해야 합니다: ${noGL.map(t => t.leader).join(', ')}` };
    const noGP = pool.filter(p => gradeBand(p.grade) < 0).length;
    if (noGP) return { error: `참가자 클랜티어(1~5)가 없는 사람이 ${noGP}명 있습니다` };
    for (let b = 0; b < 5; b++) {
      const need = teams.filter(t => gradeBand(t.grade) !== b).length; // 그 밴드를 지명해야 하는 팀 수
      const have = pool.filter(p => gradeBand(p.grade) === b).length;
      if (have < need) return { error: `클랜티어 ${b + 1} 매물이 부족합니다 (필요 ${need}명, 현재 ${have}명)` };
    }
  }
  if (rules.includes('score')) {
    // 클랜점수: 팀장·매물 전원에게 점수가 있어야 순서를 정할 수 있습니다.
    const noSL = teams.filter(t => t.score == null);
    if (noSL.length) return { error: `팀장 클랜점수(0~999)를 입력해야 합니다: ${noSL.map(t => t.leader).join(', ')}` };
    const noSP = pool.filter(p => p.score == null).length;
    if (noSP) return { error: `참가자 클랜점수(0~999)가 없는 사람이 ${noSP}명 있습니다` };
  }
  // 첫 라운드 순서는 진행자가 시작할 때 정합니다(기본값은 팀 등록 순서).
  // seq는 this.S 배정 뒤 resetSeq()로 채웁니다(순서 생성 규칙을 한 곳에만 두기 위해).
  // balance는 예전 방·관리자 목록 호환용 대표값입니다.
  const balance = rules.includes('score') ? 'score' : rules.includes('tier') ? 'tier' : 'free';
  // 목표 범위는 클랜점수 단독 규칙에서만 씁니다. 클랜티어 균형과 함께 켜면 남은 칸이 티어로 묶여
  // bandComplete의 배분이 성립하지 않습니다. 값은 명단이 확정되는 이 시점에 한 번 계산해 고정합니다.
  const width = +cfg.band;
  const band = rules.includes('score') && !rules.includes('tier') && BAND_WIDTHS.includes(width)
    ? scoreBand(teams, pool, width) : null;
  return { draft: { balance, rules, baseOrder: teams.map(t => t.id), seq: [], ptr: 0, picksPerTeam, band } };
}

/* ══════════════════════════════════════════════════════ */

export class AuctionRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // 클라이언트의 핑을 하이버네이션에서 깨우지 않고 런타임이 직접 응답합니다.
    // 이것이 없으면 25초마다 DO가 깨어나 무료 플랜 지속시간을 소모합니다.
    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(JSON.stringify({ t: 'ping' }), JSON.stringify({ t: 'pong' }))
      );
    } catch { /* 구버전 런타임 호환 */ }
  }

  async load() {
    if (!this.loaded) {
      this.loaded = true;
      const [S, auth, um] = await Promise.all([
        this.ctx.storage.get('S'),
        this.ctx.storage.get('auth'),
        this.ctx.storage.get('um')
      ]);
      this.S = S || null;
      this.auth = auth || null;
      this.um = um || { top: 0, count: 0 };
      // 만료 도입 전에 만든 방은 지금부터 14일을 셉니다.
      if (this.S && !this.S.createdAt) {
        this.S.createdAt = Date.now();
        await this.save();
        await this.armExpiry();
      }
    }
  }
  save() {
    return this.ctx.storage.put('S', this.S);
  }

  /* ── 보관 기간(14일) ── */
  expireAt() { return (this.S.createdAt || 0) + ROOM_TTL; }
  /** 경매 타이머가 없을 때는 알람을 만료 시각에 걸어둡니다 */
  async armExpiry() {
    if (this.S) await this.ctx.storage.setAlarm(this.expireAt());
    else await this.ctx.storage.deleteAlarm();
  }
  async selfDestruct() {
    const code = this.S && this.S.code;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, '보관 기간(14일)이 끝나 방이 삭제되었습니다'); } catch { /* 이미 닫힘 */ }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.S = null; this.auth = null; this.um = { top: 0, count: 0 };
    if (code) {
      try {
        await registry(this.env).fetch('https://do/remove', {
          method: 'POST', body: JSON.stringify({ code })
        });
      } catch { /* 목록 정리는 실패해도 치명적이지 않습니다 */ }
    }
  }

  /* 되돌리기 기록은 한 칸씩 따로 저장합니다.
     한 덩어리로 두면 매물을 올릴 때마다 스택 전체를 다시 써야 해서
     참가자가 많을수록 쓰기 비용이 급격히 커집니다. */
  async snapshot() {
    await this.ctx.storage.put('u:' + (this.um.top % UNDO_MAX), JSON.stringify(this.S));
    this.um = { top: this.um.top + 1, count: Math.min(this.um.count + 1, UNDO_MAX) };
    await this.ctx.storage.put('um', this.um);
  }
  async popSnapshot() {
    if (this.um.count <= 0) return null;
    const top = this.um.top - 1, slot = 'u:' + (top % UNDO_MAX);
    const raw = await this.ctx.storage.get(slot);
    this.um = { top, count: this.um.count - 1 };
    await this.ctx.storage.put('um', this.um);
    await this.ctx.storage.delete(slot);
    return raw || null;
  }

  async fetch(req) {
    const url = new URL(req.url);
    await this.load();
    if (this.S && Date.now() >= this.expireAt()) await this.selfDestruct();

    if (url.pathname === '/init') return this.init(req);
    if (url.pathname === '/update') return this.update(req);

    if (url.pathname === '/peek') {
      if (!this.S) return json({ error: '없는 방 코드입니다' }, 404);
      // 코드만 아는 사람에게 참가 구성을 알려주지 않습니다.
      return json({ code: this.S.code, title: this.S.title });
    }

    if (url.pathname === '/admin') {
      if (!this.S) return json({ error: '없는 방입니다' }, 404);
      if (this.S.mode === 'random') {
        return json({
          code: this.S.code, title: this.S.title, group: this.S.group || '', mode: 'random',
          phase: this.S.phase, createdAt: this.S.createdAt,
          teams: 0, players: 10, sold: rrConfirmed(this.S.game), filled: false, rrGame: this.S.game.n,
          online: this.ctx.getWebSockets().length, pres: this.presence(),
          hostKey: this.auth.hostKey, viewKey: this.auth.viewKey, links: []
        });
      }
      const sold = this.S.pool.filter(p => p.status === 'sold').length;
      return json({
        code: this.S.code, title: this.S.title, group: this.S.group || '',
        mode: this.S.mode || 'auction',
        draftBalance: this.S.draft ? this.S.draft.balance : null,
        // 규칙 조합 표시용. 예전 방은 balance 문자열 하나뿐이라 그것으로 만들어 줍니다.
        draftRules: this.S.draft
          ? (Array.isArray(this.S.draft.rules) ? this.S.draft.rules
             : this.S.draft.balance === 'free' ? [] : [this.S.draft.balance])
          : null,
        phase: this.S.phase, current: this.S.current, createdAt: this.S.createdAt,
        teams: this.S.teams.length, players: this.S.pool.length, sold,
        filled: this.S.teams.every(t => this.openSlots(t) <= 0),
        online: this.ctx.getWebSockets().length,
        // 방에 들어가기 전에도 '팀장이 몇 명 들어와 있나'가 보이게 합니다(총 접속 수보다 쓸모 있음).
        pres: this.presence(),
        hostKey: this.auth.hostKey, viewKey: this.auth.viewKey,
        links: Object.entries(this.auth.teams).map(([tk, id]) => ({
          id, name: (this.team(id) || {}).name || id, token: tk
        }))
      });
    }

    // 진행자 전용: 방 안에서 링크를 다시 볼 수 있게 hostKey로만 링크를 내려줍니다.
    if (url.pathname === '/links') {
      if (!this.S) return json({ error: '없는 방입니다' }, 404);
      if (!safeEqual(url.searchParams.get('k') || '', this.auth.hostKey)) return json({ error: '진행자만 볼 수 있습니다' }, 403);
      return json({
        code: this.S.code, hostKey: this.auth.hostKey, viewKey: this.auth.viewKey,
        links: Object.entries(this.auth.teams).map(([tk, id]) => ({ id, name: (this.team(id) || {}).name || id, token: tk }))
      });
    }

    /* 매물 소개 카드. SQLite 백엔드 DO는 값 한도가 2MB지만 200KB로 넉넉히 제한합니다. */
    if (url.pathname === '/img-get') {
      if (!this.S) return json({ error: '없는 방입니다' }, 404);
      const rec = await this.ctx.storage.get('img:' + url.searchParams.get('pid'));
      if (!rec) return json({ error: '소개 카드가 없습니다' }, 404);
      return new Response(rec.buf, {
        headers: { 'content-type': rec.type, 'cache-control': 'public, max-age=31536000, immutable' }
      });
    }
    if (url.pathname === '/img-put' || url.pathname === '/img-del') {
      if (!this.S) return json({ error: '없는 방입니다' }, 404);
      if (!safeEqual(url.searchParams.get('k') || '', this.auth.hostKey)) {
        return json({ error: '진행자만 소개 카드를 관리할 수 있습니다' }, 403);
      }
      const pid = url.searchParams.get('pid');
      const p = this.S.pool.find(x => x.id === pid);

      if (url.pathname === '/img-del') {
        await this.ctx.storage.delete('img:' + pid);
        if (p && p.imgV) { delete p.imgV; await this.save(); this.broadcast(); }
        return json({ ok: true });
      }

      if (!p) return json({ error: '없는 참가자입니다' }, 404);
      const type = req.headers.get('content-type') || '';
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: 'JPEG·PNG·WebP만 올릴 수 있습니다' }, 415);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return json({ error: '빈 파일입니다' }, 400);
      if (buf.byteLength > IMG_MAX) return json({ error: '이미지가 너무 큽니다 (최대 200KB)' }, 413);
      await this.ctx.storage.put('img:' + pid, { type, buf });
      // 방 전체 단조 카운터로 버전을 매깁니다. 되돌리기(undo)로도 되감기지 않아
      // 캐시된 옛 사진 주소가 재사용되는 문제를 막습니다.
      const seq = ((await this.ctx.storage.get('imgSeq')) || 0) + 1;
      await this.ctx.storage.put('imgSeq', seq);
      p.imgV = seq;
      await this.save();
      this.broadcast();
      return json({ ok: true, v: seq });
    }

    if (url.pathname === '/destroy') {
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(1000, '방이 삭제되었습니다'); } catch { /* 이미 닫힘 */ }
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.S = null; this.auth = null; this.um = { top: 0, count: 0 }; this.loaded = true;
      return json({ ok: true });
    }

    if (url.pathname === '/ws') {
      if (!this.S) return json({ error: '없는 방 코드입니다' }, 404);
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'WebSocket 전용입니다' }, 426);

      const who = this.identify(url.searchParams);
      if (!who) return json({ error: '링크가 올바르지 않습니다' }, 403);

      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`r:${who.role}`, `t:${who.teamId || '-'}`]);
      pair[1].send(JSON.stringify({ t: 'hello', you: who, S: this.view(), P: this.presence() }));
      // 새로 들어온 사람 자신은 방금 hello로 받았으므로 보내지만 않습니다(명단에는 포함).
      this.pushPresence(null, pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    return json({ error: 'not found' }, 404);
  }

  /** 랜랜내 챔피언 데이터. Registry에서 받아 10분 동안 기억합니다. 못 받으면 기본값으로 진행합니다. */
  async rrData() {
    if (this.rrd && Date.now() - this.rrdAt < RR_CACHE) return this.rrd;
    try {
      const d = await (await registry(this.env).fetch('https://do/rr-data')).json();
      if (!checkRandpickData(d)) { this.rrd = d; this.rrdAt = Date.now(); return d; }
    } catch { /* 아래 기본값 */ }
    return this.rrd || RR_DEFAULT;
  }

  identify(qs) {
    if (!this.auth) return null;
    const k = qs.get('k'), tk = qs.get('t'), v = qs.get('v');
    if (k && safeEqual(k, this.auth.hostKey)) return { role: 'host', teamId: null };
    // hasOwnProperty로 검사해야 'toString' 같은 상속 속성으로 인증을 우회할 수 없습니다.
    if (tk && Object.prototype.hasOwnProperty.call(this.auth.teams, tk)) {
      return { role: 'team', teamId: this.auth.teams[tk] };
    }
    if (v && safeEqual(v, this.auth.viewKey)) return { role: 'view', teamId: null };
    return null;
  }

  async init(req) {
    if (this.S) return json({ error: '이미 사용 중인 코드입니다' }, 409);
    const { code, cfg } = await req.json();

    if (cfg.mode === 'random') {
      this.auth = { hostKey: token(), viewKey: token(), teams: {} };
      this.S = rrInitState(code, cfg, String(cfg.title || '랜랜내').slice(0, 40), normGroup(cfg.group), await this.rrData());
      this.um = { top: 0, count: 0 };
      await this.ctx.storage.put({ S: this.S, auth: this.auth, um: this.um });
      await this.armExpiry();
      return json({ code, hostKey: this.auth.hostKey, viewKey: this.auth.viewKey, links: [] });
    }

    const base = Math.max(0, cfg.base | 0);
    const teams = buildTeams(cfg, base);

    this.auth = { hostKey: token(), viewKey: token(), teams: {} };
    const links = teams.map(t => {
      const tk = token();
      this.auth.teams[tk] = t.id;
      return { id: t.id, name: t.name, token: tk };
    });

    const pool = buildPool(cfg);
    pool.forEach((p, i) => { p.id = 'p' + i; });

    // 매물 순서: 'draw'면 시작 전에 추첨해 확정·공개, 'random'이면 진행자가 매번 랜덤으로.
    const orderMode = cfg.order === 'draw' ? 'draw' : 'random';
    let order = pool.map(p => p.id);
    if (orderMode === 'draw') order = shuffled(order);

    // ── 진행 방식: 경매(auction) 또는 드래프트(draft) ──
    const mode = cfg.mode === 'draft' ? 'draft' : 'auction';
    const dr = buildDraft(cfg, teams, pool);
    if (dr.error) return json({ error: dr.error }, 400);
    const draft = dr.draft;

    this.S = {
      code, mode, draft,
      title: String(cfg.title || '경매').slice(0, 40),
      group: normGroup(cfg.group),
      base, size: TEAM_SIZE, minBid: cfg.minBid | 0, clock: cfg.clock | 0,
      teams, pool, orderMode, order,
      current: null, bid: null, deadline: null, pausedLeft: null,
      log: [], phase: 'ready', createdAt: Date.now()
    };
    if (draft) this.resetSeq();   // draft는 this.S 안의 같은 객체입니다
    this.um = { top: 0, count: 0 };
    await this.ctx.storage.put({ S: this.S, auth: this.auth, um: this.um });
    await this.armExpiry();

    return json({ code, hostKey: this.auth.hostKey, viewKey: this.auth.viewKey, links });
  }

  /* 방 설정 수정 — 시작 전(ready)에만 전체 수정할 수 있습니다(초기화로 ready로 돌아온 뒤 포함).
     방 코드는 DO 신원이라 바뀌지 않고, id가 유지되는 팀은 기존 토큰(=배포된 링크)도 그대로 유효합니다. */
  async update(req) {
    if (!this.S) return json({ error: '없는 방입니다' }, 404);
    const { k, cfg } = await req.json();
    if (!safeEqual(String(k || ''), this.auth.hostKey)) return json({ error: '진행자만 수정할 수 있습니다' }, 403);
    if (this.S.mode === 'random' || cfg.mode === 'random') return json({ error: '랜랜내 방은 방 안에서 설정을 바꿉니다' }, 400);
    if (this.S.phase !== 'ready') return json({ error: '시작 전(대기 상태)에만 수정할 수 있습니다. 초기화한 뒤 다시 시도하세요.' }, 409);
    const err = validate(cfg);
    if (err) return json({ error: err }, 400);

    const base = Math.max(0, cfg.base | 0);
    const oldIds = new Set(this.S.teams.map(t => t.id));
    const teams = buildTeams(cfg, base, oldIds);

    // 풀: 닉네임#태그가 같은 참가자는 기존 id·사진(imgV)을 보존합니다.
    const pool = buildPool(cfg);
    const oldByKey = new Map();
    for (const p of this.S.pool) { const key = p.name + '#' + p.tag; if (!oldByKey.has(key)) oldByKey.set(key, p); }
    const usedP = new Set();
    const matches = pool.map(p => {
      const o = oldByKey.get(p.name + '#' + p.tag);
      if (o && !usedP.has(o.id)) { usedP.add(o.id); return o; }
      return null;
    });
    let pn = 0;
    const nextPid = () => { while (usedP.has('p' + pn)) pn++; const id = 'p' + pn; usedP.add(id); return id; };
    pool.forEach((p, i) => {
      const o = matches[i];
      if (o) { p.id = o.id; if (o.imgV) p.imgV = o.imgV; }
      else p.id = nextPid();
    });

    // 드래프트 재검증 — 실패하면 기존 방 상태를 전혀 건드리지 않고 거부합니다.
    const dr = buildDraft(cfg, teams, pool);
    if (dr.error) return json({ error: dr.error }, 400);

    // 여기서부터는 상태를 실제로 바꿉니다.
    // 명단에서 빠진 참가자의 저장 사진 정리 — 빈 id가 새 참가자에게 재사용돼도 옛 사진이 보이지 않게,
    // '매칭으로 살아남은 옛 id' 기준으로 지웁니다(새 pool의 id 집합 기준이 아님). 삭제는 한 번에.
    const matchedOld = new Set(matches.filter(Boolean).map(o => o.id));
    const goneImgs = this.S.pool.filter(p => p.imgV && !matchedOld.has(p.id)).map(p => 'img:' + p.id);
    if (goneImgs.length) await this.ctx.storage.delete(goneImgs);

    // 팀 토큰: 생존 팀은 기존 토큰 유지, 신규 팀은 새로 발급, 사라진 팀 토큰은 폐기.
    const tokenOf = {};
    for (const [tk, id] of Object.entries(this.auth.teams)) tokenOf[id] = tk;
    const keptT = new Set(teams.map(t => t.id));
    this.auth.teams = {};
    const links = teams.map(t => {
      const tk = tokenOf[t.id] || token();
      this.auth.teams[tk] = t.id;
      return { id: t.id, name: t.name, token: tk };
    });
    // 삭제된 팀 링크로 접속 중인 소켓은 끊습니다(code 1000 → 클라는 종료 화면).
    for (const s of this.ctx.getWebSockets()) {
      const tid = (this.ctx.getTags(s).find(x => x.startsWith('t:')) || '').slice(2);
      if (tid && tid !== '-' && !keptT.has(tid)) {
        try { s.close(1000, '팀 구성이 변경되어 이 링크는 더 이상 유효하지 않습니다'); } catch { /* 이미 닫힘 */ }
      }
    }

    const orderMode = cfg.order === 'draw' ? 'draw' : 'random';
    // 추첨(draw) 순서는 이미 전원에게 공개된 확정 순서입니다. 수정 저장이 순서를 몰래
    // 다시 섞으면 안 되므로, 살아남은 매물의 순서는 유지하고 새 매물만 섞어 뒤에 붙입니다.
    // (직전이 draw가 아니었으면 확정된 순서가 없던 것이므로 전체를 새로 추첨합니다)
    let order = pool.map(p => p.id);
    if (orderMode === 'draw') {
      if (this.S.orderMode === 'draw' && Array.isArray(this.S.order)) {
        const ids = new Set(order);
        const kept = this.S.order.filter(id => ids.has(id));
        const keptSet = new Set(kept);
        order = kept.concat(shuffled(order.filter(id => !keptSet.has(id))));
      } else order = shuffled(order);
    }

    this.S = {
      ...this.S,   // code·createdAt(보관 기한) 유지
      mode: cfg.mode === 'draft' ? 'draft' : 'auction',
      draft: dr.draft,
      title: String(cfg.title || '경매').slice(0, 40),
      group: normGroup(cfg.group),
      base, minBid: cfg.minBid | 0, clock: cfg.clock | 0,
      teams, pool, orderMode, order,
      current: null, bid: null, deadline: null, pausedLeft: null,
      log: [], bracket: null, phase: 'ready'
    };
    if (this.S.draft) this.resetSeq();

    // 수정 전 스냅샷은 옛 팀·풀 구조를 가리켜 복원 시 정합성이 깨지므로 되돌리기 기록을 비웁니다.
    await this.ctx.storage.delete(Array.from({ length: UNDO_MAX }, (_, i) => 'u:' + i));
    this.um = { top: 0, count: 0 };

    await this.ctx.storage.put({ S: this.S, auth: this.auth, um: this.um });
    await this.armExpiry();
    this.broadcast({ event: { kind: 'update' } });
    return json({ code: this.S.code, hostKey: this.auth.hostKey, viewKey: this.auth.viewKey, links });
  }

  /* ── 파생 계산 ── */
  team(id) { return this.S.teams.find(t => t.id === id); }
  // 팀이 이미 채운 클랜티어 밴드 집합(팀장 + 지명한 선수들). 클랜티어 균형 판정용.
  teamBands(t) {
    const s = new Set();
    const lb = gradeBand(t.grade); if (lb >= 0) s.add(lb);
    for (const p of this.S.pool) if (p.teamId === t.id) { const b = gradeBand(p.grade); if (b >= 0) s.add(b); }
    return s;
  }
  /** 목표 범위 안에서 이 팀이 지금 지명할 수 있는 선수. 범위가 없는 방이면 null.
   *  선수마다 남은 지명 전체를 배분해 보므로 가볍지 않습니다. 같은 상태면 결과를 재사용합니다 —
   *  브로드캐스트의 view()와 pick 검증이 같은 상태에서 연달아 부릅니다.
   *  키에는 '누가 누구를 데려갔는지'까지 넣습니다. 되돌리기 뒤 같은 선수들을 다른 팀이 데려가면
   *  남은 선수는 같아도 팀 총점이 달라집니다. */
  bandAllowFor(t) {
    const d = this.S.draft;
    if (!d || !d.band) return null;
    const rest = this.remaining();
    // 판정에 쓰이는 값(범위, 팀장·선수 점수, 선수 구성, 배정)을 모두 key에 넣습니다.
    // 배정만 넣으면 방 설정을 고친 뒤 다시 시작했을 때 예전 판정이 그대로 나옵니다.
    const key = [t.id, d.band.lo, d.band.hi, d.band.target,
      this.S.teams.map(x => x.id + ':' + (x.score || 0)).join(','),
      this.S.pool.map(p => p.id + ':' + (p.score || 0) + ':' + (p.teamId || '-')).join(',')].join('|');
    if (this.bandMemo && this.bandMemo.key === key) return this.bandMemo.res;
    const tot = scoreTotals(this.S.teams, this.S.pool);
    const open = new Map(this.S.teams.map(x => [x.id, this.openSlots(x)]));
    const res = bandAllow(t.id, tot, open, rest, d.band);
    this.bandMemo = { key, res };
    return res;
  }
  openSlots(t) { return this.S.size - 1 - t.players.length; }
  maxBid(t) {
    const n = this.openSlots(t);
    if (n <= 0) return 0;
    return Math.max(0, t.points - (n - 1) * this.S.minBid);
  }
  minNext() {
    return this.S.bid ? this.S.bid.amount + this.S.minBid : this.S.minBid;
  }
  canBid(t) { return this.openSlots(t) > 0 && this.maxBid(t) >= this.minNext(); }
  allFull() { return this.S.teams.every(t => this.openSlots(t) <= 0); }
  remaining() { return this.S.pool.filter(p => p.status !== 'sold'); }

  /** 드래프트 전체 지명 수. seq.length는 점수 모드에서 '지금까지 정해진 라운드'까지만이라
   *  총 지명 수로 쓸 수 없습니다. */
  totalPicks() {
    const d = this.S.draft;
    return d ? this.S.teams.length * d.picksPerTeam : 0;
  }
  /** 마지막 라운드의 지명 순서가 열려 있는가. 점수 모드는 라운드마다 seq를 늘리므로
   *  seq가 전체 지명 수만큼 찼다면 마지막 라운드가 열린 것입니다(동점 정리 중이면 아직 아님). */
  lastRoundOpen() {
    const d = this.S.draft;
    return !!d && !d.tie && d.seq.length === this.totalPicks()
      && d.ptr >= this.totalPicks() - this.S.teams.length && d.ptr < this.totalPicks();
  }
  /** 점수 모드의 다음 라운드 지명 순서(현재 총점 기준). */
  nextRoundOrder() {
    const d = this.S.draft;
    return scoreOrder(this.S.teams, this.S.pool, d.baseOrder);
  }
  /** 점수 모드 라운드 시작. 총점 동점이 있으면 seq를 늘리지 않고 d.tie에 올려
   *  진행자가 주사위/수동으로 우선순위를 정할 때까지 기다립니다.
   *  @returns 동점으로 멈췄으면 true */
  openScoreRound() {
    const d = this.S.draft;
    const groups = tieGroups(this.S.teams, this.S.pool, d.baseOrder);
    if (groups.length) {
      d.tie = { round: d.seq.length / this.S.teams.length + 1, groups };
      this.S.deadline = null;      // 정리하는 동안 픽 시계를 멈춥니다
      return true;
    }
    d.tie = null;
    d.seq.push(...this.nextRoundOrder());
    return false;
  }
  /** 드래프트 순서를 처음부터 다시 만듭니다(생성·초기화·추첨·시작 공용).
   *  스네이크는 전량, 점수 모드는 1라운드만 — 첫 라운드부터 동점이면 d.tie를 세우고 멈춥니다. */
  resetSeq() {
    const d = this.S.draft;
    // delete: 예전 방에 저장돼 있을 수 있는 d.roll 잔재도 함께 청소합니다(지금은 아무도 안 읽음).
    d.ptr = 0; d.tie = null; delete d.roll; d.seq = [];
    if (draftHas(d, 'score')) { this.openScoreRound(); return; }
    for (let r = 0; r < d.picksPerTeam; r++) {
      d.seq.push(...(r % 2 === 0 ? d.baseOrder : d.baseOrder.slice().reverse()));
    }
  }

  /** 클라이언트에 내려보내는 형태 (한도를 미리 계산해 붙임) */
  view() {
    if (this.S.mode === 'random') return { ...this.S, now: Date.now() };
    const v = {
      ...this.S,
      teams: this.S.teams.map(t => ({
        ...t, open: this.openSlots(t), cap: this.maxBid(t), live: this.canBid(t)
      })),
      minNext: this.minNext(),
      now: Date.now()
    };
    // 추첨 모드가 아니면 순서 배열은 클라가 쓰지 않으므로 브로드캐스트에서 뺍니다.
    if (v.orderMode !== 'draw') delete v.order;
    // 목표 범위: 지금 차례 팀이 뽑을 수 있는 선수를 서버가 정해 내려줍니다(판정 규칙은 서버 한 곳에만).
    // 저장하지 않는 파생값이라 S.draft를 건드리지 않고 사본에만 붙입니다.
    const d = this.S.draft;
    if (d && d.band && this.S.phase === 'live' && !d.tie) {
      const t = this.team(d.seq[d.ptr]);
      const a = t && this.bandAllowFor(t);
      if (a) v.draft = { ...d, allow: a.ids, forced: a.forced, skipped: a.skipped };
    }
    return v;
  }

  /** 지금 누가 접속해 있는지. 소켓 태그에서 그대로 읽으므로 따로 저장할 상태가 없습니다.
   *  한 사람이 탭을 여러 개 열어도 팀은 Set으로 한 번만 셉니다.
   *  @param except webSocketClose 시점에 아직 목록에 남아 있을 수 있는 그 소켓 */
  presence(except) {
    const teams = new Set();
    let host = false, view = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const tags = this.ctx.getTags(ws);
      const role = (tags.find(x => x.startsWith('r:')) || '').slice(2);
      if (role === 'team') {
        const tid = (tags.find(x => x.startsWith('t:')) || '').slice(2);
        if (tid && tid !== '-') teams.add(tid);
      } else if (role === 'host') host = true;
      else if (role === 'view') view++;
    }
    return { teams: [...teams], host, view };
  }

  /** 접속·끊김 알림. 상태 전체를 다시 보내면 재접속 한 번에 수십 KB가 전원에게 날아가므로
   *  따로 보냅니다(팀 6개 기준 60바이트). storage를 건드리지 않아 하이버네이션에서 깨는 비용도 거의 없습니다.
   *
   *  '세지 않을 소켓'과 '보내지 않을 소켓'은 서로 다릅니다. 둘을 한 인자로 묶으면
   *  새로 들어온 사람이 남들에게 가는 명단에서 빠져, 그 사람은 다음 접속·끊김이
   *  일어날 때까지 모두의 화면에서 계속 '미접속'으로 남습니다.
   *  @param gone 명단에서 뺄 소켓 (닫히는 중이라 아직 getWebSockets()에 남아 있음)
   *  @param skip 보내지 않을 소켓 (방금 hello로 같은 내용을 받은 새 접속) */
  pushPresence(gone, skip) {
    const msg = JSON.stringify({ t: 'pres', P: this.presence(gone) });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === gone || ws === skip) continue;
      try { ws.send(msg); } catch { /* 끊긴 소켓은 무시 */ }
    }
  }

  broadcast(extra = {}) {
    const msg = JSON.stringify({ t: 'state', S: this.view(), ...extra });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* 끊긴 소켓은 무시 */ }
    }
  }

  /* ── 메시지 처리 ── */
  async webSocketMessage(ws, raw) {
    // 과도한 크기의 메시지는 파싱조차 하지 않습니다.
    if (typeof raw === 'string' ? raw.length > 4096 : raw.byteLength > 4096) {
      return ws.send(JSON.stringify({ t: 'error', msg: '메시지가 너무 큽니다' }));
    }
    await this.load();
    // destroy/selfDestruct 직후 인플라이트 메시지가 도착하면 S가 null이라 터집니다.
    if (!this.S) { try { ws.close(1000, '방이 존재하지 않습니다'); } catch {} return; }
    const tags = this.ctx.getTags(ws);
    const role = (tags.find(x => x.startsWith('r:')) || '').slice(2);
    const teamId = (tags.find(x => x.startsWith('t:')) || '').slice(2);

    let m;
    try { m = JSON.parse(raw); } catch { return; }

    const deny = msg => ws.send(JSON.stringify({ t: 'error', msg }));

    // 같은 소켓에서 2초에 12건까지만 받습니다. 연타나 스크립트 폭주를 막습니다.
    if (m.t !== 'ping') {
      this.rate = this.rate || new Map();
      const now = Date.now();
      const key = role + ':' + teamId;
      const win = this.rate.get(key);
      if (!win || now - win.at > 2000) this.rate.set(key, { at: now, n: 1 });
      else if (++win.n > 12) return deny('잠시 후 다시 시도해주세요');
    }
    const hostOnly = () => {
      if (role !== 'host') { deny('진행자만 할 수 있습니다'); return true; }
      return false;
    };

    if (this.S.mode === 'random') {
      if (typeof m.t !== 'string' || !m.t.startsWith('rr')) return deny('랜랜내 방에서는 쓸 수 없는 기능입니다');
      if (hostOnly()) return;
      const data = await this.rrData();
      const r = rrAction(this.S, m, Date.now(), data);
      if (r.error) return deny(r.error);
      await this.save();
      return this.broadcast({ event: r.event });
    }

    switch (m.t) {
      case 'ping':
        return ws.send(JSON.stringify({ t: 'pong', now: Date.now() }));

      case 'bid': {
        if (this.S.mode === 'draft') return deny('드래프트 방에서는 입찰할 수 없습니다');
        if (role !== 'team') return deny('팀장만 입찰할 수 있습니다');
        if (!this.S.current) return deny('경매 중인 매물이 없습니다');
        if (this.S.pausedLeft != null) return deny('경매가 일시정지 상태입니다');
        const t = this.team(teamId);
        if (!t) return deny('팀을 찾을 수 없습니다');
        if (this.openSlots(t) <= 0) return deny('로스터가 이미 찼습니다');
        if (this.S.bid && this.S.bid.teamId === teamId) return deny('이미 최고 입찰 중입니다');

        const amount = Math.floor(Number(m.amount));
        if (!Number.isFinite(amount)) return deny('금액이 올바르지 않습니다');
        if (amount < this.minNext()) return deny(`${this.minNext()}P 이상 불러야 합니다`);
        if (amount > this.maxBid(t)) return deny(`한도는 ${this.maxBid(t)}P입니다`);

        this.S.bid = { teamId, amount };
        this.S.deadline = Date.now() + this.S.clock * 1000;
        await this.ctx.storage.setAlarm(this.S.deadline);
        await this.save();
        return this.broadcast({ event: { kind: 'bid', team: t.name, amount } });
      }

      case 'lot': {
        if (hostOnly()) return;
        if (this.S.mode === 'draft') return deny('드래프트 방에서는 경매를 진행할 수 없습니다');
        // 진행 중인 매물이 있으면 먼저 처리하도록 막습니다. 그러지 않으면
        // 두 진행자(또는 풀 오클릭)가 최고 입찰을 흔적 없이 날려버립니다.
        if (this.S.current) return deny('먼저 낙찰 또는 유찰로 현재 매물을 마무리하세요');
        // 이미 낙찰됐거나 없는 매물을 지정하면(오래된 화면·중복 클릭) 거부합니다.
        if (m.id && !this.S.pool.some(p => p.id === m.id && p.status !== 'sold')) {
          return deny('이미 낙찰됐거나 없는 매물입니다');
        }
        return this.openLot(m.id);
      }
      case 'assign': {
        // 유찰/대기 선수를 팀에 0P로 수동 배정(드래그&드롭). 되돌리기 지원.
        if (hostOnly()) return;
        if (this.S.mode === 'draft') return deny('드래프트 방에서는 지명으로 선수를 넣습니다');
        if (this.S.current) return deny('진행 중인 매물을 먼저 마무리하세요');
        const p = this.S.pool.find(x => x.id === m.playerId);
        if (!p) return deny('없는 선수입니다');
        if (p.status === 'sold') return deny('이미 배정된 선수입니다');
        const t = this.team(m.teamId);
        if (!t) return deny('팀을 찾을 수 없습니다');
        if (this.openSlots(t) <= 0) return deny(`${t.name}은 자리가 찼습니다`);
        await this.snapshot();
        p.status = 'sold'; p.teamId = t.id; p.price = 0;
        t.players.push({ name: p.name, line: p.line, price: 0 });
        this.S.log.unshift({ kind: 'assign', player: p.name, team: t.name });
        this.S.log = this.S.log.slice(0, 60);
        if (this.allFull() || !this.remaining().length) this.S.phase = 'done';
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'assign', player: p.name, team: t.name } });
      }
      case 'sell': {
        if (hostOnly()) return;
        if (!this.S.bid) return deny('입찰이 없습니다');
        return this.finalize();
      }
      case 'pass': {
        if (hostOnly()) return;
        if (!this.S.current) return deny('경매 중인 매물이 없습니다');
        return this.finalize(true);
      }
      case 'pause': {
        if (hostOnly()) return;
        if (!this.S.deadline || this.S.pausedLeft != null) return;
        this.S.pausedLeft = Math.max(0, this.S.deadline - Date.now());
        this.S.deadline = null;
        await this.armExpiry();
        await this.save();
        return this.broadcast();
      }
      case 'resume': {
        if (hostOnly()) return;
        if (this.S.pausedLeft == null) return;
        this.S.deadline = Date.now() + this.S.pausedLeft;
        this.S.pausedLeft = null;
        await this.ctx.storage.setAlarm(this.S.deadline);
        await this.save();
        return this.broadcast();
      }
      case 'setclock': {
        if (hostOnly()) return;
        const n = Math.floor(Number(m.clock));
        if (!Number.isFinite(n) || n < 5 || n > 300) return deny('제한 시간은 5~300초여야 합니다');
        const old = this.S.clock;
        this.S.clock = n;
        // 진행 중인(정지 아닌) 매물이면 남은 시간을 차이만큼만 늘리거나 줄입니다.
        // (+5는 5초 추가, −5는 5초 단축 — "−5"가 오히려 시간을 늘리는 혼란을 없앰)
        if (this.S.current && this.S.deadline && this.S.pausedLeft == null) {
          this.S.deadline = Math.max(Date.now() + 1000, this.S.deadline + (n - old) * 1000);
          await this.ctx.storage.setAlarm(this.S.deadline);
        }
        await this.save();
        return this.broadcast({ event: { kind: 'clock', clock: n } });
      }
      case 'undo': {
        if (hostOnly()) return;
        const prev = await this.popSnapshot();
        if (!prev) return deny('되돌릴 기록이 없습니다');
        // 사진 버전은 되돌리기 대상이 아닙니다. 실제 사진 상태(스냅샷 밖)와
        // 어긋나면 캐시가 옛 사진을 보여주거나 깨진 이미지가 되므로, 복원 후
        // 현재 imgV를 다시 씌워 실제 사진 상태와 일치시킵니다.
        const curImg = {};
        for (const p of this.S.pool) if (p.imgV) curImg[p.id] = p.imgV;
        const curClock = this.S.clock;   // 제한 시간 변경도 되돌리기 대상이 아닙니다.
        this.S = JSON.parse(prev);
        for (const p of this.S.pool) { if (curImg[p.id]) p.imgV = curImg[p.id]; else delete p.imgV; }
        this.S.clock = curClock;
        this.S.current = null; this.S.bid = null;
        this.S.deadline = null; this.S.pausedLeft = null;
        // 드래프트 진행 중 되돌리기면 픽 타이머를 다시 채웁니다(0/"시간 초과"로 보이지 않게).
        // 단, 총점 동점 정리 대기 상태로 되돌아갔으면 순서가 없어 지명이 막히므로 시계도 멈춰 둡니다.
        if (this.S.mode === 'draft' && this.S.phase === 'live' && !(this.S.draft && this.S.draft.tie)) {
          this.S.deadline = Date.now() + this.S.clock * 1000;
        }
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'undo' } });
      }
      case 'reset': {
        // 경매를 처음(대기) 상태로 되돌립니다. 매물 구성·팀·사진·링크는 그대로 두고
        // 낙찰/유찰/입찰/기록만 지웁니다. 실수로 눌러도 '되돌리기'로 복구되게 스냅샷을 남깁니다.
        if (hostOnly()) return;
        // lot/assign과 같은 규칙: 진행 중 매물이 있으면 먼저 마무리해야 최고 입찰이 흔적 없이 사라지지 않습니다.
        if (this.S.current) return deny('먼저 낙찰 또는 유찰로 현재 매물을 마무리하세요');
        await this.snapshot();
        for (const p of this.S.pool) { p.status = 'wait'; p.teamId = null; p.price = 0; }
        for (const t of this.S.teams) { t.players = []; t.points = t.start; }
        // 추첨 순서면 새로 섞어 완전히 새 판으로 시작합니다.
        if (this.S.orderMode === 'draw') {
          const order = this.S.pool.map(p => p.id);
          for (let i = order.length - 1; i > 0; i--) {
            const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
            [order[i], order[j]] = [order[j], order[i]];
          }
          this.S.order = order;
        }
        this.S.current = null; this.S.bid = null;
        this.S.deadline = null; this.S.pausedLeft = null;
        this.S.log = [];
        this.S.bracket = null;
        this.S.phase = 'ready';
        // 드래프트면 순서를 다시 만들고 포인터를 처음으로.
        // 우선순위(baseOrder)는 유지합니다 — 준비 화면에서 진행자가 다시 정할 수 있습니다.
        if (this.S.mode === 'draft' && this.S.draft) this.resetSeq();
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'reset' } });
      }
      case 'startdraft': {
        if (hostOnly()) return;
        if (this.S.mode !== 'draft') return deny('드래프트 방이 아닙니다');
        if (this.S.phase !== 'ready') return deny('이미 시작했습니다');
        {
          // 진행자가 정한 첫 라운드 순서(팀 id 순열)를 적용. 없거나 잘못되면 등록 순서를 씁니다.
          const d = this.S.draft;
          const ids = this.S.teams.map(t => t.id);
          let order = Array.isArray(m.order) ? m.order.filter(x => ids.includes(x)) : [];
          if (order.length !== ids.length || new Set(order).size !== ids.length) order = ids;
          d.baseOrder = order;
          this.resetSeq();
        }
        await this.snapshot();   // 시작 직후 '되돌리기'로 준비 상태로 돌아갈 수 있게.
        this.S.phase = 'live';
        // 픽 제한시간은 화면 표시용입니다. 시간이 지나도 자동 지명하지 않고 진행자가 대신 지명합니다.
        // 첫 라운드부터 총점 동점이면 순서가 아직 없으므로 시계를 띄우지 않습니다.
        this.S.deadline = this.S.draft.tie ? null : Date.now() + this.S.clock * 1000;
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'draftstart' } });
      }
      case 'draworder': {
        // 공개 추첨: 진행자가 누르면 순서를 섞어 전원 화면에 반영합니다(시작 전에만).
        if (hostOnly()) return;
        if (this.S.mode !== 'draft') return deny('드래프트 방이 아닙니다');
        if (this.S.phase !== 'ready') return deny('시작 전에만 추첨할 수 있습니다');
        const d = this.S.draft;
        d.baseOrder = shuffled(d.baseOrder);
        this.resetSeq();
        await this.save();
        return this.broadcast({ event: { kind: 'draworder' } });
      }
      case 'pick': {
        // 드래프트 지명. 현재 차례 팀장 또는 진행자가 선수를 지명. 되돌리기 지원.
        if (this.S.mode !== 'draft') return deny('드래프트 방이 아닙니다');
        if (this.S.phase !== 'live') return deny('드래프트가 진행 중이 아닙니다');
        if (this.S.pausedLeft != null) return deny('일시정지 상태입니다');
        const d = this.S.draft;
        if (d.tie) return deny('총점 동점을 정리하는 중입니다. 진행자가 우선순위를 정해야 합니다');
        // 화면이 아직 갱신되지 않은 채로 연타하면 다음 차례 팀에 잘못 지명될 수 있어, 클라가 보낸 순번과 대조합니다.
        if (typeof m.ptr === 'number' && m.ptr !== d.ptr) return deny('화면이 막 갱신되었습니다. 다시 지명해주세요');
        // 수동 배정: 목표 범위가 있는 방의 마지막 라운드에서 진행자가 팀을 골라 범위 제한 없이 넣습니다.
        // 마지막 라운드는 팀마다 한 자리씩만 남아 범위가 선택지를 거의 다 막는 경우가 많아서입니다.
        // 차례도 무시할 수 있게, 고른 팀을 이번 라운드에서 아직 지명하지 않은 팀 중에서 찾아 지금 자리로 당깁니다.
        const manual = m.manual === true;
        let curId = d.seq[d.ptr];
        if (manual) {
          if (role !== 'host') return deny('수동 배정은 진행자만 할 수 있습니다');
          if (!d.band) return deny('수동 배정은 목표 범위를 켠 방에서만 쓸 수 있습니다');
          if (!this.lastRoundOpen()) return deny('수동 배정은 마지막 라운드에서만 할 수 있습니다');
          if (d.seq.indexOf(m.teamId, d.ptr) < 0) return deny('이번 라운드에 이미 지명을 마친 팀입니다');
          curId = m.teamId;
        }
        if (role !== 'host' && teamId !== curId) return deny('지금은 당신 차례가 아닙니다');
        const p = this.S.pool.find(x => x.id === m.playerId);
        if (!p) return deny('없는 선수입니다');
        if (p.status === 'sold') return deny('이미 지명된 선수입니다');
        const t = this.team(curId);
        if (!t) return deny('팀을 찾을 수 없습니다');
        if (this.openSlots(t) <= 0) return deny('로스터가 이미 찼습니다');
        if (draftHas(d, 'tier')) {
          const b = gradeBand(p.grade);
          if (b < 0) return deny('클랜티어가 없는 선수는 클랜티어 균형 드래프트에서 지명할 수 없습니다');
          if (this.teamBands(t).has(b)) return deny(`${t.name}은 이미 클랜티어 ${b + 1}을 채웠습니다`);
        }
        const ba = manual ? null : this.bandAllowFor(t);
        if (ba && !ba.ids.includes(p.id)) {
          return deny(ba.forced
            ? `목표 범위(${d.band.lo}~${d.band.hi}점)를 모든 팀이 지킬 수 있는 선수가 없어, 팀 간 차이가 가장 작아지는 선수만 지명할 수 있습니다`
            : `${p.name}을 지명하면 모든 팀이 목표 범위(${d.band.lo}~${d.band.hi}점) 안에 들어올 수 없습니다`);
        }
        await this.snapshot();
        if (manual) {
          // 남은 팀들의 상대 순서는 그대로 두고 고른 팀만 지금 자리로 옮깁니다.
          d.seq.splice(d.seq.indexOf(t.id, d.ptr), 1);
          d.seq.splice(d.ptr, 0, t.id);
        }
        p.status = 'sold'; p.teamId = t.id; p.price = 0;
        t.players.push({ name: p.name, line: p.line, price: 0, grade: p.grade });   // grade: 팀 명단에 클랜티어 표기용
        this.S.log.unshift(manual ? { kind: 'pick', player: p.name, team: t.name, manual: true }
          : { kind: 'pick', player: p.name, team: t.name });
        this.S.log = this.S.log.slice(0, 60);
        d.ptr++;
        // 점수 드래프트: 한 라운드가 끝나면 바뀐 총점으로 다음 라운드를 엽니다.
        // 동점이 있으면 seq를 늘리지 않고 d.tie를 세워 진행자 정리를 기다립니다.
        let tie = false;
        if (draftHas(d, 'score') && d.ptr === d.seq.length && d.seq.length < this.totalPicks()) {
          tie = this.openScoreRound();
        }
        if (d.ptr >= this.totalPicks() || this.allFull() || !this.remaining().length) { this.S.phase = 'done'; this.S.deadline = null; }
        else if (!tie) { this.S.deadline = Date.now() + this.S.clock * 1000; }
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'pick', player: p.name, team: t.name, manual } });
      }
      case 'tiebreak': {
        // 총점 동점 정리. 진행자가 주사위를 굴리거나(mode:'roll') 우선순위를 직접 지정합니다(order).
        if (hostOnly()) return;
        if (this.S.mode !== 'draft') return deny('드래프트 방이 아닙니다');
        const d = this.S.draft;
        if (!d || !d.tie) return deny('정리할 동점이 없습니다');
        await this.snapshot();   // 주사위 결과도 되돌릴 수 있게
        // m.order는 '먼저 뽑게 할 팀'을 앞에서부터 적은 목록(일부만 적어도 됩니다).
        // 지정된 팀을 앞에 두고, 남은 팀은 주사위로 정합니다 → 항상 순서가 확정됩니다.
        const pref = Array.isArray(m.order) ? m.order : [];
        let base = d.baseOrder.slice(), rolled = false;
        // 정리 결과를 남겨 전원 화면에 '주사위 87 > 42' 형태로 보여줍니다.
        const result = { round: d.tie.round, groups: [] };
        for (const g of d.tie.groups) {
          const head = [...new Set(pref.filter(x => g.ids.includes(x)))];
          const rest = g.ids.filter(x => !head.includes(x));
          const diced = rest.length > 1 ? rollDice(rest) : rest.map(id => ({ id, v: null, by: 'only' }));
          if (rest.length > 1) rolled = true;
          const order = head.map(id => ({ id, v: null, by: 'host' })).concat(diced);
          result.groups.push({ total: g.total, order });
          base = reprioritize(base, g.ids, order.map(o => o.id));
        }
        d.baseOrder = base;
        // 결과는 상태에 저장하지 않습니다 — 이벤트(플래시)와 진행 기록(S.log)이 이미 전달하며,
        // 상태에 남기면 이후 모든 브로드캐스트·저장에 죽은 데이터가 실려 다닙니다.
        d.tie = null;
        // 굴린 값·정한 순서는 상시 UI가 아니라 진행 기록에 남깁니다(나중에 온 사람도 확인 가능).
        for (const g of result.groups.slice().reverse()) {
          this.S.log.unshift({
            kind: 'roll', total: g.total,
            order: g.order.map(o => ({ n: (this.team(o.id) || {}).leader || o.id, v: o.v, by: o.by }))
          });
        }
        this.S.log = this.S.log.slice(0, 60);
        d.seq.push(...this.nextRoundOrder());
        this.S.deadline = Date.now() + this.S.clock * 1000;
        await this.armExpiry();
        await this.save();
        return this.broadcast({ event: { kind: 'tiebreak', rolled, roll: result } });
      }
      case 'bracket': {
        // 대진 추첨: 팀 구성이 끝난 뒤 진행자가 1:1 대진을 만듭니다.
        //   mode 'random'(기본): 무작위. 홀수 팀이면 마지막 팀 부전승.
        //   mode 'score': 클랜점수 드래프트에서만. 총점 순으로 세워 이웃끼리 붙입니다(점수 비슷한 팀끼리).
        if (hostOnly()) return;
        if (this.S.phase !== 'done') return deny('팀 구성이 끝난 뒤에만 대진을 추첨할 수 있습니다');
        const byScore = m.mode === 'score';
        if (byScore && !(this.S.mode === 'draft' && draftHas(this.S.draft, 'score')))
          return deny('점수 비슷한 팀끼리 대진은 클랜점수 드래프트에서만 쓸 수 있습니다');
        await this.snapshot();   // 재추첨을 '되돌리기'로 복구할 수 있게
        // 총점이 같은 팀끼리는 먼저 섞어 두어, 다시 추첨하면 동점 팀의 짝이 바뀔 수 있게 합니다.
        // 홀수 팀이면 두 방식 모두 부전승 팀은 무작위입니다(섞인 목록의 마지막 팀).
        let ids = shuffled(this.S.teams.map(t => t.id)), bye = null;
        if (ids.length % 2) bye = ids.pop();
        if (byScore) {
          const tot = scoreTotals(this.S.teams, this.S.pool);
          ids.sort((a, b) => tot.get(b) - tot.get(a));
        }
        const pairs = [];
        for (let i = 0; i + 1 < ids.length; i += 2) pairs.push([ids[i], ids[i + 1]]);
        this.S.bracket = { pairs, bye, mode: byScore ? 'score' : 'random', at: Date.now() };
        await this.save();
        return this.broadcast({ event: { kind: 'bracket' } });
      }
    }
  }

  /** 다음 매물 후보 목록(현재 순서 규칙대로). 진행자 지정(id)이 없을 때 사용. */
  upcoming() {
    const byId = new Map(this.S.pool.map(p => [p.id, p]));
    const waiting = st => (this.S.order || this.S.pool.map(p => p.id))
      .map(id => byId.get(id)).filter(p => p && p.status === st);
    // 'wait'가 남아 있으면 그것들, 아니면 유찰('pass') 재상정.
    return waiting('wait').length ? waiting('wait') : waiting('pass');
  }

  async openLot(id) {
    if (this.allFull()) return this.broadcast({ event: { kind: 'done' } });
    let pick;
    if (id) {
      pick = this.S.pool.find(p => p.id === id && p.status !== 'sold');
    } else {
      const box = this.upcoming();
      // 추첨 순서면 목록의 맨 앞(확정 순서), 무작위면 그 중 임의.
      pick = this.S.orderMode === 'draw'
        ? box[0]
        : box[Math.floor(Math.random() * box.length)];
    }
    if (!pick) return this.broadcast({ event: { kind: 'done' } });

    await this.snapshot();
    this.S.current = pick.id;
    this.S.bid = null;
    this.S.pausedLeft = null;
    this.S.phase = 'live';
    this.S.deadline = Date.now() + this.S.clock * 1000;
    await this.ctx.storage.setAlarm(this.S.deadline);
    await this.save();
    this.broadcast({ event: { kind: 'lot', player: pick.name } });
  }

  /** 낙찰 또는 유찰 확정 */
  async finalize(forcePass = false) {
    const p = this.S.pool.find(x => x.id === this.S.current);
    if (!p) {
      // 방어적 처리: current가 가리키는 선수가 없어도 알람은 다시 무장해야
      // 14일 자동 삭제가 유실되지 않습니다.
      this.S.current = null; this.S.bid = null;
      this.S.deadline = null; this.S.pausedLeft = null;
      await this.armExpiry();
      await this.save();
      return;
    }
    let event;

    if (!forcePass && this.S.bid) {
      const t = this.team(this.S.bid.teamId);
      const amount = this.S.bid.amount;
      t.points -= amount;
      t.players.push({ name: p.name, line: p.line, price: amount });
      p.status = 'sold'; p.teamId = t.id; p.price = amount;
      this.S.log.unshift({ kind: 'sold', player: p.name, team: t.name, price: amount });
      event = { kind: 'sold', player: p.name, team: t.name, price: amount };
    } else {
      p.status = 'pass';
      this.S.log.unshift({ kind: 'pass', player: p.name });
      event = { kind: 'pass', player: p.name };
    }

    this.S.log = this.S.log.slice(0, 60);
    this.S.current = null;
    this.S.bid = null;
    this.S.deadline = null;
    this.S.pausedLeft = null;
    if (this.allFull() || !this.remaining().length) this.S.phase = 'done';
    await this.armExpiry();
    await this.save();
    this.broadcast({ event });
  }

  /** 알람은 두 가지 몫을 겸합니다: 입찰 제한 시간 만료와 방 보관 기간(14일) 만료 */
  async alarm() {
    await this.load();
    if (!this.S) return;
    if (Date.now() >= this.expireAt()) return this.selfDestruct();
    if (!this.S.current) return this.armExpiry();
    if (this.S.deadline && Date.now() < this.S.deadline - 500) {
      return this.ctx.storage.setAlarm(this.S.deadline); // 입찰로 연장된 경우
    }
    await this.finalize();
  }

  async webSocketClose(ws, code, reason, wasClean) {
    try { ws.close(code, reason); } catch { /* 이미 닫힘 */ }
    // load() 없이 태그만 읽습니다 — 끊길 때마다 상태를 통째로 읽어오지 않기 위해서입니다.
    this.pushPresence(ws);
  }
  async webSocketError(ws) {
    // 소켓 정리는 Hibernation이 하지만, 접속 현황은 알려주지 않으면 아무도 모릅니다.
    // 노트북 잠자기·와이파이 끊김은 close가 아니라 이쪽으로 옵니다.
    this.pushPresence(ws);
  }
}


/* ══════════════════════════════════════════════════════
   경매방 목록. Durable Object는 이름으로만 접근할 수 있고
   목록 조회 API가 없어서, 만든 방을 여기에 따로 적어둡니다.
   ══════════════════════════════════════════════════════ */
export class Registry {
  constructor(ctx) { this.ctx = ctx; }

  /* ── 랜랜내 챔피언 데이터 ──
     'rrdata'  마지막으로 성공한 데이터(없으면 배포에 든 기본값을 씀)
     'rrmeta'  마지막 시도 기록 { at, by: 'auto'|'manual'|'upload'|'reset', ok, msg, patch }
     알람      다음 자동 갱신 시각. 2주마다, 실패하면 하루 뒤 다시. Registry의 알람은 이것 하나뿐입니다. */
  async rrArm() {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + RR_REFRESH);
  }
  async rrSave(data, by) {
    const meta = { at: Date.now(), by, ok: true, patch: data.patch };
    await this.ctx.storage.put({ rrdata: data, rrmeta: meta });
    await this.ctx.storage.setAlarm(Date.now() + RR_REFRESH);   // 성공하면 다음 자동 갱신은 2주 뒤
    return meta;
  }
  async rrFail(msg, by) {
    const meta = { at: Date.now(), by, ok: false, msg: String(msg).slice(0, 200) };
    await this.ctx.storage.put('rrmeta', meta);
    return meta;
  }
  // 갱신은 외부 요청을 기다리는 동안 다른 요청이 끼어들 수 있습니다. 그 사이 '기본값으로'·파일 올리기가
  // 끝나면 늦게 끝난 갱신이 덮어쓰므로, 갱신 중에는 다른 데이터 변경과 두 번째 갱신을 받지 않습니다.
  async rrRefresh(by) {
    if (this.rrBusy) return { at: Date.now(), by, ok: false, msg: '이미 갱신하는 중입니다', busy: true };
    this.rrBusy = true;
    try { return await this.rrSave(await buildRandpickData(), by); }
    catch (e) { return this.rrFail(e && e.message || '알 수 없는 오류', by); }
    finally { this.rrBusy = false; }
  }
  async alarm() {
    const meta = await this.rrRefresh('auto');
    if (!meta.ok) await this.ctx.storage.setAlarm(Date.now() + RR_RETRY);
  }

  // storage.delete(키 배열)은 한 번에 128개까지만 받습니다. 넘으면 예외가 나므로 나눠 지웁니다.
  async sweep(keys) {
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;

    if (path === '/rr-data') {
      await this.rrArm();
      return json((await this.ctx.storage.get('rrdata')) || RR_DEFAULT);
    }
    if (path === '/rr-status') {
      await this.rrArm();
      const [d, meta, next] = await Promise.all([
        this.ctx.storage.get('rrdata'), this.ctx.storage.get('rrmeta'), this.ctx.storage.getAlarm()
      ]);
      const sum = x => ({
        patch: x.patch, updated: x.updated, ddragon: x.ddragon,
        base: RR_LANES.map(l => x.lanes[l].filter(c => c[1] >= 0.5).length),
        meta: RR_LANES.map(l => x.lanes[l].filter(c => c[1] >= 1).length)
      });
      return json({ using: d ? 'stored' : 'default', current: sum(d || RR_DEFAULT), def: sum(RR_DEFAULT), last: meta || null, next });
    }
    if (path === '/rr-refresh') {
      const meta = await this.rrRefresh('manual');
      return meta.ok ? json(meta) : json({ ...meta, error: meta.msg }, meta.busy ? 409 : 502);
    }
    if ((path === '/rr-upload' || path === '/rr-reset') && this.rrBusy) {
      return json({ error: '챔피언 데이터를 갱신하는 중입니다. 잠시 후 다시 시도해주세요' }, 409);
    }
    if (path === '/rr-upload') {
      let data; try { data = JSON.parse(await req.text()); } catch { return json({ error: 'JSON 파일이 아닙니다' }, 400); }
      const err = checkRandpickData(data);
      if (err) { await this.rrFail('파일 올리기: ' + err, 'upload'); return json({ error: err }, 400); }
      return json(await this.rrSave(data, 'upload'));
    }
    if (path === '/rr-reset') {
      await this.ctx.storage.delete('rrdata');
      const meta = { at: Date.now(), by: 'reset', ok: true, patch: RR_DEFAULT.patch };
      await this.ctx.storage.put('rrmeta', meta);
      return json(meta);
    }

    if (path === '/list') {
      const rooms = (await this.ctx.storage.get('rooms')) || [];
      // 14일이 지난 방은 DO가 스스로 삭제하므로 목록에서도 걷어냅니다.
      const live = rooms.filter(r => Date.now() - r.createdAt < ROOM_TTL);
      if (live.length !== rooms.length) await this.ctx.storage.put('rooms', live);
      return json(live.slice().sort((a, b) => b.createdAt - a.createdAt));
    }
    // 요청 본문을 먼저 읽습니다. 목록을 읽은 뒤 본문을 기다리면 그 사이 다른 /add가 끼어들어
    // 같은 옛 목록을 덮어써 방 하나가 빠질 수 있습니다(저장소 읽기·쓰기 사이에는 다른 대기를 두지 않음).
    if (path === '/add') {
      const r = await req.json();
      const rooms = (await this.ctx.storage.get('rooms')) || [];
      // group: 만든 사람이 적은 그룹(선택), by: 만든 곳 표시(sourceTag) 또는 'admin'
      const rec = { code: r.code, title: r.title, createdAt: r.createdAt, group: r.group || '', by: r.by || '' };
      const next = [rec, ...rooms.filter(x => x.code !== r.code)].slice(0, REGISTRY_MAX);
      await this.ctx.storage.put('rooms', next);
      return json({ ok: true });
    }
    /* 로그인 시도 제한: 10분 안에 8회 실패하면 10분 잠급니다. */
    if (path === '/login-try' || path === '/login-ok') {
      const { ip } = await req.json();
      const key = 'ip:' + ip;
      const now = Date.now();

      if (path === '/login-ok') { await this.ctx.storage.delete(key); return json({ ok: true }); }

      const rec = (await this.ctx.storage.get(key)) || { fails: 0, until: 0, at: 0 };
      if (rec.until > now) return json({ locked: true, wait: Math.ceil((rec.until - now) / 1000) });
      const fails = (now - (rec.at || 0) > 600e3 ? 0 : rec.fails) + 1;
      const until = fails >= 8 ? now + 600e3 : 0;
      await this.ctx.storage.put(key, { fails, at: now, until });

      // 오래된 실패 기록을 청소해 무한 누적을 막습니다. 로그인은 드물어 비용은 무시할 수준.
      const all = await this.ctx.storage.list({ prefix: 'ip:' });
      const dead = [];
      for (const [k, v] of all) {
        if (k !== key && v && v.until <= now && now - (v.at || 0) > 600e3) dead.push(k);
      }
      await this.sweep(dead);
      return json({ locked: false, fails });
    }

    if (path === '/remove') {
      const { code } = await req.json();
      const rooms = (await this.ctx.storage.get('rooms')) || [];
      await this.ctx.storage.put('rooms', rooms.filter(x => x.code !== code));
      return json({ ok: true });
    }

    // 방 설정 수정 시 목록의 제목·그룹만 갱신합니다(createdAt·by는 유지).
    if (path === '/retitle') {
      const { code, title, group } = await req.json();
      const rooms = (await this.ctx.storage.get('rooms')) || [];
      const rec = rooms.find(x => x.code === code);
      if (rec && title) {
        rec.title = title;
        if (typeof group === 'string') rec.group = group;
        await this.ctx.storage.put('rooms', rooms);
      }
      return json({ ok: true });
    }

    /* 방 생성 횟수 제한: IP마다 최근 24시간 안에 만든 시각을 적어두고 CREATE_MAX개를 넘으면 막습니다.
       Registry는 단일 스레드라 확인과 기록이 경합 없이 한 번에 처리됩니다. */
    if (path === '/create-try' || path === '/create-refund') {
      const { ip } = await req.json();
      const key = 'cr:' + ip;
      const now = Date.now();
      const recent = ((await this.ctx.storage.get(key)) || []).filter(t => now - t < CREATE_WINDOW);

      if (path === '/create-refund') {
        // 방 만들기에 실패했을 때 방금 쓴 한 번을 돌려줍니다.
        recent.pop();
        if (recent.length) await this.ctx.storage.put(key, recent); else await this.ctx.storage.delete(key);
        return json({ ok: true });
      }

      if (recent.length >= CREATE_MAX) {
        return json({ ok: false, wait: recent[0] + CREATE_WINDOW - now });
      }
      recent.push(now);
      await this.ctx.storage.put(key, recent);

      // 24시간이 지난 다른 IP의 기록을 청소해 무한 누적을 막습니다. 한 번에 최대 1000개만 훑습니다.
      try {
        const all = await this.ctx.storage.list({ prefix: 'cr:', limit: 1000 });
        const dead = [];
        for (const [k, v] of all) {
          if (k !== key && (!Array.isArray(v) || v.every(t => now - t >= CREATE_WINDOW))) dead.push(k);
        }
        await this.sweep(dead);
      } catch { /* 청소 실패는 다음 생성 때 다시 시도합니다 — 방 만들기는 막지 않습니다 */ }
      return json({ ok: true, left: CREATE_MAX - recent.length });
    }

    /* '내가 만든 방' 조회 제한: 한 곳에서 1분에 MY_CHECK_MAX번까지. 잠깐의 제한이라 저장소에 쓰지 않고
       메모리에만 둡니다(Registry가 잠들면 초기화되지만 그 정도는 괜찮습니다). */
    if (path === '/my-try') {
      const { ip } = await req.json();
      const now = Date.now();
      if (!this.myHits) this.myHits = new Map();
      const hits = (this.myHits.get(ip) || []).filter(t => now - t < 60e3);
      if (hits.length >= MY_CHECK_MAX) return json({ ok: false });
      hits.push(now); this.myHits.set(ip, hits);
      if (this.myHits.size > 5000) {
        for (const [k, v] of this.myHits) if (!v.length || now - v[v.length - 1] >= 60e3) this.myHits.delete(k);
      }
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }
}
