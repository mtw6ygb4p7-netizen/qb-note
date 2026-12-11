// 間違えた問題ノート（PC・iPad・iPhone 共通のアプリ。ホーム画面に置くと電波が無くても開ける）
// データの置き場所は1か所：GitHub の非公開リポジトリ qb-note-data（Anki でいう AnkiWeb の役）。
//   data.json          … 最新の問題と記録（PCの拡張機能 ghsync.js が、QBで記録した分と全端末の記録をまとめて置く）
//   records/<端末>.json … その端末で解いた記録（attempts）と操作（ops：タグ・削除・一覧に戻す）。端末ごとに1ファイルなので、書き込みがぶつからない
// どの端末も「data.json ＋ 全端末の records」を key でまとめて表示する（PCが止まっていても、iPad と iPhone の記録は互いに見える）。
// 食い違いの決め方（Anki と同じ考え方）：解いた記録は消さずに足すだけ（key で1つにまとまる）。タグなどは後から変えた方が勝つ（lib.js の QB.applyOps）。
// 同期できないときは、ファイルで受け渡しもできる（PCの tools/qb_mobile.py data で作った「iPad用データ」／「記録を書き出す」）。
// 出す日の計算は拡張機能と同じ lib.js（QB）を使う。
"use strict";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const jc = j => j === "×" ? "x" : j === "△" ? "t" : "o";
const ld = iso => QB.localDate(iso);
const today = () => QB.dayKey(new Date().toISOString());
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

// ---- 端末の保存（IndexedDB の kv に data・images・local・others・gh） ----
const idb = new Promise((ok, no) => {
  const r = indexedDB.open("qb-note", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("kv");
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function kvGet(k) {
  const db = await idb;
  return new Promise((ok, no) => { const r = db.transaction("kv").objectStore("kv").get(k); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
}
async function kvSet(entries) {
  const db = await idb;
  return new Promise((ok, no) => {
    const tx = db.transaction("kv", "readwrite"), st = tx.objectStore("kv");
    for (const [k, v] of Object.entries(entries)) st.put(v, k);
    tx.oncomplete = () => ok(); tx.onerror = () => no(tx.error);
  });
}

// data：{exportedAt, importedAt, items, examItems}（PCから来た問題と、そのときまでの記録）
// local：{attempts: [{qid, key, at, judge, src, chosen, result}], ops: [{key, qid, op, tags, at}], exported: [key], sentSig}（この端末の分）
// others：{<ファイル名>: {sha, attempts, ops}}（ほかの端末の分。records/ から受け取る）
let data = { items: {}, examItems: {} }, images = {}, local = { attempts: [], ops: [], exported: [] }, others = {}, ready = false;
// coach：PCの tools/coach.py が作る「今日のメニュー」（苦手単元・重点・ランキング）。同期で coach.json を受け取る
let coach = null;
const dev = () => String(gh.device || "app").split("-")[0];

function allItems() {
  const add = new Map(), ops = new Map();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const src of [...Object.values(others), local]) { // 自分の分を最後に（同じ key なら自分の判定が勝つ）
    for (const t of src.attempts || []) push(add, t.qid, t);
    for (const o of src.ops || []) push(ops, o.qid, o);
  }
  const out = [];
  for (const [store, exam] of [[data.items, false], [data.examItems, true]]) {
    for (const it of Object.values(store || {})) {
      let attempts = it.attempts || [];
      const extra = add.get(it.id);
      if (extra) {
        const m = new Map(attempts.map(t => [t.key, t]));
        for (const t of extra) m.set(t.key, { key: t.key, at: t.at, judge: t.judge, src: t.src, chosen: t.chosen, result: t.result, ...(t.free ? { free: true } : {}) });
        attempts = [...m.values()];
      }
      const got = QB.applyOps({ ...it, attempts }, ops.get(it.id));
      if (got) out.push({ ...got, exam });
    }
  }
  return out;
}

// ---- 一覧 ----
const TABS = ["coach", "due", "today", "subject", "exam", "date", "tag", "leech", "cleared", "rb"];
let tab = lsGet("qb_tab", "due");
if (!TABS.includes(tab)) tab = "due";
let curTag = lsGet("qb_tag", "");
// ×・△で分ける（2026-11-12〜。どのタブでも、1問ずつ解く・見出しから解く・この問題を解くもこの範囲だけ）。端末に覚える
let judgeSel = lsGet("qb_judge", "all");
if (!["all", "x", "t"].includes(judgeSel)) judgeSel = "all";
const JUDGE_NAME = { x: "×だけ", t: "△だけ" };
// その問題が×か△か：最後に間違えたときの判定（臨時の演習は数えない）。今日間違えたのタブは今日の判定（その日のいちばん悪い評価）
const judgeOf = r => tab === "today" && r.tw ? r.tw : r.d.lastMissJudge;
const judgeOk = (r, j = judgeSel) => j === "all" || judgeOf(r) === (j === "x" ? "×" : "△");
const setTab = t => { tab = t; lsSet("qb_tab", t); render(); };

const SORTS = { miss: (a, b) => b.d.miss - a.d.miss || (a.d.lastMissAt < b.d.lastMissAt ? 1 : -1),
                recent: (a, b) => a.d.lastMissAt < b.d.lastMissAt ? 1 : -1,
                first: (a, b) => (a.it.firstMissAt || "") < (b.it.firstMissAt || "") ? -1 : 1,
                // 解いた記録の集計（QB.stats。練習も含む）から並べる（2026-11-10〜）
                stale: (a, b) => (a.s.lastAt || "") < (b.s.lastAt || "") ? -1 : (a.s.lastAt || "") > (b.s.lastAt || "") ? 1 : 0,
                tri: (a, b) => b.s.tri - a.s.tri || b.s.triRun - a.s.triRun || b.s.x - a.s.x,
                x: (a, b) => b.s.x - a.s.x || b.s.tri - a.s.tri,
                triRun: (a, b) => b.s.triRun - a.s.triRun || b.s.missRun - a.s.missRun || b.s.tri - a.s.tri };
// 絞り込み（どのタブでも使える。1問ずつ解く・見出しから解くも絞り込んだ問題だけになる）
const STALE_DAYS = 14;
const FILTERS = { all: () => true,
                  triRun: r => r.s.triRun >= 2,           // いちばん新しい記録から△が2回以上続いている
                  missRun: r => r.s.missRun >= 2,         // ×か△が2回以上続いている
                  neverOk: r => r.s.neverOk,              // ○・◎になったことが一度も無い
                  stale: r => !r.s.lastAt || QB.diffDays(today(), QB.dayKey(r.s.lastAt)) >= STALE_DAYS, // 2週間以上解いていない
                  kw: r => (r.it.kw || []).length > 0 };  // 苦手キーワード付き（赤い印「🔑要注意」）
// 国試の回（114A91 → 114）。QBオリジナルなど回の無い問題は ""
// 回の番号。追試は QB の exam_version が「1031」（103＋追試の1）、問題番号が「103追A17」の形なので「103追」にする
const examNo = it => { const ev = String(it.examVersion || ""), m = String(it.label || "").match(/^改?(\d{2,3})(追)?[A-Z]/) || [];
  const v = Number(/^\d{4}$/.test(ev) ? ev.slice(0, 3) : ev || m[1]), tsui = /^\d{3}1$/.test(ev) || (!ev && m[2]);
  return v >= 80 && v <= 130 ? String(v) + (tsui ? "追" : "") : ""; };
// 回の並び（新しい回から。同じ回は本試験→追試）
const examOrd = k => parseInt(k, 10) * 2 - (k.endsWith("追") ? 1 : 0) || 0;
// タブごとの問題（今日の復習・総復習・今日間違えた・克服済みは拡張機能のルールと同じ分け方）
const pickTab = (t, all, day) =>
  // 総復習＝今朝の時点で出す日が来ていた問題。今日もう解いた問題（×・△でも）は「済み」で、今日はもう出さない（問題演習なので1日1回。
  // 同じ日に解き直させる「今日の復習」は2026-11-10にやめた。間違えた問題は、はしごで次の日以降に出る）
  t === "due" ? all.filter(r => r.d.inToday)
  : t === "cleared" ? all.filter(r => r.d.cleared)
  : t === "tag" ? all.filter(r => curTag && (r.it.tags || []).includes(curTag))
  // 苦手＝×・△にした日数が QB.LEECH 日に達した問題（克服したものは克服済みへ）
  : t === "leech" ? all.filter(r => r.d.leech && !r.d.cleared)
  // 科目別＝QBの科目別（分野別）から解いた問題だけ。年度別＝QBの回数別から解いた、科目別に無い問題だけ（拡張機能の分け方と同じ）
  : t === "subject" ? all.filter(r => !r.d.cleared && !r.it.exam)
  : t === "exam" ? all.filter(r => !r.d.cleared && r.it.exam)
  : t === "date" ? all.filter(r => !r.d.cleared)
  // 今日間違えた：今日×・△にした問題。総復習でも、QBでも、臨時の演習（科目別などから解いた分）でも入れる（2026-11-12〜）。
  // 復習の予定（はしご・間違い回数・苦手）に効くのは今までどおり、臨時の演習ではない記録だけ（QB.derive は変えていない）
  : all.filter(r => !r.d.cleared && r.tw);
const tabName = t => ({ coach: "メニュー", due: "総復習", today: "今日間違えた", subject: "科目別", exam: "年度別", date: "日付別", tag: "タグ「" + curTag + "」", leech: "苦手", cleared: "克服済み" }[t] || "");

const subNo = it => Number((String(it.label || "").match(/(\d+)$/) || [])[1] || 0);
// 今日の復習が済んだか：今日×・△になった問題を、そのあとアプリで解き直した（臨時の演習の記録がある）。
// 復習の予定（はしご）は変えない。今日の復習の残りの数を減らし、一覧の後ろに回すためだけに使う
const revDone = (d, miss) => !!miss && d.attempts.some(t => t.free && t.judge && QB.dayKey(t.at) === today() && t.at > miss.at);
// 今日の×・△（練習も含む）：いちばん悪い判定 tw と、最後に間違えた記録 last
function todayMiss(d) {
  const day = today(), list = d.attempts.filter(t => QB.isMiss(t.judge) && QB.dayKey(t.at) === day);
  return { tw: list.length ? (list.some(t => t.judge === "×") ? "×" : "△") : null, last: list[list.length - 1] || null };
}
const revTab = () => tab === "today";
// 今日間違えた：QBで間違えたか（総復習で間違えたものと分ける。2026-11-10〜）。
// QBの記録（拡張機能が画面・取り込みで記録した分）には src が無い。アプリで解いた記録には src（端末名）がある
// kind：qb＝QBで間違えた／app＝このアプリの演習（総復習・練習）で間違えた（QBの記録には src が無い）
const missTodayBy = (d, kind) => d.attempts.some(t => QB.isMiss(t.judge) && QB.dayKey(t.at) === today() && !!t.src === (kind === "app"));
// 演習の進み具合を問題数で数える（連問は1ページに小問が複数）：{from, to, total}。古い演習で cnt が無いときは1ページ＝1問
function qPos(s, pos) {
  if (!s.cnt) { // 問題数を覚えていない古い演習：今のデータから、まだ解く問題（間違いが残る小問）の数を数えて保存する
    const { byKey } = view(), dn = s.done || [];
    s.cnt = Object.fromEntries(s.keys.map(k => [k, (byKey.get(k) || []).filter(m => m.d.miss > 0 && !dn.includes(m.it.id)).length || 1]));
    saveSes();
  }
  const c = k => (s.cnt && s.cnt[k]) || 1;
  const before = s.keys.slice(0, pos).reduce((a, k) => a + c(k), 0);
  const total = s.keys.reduce((a, k) => a + c(k), 0);
  const n = s.keys[pos] !== undefined ? c(s.keys[pos]) : 1;
  return { from: before + 1, to: before + n, total };
}
const qPosText = (s, pos) => { const q = qPos(s, pos); return `${q.from}${q.to > q.from ? "〜" + q.to : ""} / ${q.total}`; };
const pageRevDone =p => p.picked.every(r => r.rv);
function view() {
  const every = allItems().map(it => { const d = QB.derive(it), tm = todayMiss(d); return { it, d, s: QB.stats(d.attempts), tw: tm.tw, rv: revDone(d, tm.last) }; });
  // 連問のまとまり（○の小問＝companion も含む）
  const byKey = new Map();
  for (const r of every) { const k = QB.seriesKey(r.it); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(r); }
  for (const g of byKey.values()) g.sort((a, b) => subNo(a.it) - subNo(b.it));
  const all = every.filter(r => r.d.miss > 0);
  let pick = pickTab(tab, all, ld(new Date().toISOString())).filter(FILTERS[$("filter").value] || FILTERS.all);
  const src = $("todaySrc").value; // qb：QBで間違えた問題だけ／app：QBを除く（このアプリの演習で間違えた問題）／all：すべて
  if (tab === "today" && src !== "all") pick = pick.filter(r => missTodayBy(r.d, src)); // 1問ずつ解く・見出しから解くも、この範囲だけ
  const base = pick; // ×・△で分ける前（切り替えの数を出す用）
  pick = pick.filter(r => judgeOk(r));
  // 総復習の並び：まだ解いていない → 遅れが長い → 直近が× → 必修
  if (tab === "due") pick.sort((a, b) => a.d.doneToday - b.d.doneToday || (a.d.dueBefore < b.d.dueBefore ? -1 : a.d.dueBefore > b.d.dueBefore ? 1 : 0)
    || (b.d.lastMissJudge === "×") - (a.d.lastMissJudge === "×") || !!b.it.required - !!a.it.required);
  else pick.sort((a, b) => (revTab() ? a.rv - b.rv : 0) || SORTS[$("sort").value](a, b)); // 今日の復習：済んだ問題は後ろへ
  return { all, pick, base, byKey };
}
// 一覧の問題 → ページ（連問は1ページにまとめる。小問は全部入れる）
function pagesOf(rows, byKey) {
  const seen = new Map(), pages = [];
  for (const r of rows) {
    const k = QB.seriesKey(r.it);
    if (seen.has(k)) { seen.get(k).picked.push(r); continue; }
    const p = { key: k, lead: r, picked: [r], members: byKey.get(k) || [r] };
    seen.set(k, p); pages.push(p);
  }
  return pages;
}
const pageLabel = p => p.members.length > 1
  ? p.members[0].it.label + "〜" + String(p.members[p.members.length - 1].it.label).replace(/^.*?(\d+)$/, "$1") : p.lead.it.label;
const tagsOfPage = p => [...new Set(p.members.flatMap(m => m.it.tags || []))];

function imgTags(list) {
  return (list || []).map(u => images[u] ? `<img class="qimg" src="${esc(images[u])}" alt="">`
    : navigator.onLine ? `<img class="qimg" src="${esc(u)}" alt="">` : `<div class="noimg">（画像はオフラインでは表示できません）</div>`).join("");
}
function badges(d) {
  if (d.cleared) return '<span class="pill prog">克服</span>';
  return (d.doneToday ? `<span class="pill done">今日 ${esc(d.todayFirst)}</span>` : "")
    + `<span class="pill prog">段階 ${Math.max(d.step, 0) + 1}/${QB.LADDER.length}</span>`
    + (d.due ? `<span class="pill ${d.due < today() ? "late" : "due"}">次 ${esc(QB.dueText(d.due))}</span>` : "");
}
const leechPill = d => d.leech ? `<span class="pill leech" title="×・△にした日が${d.missDays}日">苦手</span>` : "";
// 解いた記録の集計（練習も含む）：最後に解いた日・×△の回数・△の続き
const statText = s => !s.total ? "" : `<span class="stat" title="練習も含めた、これまでの記録（${s.total}回）">最後に解いた ${ld(s.lastAt)}・×${s.x} △${s.tri} ○${s.ok}${s.triRun >= 2 ? `・△が${s.triRun}回続いている` : s.missRun >= 2 ? `・×△が${s.missRun}回続いている` : ""}${s.neverOk ? "・まだ○なし" : ""}</span>`;
const statusPills = r => r.d.miss > 0 ? `${leechPill(r.d)}<span class="pill miss">${r.d.miss}回間違い</span>${badges(r.d)}${statText(r.s)}` : '<span class="pill ok">○ QBで正解</span>';
const tagChips = tags => tags.map(t => `<span class="chip">#${esc(t)}</span>`).join("");
// 苦手キーワード（答え合わせのあとに登録。連問は全部の小問に付く）
const kwOfPage = p => [...new Set(p.members.flatMap(m => m.it.kw || []))];
const kwChips = kws => kws.map(k => `<span class="chip kw">🔑${esc(k)}</span>`).join("");
// レビューブック（RB）のページ（2026-12-08〜）：PCの tools/coach.py が問題文・解説から推定したページ（coach.json の rbmap）と、
// 苦手キーワードのページ（coach.json の keywords）。どの端末でも番号を出し、PCのEdge（拡張機能あり）では押すと
// RB自動表示（Ankiと同じ専用ウィンドウ。tools/rb_live.py）にそのページを出す。RBの画像はアプリに置かない（Webに出さない）
function rbRefs(it) {
  const est = ((coach && coach.rbmap) || {})[it.id] || [];
  const kwm = new Map(((coach && coach.keywords) || []).map(k => [k.w, k.rb]));
  const kw = (it.kw || []).map(k => [k, kwm.get(k) || ""]).filter(x => x[1]);
  return { est, kw };
}
function rbLine(it) {
  const { est, kw } = rbRefs(it);
  if (!est.length && !kw.length) return "";
  const can = ext || rbRemote();
  const b = (ref, extra) => can ? `<button class="rbref" data-rb="${esc(ref)}" data-q="${esc(it.id)}"${extra || ""} title="PCのRB自動表示でこのページを開く">📖 ${esc(ref)}</button>` : `<b>${esc(ref)}</b>`;
  return `<div class="rbline"><span class="lbl">レビューブック</span>${kw.map(([k, r]) => `🔑${esc(k)} ${b(r, ' data-kw="1"')}`).join(" ")}
    ${est.length ? `<span class="note">推定</span> ${est.map(r => b(r)).join(" ")}` : ""}${can ? "" : '<span class="note">（PCでは押すとページが開きます）</span>'}</div>`;
}
async function rbShow(it, ref) {
  // 拡張機能の無い端末（iPad・iPhone）：GitHub 経由でPCのRB自動表示に出す（下の「📖RB」タブと同じ道）
  if (!ext) return rbPhoneShow(ref, `${it.label || ""} ${String(it.text || "").slice(0, 120)}`.trim());
  const { est, kw } = rbRefs(it);
  const refs = [ref, ...kw.map(x => x[1]), ...est].filter((r, i, a) => r && a.indexOf(r) === i);
  const ans = answersOf(it), ansText = (it.choices || []).filter(c => ans.includes(c.n)).map(c => c.n + " " + c.text).join("／");
  const q = new URLSearchParams({ ref: refs.join(","), label: it.label || "", q: String(it.text || "").slice(0, 400),
    a: "正解：" + (ansText || it.answer || "") + ((it.kw || []).length ? "　🔑" + it.kw.join("・") : ""), guessed: est.includes(ref) && !kw.some(x => x[1] === ref) ? "1" : "0" });
  const r = await extRequest("rbShow", { url: "http://127.0.0.1:8775/api/show?" + q }, 15000);
  toast(r.ok ? (r.opened ? `RB自動表示を開いて ${ref} を出します` : `RB自動表示に ${ref} を出しました`)
    : "RB自動表示が動いていません。デスクトップの「RB自動表示」を押してから、もう一度押してください", r.ok ? 2500 : 7000);
}
// ---- 📖RB タブ：スマホ・iPadからPCの「RB自動表示」にページを出す（2026-12-11〜）----
// 語を入れて「探す」→ rb/req-<端末>.json に置く → PCの表示サーバー（tools/rb_phone.py）が候補を rb/res-<端末>.json に返し、
// いちばん上のページをRB自動表示に出す → 候補のボタンを押すたびに、そのページを出す（何度でも）。通信はボタンを押したときだけ。
const rbRemote = () => !!(gh.token && gh.repo);
let rbp = lsGet("qb_rbp", { q: "", cands: [], shown: "", hist: [] }), rbMsg = "", rbBusy = false, rbReqSha = null, rbChain = Promise.resolve();
const RB_REF = /^([医基成老小母精在統社検A-Pa-p])\s*[-－ー‐]?\s*(\d{1,3})$/;
const rbSave = () => lsSet("qb_rbp", rbp);
const rbPaint = () => { if (tab === "rb" && !inPractice()) render(); };
function rbRelay(body) {
  // 1つずつ順に送る（PCは最新の1件ずつ読むので、続けて押しても取りこぼさないように）
  const p = rbChain.then(async () => {
    if (!rbRemote()) throw new Error("先に上の「同期の設定」で合鍵を保存してください");
    if (navigator.onLine === false) throw new Error("オフラインです");
    const id = Date.now() + "-" + Math.random().toString(36).slice(2, 7), path = `rb/req-${gh.device}.json`;
    const put = () => ghApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      message: "RB " + gh.device, ...(rbReqSha ? { sha: rbReqSha } : {}),
      content: b64(JSON.stringify({ ...body, id, at: Date.now(), device: gh.device })) }) });
    let r;
    try { r = await put(); } catch (e) { const cur = await ghApi(path); rbReqSha = cur && cur.sha; r = await put(); }
    rbReqSha = r && r.content && r.content.sha;
    for (const t0 = Date.now(); Date.now() - t0 < 25000;) {
      await new Promise(ok => setTimeout(ok, 1000));
      const res = await ghApi(`rb/res-${gh.device}.json`, { raw: true }).catch(() => null);
      const o = res && await res.json().catch(() => null);
      if (o && o.id === id) return o;
    }
    throw new Error("PCから返事がありません（PCの電源と、RB自動表示の表示サーバーが動いているか確かめてください）");
  });
  rbChain = p.catch(() => {});
  return p;
}
async function rbSearch(q) {
  q = q.trim();
  if (!q) return;
  const m = q.match(RB_REF);
  if (m) { const ref = (m[1].match(/[a-p]/) ? m[1].toUpperCase() : m[1]) + "-" + m[2]; return rbPhoneShow(ref, "📖 " + ref); }
  rbp.q = q; rbp.hist = [q, ...rbp.hist.filter(h => h !== q)].slice(0, 12); rbSave();
  rbBusy = true; rbMsg = `「${q}」をPCで探しています…`; rbPaint();
  try {
    const o = await rbRelay({ kind: "search", q });
    rbp.cands = o.cands || []; rbp.shown = o.shown || ""; rbp.last = q; rbSave();
    rbMsg = !o.ok ? "PCでエラー：" + (o.error || "") : rbp.cands.length ? `${rbp.cands.length}ページ見つかりました。${rbp.shown} をRB自動表示に出しました` : `「${q}」はRBの索引・目次・本文に見つかりませんでした（言い換えて試してください）`;
  } catch (e) { rbMsg = e.message; }
  rbBusy = false; rbPaint();
}
async function rbPhoneShow(ref, text) {
  rbMsg = `${ref} をPCに送っています…`; rbPaint();
  if (tab !== "rb") toast(`${ref} をPCのRB自動表示に送っています…`, 3000);
  try {
    const o = await rbRelay({ kind: "show", ref, q: rbp.last || "", ...(text ? { text } : {}) });
    if (o.ok) rbp.shown = ref, rbSave();
    rbMsg = o.ok ? `${ref} をRB自動表示に出しました` : "PCでエラー：" + (o.error || "");
  } catch (e) { rbMsg = e.message; }
  if (tab !== "rb") toast(rbMsg, 4000);
  rbPaint();
}
function rbView() {
  const c = rbp.cands || [];
  return `<div class="rbp">
    <form class="rbp-form" data-rbform><input id="rbQ" type="search" enterkeyhint="search" autocomplete="off" placeholder="調べたい語（例：育児時間、心不全 浮腫、社-72）" value="${esc(rbp.q)}">
      <button class="go"${rbBusy ? " disabled" : ""}>探す</button></form>
    <div class="note rbp-msg">${esc(rbMsg || (rbRemote() ? "語を入れて「探す」を押すと、PCのRB自動表示にいちばん合うページが出ます。下の候補を押すと、そのページに切り替わります（何度でも）。" : "先に上の「同期の設定」で合鍵を保存してください（PCとのやりとりに使います）。"))}</div>
    ${c.length ? `<div class="rbp-h">「${esc(rbp.last || "")}」の候補（押すとPCに出ます）</div><div class="rbp-list">${c.map(x => `<button class="rbp-c" data-rbp="${esc(x.ref)}" aria-pressed="${x.ref === rbp.shown}">
      <span class="ref">${esc(x.ref)}${x.ref === rbp.shown ? '<small>表示中</small>' : ""}</span><span class="wh">${esc(x.subj)}<br><b>${esc(x.where)}</b></span>
      <span class="why">${esc(x.why)}${x.snip ? "　" + esc(x.snip) : ""}</span></button>`).join("")}</div>` : ""}
    ${(rbp.hist || []).length ? `<div class="rbp-h">最近さがした語</div><div class="tags">${rbp.hist.map(h => `<button class="chip pick" data-rbh="${esc(h)}">${esc(h)}</button>`).join("")}</div>` : ""}
  </div>`;
}
$("list").addEventListener("submit", e => { if (!e.target.closest("[data-rbform]")) return; e.preventDefault(); $("rbQ").blur(); rbSearch($("rbQ").value); });
$("list").addEventListener("input", e => { if (e.target.id === "rbQ") rbp.q = e.target.value; });
$("list").addEventListener("click", e => {
  const c = e.target.closest("[data-rbp]"), h = e.target.closest("[data-rbh]");
  if (c) rbPhoneShow(c.dataset.rbp); else if (h) rbSearch(h.dataset.rbh);
});
// 赤い印：苦手キーワードの付いた問題は「🔑要注意」（メニューの単元・キーワードの演習では先に出す）
const kwRed = p => kwOfPage(p).length ? '<span class="pill kwred" title="苦手キーワードの付いた問題">🔑要注意</span>' : "";
// 連問の小問の文。以前の記録（114A91）は小問の文の代わりに前文が入っているので、その旨を出す（PCの取り込みで読み直すと直る）
const subBody = (it, series) => { if (!series) return it.text; const x = QB.splitText(it.text);
  return x.body.trim() === x.pre.trim() ? "（この小問の文がまだ正しく取れていません。PCの拡張機能が次の取り込みでQBから読み直します）" : x.body; };
const answersOf = it => String(it.answer || "").split(/[,、\s]+/).filter(Boolean);

// 一覧のカード（連問は前文1回＋小問ごと）
function card(p) {
  const series = p.members.length > 1;
  const pre = series ? QB.splitText(p.members[0].it.text).pre : "";
  const pim = QB.pageImages(p.members); // 前文の画像・小問ごとの画像・解説の画像
  const subs = p.members.map((m, i) => {
    const { it, d } = m, ans = answersOf(it);
    const ch = (it.choices || []).map(c => `<div class="choice${ans.includes(c.n) ? " ans" : ""}">${esc(c.n)}　${esc(c.text)}${ans.includes(c.n) ? "　← 正解" : ""}</div>`).join("");
    // 臨時の演習（free）は「練習」と付けて薄く出す（復習の予定には数えていない）
    const h = d.attempts.filter(t => t.judge).map(t => `<span${t.free ? ' class="free" title="臨時の演習（復習の予定には数えない）"' : ""}>${ld(t.at)} <b class="${jc(t.judge)}">${esc(t.judge)}</b>${t.free ? "練習" : ""}</span>`).join("");
    const body = subBody(it, series);
    return `<div class="${series ? "subq" : ""}">${series ? `<div class="top"><span class="qid">${esc(it.label)}</span>${statusPills(m)}</div>` : ""}
      <div class="q">${esc(body)}</div>${imgTags(pim.sub[i])}
      <details><summary>選択肢・正解・解説</summary>${ch}<div class="exp">${esc(it.explanation)}</div>${!series || i === p.members.length - 1 ? imgTags(pim.exp) : ""}${rbLine(it)}</details>
      ${h ? `<div class="hist">${h}</div>` : ""}</div>`;
  }).join("");
  const lead = p.lead;
  return `<article class="item" data-key="${esc(p.key)}"><div class="top"><span class="qid">${esc(pageLabel(p))}</span>
    ${kwRed(p)}${revTab() && pageRevDone(p) ? '<span class="pill done">今日の復習 済み</span>' : ""}${lead.it.required ? '<span class="pill due">必修</span>' : ""}${series ? '<span class="pill">連問</span>' : statusPills(lead)}
    ${series ? "" : `<span>最後に間違えた ${lead.d.lastMissAt ? ld(lead.d.lastMissAt) : "-"}</span>`}${tagChips(tagsOfPage(p))}${kwChips(kwOfPage(p))}</div>
    ${series ? `<div class="q">${esc(pre)}</div>` : ""}${imgTags(pim.pre)}${subs}
    <div class="acts"><button class="go" data-act="solve">この問題を解く</button><button data-act="del">削除</button>${p.members.some(m => m.d.cleared) ? '<button data-act="back">一覧に戻す</button>' : ""}${p.members.some(m => m.d.leech) ? '<button data-act="unleech">苦手から外す</button>' : ""}</div></article>`;
}

// まとめ方：科目別（QBの分野順 → 年度別 → 未分類）／回数別（新しい回から）／日付別（最後に間違えた日、新しい順）
let openGroups = new Set(lsGet("qb_open_groups", []));
// 見出し（科目・回・日付）の決め方。見出しから解くとき（startGroup）も同じ分け方を使う
const grpKeyOf = p => { const it = p.lead.it;
  return tab === "date" ? (p.lead.d.lastMissAt ? ld(p.lead.d.lastMissAt) : "-")
    : tab === "exam" ? "回" + (examNo(it) || "-")
    : it.exam ? "回" + (examNo(it) || "-")
    : (QB_SUBJECTS[it.subjectCode] ? it.subjectCode : ""); };
function grouped(pages) {
  const g = new Map(), byDate = tab === "date", byExam = tab === "exam";
  const keyOf = grpKeyOf;
  for (const p of pages) { const k = keyOf(p); if (!g.has(k)) g.set(k, []); g.get(k).push(p); }
  const keys = byDate ? [...g.keys()].sort().reverse()
    : [...QB_SUBJECT_ORDER.filter(k => g.has(k)), ...[...g.keys()].filter(k => k.startsWith("回")).sort((a, b) => examOrd(b.slice(1)) - examOrd(a.slice(1))), ...(g.has("") ? [""] : [])];
  const label = k => byDate ? k : k.startsWith("回") ? (byExam ? "" : "年度別 ") + (k.endsWith("追") ? "第" + k.slice(1, -1) + "回（追試）" : "第" + k.slice(1) + "回") : QB.subjectLabel(k);
  const one = keys.length === 1;
  return keys.map(k => { const gk = tab + ":" + k, n = g.get(k).reduce((s, p) => s + p.picked.length, 0);
    // 見出しの「この中を解く」：その見出しの問題だけで臨時の演習（総復習のタブでは総復習として数える）
    // 今日の復習・今日間違えた：まだ復習していない数（残り）も出す
    // 総復習：今日まだ解いていない数（見出しの中だけ解いても、その分だけ減る）
    const rest = g.get(k).reduce((s, p) => s + p.picked.filter(r => tab === "due" ? !r.d.doneToday : !r.rv).length, 0);
    const cnt = revTab() || tab === "due" ? (rest ? `残り${rest}／${n}問` : `${n}問・済み`) : `${n}問`;
    return `<details class="grp" data-gk="${esc(gk)}"${one || openGroups.has(gk) ? " open" : ""}><summary class="subj">${esc(label(k))}<span>${cnt}</span>`
      + `<button class="grpgo" data-grp="${esc(k)}" data-gname="${esc(label(k))}">この中を解く</button></summary>`
      + g.get(k).map(card).join("") + `</details>`; }).join("");
}

const sigOf = () => JSON.stringify([local.attempts, local.ops]);
function syncLines() {
  const n = Object.keys(data.items || {}).length + Object.keys(data.examItems || {}).length;
  $("dataLine").textContent = !ready ? "読み込み中…" : data.exportedAt
    ? `問題データ：${new Date(data.exportedAt).toLocaleString("ja-JP")} にPCで作成（${n}問）` + (navigator.onLine === false ? "・オフライン" : "")
    : "問題データがまだありません。「同期する」を押してください。";
  const ex = new Set(local.exported), notYet = local.attempts.filter(t => !ex.has(t.key)).length + local.ops.filter(o => !ex.has(o.key)).length;
  $("recLine").innerHTML = notYet ? `<span class="pend">まだ同期していない記録 ${notYet}件</span>（「同期する」で送ります）`
    : local.dirty ? '<span class="pend">まだ同期していない変更があります</span>' : "";
  // 通信は自動では行わない（「同期する」を押したときだけ）。最後に同期した時刻を出す
  const at = gh.syncAt || gh.recvAt || gh.lastAt;
  $("syncLine").textContent = syncing ? syncing
    : !gh.token ? "同期の設定がまだです（下の「同期の設定」）"
    : "最後に同期：" + (at ? new Date(at).toLocaleString("ja-JP") + (gh.syncError ? "（失敗：" + gh.syncError + "）" : "") : "まだ");
}

function renderTagBar(all) {
  const bar = $("tagBar");
  if (tab !== "tag") { bar.hidden = true; return; }
  const count = new Map();
  for (const r of all) for (const t of r.it.tags || []) count.set(t, (count.get(t) || 0) + 1);
  if (curTag && !count.has(curTag)) curTag = "";
  if (!curTag && count.size) { curTag = [...count.keys()].sort()[0]; lsSet("qb_tag", curTag); }
  bar.hidden = false;
  bar.innerHTML = count.size ? [...count].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([t, n]) =>
    `<button class="chip pick" data-tag="${esc(t)}" aria-pressed="${t === curTag}">#${esc(t)} <small>${n}</small></button>`).join("")
    : '<span class="note">タグはまだありません。1問ずつ解く画面で付けられます。</span>';
}

function render() {
  syncLines();
  renderResume();
  let v = view();
  renderTagBar(v.all); // タグの表示では、選んでいるタグが決まってから一覧を作り直す
  if (tab === "tag") v = view();
  const { all, pick: picked, base, byKey } = v;
  const day = today();
  const active = all.filter(r => !r.d.cleared).length;
  const set = all.filter(r => r.d.inToday), done = set.filter(r => r.d.doneToday).length;
  const soon = n => all.filter(r => !r.d.cleared && r.d.due && r.d.due > day && r.d.due <= QB.addDays(day, n)).length;
  $("stats").innerHTML = `<span><b>${set.length - done}</b>問 総復習の残り（済み${done}）</span><span><b>${soon(1)}</b>問 明日</span><span><b>${soon(7)}</b>問 7日以内</span><span><b>${active}</b>問 要復習</span><span><b>${all.length - active}</b>問 克服済み</span>`;
  $("todaySrc").hidden = tab !== "today";
  $("sort").hidden = tab === "due"; // 総復習は決まった並び（まだ解いていない → 遅れが長い → ×）
  // ×・△の切り替え：今のタブ（絞り込み後）の問題数。総復習はまだ解いていない数
  const left = rows => tab === "due" ? rows.filter(r => !r.d.doneToday) : rows;
  document.querySelectorAll("#judgeSeg button").forEach(b => {
    b.setAttribute("aria-pressed", String(b.dataset.j === judgeSel));
    b.querySelector("small").textContent = left(base.filter(r => judgeOk(r, b.dataset.j))).length;
  });
  // 開始ボタンは1つ：総復習のタブでは総復習（予定に反映）、ほかは臨時の演習
  const n = left(picked).length, jn = JUDGE_NAME[judgeSel] ? JUDGE_NAME[judgeSel] + "・" : "";
  $("start").textContent = tab === "due" ? `総復習を始める（${jn}残り${n}問）` : `1問ずつ解く（${jn}${n}問）`;
  $("start").disabled = !n;
  $("startNote").textContent = tab === "due" ? "結果が復習の予定に反映されます" : "臨時の演習：復習の予定には反映しません";
  const ldToday = ld(new Date().toISOString());
  // タブの下の小さな字：問題数（未演習＝登録してから一度も復習していない数）。タグはタグの数
  document.querySelectorAll("#tabs button, #tabs2 button").forEach(b => {
    b.setAttribute("aria-pressed", String(b.dataset.tab === tab));
    const sm = b.querySelector("small");
    if (b.dataset.tab === "tag") { sm.textContent = `${new Set(all.flatMap(r => r.it.tags || [])).size}種類`; return; }
    if (b.dataset.tab === "coach") { sm.innerHTML = coach ? `あと${daysLeft()}日<br>重点${(coach.focus || []).length}` : "PCで作成"; return; }
    if (b.dataset.tab === "rb") { sm.textContent = ""; return; }
    const got = pickTab(b.dataset.tab, all, ldToday);
    if (b.dataset.tab === "due") { const d = got.filter(r => r.d.doneToday).length; sm.innerHTML = `残り${got.length - d}問<br>済み${d}`; return; }
    const un = got.filter(r => r.d.unreviewed).length;
    const unText = b.dataset.tab === "cleared" ? "" : `未演習${un}`;
    if (b.closest("#tabs")) sm.innerHTML = `${got.length}問<br>${unText}`; else sm.textContent = `${got.length}問` + (unText ? `（${unText}）` : "");
  });
  $("listView").classList.toggle("coachMode", tab === "coach" || tab === "rb");
  if (tab === "coach") { $("list").innerHTML = coachView(all); $("openToggle").hidden = true; return; }
  if (tab === "rb") { $("list").innerHTML = rbView(); $("openToggle").hidden = true; return; }
  const pages = pagesOf(picked, byKey);
  setTimeout(openToggleLabel);
  $("list").innerHTML = pages.length ? grouped(pages)
    : `<div class="empty"><b>${all.length ? (base.length && judgeSel !== "all" ? `この表示に${judgeSel === "x" ? "×" : "△"}の問題はありません（上の「×・△」で全部に戻せます）` : tab === "due" ? "今日の総復習はありません（終わりました）" : tab === "tag" ? "タグの付いた問題はありません" : tab === "leech" ? `苦手の問題はありません（×・△が${QB.LEECH}日になると入ります）` : "この表示に該当する問題はありません") : ready ? "問題がまだありません" : "読み込み中…"}</b>${all.length || !ready ? "" : "「同期の設定」で合鍵を保存してから「同期」を押してください。"}</div>`;
}

// ---- メニュー（監督役）----
// PCの tools/coach.py が、×・△の問題をレビューブック（RB）の単元（科目＞大項目＞中項目）に分け、苦手度と過去10年の出題数から
// 今日の重点単元を選ぶ（coach.json）。ここでは、その単元の間違えた問題を解き直すボタンと、解説の「基本事項」をまとめて出す。
const daysLeft = () => coach ? QB.diffDays(coach.examDate, today()) : 0;
// 今日もう解いた問題（総復習・QB・練習のどれでも）。メニューの「解く」からは外す（2026-12-08〜。総復習で解いた問題が二重に出ないように）
const solvedToday = r => !!r.s.lastAt && QB.dayKey(r.s.lastAt) === today();
// メニューから解く問題：克服していない問題（全部克服なら全部）のうち、今日まだ解いていないもの
const unitRows = (all, ids) => { const inU = all.filter(r => ids.has(r.it.id)), act = inU.filter(r => !r.d.cleared);
  return { left: (act.length ? act : inU).filter(r => !solvedToday(r)), done: inU.filter(solvedToday).length }; };
const basicsOf = exp => { const m = String(exp || "").match(/基本事項(?:など)?\s*\n(?:基本事項\s*\n)?([\s\S]*)/); return m ? m[1].trim() : ""; };
function coachUnit(U, i, byId) {
  const rows = (U.ids || []).map(id => byId.get(id)).filter(Boolean);
  const { left, done } = unitRows(rows, new Set(U.ids || []));
  const seen = new Set(), bas = [];
  for (const r of rows) { const b = basicsOf(r.it.explanation), k = b.slice(0, 60); if (b && !seen.has(k)) { seen.add(k); bas.push([r.it.label, b]); } }
  const why = [`ノートに${U.n}問（×${U.x} △${U.tri}）`, U.recent ? `この7日で${U.recent}回間違い` : "", U.leech ? `苦手${U.leech}問` : "",
    U.anki ? `Anki ${U.anki}枚` : "",
    `過去10年で${U.freq}問出題`, U.stars ? "★".repeat(U.stars) : ""].filter(Boolean).join("・");
  return `<div class="cz-unit"><div class="path">${i ? i + ". " : ""}${esc(U.subject)} ＞ ${esc(U.big)}</div><div class="name">${esc(U.mid)}</div>
    <div class="why">${esc(why)}</div>
    <div class="rb">① RBを読む：<b>${esc((U.rbPages || []).join("、"))}</b>${U.rbRange ? `（単元の範囲 ${esc(U.rbRange)}）` : ""}</div>
    <div class="rb">② この単元の間違えた問題を解き直す</div>
    <button class="go" data-coach="${esc(U.key)}"${left.length ? "" : " disabled"}>${left.length ? `この単元を解く（残り${left.length}問）` : "この単元は今日もう全部解きました"}</button>
    ${done ? `<span class="note">今日もう解いた${done}問（総復習など）は外しています</span>` : ""}
    ${left.some(r => (r.it.kw || []).length) ? `<div class="note"><span class="pill kwred">🔑要注意</span> 苦手キーワード付きの${left.filter(r => (r.it.kw || []).length).length}問を先に出します</div>` : ""}
    <div class="rb">③ QBの科目別「${esc(U.subject)}」で、この単元の問題を解く</div>
    ${(U.kws || []).length ? `<div class="rb">🔑 この単元の苦手キーワード：${U.kws.map(k => `<b>${esc(k.w)}</b>${k.rb ? `（RB ${esc(k.rb)}）` : ""}`).join("、")}</div>` : ""}
    ${bas.length ? `<details><summary>この単元の「基本事項」（QBの解説から${bas.length}件）</summary>${bas.map(([l, b]) => `<div class="bas"><small>${esc(l)}</small>\n${esc(b)}</div>`).join("")}</details>` : ""}</div>`;
}
function coachView(all) {
  if (!coach) return `<div class="empty"><b>メニューはまだありません</b>PCのClaudeに「今日何やる？」と頼むと作られます。そのあと「同期する」を押してください。</div>`;
  const byId = new Map(all.map(r => [r.it.id, r]));
  const due = all.filter(r => r.d.inToday), dueLeft = due.filter(r => !r.d.doneToday).length;
  const old = QB.diffDays(today(), QB.dayKey(coach.builtAt));
  return `<div class="cz-head"><div><span class="left">あと${daysLeft()}日</span>　国試 ${esc(coach.examDate)}（仮の日付）</div>
    <div>今の時期：<span class="ph">${esc(coach.phase.name)}</span>　${esc(coach.phase.msg)}</div>
    <div class="note">${new Date(coach.builtAt).toLocaleString("ja-JP")} にPCで作成${old > 0 ? `（${old}日前。PCのClaudeに「今日何やる？」で新しくなります）` : ""}</div></div>
    <h3 class="cz-h">1. 総復習</h3>
    <div class="cz-unit"><div>${dueLeft ? `今日の総復習 <b>残り${dueLeft}問</b>（済み${due.length - dueLeft}）` : "今日の総復習は終わりました"}</div>
    ${dueLeft ? '<button class="go" data-goto="due">総復習のタブへ</button>' : ""}</div>
    ${coachPrio()}
    ${coachPrioExam()}
    <h3 class="cz-h">2. 今日の重点単元</h3>
    ${(coach.focus || []).map((U, i) => coachUnit(U, i + 1, byId)).join("")}
    ${(coach.untouched || []).length ? `<h3 class="cz-h">3. よく出るのにノートに記録の無い単元</h3><div class="cz-unit"><div class="why">解いたことがあるか確認。不安ならRBを読んでQBの科目別で解く</div>
      ${coach.untouched.map(U => `<div>・${esc(U.subject)} ＞ <b>${esc(U.mid)}</b>（10年で${U.freq}問・RB ${esc(U.rbRange)}）</div>`).join("")}</div>` : ""}
    ${coachKw(all)}
    <p class="note">RBのページ画像つきの「苦手まとめ」は、PCのClaudeに「（単元名）のまとめを作って」と頼むと作られます。</p>`;
}
// 苦手キーワードの一覧：端末の記録から数える（登録した直後から出る）。RBのページはPCが調べた分（coach.json の keywords）
// 出どころの印：QB（アプリで登録）／Anki（上位10・順位と前回からの変化）／苦手ノート
const kwSrc = c => !c ? "" : c.anki ? `Anki ${c.anki.rank}位${c.anki.trend ? `（${c.anki.trend}）` : ""}・14日でもう一度${c.anki.again}回` : /苦手ノート/.test(c.src) ? "苦手ノート" : "";
const rbBtn = (ref, w) => ext ? `<button class="rbref" data-rbref="${esc(ref)}" data-kwname="${esc(w)}">📖 ${esc(ref)}</button>` : `RB ${esc(ref)}`;
function coachKw(all) {
  const m = new Map();
  for (const r of all) for (const k of r.it.kw || []) { if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  // Anki・苦手ノートの語（PCが作った coach.json から。QBの問題は付いていないので「解く」は無く、RBのページだけ）
  const extra = ((coach && coach.keywords) || []).filter(k => !m.has(k.w) && !(k.ids || []).length);
  const ankiRows = extra.filter(k => k.anki), noteRows = extra.filter(k => !k.anki);
  const sub = rows => rows.map(k => `<span class="n">${k.anki ? k.anki.rank : "・"}</span><div><div>🔑<b>${esc(k.w)}</b> <small class="note">${esc(kwSrc(k))}${k.unit ? "・" + esc(k.unit) : ""}</small></div></div>
      <span>${k.rb ? rbBtn(k.rb, k.w) : ""}</span>`).join("");
  const more = (ankiRows.length ? `<div class="why" style="margin-top:10px">Ankiで覚えられていない語（上位${ankiRows.length}）</div><div class="cz-rank">${sub(ankiRows)}</div>` : "")
    + (noteRows.length ? `<details style="margin-top:8px"><summary class="why">苦手ノートの語（${noteRows.length}）</summary><div class="cz-rank">${sub(noteRows)}</div></details>` : "");
  if (!m.size) return `<h3 class="cz-h">苦手キーワード</h3><div class="cz-unit"><div class="why">QBの問題に登録した語はまだありません（答え合わせのあとの欄から登録すると、ここに集まります）。</div>${more}</div>`;
  const rbOf = new Map(((coach && coach.keywords) || []).map(k => [k.w, k]));
  const rows = [...m].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, 30);
  return `<h3 class="cz-h">苦手キーワード</h3><div class="cz-unit"><div class="why">QBの問題に登録した語</div><div class="cz-rank">${rows.map(([k, rs], i) => { const c = rbOf.get(k);
    return `<span class="n">${i + 1}</span><div><div>🔑<b>${esc(k)}</b> <small class="note">QB ${rs.length}問${c && c.anki ? "・" + esc(kwSrc(c)) : ""}${c && c.unit ? "・" + esc(c.unit) : ""}${c && c.rb ? "・RB " + esc(c.rb) : ""}</small></div></div>
      ${(n => n ? `<button data-coachkw="${esc(k)}">解く（${n}）</button>` : '<span class="note">今日済み</span>')(rs.filter(r => !solvedToday(r)).length)}`; }).join("")}</div>${more}</div>`;
}
// 苦手キーワードの付いた問題を解く（臨時の演習）
function startKw(k) {
  const { all, byKey } = view();
  const pages = pagesOf(all.filter(r => (r.it.kw || []).includes(k) && !solvedToday(r)), byKey);
  if (!pages.length) { toast("このキーワードの問題は、今日もう全部解きました"); return; }
  if (ses && !confirm(`途中の演習（${ses.name} ${qPosText(ses, ses.pos)}）があります。やめて新しく始めますか？`)) return;
  ses = { id: Date.now().toString(36), day: today(), name: "キーワード：" + k, tab: "coach", free: true, done: [], keys: pages.map(p => p.key),
    cnt: Object.fromEntries(pages.map(p => [p.key, p.picked.length || 1])), pos: 0, st: {}, shown: {}, open: true };
  saveSes();
  openSession();
}
// 前回からの変化（PCが作るときに、前の日までで最後に作ったランキングと比べる）。↑＝苦手が強まった／↓＝弱まった
const chgMark = (now, prev, isNew) => prev == null ? (isNew ? '<span class="chg new">新</span>' : "")
  : prev > now ? `<span class="chg up" title="前回${prev}位">↑${prev - now}</span>` : prev < now ? `<span class="chg down" title="前回${prev}位">↓${now - prev}</span>` : "";
// ---- 科目の優先順位（問題演習・国試ver）。2026-12-10〜 ----
// 毎朝4時のPCの自動実行（tools/coach.py build）で、その朝のQB・Anki・ノートの記録から1日1回決めたもの（coach.prio）をそのまま出す。
// 計算のしかたは coach.py の subject_prio（案C「正答率の差×量の重み」。国試ver＝傾き×√(出題数÷平均)、得意寄りは÷）。
// ↑↓は前の日の順位との比較。以前の「演習完了」ボタン（押すたびに読み込んで並べ直す）は、毎朝の自動にしたのでやめた（ユーザーの指示）。
function prioHead(P) {
  const hm = t => new Date(t).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const q = P.qb || {};
  const qb = q.day === QB.dayKey(P.at) && q.readAt && !q.error ? `QBは ${hm(q.readAt)} に読み込み${q.manual ? "（手動）" : ""}`
    : `<span class="pend">QBは今朝読み込めませんでした${q.error ? "（" + esc(q.error) + "）" : ""}。前に読み込んだ記録で並べています</span>`;
  return `<span class="note">${hm(P.at)} にPCで決めた順位（毎朝4時に自動で更新。下のボタンで今すぐ読み込み直しも）・${qb}${P.prevDay ? `・↑↓は ${esc(P.prevDay.slice(5).replace("-", "/"))} との比較` : ""}${QB.dayKey(P.at) !== today() ? "・<b>今日の分はまだです</b>（「同期する」で届きます）" : ""}</span>`;
}
function coachPrio() {
  const P = coach && coach.prio;
  if (!P) return `<h3 class="cz-h">科目の優先順位（問題演習）</h3><div class="cz-unit"><div class="why">この端末のメニューのデータが古いため、まだ出せません。上の「同期する」を押すと出ます。</div>${prioBtn()}</div>`;
  const f1 = v => (v > 0 ? "+" : "") + v.toFixed(1), avg = P.avg || {};
  const pct = v => v == null ? "-" : v + "%";
  const src = (r, k, label, unit) => r.n[k] ? `${label} ${r.rate[k]}%（${r.n[k]}${unit}・差${f1(r.e[k])}）` : "";
  return `<h3 class="cz-h">科目の優先順位（問題演習）</h3><div class="cz-unit">
    <div class="why">あなたの平均（QB ${pct(avg.qb)}・Anki ${pct(avg.anki)}・ノートの解き直し ${pct(avg.re)}）と比べた正答率の差に、解いた量の重み（たくさん解いた科目ほど強く。4倍解いて2倍）をかけて並べています。傾き＋＝苦手寄り。上ほど優先。</div>
    ${prioHead(P)}
    ${prioBtn()}
    <div class="cz-rank">${P.practice.map((r, i) => `<span class="n">${i + 1}</span>
      <div><div><b>${esc(r.code)} ${esc(r.name)}</b>${P.prevDay ? chgMark(i + 1, r.prev, false) : ""} <small class="note">苦手${r.bad.toFixed(1)}・得意${r.good.toFixed(1)}（傾き${f1(r.tilt)}${r.tilt > 0.05 ? "・苦手寄り" : r.tilt < -0.05 ? "・得意寄り" : ""}）</small></div>
        <div class="tilt"><span class="tb" style="width:${Math.min(50, Math.abs(r.tilt) * 5)}%;${r.tilt >= 0 ? "left:50%;background:var(--miss)" : `right:50%;background:var(--ok)`}"></span></div>
        <small class="note">${esc([src(r, "qb", "QB", "問"), src(r, "anki", "Anki", "回"), src(r, "re", "ノートの解き直し", "回")].filter(Boolean).join("・") || "まだ記録がありません")}</small></div>
      <span></span>`).join("")}</div></div>`;
}
function coachPrioExam() {
  const P = coach && coach.prio;
  if (!P) return "";
  const f1 = v => (v > 0 ? "+" : "") + v.toFixed(1);
  return `<h3 class="cz-h">科目の優先順位（国試ver）</h3><div class="cz-unit">
    <div class="why">上の「問題演習」の傾きに、過去10年の国試でのよく出る度合い（出題の重み）を踏まえた順位です。苦手寄りの科目は、よく出るほど上に。得意寄りの科目でも、よく出るなら後回しにしすぎないよう真ん中寄りに。</div>
    ${prioHead(P)}
    <div class="cz-rank">${P.exam.map((r, i) => `<span class="n">${i + 1}</span>
      <div><div><b>${esc(r.code)} ${esc(r.name)}</b>${P.prevDay ? chgMark(i + 1, r.prev, false) : ""} <small class="note">国試の優先度${f1(r.score)}（演習の傾き${f1(r.tilt)}${r.tilt > 0 ? " × " : " ÷ "}出題の重み${r.w.toFixed(2)}・10年で${r.freq}問）</small></div>
        <div class="tilt"><span class="tb" style="width:${Math.min(50, Math.abs(r.score) * 5)}%;${r.score >= 0 ? "left:50%;background:var(--miss)" : `right:50%;background:var(--ok)`}"></span></div></div>
      <span></span>`).join("")}</div></div>`;
}
// ---- 科目の優先順位の手動の読み込み直し（2026-12-11〜。毎朝4時の自動はそのまま）。問題演習・国試verの2つをまとめて ----
// PC（拡張機能あり）：QBから読み込む → 同期する → PCで並べ直す（coach.py build → push。拡張機能 → tools/coach_host.py）→ 同期して受け取る
// iPad・iPhone：その場では並べ直せないので、「同期する」でPCが最後に決めた順位を受け取る
let prioBusy = "";
const prioBtn = () => `<button class="go" data-prio-refresh${prioBusy ? " disabled" : ""}>${prioBusy ? esc(prioBusy)
  : ext ? "🔄 今すぐ読み込み直す（2つとも）" : "🔄 最新の順位を受け取る"}</button>
  <div class="note">${ext ? "QBから読み込み → 同期 → PCで並べ直し（全部で2〜3分）" : "PCで決めた最新の順位を受け取ります（その場で並べ直すのはPCのEdgeから）"}</div>`;
let catchupDone = null; // 読み込みの終わりを待っている（status で呼ぶ）
function catchupWait() {
  return new Promise(async ok => {
    const t0 = Date.now();
    extBusy = "catchup";
    const end = c => { catchupDone = null; extBusy = ""; ok(c); };
    catchupDone = c => { if (!c.running && c.finishedAt >= t0) end(c); };
    setTimeout(() => { if (catchupDone) end({ error: "17分たっても終わりませんでした" }); }, 17 * 60 * 1000);
    const r = await extRequest("catchup");
    if (!r.ok && r.reason !== "実行中") end({ error: r.reason || "始められませんでした" }); // 実行中なら、その終わりを待つ
  });
}
async function prioRefresh() {
  if (prioBusy || !ghReady()) return;
  if (extBusy) { toast("QBからの読み込み中です。終わってから押してください"); return; }
  const set = t => { prioBusy = t; if (!inPractice()) render(); };
  try {
    if (!ext) { set("受け取り中…"); await syncAll(); return; }
    set("QBから読み込み中…（1〜2分）");
    const c = await catchupWait();
    if (c.error) toast("QBから読み込めませんでした（" + c.error + "）。前に読み込んだ記録で並べ直します", 8000);
    set("同期中…（記録を送っています）");
    if (!(await syncAll(true))) return;
    set("PCで並べ直し中…（数十秒）");
    const r = await extRequest("coachRun", {}, 20 * 60 * 1000);
    if (!r.ok) { toast("並べ直せませんでした：" + (r.error || ""), 10000); return; }
    set("新しい順位を受け取り中…");
    if (!(await syncAll(true))) return;
    toast("科目の優先順位（問題演習・国試ver）を読み込み直しました", 6000);
  } finally { set(""); }
}
// メニューの単元の問題を解く（臨時の演習。復習の予定には反映しない）。克服していない問題だけ。全部克服なら全部
function startUnit(key) {
  const U = [...(coach.focus || []), ...(coach.ranking || [])].find(u => u.key === key);
  if (!U) return;
  const { all, byKey } = view(), ids = new Set(U.ids || []);
  const rows = unitRows(all, ids).left;
  if (!rows.length) { toast("この単元の問題は、今日もう全部解きました（総復習などで）"); return; }
  // 先に出す順：苦手キーワードの多い問題（🔑要注意）→ 苦手 → 間違い回数
  rows.sort((a, b) => (b.it.kw || []).length - (a.it.kw || []).length || b.d.leech - a.d.leech || b.d.miss - a.d.miss);
  const pages = pagesOf(rows, byKey);
  if (!pages.length) { toast("この単元の問題が、この端末にまだありません（「同期する」を押してください）"); return; }
  if (ses && !confirm(`途中の演習（${ses.name} ${qPosText(ses, ses.pos)}）があります。やめて新しく始めますか？`)) return;
  const cnt = Object.fromEntries(pages.map(p => [p.key, p.picked.length || 1]));
  ses = { id: Date.now().toString(36), day: today(), name: "メニュー：" + U.mid, tab: "coach", free: true, done: [], keys: pages.map(p => p.key), cnt, pos: 0, st: {}, shown: {}, open: true };
  saveSes();
  openSession();
}

// ---- 1問ずつ解く ----
// 連問は1ページにまとめる。QBで○だった小問（companion）は答えを選んだ状態で出し、×・△の小問だけ解く。
// 「答え合わせ」で記録する（自己判定の初期値は正解→○、不正解→×。押して変えたら同じ記録を上書き）。
// 途中の状態は端末に残すので、閉じても「続きから」で同じ問題から再開できる。前の問題・次の問題で行き来できる。
// ses：{id, name, tab, keys:[ページのkey], pos, st:{qid:{chosen:[], judge}}, shown:{ページのkey: true}, open}
let ses = lsGet("qb_session", null);
const saveSes = () => lsSet("qb_session", ses);
// 途中の演習は、始めた日のうちだけ続けられる（2026-11-17〜）。前の日の演習は終わりにする（解いた記録は残る）。
// iPhoneで11/10に始めた臨時の演習が11/17の朝に「続き」として開き、総復習のつもりで解いた27問が予定に数えられなかったため
const sesDay = s => s.day || QB.dayKey(new Date(parseInt(s.id, 36) || 0).toISOString()); // 以前の演習は day が無いので、id（始めた時刻）から
function dropStaleSes() {
  if (!ses || sesDay(ses) === today()) return false;
  ses = null; saveSes();
  toast("前の日の途中の演習は終わりにしました（解いた記録は残っています）。今日の総復習は「総復習」のタブから始めてください", 8000);
  return true;
}
// 総復習の途中の演習を、ほかの端末の記録に合わせる（2026-11-17〜。同期のあと・開いたとき）。
// PCで途中まで解いて同期 → スマホで同期して続ける、のように、どの端末で続けても「今日まだ解いていない問題」から続くようにする。
// ほかの端末（とQB）で今日もう解いた問題のページは、この端末でまだ触っていなければ外す。外したページ数を返す
function syncSes() {
  if (!ses || ses.tab !== "due" || ses.free) return 0;
  const { byKey } = view();
  const mine = dev() + ":" + ses.id + ":", done = ses.done || [];
  const elsewhere = r => r.d.attempts.some(t => QB.counts(t) && QB.dayKey(t.at) === today() && !String(t.key).startsWith(mine)
    && (QB.isMiss(t.judge) || QB.isCorrect(t.judge)));
  const cur = ses.keys[ses.pos];
  const keep = ses.keys.filter(k => {
    const ms = byKey.get(k) || [];
    if (ses.shown[k] || ms.some(m => (ses.st[m.it.id] || {}).judge)) return true; // この端末で解いたページは残す（前の問題で戻れる）
    const solve = ms.filter(m => m.d.miss > 0 && !done.includes(m.it.id));
    return !(solve.length && solve.every(elsewhere));
  });
  const n = ses.keys.length - keep.length;
  if (!n) return 0;
  const before = ses.keys.slice(0, ses.pos).filter(k => keep.includes(k)).length;
  ses.keys = keep;
  ses.pos = keep.includes(cur) ? keep.indexOf(cur) : before;
  if (!keep.length || ses.pos >= keep.length && keep.every(k => ses.shown[k])) { ses = null; saveSes(); return n; }
  ses.pos = Math.min(ses.pos, keep.length - 1);
  saveSes();
  return n;
}
let pageCache = null; // 今のセッションのページ（データが変わったら作り直す）
function sesPages() {
  const { byKey } = view();
  const pages = [];
  for (const k of ses.keys) {
    const members = byKey.get(k);
    if (members && members.length) pages.push({ key: k, members, lead: members.find(m => m.d.miss > 0) || members[0] });
  }
  return pages;
}
function renderResume() {
  const el = $("resume");
  if (!ses || ses.open) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<span>途中の演習：<b>${esc(ses.name)}</b> ${qPosText(ses, Math.min(ses.pos, ses.keys.length - 1))}問目</span>
    <button class="go" id="resumeGo">続きから</button><button id="resumeDrop">やめる</button>`;
  $("resumeGo").onclick = () => { if (dropStaleSes()) render(); else openSession(); };
  $("resumeDrop").onclick = () => { if (confirm("途中の演習をやめますか？（解いた記録は残ります）")) { ses = null; saveSes(); render(); } };
}
// 演習の結果が復習の予定（はしご）に効くのは、総復習のタブから、今日まだ解いていない問題を解いたときだけ。
// ほかのタブと、総復習のタブでも今日もう解いた（済み）問題は臨時の演習（free）
// grp：見出し（科目・回・日付）の key。指定すると、その見出しの問題だけを解く
// one：ページの key。指定すると、その問題（連問は1ページ）だけを解く
function startSession(grp, gname, one) {
  const { pick, byKey } = view();
  let pages = pagesOf(pick, byKey);
  if (grp !== undefined) pages = pages.filter(p => grpKeyOf(p) === grp);
  if (one !== undefined) pages = pages.filter(p => p.key === one);
  // 総復習：今日もう解いた問題は入れない（途中でやめて始め直しても、同じ問題は今日もう出ない）
  if (tab === "due" && one === undefined) pages = pages.filter(p => p.picked.some(r => !r.d.doneToday));
  if (!pages.length) { if (tab === "due") toast("今日の総復習は終わりました。間違えた問題は、次の日以降に出ます"); return; }
  if (ses && !confirm(`途中の演習（${ses.name} ${qPosText(ses, ses.pos)}）があります。やめて新しく始めますか？`)) return;
  // 総復習でも、今日もう解いた（済み）問題は予定に数えない。始めた時点の済みを覚えておく（解くと済みになるため）。
  // 解く問題がすべて済みなら、その演習は臨時の演習にする
  const done = tab === "due" ? pages.flatMap(p => p.picked.filter(r => r.d.doneToday).map(r => r.it.id)) : [];
  const free = tab !== "due" || pages.every(p => p.picked.every(r => r.d.doneToday));
  // cnt：ページごとの問題数（連問は1ページに小問が複数。表示は問題数で数える）
  const cnt = Object.fromEntries(pages.map(p => [p.key, p.picked.filter(r => tab !== "due" || !r.d.doneToday).length || 1]));
  ses = { id: Date.now().toString(36), day: today(), name: tabName(tab) + (JUDGE_NAME[judgeSel] ? `（${JUDGE_NAME[judgeSel]}）` : "") + (gname ? "：" + gname : ""), tab, free, done, keys: pages.map(p => p.key), cnt, pos: 0, st: {}, shown: {}, open: true };
  saveSes();
  openSession();
}
function openSession() {
  ses.open = true; saveSes();
  $("listView").hidden = true; $("reviewView").hidden = false;
  showReview(true);
}
function closeSession(finished) {
  if (finished) ses = null; else if (ses) ses.open = false;
  saveSes();
  $("reviewView").hidden = true; $("listView").hidden = false; render();
  if (navigator.serviceWorker && navigator.serviceWorker.controller && window.__swChanged) location.reload();
}
const stOf = qid => (ses.st[qid] = ses.st[qid] || { chosen: [], judge: null });

function judgeBtns(qid, judge) {
  return ["◎", "○", "△", "×"].map(j => `<button class="jbtn j-${jc(j)}${judge === j ? " on" : ""}" data-j="${j}" data-q="${esc(qid)}">${j}</button>`).join("");
}
// 連問の解説は、小問ごとに出さず最後に1つにまとめる（2026-11-12〜。111A103-105 で同じ「基本事項」と解説の画像が小問の数だけ並んでいた）。
// 小問ごとの「正解・解説」を順に出し、2つ以上の小問に同じ段落（基本事項など）があれば最後に1回だけ。解説の画像も最後に1回だけ
function seriesExp(p) {
  const paras = p.members.map(m => String(m.it.explanation || "").split(/\n\s*\n/).map(x => x.trim()).filter(Boolean));
  const shared = new Set(paras.flat().filter((x, i, a) => a.indexOf(x) !== i));
  const parts = p.members.map((m, i) => `<div class="exp"><b>${esc(m.it.label)}</b>　正解：${esc(m.it.answer)}\n\n${esc(paras[i].filter(x => !shared.has(x)).join("\n\n"))}</div>`);
  const imgs = QB.pageImages(p.members).exp;
  return `<div class="subq"><div class="top"><span class="qid">解説（まとめ）</span></div>${parts.join("")}${shared.size ? `<div class="exp">${esc([...shared].join("\n\n"))}</div>` : ""}${imgTags(imgs)}</div>`;
}
function showReview(top) {
  const pages = sesPages();
  if (!pages.length) { toast("この演習の問題が見つかりません（削除された可能性）"); closeSession(!ses.keys.length); return; }
  if (ses.pos >= pages.length) ses.pos = pages.length - 1;
  const p = pages[ses.pos];
  pageCache = { pages, p };
  const shown = !!ses.shown[p.key];
  const series = p.members.length > 1;
  const pre = series ? QB.splitText(p.members[0].it.text).pre : "";
  // 答える前は問題の画像だけ（前文の画像は前文の下、小問の画像はその小問の文の下）。解説の画像は答え合わせのあと
  const pim = QB.pageImages(p.members);
  const subs = p.members.map((m, i) => {
    const { it, d } = m, ans = answersOf(it), solve = d.miss > 0, st = stOf(it.id);
    const chosen = solve ? new Set(st.chosen) : new Set(ans);
    const ch = (it.choices || []).map(c => {
      const picked = chosen.has(c.n), isAns = (shown || !solve) && ans.includes(c.n);
      const cls = ["choice", solve && !shown ? "pickable" : "", picked ? "picked" : "", isAns ? "ans" : "", shown && picked && !isAns ? "ng" : ""].join(" ");
      return `<div class="${cls}" data-n="${esc(c.n)}" data-q="${esc(it.id)}"${solve && !shown ? ' role="button" tabindex="0"' : ""}>${esc(c.n)}　${esc(c.text)}${isAns ? "　← 正解" : shown && picked ? "　← あなたの答え" : ""}</div>`;
    }).join("");
    const body = subBody(it, series);
    return `<div class="${series ? "subq" : ""}${solve ? "" : " done"}">
      ${series ? `<div class="top"><span class="qid">${esc(it.label)}</span>${leechPill(d)}${solve ? `<span class="pill miss">✖ ${d.miss}回間違い・解く</span>` : '<span class="pill ok">○ QBで正解（答えは選択済み）</span>'}${ans.length > 1 && solve ? `<span>（${ans.length}つ選ぶ）</span>` : ""}</div>` : ""}
      <div class="q">${esc(body)}</div>${imgTags(pim.sub[i])}<div class="choices">${ch}</div>
      ${shown ? `${series ? "" : `<div class="exp">正解：${esc(it.answer)}\n\n${esc(it.explanation)}</div>${imgTags(pim.exp)}${rbLine(it)}`}
        ${solve ? `<div class="judge">自己判定：${judgeBtns(it.id, st.judge)}<span class="note">${st.judge ? "この判定で記録しました" : "判定を選ぶと記録します"}</span></div>` : ""}` : ""}</div>`;
  }).join("");
  const tags = tagsOfPage(p);
  const every = allItems();
  const known = [...new Set(every.flatMap(it => it.tags || []))].filter(t => !tags.includes(t)).sort();
  // 苦手キーワード：これまでに登録した語を候補に出す（同じ言い方にそろえると、PCの集計でまとまる）
  const kws = kwOfPage(p);
  const kwCount = new Map();
  for (const it of every) for (const k of it.kw || []) kwCount.set(k, (kwCount.get(k) || 0) + 1);
  const kwKnown = [...kwCount.keys()].filter(k => !kws.includes(k)).sort((a, b) => kwCount.get(b) - kwCount.get(a) || (a < b ? -1 : 1));
  const kwBox = shown ? `<div class="kwbox"><span class="lbl">苦手キーワード</span>
      ${kws.map(k => `<span class="chip kw">🔑${esc(k)}<button class="x" data-unkw="${esc(k)}" aria-label="キーワード ${esc(k)} を外す">×</button></span>`).join("")}
      <input id="kwIn" list="kwList" placeholder="忘れていた語を入れる" enterkeyhint="done" autocomplete="off"><button id="kwAdd">登録</button>
      <datalist id="kwList">${kwKnown.map(k => `<option value="${esc(k)}">`).join("")}</datalist>
      <div class="note">この問題で忘れていた語・あやふやだった語。PCのメニュー作りで、苦手をピンポイントに絞るのに使います（「、」で区切ると複数）</div></div>` : "";
  const nAns = !series ? answersOf(p.lead.it).length : 0;
  const last = ses.pos + 1 >= pages.length;
  const y = window.scrollY;
  const done = ses.done || [], pageFree = ses.free || p.members.every(r => done.includes(r.it.id));
  const mode = pageFree ? `<span class="pill free">${ses.free ? "臨時の演習" : "今日もう解いた問題"}・復習の予定には反映しません</span>` : '<span class="pill due">総復習・復習の予定に反映します</span>';
  $("reviewView").innerHTML = `<div class="meta">${mode} ${esc(ses.name)} ${qPosText(ses, ses.pos)}問${nAns > 1 ? "　（" + nAns + "つ選ぶ）" : ""}</div>
    <article class="item"><div class="top"><span class="qid">${esc(pageLabel(p))}</span>${kwRed(p)}${p.lead.it.required ? '<span class="pill due">必修</span>' : ""}
      ${series ? '<span class="pill">連問</span>' : `${leechPill(p.lead.d)}<span class="pill miss">${p.lead.d.miss}回間違い</span>`}</div>
    <div class="tags">${tags.map(t => `<span class="chip">#${esc(t)}<button class="x" data-untag="${esc(t)}" aria-label="タグ ${esc(t)} を外す">×</button></span>`).join("")}
      <input id="tagIn" list="tagList" placeholder="タグを追加" enterkeyhint="done" autocomplete="off"><button id="tagAdd">追加</button>
      <datalist id="tagList">${known.map(t => `<option value="${esc(t)}">`).join("")}</datalist>
      ${known.slice(0, 8).map(t => `<button class="chip pick" data-addtag="${esc(t)}">+#${esc(t)}</button>`).join("")}</div>
    ${series ? `<div class="q">${esc(pre)}</div>` : ""}${imgTags(pim.pre)}${subs}${series && shown ? seriesExp(p) + p.members.map(m => rbLine(m.it)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join("") : ""}${kwBox}</article>
    <div class="nav"><button id="rvPrev"${ses.pos ? "" : " disabled"}>← 前の問題</button>
      ${shown ? `<button class="go" id="rvNext">${last ? "終わる" : "次の問題 →"}</button>` : `<button class="go" id="rvShow">答え合わせ</button>`}
      ${shown || last ? "" : '<button id="rvSkip">次の問題 →</button>'}</div>
    <div class="nav"><button id="rvEnd">終了（あとで続きから）</button><button id="rvDel">この問題を削除</button></div>`;
  window.scrollTo(0, top ? 0 : y); // 選んだだけでは画面を動かさない
}
const go = d => { ses.pos += d; saveSes(); showReview(true); };
$("reviewView").addEventListener("click", e => {
  if (!ses || !pageCache) return;
  const p = pageCache.p, shown = !!ses.shown[p.key];
  const t = e.target;
  if (t.closest("#rvPrev")) { if (ses.pos > 0) go(-1); return; }
  if (t.closest("#rvSkip")) { go(1); return; }
  if (t.closest("#rvNext")) { if (ses.pos + 1 >= pageCache.pages.length) closeSession(true); else go(1); return; }
  if (t.closest("#rvEnd")) { closeSession(false); return; }
  // 演習の途中で削除（一覧の「削除」と同じ。連問は1ページまとめて）。演習からも外して、次の問題を出す
  if (t.closest("#rvDel")) {
    if (!confirm("この問題を記録から削除しますか？（このあとQBでまた間違えると、もう一度登録されます）")) return;
    addOps(p.members.map(m => m.it.id), "delete");
    ses.keys = ses.keys.filter(k => k !== p.key);
    delete ses.shown[p.key]; if (ses.cnt) delete ses.cnt[p.key];
    toast("削除しました");
    if (!ses.keys.length) { closeSession(true); return; }
    if (ses.pos >= ses.keys.length) ses.pos = ses.keys.length - 1;
    saveSes(); showReview(true); return;
  }
  if (t.closest("#rvShow")) {
    ses.shown[p.key] = true;
    for (const m of p.members) {
      if (m.d.miss <= 0) continue;
      const st = stOf(m.it.id), ans = answersOf(m.it);
      // 初期の判定：選んだ答えが正解と一致→○、違う→×（選んでいなければ未判定）
      if (!st.judge && st.chosen.length && ans.length) st.judge = ans.length === st.chosen.length && ans.every(n => st.chosen.includes(n)) ? "○" : "×";
      if (st.judge) recordAttempt(m.it, st);
    }
    saveSes(); showReview(false); return;
  }
  const j = t.closest(".jbtn");
  if (j) { const it = p.members.find(m => m.it.id === j.dataset.q).it, st = stOf(it.id); st.judge = j.dataset.j; recordAttempt(it, st); saveSes(); showReview(false); return; }
  const un = t.closest("[data-untag]");
  if (un) { setTags(p, tagsOfPage(p).filter(x => x !== un.dataset.untag)); return; }
  const ad = t.closest("[data-addtag]");
  if (ad) { setTags(p, [...tagsOfPage(p), ad.dataset.addtag]); return; }
  if (t.closest("#tagAdd")) { addTagFromInput(p); return; }
  const rbb = t.closest("[data-rb]");
  if (rbb) { const m = p.members.find(x => x.it.id === rbb.dataset.q); if (m) rbShow(m.it, rbb.dataset.rb); return; }
  const unk = t.closest("[data-unkw]");
  if (unk) { setKw(p, kwOfPage(p).filter(x => x !== unk.dataset.unkw)); return; }
  if (t.closest("#kwAdd")) { addKwFromInput(p); return; }
  const c = t.closest(".pickable");
  if (!c || shown) return;
  const it = p.members.find(m => m.it.id === c.dataset.q).it, st = stOf(it.id), n = c.dataset.n, multi = answersOf(it).length > 1;
  if (st.chosen.includes(n)) st.chosen = st.chosen.filter(x => x !== n);
  else st.chosen = multi ? [...st.chosen, n] : [n];
  saveSes(); showReview(false);
});
$("reviewView").addEventListener("keydown", e => {
  if (e.target.id === "tagIn" && e.key === "Enter" && !e.isComposing) { e.preventDefault(); addTagFromInput(pageCache.p); }
  else if (e.target.id === "kwIn" && e.key === "Enter" && !e.isComposing) { e.preventDefault(); addKwFromInput(pageCache.p); }
  else if (e.target.classList && e.target.classList.contains("pickable") && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.target.click(); }
});
// ---- マウス・キー・音声の操作（拡張機能「QBマウス操作」と同じ。演習画面だけ）----
//   右クリック：答え合わせ前は答え合わせ（何も選んでいなければ自己判定を○にする）、答え合わせ後は次の問題
//   中クリック（ホイール押し込み）：自己判定を△にする（答え合わせ前なら答え合わせもする。次へは進まない）
//   左クリック：答え合わせ後は前の問題（ボタン・選択肢・入力欄などは、ふつうに押せる）。答え合わせ前はふつうの動き
//   数字キー 1〜9：選択肢を選ぶ（複数選ぶ問題はもう一度押すと外れる。連問は、まだ選び終わっていない小問から）
//   Alt+Q：マウス操作のオン・オフ　Alt+V：音声（「いち」「に」…で選択肢、「かいとう」で答え合わせ、「つぎ」「まえ」）
// マウスのある端末（PC）では最初からオン。iPad・iPhone（タッチ）ではオフ（長押しで答え合わせ・タップで前に戻るのを防ぐ）
const hasMouse = matchMedia("(hover: hover) and (pointer: fine)").matches;
let mouseOn = lsGet("qb_mouse", hasMouse), voiceOn = false, voiceRec = null;
const MPASS = "a, button, input, textarea, select, summary, label, .pickable, .chip, [contenteditable]";
const mouseBadge = document.createElement("div");
mouseBadge.className = "mbadge";
document.body.appendChild(mouseBadge);
const shownNow = () => !!(ses && pageCache && ses.shown[pageCache.p.key]);
function refreshMouseBadge(msg) {
  mouseBadge.hidden = !inPractice() || (!mouseOn && !voiceOn && !hasMouse);
  mouseBadge.classList.toggle("off", !mouseOn);
  mouseBadge.textContent = msg || (mouseOn ? "マウス操作 ON（Alt+Qで切替）" : "マウス操作 OFF（Alt+Q）") + (voiceOn ? " / 🎤音声 ON" : " / 音声 OFF（Alt+V）");
}
let badgeUntil = 0; // 知らせを出している間は、ふだんの表示に戻さない
const badgeMsg = m => { badgeUntil = Date.now() + 2500; refreshMouseBadge(m); };
setInterval(() => { if (Date.now() > badgeUntil) refreshMouseBadge(); }, 1000);
const clickId = id => { const b = $(id); if (b && !b.disabled) { b.click(); return true; } return false; };
// 答え合わせ。何も選んでいない小問は自己判定を○にする（QBマウス操作の「何も選ばずに解答 → 自己評価○」と同じ）
function answerNow() {
  if (!ses || !pageCache || shownNow() || !$("rvShow")) return;
  let set = 0;
  for (const m of pageCache.p.members) {
    if (m.d.miss <= 0) continue;
    const st = stOf(m.it.id);
    if (!st.chosen.length && !st.judge) { st.judge = "○"; set++; }
  }
  clickId("rvShow");
  if (set) badgeMsg("自己判定を○にしました");
}
// 中クリック：自己判定を△にする（答え合わせ前なら答え合わせもする。次の問題へは進まない）
function triangleNow() {
  if (!ses || !pageCache || !$("rvShow") && !shownNow()) return;
  const shown = shownNow();
  for (const m of pageCache.p.members) {
    if (m.d.miss <= 0) continue;
    const st = stOf(m.it.id);
    st.judge = "△";
    if (shown) recordAttempt(m.it, st);
  }
  if (shown) { saveSes(); showReview(false); } else clickId("rvShow");
  badgeMsg("自己判定を△にしました");
}
// 数字キー・音声の選択肢：まだ選び終わっていない小問（連問）から選ぶ
function pickChoice(n) {
  if (!ses || !pageCache || shownNow()) return;
  const solve = pageCache.p.members.filter(m => m.d.miss > 0);
  const m = solve.find(x => stOf(x.it.id).chosen.length < Math.max(1, answersOf(x.it).length)) || solve[0];
  if (!m) return;
  const c = (m.it.choices || [])[n - 1];
  const el = c && [...document.querySelectorAll("#reviewView .pickable")].find(x => x.dataset.q === m.it.id && x.dataset.n === c.n);
  if (el) el.click();
}
window.addEventListener("click", e => {
  if (e.button !== 0 || !e.isTrusted || !mouseOn || !inPractice() || !shownNow()) return;
  if (e.target.closest && e.target.closest(MPASS)) return;
  e.preventDefault(); e.stopPropagation();
  clickId("rvPrev");
}, true);
window.addEventListener("mousedown", e => {
  if (e.button === 1 && mouseOn && inPractice() && !(e.target.closest && e.target.closest("input, textarea, select, a"))) e.preventDefault(); // 自動スクロールを止める
}, true);
window.addEventListener("auxclick", e => {
  if (e.button !== 1 || !e.isTrusted || !mouseOn || !inPractice() || (e.target.closest && e.target.closest("input, textarea, select, a"))) return;
  e.preventDefault(); e.stopPropagation();
  triangleNow();
}, true);
window.addEventListener("contextmenu", e => {
  if (!mouseOn || !inPractice() || (e.target.closest && e.target.closest("input, textarea, select, a"))) return;
  e.preventDefault(); e.stopPropagation();
  if (shownNow()) clickId("rvNext"); else answerNow();
}, true);
window.addEventListener("keydown", e => {
  if (e.altKey && e.code === "KeyQ") { e.preventDefault(); mouseOn = !mouseOn; lsSet("qb_mouse", mouseOn); refreshMouseBadge(); return; }
  if (e.altKey && e.code === "KeyV") { e.preventDefault(); toggleVoice(); return; }
  if (!mouseOn || !inPractice() || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
  if (e.target && e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (m) { e.preventDefault(); pickChoice(Number(m[1])); }
}, true);
// 音声（QBマウス操作と同じ言葉）
const VNUM = { 1: ["1", "一", "いち", "イチ", "ひとつ"], 2: ["2", "二", "に", "ニ", "ふたつ"], 3: ["3", "三", "さん", "サン", "みっつ"],
  4: ["4", "四", "よん", "ヨン", "し", "よっつ"], 5: ["5", "五", "ご", "ゴ", "いつつ"], 6: ["6", "六", "ろく", "ロク"],
  7: ["7", "七", "なな", "ナナ", "しち"], 8: ["8", "八", "はち", "ハチ"], 9: ["9", "九", "きゅう", "キュウ", "く"] };
const vnorm = s => s.normalize("NFKC").replace(/[\s、。,.!！?？]/g, "").replace(/(です|を選択|を選ぶ|番|ばん|バン)$/g, "");
function voiceAct(text) {
  const w = vnorm(text);
  if (!w || !inPractice()) return false;
  if (["かいとう", "カイトウ", "解答", "回答", "答え", "こたえ", "答え合わせ", "こたえあわせ"].includes(w)) { answerNow(); return true; }
  if (["つぎ", "ツギ", "次", "次の問題", "つぎのもんだい"].includes(w)) { clickId(shownNow() ? "rvNext" : "rvSkip"); return true; }
  if (["まえ", "マエ", "前", "前の問題", "まえのもんだい"].includes(w)) { clickId("rvPrev"); return true; }
  for (const n in VNUM) if (VNUM[n].includes(w)) { pickChoice(Number(n)); return true; }
  return false;
}
function startVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { voiceOn = false; badgeMsg("この端末は音声認識に未対応です"); return; }
  voiceRec = new SR(); voiceRec.lang = "ja-JP"; voiceRec.continuous = true; voiceRec.interimResults = true;
  const handled = {};
  voiceRec.onresult = ev => { for (let i = ev.resultIndex; i < ev.results.length; i++) if (!handled[i] && voiceAct(ev.results[i][0].transcript)) handled[i] = true; };
  voiceRec.onerror = ev => { if (ev.error === "not-allowed" || ev.error === "service-not-allowed") { voiceOn = false; badgeMsg("マイクが許可されていません"); } };
  voiceRec.onend = () => { if (voiceOn) startVoice(); }; // 自動で途切れるので再開
  try { voiceRec.start(); } catch (e) {}
}
function toggleVoice() {
  voiceOn = !voiceOn;
  if (voiceOn) startVoice(); else if (voiceRec) { voiceRec.onend = null; voiceRec.stop(); }
  refreshMouseBadge();
}
function addTagFromInput(p) {
  const v = $("tagIn").value.trim().replace(/^#/, "");
  if (v) setTags(p, [...tagsOfPage(p), v]);
}
// その問題（連問は全部の小問）のタグを、この内容にする
function setTags(p, tags) {
  const now = new Date().toISOString(), uniq = [...new Set(tags)];
  for (const m of p.members) {
    local.ops = local.ops.filter(o => !(o.op === "tags" && o.qid === m.it.id)); // 同じ問題のタグは最後の1つだけ残す
    local.ops.push({ key: dev() + ":tags:" + m.it.id + ":" + now, qid: m.it.id, op: "tags", tags: uniq, at: now });
  }
  persistLocal();
  showReview(false);
}
// 苦手キーワード：入力欄の語を足す（「、」「,」で区切ると複数）。その問題（連問は全部の小問）のキーワードをこの内容にする
function addKwFromInput(p) {
  const add = $("kwIn").value.split(/[、,，\n]/).map(v => v.trim().replace(/^[#🔑]/u, "")).filter(Boolean);
  if (add.length) { setKw(p, [...kwOfPage(p), ...add]); toast("苦手キーワードを登録しました：" + add.join("・"), 2500); }
}
function setKw(p, kws) {
  const now = new Date().toISOString(), uniq = [...new Set(kws)];
  for (const m of p.members) {
    local.ops = local.ops.filter(o => !(o.op === "kw" && o.qid === m.it.id)); // 同じ問題のキーワードは最後の1つだけ残す
    local.ops.push({ key: dev() + ":kw:" + m.it.id + ":" + now, qid: m.it.id, op: "kw", kw: uniq, at: now });
  }
  persistLocal();
  showReview(false);
}
function addOps(qids, op) {
  const now = new Date().toISOString();
  for (const qid of qids) local.ops.push({ key: dev() + ":" + op + ":" + qid + ":" + now, qid, op, at: now });
  persistLocal();
}
// 解いた記録（このセッションのこの問題は1件。判定を変えたら上書き）
// ×・△で苦手の日数に達したら知らせる（Anki のリーチの知らせと同じ）。判定を○に戻せば、苦手からも外れる（記録から計算し直すため）
const leechOf = qid => { const x = allItems().find(i => i.id === qid); return x ? QB.derive(x) : null; };
function recordAttempt(it, st) {
  const was = leechOf(it.id);
  const key = dev() + ":" + ses.id + ":" + it.id;
  const ans = answersOf(it), chosen = st.chosen;
  const result = !chosen.length || !ans.length ? null : ans.length === chosen.length && ans.every(n => chosen.includes(n)) ? "正解" : "不正解";
  const ex = local.attempts.find(t => t.key === key);
  const free = ses.free || (ses.done || []).includes(it.id) ? { free: true } : {}; // 臨時の演習・総復習で始めた時点で済みの問題：履歴には残すが、復習の予定・間違い回数・苦手には数えない（QB.counts）
  if (ex) Object.assign(ex, { judge: st.judge, chosen: chosen.join(","), result }, free);
  else local.attempts.push({ qid: it.id, key, at: new Date().toISOString(), judge: st.judge, src: dev(), chosen: chosen.join(","), result, ...free });
  const now = leechOf(it.id);
  if (!free.free && now && now.leech && !(was && was.leech)) toast(`${it.label}：×・△が${now.missDays}日目です。定着しにくい問題として「苦手」に入れました`);
  persistLocal();
}
function persistLocal() { // 端末の中に保存するだけ。サーバーへ送るのは「同期する」を押したとき
  local.dirty = true;
  kvSet({ local }).catch(e => toast("記録を保存できませんでした（" + (e && e.message || e) + "）"));
}

// ---- 読み込み・書き出し ----
let toastTimer = 0;
function toast(msg, ms = 4000) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms); }

async function importData(obj) {
  if (!obj || obj.kind !== "qb-mobile-data") throw new Error("iPad用データのファイルではありません");
  // PCに入った記録（同じ key・同じ判定が問題データにある）は端末の記録から外す。まだのもの・判定を変えたものは残す
  const known = new Map();
  for (const st of [obj.items, obj.examItems]) for (const it of Object.values(st || {})) for (const t of it.attempts || []) known.set(t.key, t.judge);
  const byId = id => (obj.items || {})[id] || (obj.examItems || {})[id];
  const ids = new Set([...Object.keys(obj.items || {}), ...Object.keys(obj.examItems || {})]);
  const keep = local.attempts.filter(t => known.get(t.key) !== t.judge);
  const lost = keep.filter(t => !ids.has(t.qid)).length;
  // 操作も、PCに入ったもの（当てても変わらない）は外す。問題が無くなったものも外す
  const ops = (local.ops || []).filter(o => { const it = byId(o.qid); if (!it) return false; const a = QB.applyOps(it, [o]); return a === null || JSON.stringify(a) !== JSON.stringify(it); });
  data = { exportedAt: obj.exportedAt, importedAt: new Date().toISOString(), items: obj.items || {}, examItems: obj.examItems || {},
    qbHist: obj.qbHist || {}, qbSubj: obj.qbSubj || {} }; // QBの全解答の最後の判定と科目（科目の優先順位用）
  if (obj.images) images = obj.images; // 同期の data.json には画像が入らない（images/ から別に受け取る）
  const keys = new Set([...keep.map(t => t.key), ...ops.map(o => o.key)]);
  local = { ...local, attempts: keep, ops, exported: local.exported.filter(k => keys.has(k)) };
  await kvSet({ data, images, local });
  return { n: ids.size, lost };
}
$("importBtn").onclick = () => $("file").click();
$("file").onchange = async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  try {
    const r = await importData(JSON.parse(await f.text()));
    toast(`読み込みました（${r.n}問）` + (r.lost ? `。PCに無い問題の記録が${r.lost}件あります（書き出しには入ります）` : ""));
  } catch (err) { toast("読み込めませんでした：" + (err && err.message || err)); }
  render();
};

// 拡張機能のノートの「読み込み」にそのまま入る形（{items: {id: {id, attempts}}, examItems}）。中身はPCのものを残すため id と attempts だけ
function exportBody() {
  const items = {}, examItems = {};
  for (const t of local.attempts) {
    const st = data.examItems && data.examItems[t.qid] && !(data.items && data.items[t.qid]) ? examItems : items;
    if (!st[t.qid]) st[t.qid] = { id: t.qid, attempts: [] };
    st[t.qid].attempts.push({ key: t.key, at: t.at, judge: t.judge, src: t.src, chosen: t.chosen, result: t.result, ...(t.free ? { free: true } : {}) });
  }
  return { version: 1, exportedAt: new Date().toISOString(), from: "qb-mobile", items, examItems };
}
$("exportBtn").onclick = async () => {
  if (!local.attempts.length) { toast("書き出す記録はまだありません"); return; }
  const d = new Date(), p = n => String(n).padStart(2, "0");
  const name = `QB記録_${dev()}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  const blob = new Blob([JSON.stringify(exportBody(), null, 1)], { type: "application/json" });
  const file = new File([blob], name, { type: "application/json" });
  let ok = false;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); ok = true; }
  } catch (e) { if (e && e.name === "AbortError") return; }
  if (!ok) { // 共有できない環境はダウンロード
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); ok = true;
  }
  local.exported = local.attempts.map(t => t.key);
  await kvSet({ local });
  toast("書き出しました。PCの拡張機能の設定画面で「読み込み」からこのファイルを選んでください");
  render();
};

// ---- 同期（GitHub の非公開リポジトリ）----
// gh：{token, repo, device, syncAt, syncError}（端末の中だけに保存）
let gh = {}, syncing = false;
const b64 = text => { const b = new TextEncoder().encode(text); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
async function ghApi(path, opts = {}) {
  const r = await fetch(`https://api.github.com/repos/${gh.repo}/contents/${path}`, { ...opts, cache: "no-store",
    headers: { Authorization: "Bearer " + gh.token, Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", ...(opts.headers || {}) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(r.status === 401 ? "合鍵（トークン）が違うか期限切れです" : r.status === 403 ? "合鍵にこのリポジトリの読み書きの許可がありません" : "GitHub " + r.status);
  return opts.raw ? r : r.json();
}
const blobToDataUrl = b => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = () => no(fr.error); fr.readAsDataURL(b); });
const inPractice = () => !$("reviewView").hidden;
// 通信は「同期する」を押したときだけ（Ankiの同期と同じ。開いたとき・解いたあと・定期などの自動の同期はしない）
//   1. この端末 → サーバー（この端末の記録と操作を records/<端末>.json に置く）
//   2. PCで拡張機能があるとき：拡張機能が records/ を取り込み、PCの問題と記録・画像を data.json・images/ に置く
//   3. サーバー → この端末（data.json・ほかの端末の記録・画像を受け取る）
function ghReady() {
  if (!gh.token || !gh.repo) { $("syncSet").open = true; toast("先に「同期の設定」で合鍵を保存してください"); return false; }
  if (navigator.onLine === false) { toast("オフラインのため同期できません（解いた記録は端末に残っています）"); return false; }
  return !syncing;
}
const step = t => { syncing = t; if (!inPractice()) syncLines(); };
// この端末の記録と操作を送る（端末ごとに1ファイル。PCに入った分は、次に問題を受け取ったとき端末から外れる）。送った件数、変更が無ければ -1
async function sendRecords() {
  const path = "records/" + gh.device + ".json", sig = sigOf();
  if (sig === local.sentSig) return -1;
  const cur = await ghApi(path);
  await ghApi(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    message: "記録 " + gh.device, ...(cur && cur.sha ? { sha: cur.sha } : {}),
    content: b64(JSON.stringify({ device: gh.device, updatedAt: new Date().toISOString(), attempts: local.attempts, ops: local.ops })) }) });
  const ex = new Set(local.exported), sent = local.attempts.filter(t => !ex.has(t.key)).length + local.ops.filter(o => !ex.has(o.key)).length;
  local.exported = [...local.attempts.map(t => t.key), ...local.ops.map(o => o.key)];
  local.sentSig = sig; local.dirty = false;
  await kvSet({ local });
  return sent;
}
// 最新の問題・ほかの端末の記録・画像を受け取る
async function receiveAll() {
  let got = 0;
  const r = await ghApi("data.json", { raw: true });
  if (r) {
    const obj = await r.json();
    if (obj.exportedAt !== data.exportedAt) got = (await importData(obj)).n;
  }
  // 今日のメニュー（PCの tools/coach.py push が置く。無ければ前のまま）
  const cr = await ghApi("coach.json", { raw: true });
  if (cr) { const c = await cr.json(); if (!coach || c.builtAt !== coach.builtAt) { coach = c; await kvSet({ coach }); } }
  // ほかの端末の記録（PCがまだまとめていない分も、すぐ見えるように）
  const list = await ghApi("records");
  if (Array.isArray(list)) {
    const names = new Set();
    for (const f of list.filter(f => f.type === "file" && f.name.endsWith(".json") && f.name !== gh.device + ".json")) {
      names.add(f.name);
      if (others[f.name] && others[f.name].sha === f.sha) continue;
      const o = await (await ghApi("records/" + f.name, { raw: true })).json();
      others[f.name] = { sha: f.sha, attempts: o.attempts || [], ops: o.ops || [] };
    }
    for (const k of Object.keys(others)) if (!names.has(k)) delete others[k];
    await kvSet({ others });
  }
  // まだ端末に無い画像（問題の画像と解説の画像）
  let imgs = 0;
  for (const it of allItems()) for (const u of [...(it.preImages || []), ...(it.images || []), ...(it.expImages || [])]) {
    if (images[u]) continue;
    const ir = await ghApi("images/" + u.split("/").pop(), { raw: true });
    if (!ir) continue; // PCがまだ置いていない
    images[u] = await blobToDataUrl(await ir.blob()); imgs++;
  }
  if (imgs) await kvSet({ images });
  return { got, imgs };
}
async function syncAll(quiet = false) { // うまくいったら true（quiet：科目の優先順位の読み込み直しの途中。「同期しました」を出さない）
  if (!ghReady()) return false;
  if (extBusy) { toast("QBからの読み込み中です。終わってから同期してください"); return false; }
  $("syncBtn").disabled = true;
  if (ext) $("catchupBtn").disabled = true;
  try {
    step("同期中…（この端末の記録を送っています）");
    const sent = await sendRecords();
    let pc = null;
    if (ext) { // PC：拡張機能のデータ（QBで記録した分）をサーバーへ
      step("同期中…（PCのデータをまとめています）");
      pc = await extRequest("ghSync");
      if (!pc.ok) throw new Error("PCのデータを送れませんでした：" + (pc.error || ""));
    }
    step("同期中…（最新のデータを受け取っています）");
    const { got, imgs } = await receiveAll();
    gh.syncAt = Date.now(); gh.syncError = "";
    const parts = [];
    if (sent > 0) parts.push(`記録${sent}件を送信`);
    if (pc && pc.pulled) parts.push(`PCに記録${pc.pulled}件`);
    if (pc && pc.images) parts.push(`画像${pc.images}枚を送信`);
    parts.push(got ? `問題データ ${got}問を受信` : "問題データは前回と同じ");
    if (imgs) parts.push(`画像${imgs}枚を受信`);
    const had = !!ses, cut = syncSes();
    if (cut) parts.push(had && !ses ? "途中の総復習は、ほかの端末で終わっていました" : `途中の総復習から、ほかの端末で解いた${cut}問を外しました`);
    if (had && !ses && inPractice()) { $("reviewView").hidden = true; $("listView").hidden = false; }
    else if (cut && inPractice()) showReview(true);
    if (!quiet) toast("同期しました（" + parts.join("・") + "）");
  } catch (e) {
    gh.syncAt = Date.now(); gh.syncError = String(e && e.message || e);
    toast("同期できませんでした：" + gh.syncError);
  } finally {
    syncing = false;
    $("syncBtn").disabled = false;
    try { await kvSet({ gh }); } catch (e) {}
    if (ext) extPost({ type: "hello" }); // ボタンの状態を戻す
    if (!inPractice()) render();
  }
  return !gh.syncError;
}
$("syncBtn").onclick = () => prioBusy ? toast("科目の優先順位を読み込み直しています。終わるまで待ってください") : syncAll();

// ---- PCの拡張機能（PCのEdgeで拡張機能が入っているときだけ。拡張機能の notebridge.js が取り次ぐ）----
//   QBからデータを読み込む：QB → PC（押したときだけ。終わっても自動では同期しない）
//   同期する（上）の途中で：拡張機能が records/ を取り込み、data.json・画像を置く
const extPost = m => window.postMessage({ qbApp: true, ...m }, location.origin);
let ext = false, extBusy = ""; // 拡張機能があるか／押して結果を待っている操作
const extWait = {};
const extRequest = (what, extra = {}, ms = 10 * 60 * 1000) => new Promise(ok => {
  extWait[what] = ok;
  setTimeout(() => { if (extWait[what] === ok) { delete extWait[what]; ok({ ok: false, error: "拡張機能から返事がありません" }); } }, ms);
  extPost({ type: what, ...extra });
});
const hm = t => new Date(t).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
function onExtStatus(c, g, pending) {
  ext = true;
  $("pcBox").hidden = false; $("catchupBtn").hidden = false;
  $("catchupBtn").disabled = !!(c.running || extBusy || syncing);
  $("catchupLine").textContent = c.running ? "QBから読み込み中…（1〜2分）"
    : "QBから読み込み：" + (c.finishedAt ? hm(c.finishedAt) + (c.error ? `（失敗：${c.error}）` : `（${c.recorded || 0}件）`) : "まだ");
  $("pcLine").textContent = "PCのデータの同期：" + (g.at ? hm(g.at) + (g.ok === false ? `（失敗：${g.error}）` : "") : "まだ");
  $("pcPend").hidden = !pending;
}
let lastCatchupDone = 0;
window.addEventListener("message", e => {
  const m = e.data;
  if (e.source !== window || !m || m.qbExt !== true) return;
  if (m.type === "ready") extPost({ type: "hello" });
  else if (m.type === "status") {
    const c = m.catchup || {};
    if (catchupDone) catchupDone(c);
    else if (extBusy === "catchup" && !c.running && c.finishedAt > lastCatchupDone) extBusy = "";
    // 押した読み込みが終わったら1回だけ知らせる
    if (lastCatchupDone && c.finishedAt > lastCatchupDone && !c.running) {
      // PCのQBの画面で解いた分は、解いたときにもうPCに入っている（読み込みは0件）。この画面に出すには「同期する」が要る
      toast(c.error ? "QBから読み込めませんでした：" + c.error
        : c.recorded ? `QBから${c.recorded}件をPCに読み込みました。「同期する」を押すと、この画面とほかの端末に出ます`
        : m.pending ? "QBの新しい解答は、もうPCに入っています（PCで解いた分）。「同期する」を押すと、この画面に出ます"
        : "QBに新しい解答はありませんでした", 8000);
      lastCatchupDone = 0;
    }
    onExtStatus(c, m.gh || {}, m.pending);
  } else if (m.type === "done") {
    const r = m.result || {};
    if (extWait[m.what]) { const ok = extWait[m.what]; delete extWait[m.what]; ok(r); }
    else if (m.what === "catchup" && !r.ok) { extBusy = ""; lastCatchupDone = 0; toast("読み込みを始められませんでした：" + (r.reason || "")); }
  }
});
extPost({ type: "hello" });
$("catchupBtn").onclick = () => {
  if (syncing || prioBusy) return;
  extBusy = "catchup"; lastCatchupDone = Date.now();
  $("catchupBtn").disabled = true;
  toast("QBから読み込みます（1〜2分）");
  extPost({ type: "catchup" });
};
$("ghSave").onclick = async () => {
  const token = $("ghToken").value.trim() || gh.token, repo = $("ghRepo").value.trim();
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) { toast("リポジトリ（ユーザー名/名前）と合鍵を入れてください"); return; }
  gh = { ...gh, token, repo };
  await kvSet({ gh });
  $("ghToken").value = ""; $("syncSet").open = false;
  toast("保存しました。「同期する」で問題データを受け取れます");
};
function showGhForm() {
  $("ghRepo").value = gh.repo || "mtw6ygb4p7-netizen/qb-note-data";
  $("ghToken").placeholder = gh.token ? "合鍵は保存済み（変えるときだけ貼り付け）" : "合鍵（トークン）を貼り付け";
}

// ---- 操作 ----
$("tabs").onclick = $("tabs2").onclick = e => { const t = e.target.closest("button"); if (t && t.dataset.tab) setTab(t.dataset.tab); };
$("tagBar").onclick = e => { const b = e.target.closest("[data-tag]"); if (b) { curTag = b.dataset.tag; lsSet("qb_tag", curTag); render(); } };
// 並び順・絞り込みは端末に覚えておく
for (const id of ["sort", "filter", "todaySrc"]) { const v = lsGet("qb_" + id, ""); if (v && [...$(id).options].some(o => o.value === v)) $(id).value = v; }
$("sort").onchange = () => { lsSet("qb_sort", $("sort").value); render(); };
$("filter").onchange = () => { lsSet("qb_filter", $("filter").value); render(); };
$("todaySrc").onchange = () => { lsSet("qb_todaySrc", $("todaySrc").value); render(); };
$("list").addEventListener("toggle", e => {
  const g = e.target;
  if (!g.classList || !g.classList.contains("grp")) return;
  if (g.open) openGroups.add(g.dataset.gk); else openGroups.delete(g.dataset.gk);
  lsSet("qb_open_groups", [...openGroups]);
  openToggleLabel();
}, true);
$("list").addEventListener("click", e => {
  const rbb = e.target.closest("[data-rb]");
  if (rbb) { const it = allItems().find(x => x.id === rbb.dataset.q); if (it) rbShow(it, rbb.dataset.rb); return; }
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const key = b.closest(".item").dataset.key, members = view().byKey.get(key) || [];
  if (b.dataset.act === "solve") { startSession(undefined, members.length ? pageLabel({ members, lead: members[0] }) : "", key); return; }
  if (b.dataset.act === "del") {
    if (!confirm("この問題を記録から削除しますか？（このあとQBでまた間違えると、もう一度登録されます）")) return;
    addOps(members.map(m => m.it.id), "delete");
  } else if (b.dataset.act === "unleech") {
    if (!confirm(`「苦手」から外しますか？（今日までの間違いは数えなくなります。また${QB.LEECH}日間違えると苦手に戻ります）`)) return;
    addOps(members.filter(m => m.d.leech).map(m => m.it.id), "unleech");
  } else if (b.dataset.act === "back") {
    addOps(members.filter(m => m.d.cleared).map(m => m.it.id), "reset");
  }
  render();
});
// すべて開く／すべて閉じる（1つのボタン。閉じた見出しがあれば開く、全部開いていれば閉じる）
const grpEls = () => [...document.querySelectorAll("#list details.grp")];
function openToggleLabel() { const g = grpEls(); $("openToggle").hidden = g.length < 2; $("openToggle").textContent = g.some(x => !x.open) ? "すべて開く" : "すべて閉じる"; }
$("openToggle").onclick = () => { const g = grpEls(), open = g.some(x => !x.open); g.forEach(x => { x.open = open; }); setTimeout(openToggleLabel); };
// メニューのボタン（単元を解く・総復習のタブへ）
$("list").addEventListener("click", e => {
  const rr = e.target.closest("[data-rbref]");
  if (rr) { rbShow({ label: "苦手キーワード", text: "🔑" + rr.dataset.kwname, choices: [], answer: "", kw: [] }, rr.dataset.rbref); return; }
  if (e.target.closest("[data-prio-refresh]")) { prioRefresh(); return; }
  const b = e.target.closest("[data-coach],[data-goto],[data-coachkw]");
  if (!b) return;
  if (b.dataset.goto) setTab(b.dataset.goto); else if (b.dataset.coachkw) startKw(b.dataset.coachkw); else startUnit(b.dataset.coach);
});
$("judgeSeg").onclick = e => { const b = e.target.closest("[data-j]"); if (!b) return; judgeSel = b.dataset.j; lsSet("qb_judge", judgeSel); render(); };
// いま表示している一覧を1問ずつ（解き直して○でも、今日の復習の記録は今日のいちばん悪い評価のまま）
$("start").onclick = () => startSession();
// 見出しの「この中を解く」（押しても見出しは開閉しない）
$("list").addEventListener("click", e => {
  const b = e.target.closest("[data-grp]");
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  startSession(b.dataset.grp, b.dataset.gname);
}, true);
addEventListener("online", () => { if (!inPractice()) render(); });
addEventListener("offline", () => { if (!inPractice()) render(); });
// 日をまたいで開きっぱなしでも、今日の分を出し直す（通信はしない）
let lastDay = today();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (today() !== lastDay) {
    lastDay = today();
    if (dropStaleSes()) { $("reviewView").hidden = true; $("listView").hidden = false; }
    if (!inPractice()) render();
  }
});

// ---- 起動 ----
(async () => {
  try {
    const [d, im, lc, ot] = await Promise.all([kvGet("data"), kvGet("images"), kvGet("local"), kvGet("others")]);
    if (d) data = d;
    if (im) images = im;
    if (lc) local = { attempts: lc.attempts || [], ops: lc.ops || [], exported: lc.exported || [], sentSig: lc.sentSig, dirty: lc.dirty };
    if (ot) others = ot;
    coach = (await kvGet("coach")) || null;
    gh = (await kvGet("gh")) || {};
    if (!gh.device) { // 端末ごとの名前（記録のファイル名になる）
      const ua = navigator.userAgent;
      gh.device = (/iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1 ? "ipad" : /iPhone/.test(ua) ? "iphone" : /Windows|Macintosh|Linux x86/.test(ua) ? "pc" : "web")
        + "-" + Math.random().toString(36).slice(2, 8);
      await kvSet({ gh });
    }
  } catch (e) { toast("端末の保存領域を開けませんでした（" + (e && e.message || e) + "）"); }
  ready = true;
  showGhForm();
  dropStaleSes();
  syncSes();
  if (ses && ses.open) openSession(); else render(); // 解いている途中で閉じたなら、その問題から
  // 端末の保存を消されにくくする（ホーム画面に置いたアプリは通常消されない）
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
})();
render();
if ("serviceWorker" in navigator) {
  // 新しい版が入ったら、1回だけ開き直して新しい版にする（解いている途中なら、一覧に戻ったときに。途中の状態は残る）
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded) return;
    const goReload = () => { if (!reloaded) { reloaded = true; location.reload(); } };
    window.__swChanged = true;
    if (!inPractice()) goReload(); else toast("新しい版があります。一覧に戻ると入れ替わります");
  });
  navigator.serviceWorker.register("sw.js").then(r => r.update()).catch(() => {});
}
