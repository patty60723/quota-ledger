// 慢慢花手帳 smoke tests: open the app with a made-up ledger (fixture.json), walk through the key flows,
// and fail loudly if a number is off or the page throws. Run before every release:
//   cd tests && npm install && npx playwright install chromium && npm test
// The date is pinned to 2026-09-15 so the numbers below never drift.
import { createServer } from "node:http";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { extname, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(await readFile(join(ROOT, "tests", "fixture.json"), "utf8")).data;
const NOW = new Date("2026-09-15T12:00:00").getTime();
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

// a tiny static server for the repo root
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  try{ const body = await readFile(join(ROOT, path === "/" ? "index.html" : path)); res.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream" }); res.end(body); }
  catch{ res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, r));
const BASE = `http://localhost:${server.address().port}`;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const results = [];

// a fresh page with the fixture loaded and the clock pinned
async function openApp({ width = 390, theme, data = FIXTURE, tab = "home" } = {}){
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", acceptDownloads: true });
  await ctx.addInitScript(T => { const D = Date; class F extends D{ constructor(...a){ super(...(a.length ? a : [T])); } static now(){ return T; } } globalThis.Date = F; }, NOW);
  const d = data && structuredClone(data); if(theme && d) d.settings.theme = theme;
  if(d) await ctx.addInitScript(([x, t]) => { try{ if(!sessionStorage.seeded){ localStorage.setItem("ledger.v1", x); localStorage.setItem("ledger.tab", t); sessionStorage.seeded = 1; } }catch(e){} }, [JSON.stringify(d), tab]);
  const page = await ctx.newPage(); page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  await page.goto(`${BASE}/index.html`); await page.waitForTimeout(500);
  return page;
}
const stored = page => page.evaluate(() => JSON.parse(localStorage.getItem("ledger.v1")));
const text = (page, sel) => page.$eval(sel, e => e.innerText.replace(/\s+/g, " ").trim());
async function budgetRow(page, name){
  await page.click('[data-tab="report"]'); await page.click('[data-rseg="budget"]'); await page.waitForTimeout(150);
  return page.$$eval(".bc", (l, n) => (l.find(e => (e.querySelector(".n .t") || e.querySelector(".n"))?.innerText.trim() === n) || {}).innerText?.replace(/\s+/g, " ") || "", name);
}
function ok(cond, msg){ if(!cond) throw new Error(msg); }

async function test(name, fn){
  let page;
  try{ page = await fn(); if(page && page.errors.length) throw new Error("頁面錯誤：" + page.errors.join(" / ")); results.push([true, name]); }
  catch(e){ results.push([false, name, e.message.split("\n")[0]]); }
  finally{ if(page) await page.context().close(); }
}

await test("開啟：四個分頁都能顯示，沒有錯誤", async () => {
  const p = await openApp();
  ok(await p.$(".hero"), "首頁沒有「今天可以花」");
  for(const t of ["home", "list", "wish", "report"]){ await p.click(`[data-tab="${t}"]`); await p.waitForTimeout(100); }
  return p;
});

await test("預算進度：餐飲 2,000 / 6,000，娛樂超支 500", async () => {
  const p = await openApp();
  const food = await budgetRow(p, "餐飲"), fun = await budgetRow(p, "娛樂");
  ok(/2,000 \/ 6,000/.test(food), `餐飲顯示「${food}」`);
  ok(/超出 NT\$500/.test(fun), `娛樂顯示「${fun}」`);
  return p;
});

await test("記一筆：餐飲 100 存檔後變成 2,100", async () => {
  const p = await openApp();
  await p.click("#fab"); await p.fill("#e-amt", "100"); await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  const s = await stored(p); ok(s.months["2026-09"].some(t => t.amount === 100 && t.categoryId === "c-food"), "紀錄沒有存進去");
  const food = await budgetRow(p, "餐飲"); ok(/2,100 \/ 6,000/.test(food), `餐飲顯示「${food}」`);
  return p;
});

await test("分期：3,000 分 3 期，明細出現「分期 1/3」", async () => {
  const p = await openApp();
  await p.click("#fab"); await p.fill("#e-amt", "3000"); await p.fill("#e-title", "課程").catch(() => {});
  await p.click('.sheet [data-cat="c-med"]'); await p.check("#e-inst"); await p.waitForTimeout(100); await p.fill("#e-n", "3");
  await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  const s = await stored(p); const inst = Object.values(s.installments)[0];
  ok(inst && inst.n === 3 && inst.total === 3000, "分期沒有建立");
  await p.click('[data-tab="list"]'); await p.waitForTimeout(150);
  ok((await p.content()).includes("分期 1/3"), "明細沒有分期的第 1 期");
  return p;
});

await test("超支：娛樂跟餐飲借 500 後不再超支", async () => {
  const p = await openApp();
  await budgetRow(p, "娛樂");
  await p.$eval('[data-overcat="c-fun"]', e => e.click()); await p.waitForTimeout(200);   // the ＋ button can sit on top of it
  await p.selectOption("#o-cat", "c-food"); await p.click('.sheet [data-o="cat"]'); await p.waitForTimeout(200);
  ok(/餐飲 本期還剩/.test(await text(p, ".sheet")), "沒有顯示重新分配的結果");
  await p.click(".sheet [data-x]"); await p.waitForTimeout(150);
  const s = await stored(p); ok(Object.values(s.adjustments).some(a => a.kind === "borrow-cat"), "沒有借用紀錄");
  const fun = await budgetRow(p, "娛樂"); ok(!/超出/.test(fun), `娛樂還是「${fun}」`);
  return p;
});

await test("想買：不買了 → 省下 3,000，按復原放回清單", async () => {
  const p = await openApp({ tab: "wish" });
  await p.click('[data-wishdrop="w1"]'); await p.waitForTimeout(150);
  ok(/省下 NT\$3,000/.test(await text(p, "#toastHost")), "提示沒有省下的金額");
  ok((await stored(p)).wishes.w1.droppedOn === "2026-09-15", "沒有記下不買的日期");
  await p.click(".toastbtn"); await p.waitForTimeout(150);
  ok(!(await stored(p)).wishes.w1.droppedOn, "復原後還是不買");
  return p;
});

await test("備份：下載的檔案可以還原回同樣的資料", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="data"]'); await p.waitForTimeout(150);
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('[data-act="export"]')]);
  const file = join(await mkdtemp(join(tmpdir(), "mmh-")), "backup.json"); await dl.saveAs(file);
  const bk = JSON.parse(await readFile(file, "utf8"));
  ok(bk.app === "慢慢花手帳" && bk.data.months["2026-09"].length === 7, "備份內容不對");
  await p.evaluate(() => { const s = JSON.parse(localStorage.getItem("ledger.v1")); s.months["2026-09"] = []; localStorage.setItem("ledger.v1", JSON.stringify(s)); });
  await p.setInputFiles("#f-json", file); await p.waitForTimeout(300);
  ok((await stored(p)).months["2026-09"].length === 7, "還原後筆數不對");
  return p;
});

await test("匯出 CSV：每筆一列，支出是負數，分期列出每一期", async () => {
  const d = structuredClone(FIXTURE);
  d.installments = { i1: { id: "i1", title: "課程", categoryId: "c-med", total: 3000, n: 3, per: 1000, first: 1000, date: "2026-09-10", startPeriod: "2026-09", status: "active", createdAt: 1 } };
  const p = await openApp({ data: d });
  await p.click('[data-act="more"]'); await p.click('[data-m="data"]'); await p.waitForTimeout(150);
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('[data-act="export-csv"]')]);
  const file = join(await mkdtemp(join(tmpdir(), "mmh-")), "x.csv"); await dl.saveAs(file);
  const lines = (await readFile(file, "utf8")).replace(/^\ufeff/, "").split("\r\n");
  ok(lines[0].startsWith("日期,收支,類別,名稱,金額"), "標題列不對");
  ok(lines.length === 1 + 7 + 3, `應有 10 筆，實際 ${lines.length - 1} 筆`);
  ok(lines.includes("2026-09-12,支出,娛樂,演唱會,-2500,想要,,,,,"), "演唱會那一列不對");
  ok(lines.some(l => l.startsWith("2026-09-10,支出,醫療,課程,-1000,") && l.includes("分期 1/3")), "分期第 1 期不對");
  return p;
});

await test("月曆：點 9/3 後「記一筆 9/3 的帳」會帶入日期", async () => {
  const p = await openApp({ tab: "list" });
  await p.evaluate(() => [...document.querySelectorAll("button")].find(e => e.innerText.trim() === "月曆")?.click()); await p.waitForTimeout(100);
  await p.click('[data-calday="2026-09-03"]'); await p.click('[data-act="cal-add"]'); await p.waitForTimeout(150);
  ok(await p.$eval("#e-date", e => e.value) === "2026-09-03", "日期沒有帶入");
  return p;
});

await test("返回鍵：關掉彈出畫面 → 離開設定 → 回到今天", async () => {
  const p = await openApp();
  const where = () => p.evaluate(() => ({ sheet: !!document.getElementById("scrim"), tab: document.querySelector("[data-tab][aria-current]")?.dataset.tab || "settings" }));
  const back = async () => { await p.evaluate(() => history.back()); await p.waitForTimeout(200); };
  await p.click('[data-act="more"]'); await p.click('[data-m="budget"]'); await p.waitForTimeout(150);
  await p.click("[data-cat]"); await p.waitForTimeout(150);
  await back(); let w = await where(); ok(!w.sheet && w.tab === "settings", `第 1 次返回後：${JSON.stringify(w)}`);
  await p.mouse.click(5, 300); await p.waitForTimeout(100);
  await back(); w = await where(); ok(w.tab === "home", `第 2 次返回後：${JSON.stringify(w)}`);
  return p;
});

await test("固定收支：只有待確認是黃色標籤，其他狀態是灰色小字", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  const rows = await p.$$eval("[data-rec]", l => Object.fromEntries(l.map(e => [e.querySelector(".t").innerText,
    { badge: e.querySelector(".tag")?.innerText || "", quiet: e.querySelector(".recst")?.innerText || "", tick: !!e.querySelector(".recst svg"), sub: e.querySelector(".sub").innerText }])));
  // only things that need doing get a yellow badge
  for(const name of ["電信", "水費"]) ok(rows[name].badge === "待確認" && !rows[name].quiet, `${name}：${JSON.stringify(rows[name])}`);
  // the rest are quiet text in the second line, no badge
  const quiet = { "房租": "本月已確認", "薪水": "本月已確認", "健身房": "本月略過", "保險": "9/20 到期", "串流平台": "10 月開始" };
  for(const [name, v] of Object.entries(quiet)) ok(!rows[name].badge && rows[name].quiet === v, `${name}：預期小字「${v}」，實際 ${JSON.stringify(rows[name])}`);
  ok(rows["房租"].tick && rows["薪水"].tick && !rows["健身房"].tick, "只有「本月已確認」該有 ✓");
  ok(!rows["舊健保補充"].badge && !rows["舊健保補充"].quiet && /已關閉/.test(rows["舊健保補充"].sub), `已關閉：${JSON.stringify(rows["舊健保補充"])}`);
  return p;
});

await test("固定收支：上方提示的筆數跟待確認的項目一致，點了回首頁", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  const tagged = await p.$$eval("[data-rec] .tag.warn", l => l.length);
  ok(/有 2 筆固定收支待確認/.test(await text(p, ".recgo")) && tagged === 2, `提示是「${await text(p, ".recgo")}」，待確認標籤 ${tagged} 個`);
  await p.click(".recgo"); await p.waitForTimeout(150);
  ok(await p.$eval("[data-tab][aria-current]", e => e.dataset.tab) === "home", "沒有回到首頁");
  ok(await p.$$eval("[data-confirm]", l => l.length) === 2, "首頁可以確認的筆數不是 2");
  return p;
});

await test("固定收支：點列表是編輯，不會直接確認", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  await p.click('[data-rec="r-phone"]'); await p.waitForTimeout(150);
  ok(/編輯固定收支/.test(await text(p, ".sheet h2")), "點了沒有打開編輯");
  ok(!(await stored(p)).runs["r-phone_2026-09"], "點列表就被確認了");
  return p;
});

await test("固定收支：在首頁確認後，列表改成已確認、提示筆數減少", async () => {
  const p = await openApp();
  await p.click('[data-confirm="r-phone_2026-09"]'); await p.waitForTimeout(200);
  ok((await stored(p)).runs["r-phone_2026-09"]?.status === "confirmed", "首頁確認沒有記下來");
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  const st = await p.$eval('[data-rec="r-phone"]', e => [e.querySelector(".tag")?.innerText || "", e.querySelector(".recst")?.innerText || ""]);
  ok(!st[0] && st[1] === "本月已確認", `電信顯示 ${JSON.stringify(st)}`);
  ok(/有 1 筆固定收支待確認/.test(await text(p, ".recgo")), `提示是「${await text(p, ".recgo")}」`);
  return p;
});

await test("固定收支：全部處理完，上方提示消失", async () => {
  const d = structuredClone(FIXTURE);
  d.runs["r-phone_2026-09"] = { status: "confirmed", at: 1 }; d.runs["r-water_2026-08"] = { status: "skipped", at: 1 };
  const p = await openApp({ data: d });
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  ok(!(await p.$(".recgo")), "沒有待確認卻還有提示");
  ok(await p.$eval('[data-rec="r-water"] .recst', e => e.innerText) === "9/25 到期", "水費處理完上個月後，應該顯示本月到期日");
  return p;
});

await test("取消略過：編輯固定收支列出已略過的月份，按取消後回到待確認；略過後的提示也能復原", async () => {
  const d = structuredClone(FIXTURE);
  d.runs["r-phone_2026-09"] = { status: "confirmed", at: 1 }; d.runs["r-water_2026-08"] = { status: "skipped", at: 1 };
  const p = await openApp({ data: d });
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(150);
  ok(!(await p.$(".recgo")), "略過後不該有待確認提示");
  await p.click('[data-rec="r-water"]'); await p.waitForTimeout(200);
  ok(/2026 年 8 月/.test(await text(p, "#r-skipped")), `已略過的月份：${await text(p, "#r-skipped")}`);
  await p.click('[data-unskip="r-water_2026-08"]'); await p.waitForTimeout(200);
  ok(!(await p.$("#r-skipped")), "取消後這一區應該消失");
  ok(!("r-water_2026-08" in (await stored(p)).runs), "紀錄應該被移除");
  await p.click("#sheet [data-x], .sheet [data-x]"); await p.waitForTimeout(200);
  ok(/有 1 筆固定收支待確認/.test(await text(p, ".recgo")), `提示是「${await text(p, ".recgo")}」`);
  // skipping from 今天 offers an immediate undo
  await p.click('[data-tab="home"]'); await p.waitForTimeout(200);
  await p.click('[data-skip="r-water_2026-08"]'); await p.waitForTimeout(200);
  ok(!(await p.$('[data-skip="r-water_2026-08"]')), "略過後這筆應該消失");
  await p.click(".toastbtn"); await p.waitForTimeout(200);
  ok(await p.$('[data-skip="r-water_2026-08"]'), "按復原後這筆應該回來");
  return p;
});

await test("導覽：每一步都能跟著走完，亮的是對的東西，點亮處以外沒反應，不會改到資料", async () => {
  const p = await openApp();
  const before = JSON.stringify((await stored(p)).months);
  await p.click('[data-act="more"]'); await p.click('[data-m="prefs"]'); await p.click('[data-act="tour"]'); await p.waitForTimeout(400);
  const spot = () => p.evaluate(() => { const t = document.querySelector(".tour"); if(!t) return null; if(t.classList.contains("tend")) return { end: true };
    const r = document.querySelector(".tring").getBoundingClientRect();
    return { ch: document.querySelector(".tch").innerText, text: document.querySelector(".ttx").innerText, ack: t.classList.contains("tack"), miss: t.classList.contains("tmiss"), x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  const chapters = new Set(); let steps = 0, acks = 0;
  for(let k = 0; k < 60; k++){
    await p.waitForTimeout(120);   // let the ring move to the new spot before reading where it is
    const s = await spot(); ok(s, "導覽中途消失");
    if(s.end) break;
    if(s.miss){ await p.waitForTimeout(300); continue; }
    chapters.add(s.ch); steps++; if(process.env.TOURDBG) console.log("   ", steps, s.ack ? "ack" : "tap", s.text.slice(0, 24));
    if(steps === 3){ await p.mouse.click(20, 140); await p.waitForTimeout(150); ok((await spot()).text === s.text, "點亮處以外也前進了"); }
    const named = !s.ack && s.text.replace(/<[^>]+>/g, "").match(/點「(.+?)」/);   // a step that says 點「X」 must light a button that reads X
    if(named){
      const label = await p.evaluate(([x, y]) => (document.elementFromPoint(x, y)?.closest("button") || {}).innerText || "", [s.x, s.y]);
      ok(label.replace(/\s+/g, "").includes(named[1]), `說「點「${named[1]}」」，亮的卻是「${label.trim()}」`);
    }
    if(/點「預算進度」/.test(s.text)){   // the ring must be on the 預算進度 switch itself, not a row that also links there
      const hit = await p.evaluate(([x, y]) => { const e = document.querySelector('.rseg [data-rseg="budget"]').getBoundingClientRect(); return x > e.left && x < e.right && y > e.top && y < e.bottom; }, [s.x, s.y]);
      ok(hit, "「預算進度」那一步亮錯地方");
    }
    if(/填入金額/.test(s.text)){   // calculator stays open to be used; only 「＝ 填入金額」 moves on
      ok(await p.$(".sheet .calc"), "點計算機後沒有停在計算機");
      for(const k of ["3","5","0","+","1","2","0"]) await p.click(`.sheet .calc [data-k="${k}"]`);
      await p.waitForTimeout(450); ok((await spot()).text === s.text, "按計算機的鍵就跳到下一步了");
      await p.mouse.click(s.x, s.y); await p.waitForTimeout(450);
      ok(await p.$eval("#e-amt", e => e.value) === "470", "計算結果沒有填進金額"); continue;
    }
    if(/設定/.test(s.text) && s.ack){   // the settings gear is lit too, not left in the dark
      const cls = await p.evaluate(() => { const r = document.querySelector('.top [data-act="more"]').getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).className; });
      ok(cls === "tcover", `說到設定，齒輪卻是暗的（${cls}）`);
    }
    if(s.ack) ok(!/選一個|點一個|點「|先輸入/.test(s.text), `說明步驟叫人去點，卻點不到：${s.text}`);   // text that asks for a tap must be a tap step
    if(/類別試試/.test(s.text)){   // the category step really lets a chip be picked
      const picked = await p.evaluate(() => { const c = [...document.querySelectorAll('.sheet .chips .chip[aria-pressed="false"]')].pop(); if(!c) return null; const r = c.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, c.dataset.cat]; });
      ok(picked, "找不到可以選的類別"); await p.mouse.click(picked[0], picked[1]); await p.waitForTimeout(450);
      ok(await p.$eval(`.sheet .chip[data-cat="${picked[2]}"]`, e => e.getAttribute("aria-pressed")) === "true", "導覽中點類別沒有選到"); continue;
    }
    if(s.ack){ acks++; await p.mouse.click(s.x, s.y); await p.waitForTimeout(150); ok((await spot()).text === s.text, `說明步驟點亮處就前進了：${s.text}`); await p.click(".tok button"); }
    else await p.mouse.click(s.x, s.y);
    await p.waitForTimeout(450);
  }
  ok([...chapters].join() === "今天可以花,記一筆,其他功能", `段落：${[...chapters].join()}`);
  // the calculator step reads as two (closed, then open) in this loop
  ok(steps === 8 && acks === 2, `走了 ${steps} 步（${acks} 步是「知道了」）`);
  ok(JSON.stringify((await stored(p)).months) === before, "導覽改到了資料");
  await p.click('[data-tg="go"]'); await p.waitForTimeout(200);
  ok(!(await p.$(".tour")) && await p.$eval("[data-tab][aria-current]", e => e.dataset.tab) === "home", "結束後沒有回到首頁");
  return p;
});

await test("導覽：途中按返回鍵就結束導覽，不會卡在暗掉的畫面", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="prefs"]'); await p.click('[data-act="tour"]'); await p.waitForTimeout(400);
  const ring = async () => p.evaluate(() => { const r = document.querySelector(".tring").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await p.click(".tok button").catch(() => {});                       // step 1 may be 知道了 or a tap
  for(let k = 0; k < 3 && !(await p.$(".sheet")); k++){ await p.waitForTimeout(200); if(await p.$(".tour.tack")) await p.click(".tok button"); else { const [x, y] = await ring(); await p.mouse.click(x, y); } await p.waitForTimeout(500); }
  ok(await p.$(".sheet"), "沒有走到記帳畫面那一步");
  await p.evaluate(() => history.back()); await p.waitForTimeout(400);
  ok(!(await p.$(".tour")) && !(await p.$(".sheet")), "按返回後導覽或記帳畫面還在");
  return p;
});

await test("導覽：可以隨時跳過", async () => {
  const p = await openApp();
  await p.click('[data-act="more"]'); await p.click('[data-m="prefs"]'); await p.click('[data-act="tour"]'); await p.waitForTimeout(400);
  await p.click(".tskip"); await p.waitForTimeout(200);
  ok(!(await p.$(".tour")), "跳過後導覽還在");
  return p;
});

// tips: shown once, the first time someone opens a screen on their own
const NEW_USER = (() => { const d = structuredClone(FIXTURE); d.settings.tips = {}; return d; })();
const tipText = p => p.evaluate(() => document.querySelector(".tour.ttip .ttx")?.innerText || "");
const okTip = async p => { await p.click(".tour.ttip .tok button"); await p.waitForTimeout(200); };

await test("提示：新使用者第一次打開各頁都會出現一次，看過就不再出現", async () => {
  const p = await openApp({ data: NEW_USER });
  const seen = [];
  await p.click("#fab"); await p.waitForTimeout(600);
  ok(/必要、需要或想要/.test(await tipText(p)), "第一次記帳沒有提示"); await okTip(p);
  ok(/分期／分攤/.test(await tipText(p)), "記帳提示沒有第二步"); await okTip(p); seen.push("記帳");
  await p.click(".sheet [data-x]"); await p.waitForTimeout(300);
  for(const [tabName, re] of [["list", /月曆/], ["wish", /冷靜 7 天/], ["report", /預算進度/]]){
    await p.click(`#tabs [data-tab="${tabName}"]`); await p.waitForTimeout(600);
    ok(re.test(await tipText(p)), `第一次打開 ${tabName} 沒有提示`); await okTip(p); seen.push(tabName);
  }
  await p.click('[data-act="more"]'); await p.click('[data-m="budget"]'); await p.waitForTimeout(300); await p.click('[data-bseg="save"]'); await p.waitForTimeout(600);
  ok(/存錢罐/.test(await tipText(p)), "第一次看儲蓄沒有提示"); await okTip(p);
  await p.click('[data-act="back"]'); await p.click('[data-act="more"]'); await p.click('[data-m="data"]'); await p.waitForTimeout(600);
  ok(/備份/.test(await tipText(p)), "第一次看資料與備份沒有提示"); await okTip(p);
  ok(Object.keys((await stored(p)).settings.tips).length === 6, "看過的提示沒有全部記下來");
  await p.click('[data-act="back"]'); await p.waitForTimeout(200);
  for(const tabName of ["list", "wish", "report"]){ await p.click(`#tabs [data-tab="${tabName}"]`); await p.waitForTimeout(600); ok(!(await p.$(".tour")), `${tabName} 第二次打開又出現提示`); }
  return p;
});

await test("提示：第一次記帳不跳提示，存了第一筆之後才出現", async () => {
  const d = structuredClone(NEW_USER); d.months = {};
  const p = await openApp({ data: d });
  await p.click("#fab"); await p.waitForTimeout(600); ok(!(await p.$(".tour")), "第一次記帳就跳出提示");
  await p.fill("#e-amt", "100"); await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(300);
  await p.click("#fab"); await p.waitForTimeout(600); ok(/必要、需要或想要/.test(await tipText(p)), "存了第一筆後沒有記帳提示");
  return p;
});

await test("提示：直接點亮起來的按鈕，提示關掉、按鈕照常作用", async () => {
  const p = await openApp({ data: NEW_USER });
  await p.click('#tabs [data-tab="list"]'); await p.waitForTimeout(600);
  ok(/月曆/.test(await tipText(p)), "沒有明細提示");
  const r = await p.$eval('[data-lseg="cal"]', e => { const b = e.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; });
  await p.mouse.click(r[0], r[1]); await p.waitForTimeout(400);
  ok(!(await p.$(".tour")), "點了亮的按鈕，提示還在");
  ok(await p.$eval('[data-lseg="cal"]', e => e.getAttribute("aria-pressed") === "true" || e.classList.contains("on") || e.getAttribute("aria-selected") === "true"), "點了月曆卻沒有切過去");
  return p;
});

await test("提示：按「不再顯示提示」之後，其他頁也不會再出現", async () => {
  const p = await openApp({ data: NEW_USER });
  await p.click('#tabs [data-tab="list"]'); await p.waitForTimeout(600);
  await p.click(".tour.ttip .tskip"); await p.waitForTimeout(200);
  ok((await stored(p)).settings.tipsOff === true, "沒有記下不再顯示");
  await p.click('#tabs [data-tab="wish"]'); await p.waitForTimeout(600);
  ok(!(await p.$(".tour")), "關掉後還是出現提示");
  return p;
});

await test("提示：已經在用的人（沒有提示紀錄）不會突然跳出提示", async () => {
  const p = await openApp();
  for(const tabName of ["list", "wish", "report"]){ await p.click(`#tabs [data-tab="${tabName}"]`); await p.waitForTimeout(600); ok(!(await p.$(".tour")), `${tabName} 跳出提示`); }
  await p.click("#fab"); await p.waitForTimeout(600); ok(!(await p.$(".tour")), "記帳畫面跳出提示");
  ok(!(await stored(p)).settings.tips, "沒看提示卻寫入了提示紀錄");
  return p;
});

await test("設定的五個頁面都能打開", async () => {
  const p = await openApp();
  for(const m of ["budget", "fixed", "fav", "prefs", "data"]){
    await p.click('[data-act="more"]').catch(async () => { await p.click('[data-act="back"]'); await p.click('[data-act="more"]'); });
    await p.click(`[data-m="${m}"]`); await p.waitForTimeout(100);
    if(m === "budget"){ await p.click('[data-bseg="save"]'); }
    if(m === "fixed"){ await p.click('[data-fseg="inst"]'); }
    await p.click('[data-act="back"]'); await p.waitForTimeout(100);
  }
  return p;
});

// currencies: amounts are stored in the currency's smallest unit (cents for US$), so a US$ ledger reads the fixture as cents
const IN_CUR = cur => { const d = structuredClone(FIXTURE); d.settings.currency = cur; return d; };
const prefs = async p => { await p.click('[data-act="more"]'); await p.click('[data-m="prefs"]'); await p.waitForTimeout(200); };

await test("貨幣：美元帳本可以記 4.50，預算加總正確", async () => {
  const p = await openApp({ data: IN_CUR("USD") });
  ok(/20\.00 \/ 60\.00/.test(await budgetRow(p, "餐飲")), `美元餐飲顯示「${await budgetRow(p, "餐飲")}」`);
  await p.click('#tabs [data-tab="home"]'); ok(/US\$/.test(await text(p, ".hero")), "首頁沒有用 US$");
  await p.click("#fab"); await p.fill("#e-amt", "4.50"); await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  ok((await stored(p)).months["2026-09"].some(t => t.amount === 450 && t.categoryId === "c-food"), "4.50 沒有存成 450 分");
  ok(/24\.50 \/ 60\.00/.test(await budgetRow(p, "餐飲")), `記完後餐飲顯示「${await budgetRow(p, "餐飲")}」`);
  return p;
});

await test("貨幣：美元的計算機可以算小數", async () => {
  const p = await openApp({ data: IN_CUR("USD") });
  await p.click("#fab"); await p.click(".sheet [data-calc]");
  for(const k of ["3", ".", "5", "×", "2"]) await p.click(`.sheet .calc [data-k="${k}"]`);
  ok(/7\.00/.test(await text(p, "#e-expr")), `算式顯示「${await text(p, "#e-expr")}」`);
  await p.click('.sheet .calc [data-k="="]'); await p.waitForTimeout(150);
  ok(await p.$eval("#e-amt", e => e.value) === "7", "結果沒有填進金額");
  await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  ok((await stored(p)).months["2026-09"].some(t => t.amount === 700), "3.5 × 2 沒有存成 7.00");
  return p;
});

await test("貨幣：新台幣不能填小數；計算機可以用小數（例如 × 1.1 算服務費），結果有小數時不自動進位，先問要記成多少", async () => {
  const p = await openApp();
  await p.click("#fab"); await p.fill("#e-amt", "12.5");
  ok(await p.$eval("#e-amt", e => e.value) === "12", `貼上 12.5 變成「${await p.$eval("#e-amt", e => e.value)}」`);
  ok(await p.$eval("#e-amt", e => e.inputMode) === "numeric", "新台幣跳出有小數點的鍵盤");
  await p.click(".sheet [data-calc]"); ok(await p.$('.sheet .calc [data-k="."]'), "新台幣的計算機沒有小數點");
  for(const k of ["C", "1", "2", "3", "4", "×", "1", ".", "1"]) await p.click(`.sheet .calc [data-k="${k}"]`);
  const ex = await text(p, "#e-expr");
  ok(/1234 × 1\.1 = 1,357\.4$/.test(ex), `1234 × 1.1 顯示「${ex}」`);
  ok(await p.$eval("#e-amt", e => e.value) === "", "結果有小數時就自動填了整數");
  await p.click('.sheet .calc [data-k="="]'); await p.waitForTimeout(150);
  ok(await p.$(".sheet .calc"), "按「＝ 填入金額」沒問就關掉計算機");
  const pk = await p.$$eval(".sheet #e-pick [data-pick]", l => l.map(b => b.innerText.trim()));
  ok(pk.join("/") === "1,357/1,358", `要記成多少的選項是「${pk.join("/")}」`);
  await p.click('.sheet #e-pick [data-pick="1358"]'); await p.waitForTimeout(150);
  ok(await p.$eval("#e-amt", e => e.value) === "1358", `選 1,358 後金額是「${await p.$eval("#e-amt", e => e.value)}」`);
  ok(!(await p.$(".sheet .calc")), "選好後計算機沒有關");
  // pressing 儲存 with a result that still has decimals asks first and saves nothing
  const before = (await stored(p)).months["2026-09"].length;
  await p.click(".sheet [data-calc]");
  for(const k of ["C", "1", "0", "0", "÷", "3"]) await p.click(`.sheet .calc [data-k="${k}"]`);
  ok(/= ≈ 33\.33$/.test(await text(p, "#e-expr")), `100 ÷ 3 顯示「${await text(p, "#e-expr")}」`);
  await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  ok(await p.$(".sheet #e-pick:not([hidden])"), "按儲存時沒有先問要記成多少");
  ok((await stored(p)).months["2026-09"].length === before, "還沒選就存起來了");
  await p.click('.sheet #e-pick [data-pick="33"]'); await p.waitForTimeout(150);
  ok(await p.$eval("#e-amt", e => e.value) === "33", "100 ÷ 3 選 33 後金額不對");
  await p.click(".sheet [data-x]"); await p.waitForTimeout(200);
  await p.click("#fab"); await p.selectOption("#e-cur", "JPY"); await p.waitForTimeout(150); await p.fill("#e-amt", "1200.5");
  ok(await p.$eval("#e-amt", e => e.value) === "1200", "日圓外幣也能填小數");
  return p;
});

await test("貨幣：有資料時換成日圓只換符號，換成有小數的美元會被擋下", async () => {
  const p = await openApp();
  await prefs(p); await p.selectOption("#set-cur", "JPY"); await p.waitForTimeout(200);
  ok(/改成日圓/.test(await text(p, ".sheet")), "換貨幣前沒有先說明"); await p.click(".sheet [data-go]"); await p.waitForTimeout(200);
  ok((await stored(p)).settings.currency === "JPY", "沒有存下日圓");
  ok(/2,000 \/ 6,000/.test(await budgetRow(p, "餐飲")), `換成日圓後餐飲顯示「${await budgetRow(p, "餐飲")}」`);
  await p.click('#tabs [data-tab="home"]'); ok(/¥/.test(await text(p, ".hero")), "首頁沒有換成 ¥");
  await prefs(p); await p.selectOption("#set-cur", "USD"); await p.waitForTimeout(200);
  ok(/不能直接換成美元/.test(await text(p, ".sheet")), "換成美元沒有被擋下");
  ok((await stored(p)).settings.currency === "JPY", "被擋下卻還是換了貨幣");
  ok(await p.$eval("#set-cur", e => e.value) === "JPY", "選單沒有回到日圓");
  return p;
});

await test("貨幣：新使用者在設定引導選美元，收入可以填小數", async () => {
  const p = await openApp({ data: null });
  await p.click('[data-ob="next"]'); await p.selectOption("#ob-cur", "USD"); await p.waitForTimeout(150);
  ok(/US\$/.test(await text(p, ".obin")), "選了美元，收入欄位還是 NT$");
  await p.fill("#ob-inc", "3500.50"); await p.click('[data-ob="next"]'); await p.click('[data-ob="next"]'); await p.click('[data-ob="next"]'); await p.waitForTimeout(300);
  await p.click(".sheet [data-x]"); await p.waitForTimeout(200);
  const s = await stored(p);
  ok(s.settings.currency === "USD", "沒有存下美元");
  ok(Object.values(s.recurring).some(r => r.title === "薪資" && r.amount === 350050), "收入 3500.50 沒有存成 350050 分");
  return p;
});

await test("外幣：日圓 1,200、匯率 0.21 記成 NT$252，明細顯示原幣，今天下一筆沿用日圓", async () => {
  const p = await openApp();
  await p.click("#fab"); await p.selectOption("#e-cur", "JPY"); await p.waitForTimeout(150);
  ok(!(await p.$(".sheet .instbox")), "外幣還能開分期");
  await p.fill("#e-rate", "0.21"); await p.fill("#e-amt", "1200");
  ok(await p.$eval("#e-conv", e => e.value) === "252", `換算顯示「${await p.$eval("#e-conv", e => e.value)}」`);
  await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  const s = await stored(p); const t = s.months["2026-09"].find(x => x.fx);
  ok(t && t.amount === 252 && t.fx.cur === "JPY" && t.fx.amt === 1200 && t.fx.rate === 0.21, `存成 ${JSON.stringify(t)}`);
  ok(s.settings.fxRates.JPY === 0.21 && s.settings.fxDay.cur === "JPY", "沒有記住匯率和今天的外幣");
  ok(/2,252 \/ 6,000/.test(await budgetRow(p, "餐飲")), `餐飲顯示「${await budgetRow(p, "餐飲")}」`);
  await p.click('#tabs [data-tab="list"]'); await p.waitForTimeout(200);
  ok(/¥1,200/.test(await text(p, `[data-edit="${t.id}"]`)), "明細沒有顯示 ¥1,200");
  await p.click('#tabs [data-tab="home"]'); await p.click("#fab"); await p.waitForTimeout(150);
  ok(/¥/.test(await text(p, ".sheet .curpick")) && await p.$eval("#e-rate", e => e.value) === "0.21", "今天下一筆沒有沿用日圓和匯率");
  await p.selectOption("#e-cur", "TWD"); await p.fill("#e-amt", "80"); await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  ok(!(await stored(p)).settings.fxDay, "換回台幣記帳後，外幣還是會沿用");
  return p;
});

await test("外幣：隔天換回記帳貨幣；美元可以填小數；帳單出來後可以改成實際扣款", async () => {
  const d = structuredClone(FIXTURE); d.settings.fxDay = { cur: "JPY", date: "2026-09-14" }; d.settings.fxRates = { JPY: 0.21, USD: 31.5 };
  const p = await openApp({ data: d });
  await p.click("#fab"); await p.waitForTimeout(150);
  ok(/NT\$/.test(await text(p, ".sheet .curpick")) && !(await p.$("#e-rate")), "隔天還在用昨天的外幣");
  await p.selectOption("#e-cur", "KRW"); await p.waitForTimeout(150);
  ok(await p.$eval("#e-rate", e => e.value) === "0.023" && /參考匯率/.test(await text(p, ".sheet .fxconv")), "第一次用韓元沒有帶入參考匯率");
  await p.selectOption("#e-cur", "USD"); await p.waitForTimeout(150);
  ok(await p.$eval("#e-rate", e => e.value) === "31.5" && !/參考匯率/.test(await text(p, ".sheet .fxconv")), "沒有帶入記住的匯率");
  await p.fill("#e-amt", "4.50"); await p.click('.sheet [data-cat="c-med"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  let t = (await stored(p)).months["2026-09"].find(x => x.fx);
  ok(t && t.fx.amt === 450 && t.amount === 142, `US$4.50 × 31.5 存成 ${JSON.stringify(t)}`);
  await p.click('#tabs [data-tab="list"]'); await p.waitForTimeout(200); await p.click(`[data-edit="${t.id}"]`); await p.waitForTimeout(200);
  ok(/US\$4\.50/.test(await text(p, ".sheet .amount")) || await p.$eval("#e-amt", e => e.value) === "4.5", "編輯時沒有顯示原幣金額");
  await p.fill("#e-conv", "150"); await p.click(".sheet [data-save]"); await p.waitForTimeout(200);
  t = (await stored(p)).months["2026-09"].find(x => x.fx);
  ok(t.amount === 150 && t.fx.paid === true && t.fx.amt === 450, `改成實際扣款後存成 ${JSON.stringify(t)}`);
  await p.click(`[data-edit="${t.id}"]`); await p.waitForTimeout(200);
  ok(/已改成實際扣款，照匯率是 NT\$142/.test(await text(p, ".sheet .fxconv")), `編輯時說明是「${await text(p, ".sheet .fxconv")}」`);
  await p.click(".sheet [data-x]"); await p.waitForTimeout(200);
  return p;
});

await test("花費進度：今天的累計跟首頁的本期預算已用一致（含分期），開始記帳前的期別不顯示", async () => {
  const d = structuredClone(FIXTURE);   // an installment counts from day 1, so the chart's start isn't just the records
  d.installments = { i1: { id: "i1", title: "課程", categoryId: "c-food", total: 3000, n: 3, per: 1000, first: 1000, date: "2026-08-20", startPeriod: "2026-08", status: "active", createdAt: 1 } };
  const p = await openApp({ data: d });
  const left = +(await p.$eval(".hstats b", e => e.innerText)).replace(/\D/g, "");
  await p.click('#tabs [data-tab="report"]'); await p.click('[data-rseg="budget"]'); await p.waitForTimeout(300);
  const cap = +(await p.$eval("#burnbox", e => e.closest(".section").querySelector(".label").innerText)).replace(/\D/g, "");
  const take = await text(p, "#burnbox .trtake");
  ok(take.includes(`NT$${(cap - left).toLocaleString("en")}`), `花費進度說「${take}」，首頁是預算 ${cap} − 還剩 ${left}`);
  const r = await p.$eval("#burnbox .bhit", e => { const b = e.getBoundingClientRect(); return [b.left + b.width * 0.3, b.top + b.height / 2]; });
  await p.mouse.move(r[0], r[1]); await p.waitForTimeout(150);
  ok(/累計/.test(await text(p, "#burnbox .tip")), "滑過圖表沒有顯示數字");
  await p.click(".period button:first-child"); await p.waitForTimeout(300);
  ok(!(await p.$("#burnbox")), "開始記帳前的期別也顯示了花費進度");
  return p;
});

await test("需要注意：這個月還沒用到警戒線、但今年超過年度上限，標成年度超支，不是快用完", async () => {
  const d = structuredClone(FIXTURE); d.categories["c-food"].yearlyLimit = 1500;   // 餐飲 this month 2,000 / 6,000 (33%)
  const p = await openApp({ data: d });
  const row = await p.evaluate(() => [...document.querySelectorAll(".trow")].find(e => e.innerText.includes("餐飲"))?.innerText.replace(/\s+/g, " ") || "");
  ok(/年度超支/.test(row) && /2026 年已花 NT\$2,000，年度上限 NT\$1,500/.test(row) && !/快用完/.test(row), `首頁顯示「${row}」`);
  const bud = await budgetRow(p, "餐飲");
  ok(/年度超支/.test(bud), `預算進度顯示「${bud}」`);
  return p;
});

await test("年度超支：點了可以看今年這個類別的每一筆，加總跟年度已花一致；年報的類別也能點", async () => {
  const d = structuredClone(FIXTURE); d.categories["c-food"].yearlyLimit = 1500;
  d.months["2026-03"] = [{ id: "m3", date: "2026-03-10", type: "expense", categoryId: "c-food", amount: 300, title: "春酒", note: "", createdAt: 1 }];
  const p = await openApp({ data: d });
  await p.evaluate(() => [...document.querySelectorAll(".trow")].find(e => e.innerText.includes("餐飲"))?.click()); await p.waitForTimeout(250);
  const sh = await text(p, ".sheet");
  ok(/餐飲・2026 年/.test(sh) && /已花 NT\$2,300/.test(sh) && /年度上限 NT\$1,500/.test(sh) && /超出 NT\$800/.test(sh), `年度明細是「${sh.slice(0, 120)}」`);
  ok(/3 月/.test(sh) && /春酒/.test(sh) && /9 月/.test(sh), "年度明細沒有依月份列出每一筆");
  await p.click(".sheet [data-x]"); await p.waitForTimeout(200);
  await p.click('#tabs [data-tab="report"]'); await p.click('.rmode [data-act="ymode"]'); await p.waitForTimeout(200);
  await p.click('.yrank [data-yearlist="c-food"]'); await p.waitForTimeout(250);
  ok(/餐飲・2026 年/.test(await text(p, ".sheet")), "年報的類別點了沒有打開今年的紀錄");
});

await test("選月份：點期間標題可以直接跳到有紀錄的月份，明細和看懂都可以", async () => {
  const d = structuredClone(FIXTURE); d.months["2026-03"] = [{ id: "m3", date: "2026-03-10", type: "expense", categoryId: "c-food", amount: 321, title: "早餐", note: "", createdAt: 1 }]; d.months["2025-11"] = [{ id: "m4", date: "2025-11-20", type: "expense", categoryId: "c-fun", amount: 88, title: "電影", note: "", createdAt: 2 }];
  const p = await openApp({ data: d, tab: "list" });
  await p.click('[data-act="pickp"]'); await p.waitForTimeout(200);
  ok(await p.$('.sheet .pkm.has[data-pk="2026-03"]') && !(await p.$('.sheet .pkm.has[data-pk="2026-05"]')) && await p.$('.sheet [data-py="2025"]'), "有紀錄的月份或年份沒有標出來");
  await p.click('.sheet [data-pk="2026-03"]'); await p.waitForTimeout(200);
  ok(/2026 年 3 月/.test(await text(p, ".period")) && /早餐/.test(await text(p, ".txlist")), "明細沒有跳到 3 月");
  await p.click('#tabs [data-tab="report"]'); await p.click('[data-act="pickp"]'); await p.waitForTimeout(200);
  await p.click('.sheet [data-pk="2026-09"]'); await p.waitForTimeout(200);
  ok(/2026 年 9 月/.test(await text(p, ".period")), "看懂沒有跳到 9 月");
  await p.click('.rmode [data-act="ymode"]'); await p.waitForTimeout(200);
  ok(/2026 年到目前支出/.test(await text(p, ".ysum")) && /NT\$20,621/.test(await text(p, ".ysum")), `年報總覽是「${await text(p, ".ysum")}」`);
  // several years: pick the year first, then the month; in 年報 the picker lists years
  await p.click('[data-act="pickp"]'); await p.waitForTimeout(200);
  ok(!(await p.$(".sheet .pkgrid")) && await p.$('.sheet [data-py="2025"]'), "年報的選擇不是年份");
  await p.click('.sheet [data-py="2025"]'); await p.waitForTimeout(200);
  ok(/2025 年支出 NT\$88/.test(await text(p, ".ysum")), `選 2025 後年報是「${await text(p, ".ysum")}」`);
  await p.click('.rmode [data-act="mmode"]'); await p.waitForTimeout(200);
  await p.click('[data-act="pickp"]'); await p.click('.sheet [data-py="2026"]'); await p.waitForTimeout(150);
  ok(await p.$('.sheet .pkm.has[data-pk="2026-03"]') && !(await p.$('.sheet [data-pk="2025-11"]')), "選了 2026 年，月份沒有跟著換");
  await p.click('.sheet [data-py="2025"]'); await p.waitForTimeout(150); await p.click('.sheet [data-pk="2025-11"]'); await p.waitForTimeout(200);
  ok(/2025 年 11 月/.test(await text(p, ".period")), "沒有跳到 2025 年 11 月");
  return p;
});

await test("存成常用：同名同金額 30 天內第 4 次才問，第 3 次或 30 天前的不算", async () => {
  const d = structuredClone(FIXTURE);
  const add = (id, date) => d.months[date.slice(0, 7)].push({ id, date, type: "expense", categoryId: "c-food", amount: 65, title: "咖啡", note: "", createdAt: 1 });
  d.months["2026-08"] = []; add("k1", "2026-08-10"); add("k2", "2026-09-01"); add("k3", "2026-09-05");   // 8/10 is more than 30 days before 9/15
  const p = await openApp({ data: d });
  const rec = async () => { await p.click("#fab"); await p.waitForSelector("#e-amt"); await p.fill("#e-amt", "65"); await p.fill("#e-title", "咖啡"); await p.click('.sheet [data-cat="c-food"]'); await p.click(".sheet [data-save]"); await p.waitForTimeout(250); };
  await rec(); ok(!/要存成常用嗎/.test(await p.evaluate(() => document.body.innerText)), "30 天內第 3 次就問了");
  await rec();
  const asked = await p.waitForFunction(() => /「咖啡」65 最近記了 4 次/.test(document.body.innerText), null, { timeout: 3000 }).then(() => true, () => false);
  if(!asked){ const st = await p.evaluate(() => ({ n: JSON.parse(localStorage.getItem("ledger.v1")).months["2026-09"].filter(t => t.title === "咖啡").length, toast: document.querySelector("#toastHost").innerText, sheet: document.querySelector(".sheet")?.innerText.slice(0, 80) || "" }));
    ok(false, `30 天內第 4 次沒有問（9 月咖啡 ${st.n} 筆，提示「${st.toast}」，畫面「${st.sheet}」）`); }
  return p;
});

await test("這期發現：買了好幾次會預估整期並跟上期比；分期買下的那天算有花錢", async () => {
  const d = structuredClone(FIXTURE);
  const tea = (id, date, amount) => (d.months[date.slice(0, 7)] ||= []).push({ id, date, type: "expense", categoryId: "c-fun", amount, title: "珍奶", note: "", nw: "want", createdAt: 1 });
  tea("b0", "2026-08-05", 60); tea("b1", "2026-09-02", 50); tea("b2", "2026-09-08", 60); tea("b3", "2026-09-10", 55); tea("b4", "2026-09-12", 65);
  let p = await openApp({ data: d });
  const cards = () => p.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const all = await cards();
  ok(/這期買了 4 次「珍奶」/.test(all) && /整期約 NT\$460/.test(all) && /上期同一時間 1 次/.test(all), "買了好幾次的卡片沒有預估或上期比較");
  ok(/這期有 9 天沒有花錢/.test(all) && /不算固定支出和分期每期的金額/.test(all), "沒花錢的天數或說明不對");
  await p.context().close();
  d.installments = { i1: { id: "i1", title: "手機", categoryId: "c-fun", total: 12000, n: 12, per: 1000, first: 1000, date: "2026-09-04", startPeriod: "2026-09", status: "active", createdAt: 1 } };
  p = await openApp({ data: d });
  ok(/這期有 8 天沒有花錢/.test(await cards()), "用分期買手機的那天還是算沒花錢");
  return p;
});

await test("明細帳本列：沒有對應圖示的類別顯示類別色小圓點，不顯示名稱第一個字；購物、自我成長有圖示", async () => {
  const d = structuredClone(FIXTURE);
  const cats = [["c-x1", "雜項"], ["c-x2", "購物"], ["c-x3", "自我成長"]];
  cats.forEach(([id, name], i) => { d.categories[id] = { id, name, type: "expense", monthlyLimit: null, warn: false, sort: 20 + i, archived: false }; });
  cats.forEach(([id, name], i) => d.months["2026-09"].push({ id: "tx-" + id, date: "2026-09-13", type: "expense", categoryId: id, amount: 100 + i, title: name + "測試", note: "", createdAt: 1789000000000 + i }));
  const p = await openApp({ data: d, tab: "list" });
  const marks = await p.$$eval(".tx.lrow", l => l.filter(r => /測試/.test(r.innerText)).map(r => { const c = r.querySelector(".cic");
    return { t: r.querySelector(".tt").innerText, dot: !!c.querySelector(".cdot"), svg: !!c.querySelector("svg"), text: c.innerText.trim() }; }));
  const by = Object.fromEntries(marks.map(m => [m.t, m]));
  ok(by["雜項測試"]?.dot && !by["雜項測試"].text, `雜項的帳本列顯示「${by["雜項測試"]?.text}」，不是小圓點`);
  ok(by["購物測試"]?.svg, "購物沒有圖示");
  ok(by["自我成長測試"]?.svg, "自我成長沒有圖示");
  return p;
});
await test("想買：類別有年度預算時，會超出或已經超出就不顯示「可以買」", async () => {
  const used = FIXTURE.months["2026-09"].filter(t => t.categoryId === "c-med" && t.type === "expense").reduce((a, t) => a + t.amount, 0);
  const label = async lim => {
    const d = structuredClone(FIXTURE); d.categories["c-med"].yearlyLimit = lim;
    d.wishes.w2 = { id: "w2", name: "護膝", url: "", categoryId: "c-med", need: "want", price: 500, deadline: "", note: "", addedOn: "2026-09-01", createdAt: 1788300000000 };
    const p = await openApp({ data: d, tab: "wish" });
    const card = await p.$$eval(".card.wish", l => (l.find(c => /護膝/.test(c.innerText)) || {}).innerText?.replace(/\s+/g, " ") || "");
    if(p.errors.length) throw new Error("頁面錯誤：" + p.errors.join(" / "));
    await p.context().close(); return card;
  };
  ok(used > 0, "測試資料沒有醫療支出");
  const fine = await label(used + 10000); ok(/可以買/.test(fine) && !/年度/.test(fine), `年度預算夠時：「${fine.slice(0, 60)}」`);
  const will = await label(used + 100); ok(/會超出年度預算/.test(will) && !/可以買/.test(will), `買了會超出年度預算時：「${will.slice(0, 60)}」`);
  ok(/今年已花 NT\$/.test(will) && /會超出 NT\$400/.test(will), `沒有寫出今年已花多少、會超出多少：「${will}」`);
  const over = await label(used - 1); ok(/年度已超支/.test(over) && !/可以買/.test(over), `已經超過年度預算時：「${over.slice(0, 60)}」`);
});
await test("記一筆：預算提示簡短寫出還剩多少和百分比；超出時寫已用百分比；記到別的月份才寫月份", async () => {
  const p = await openApp();
  await p.click("#fab"); await p.fill("#e-amt", "100"); await p.click('.sheet [data-cat="c-food"]'); await p.waitForTimeout(150);
  const h1 = await text(p, "#e-hint");
  ok(/^記下後，餐飲還剩 NT\$ ?3,900（65%）$/.test(h1), `餐飲記 100 的提示是「${h1}」`);
  await p.fill("#e-amt", "4500"); await p.waitForTimeout(150);
  const h2 = await text(p, "#e-hint");
  ok(/^記下後，餐飲超出 NT\$ ?500（已用 108%）$/.test(h2), `餐飲記 4,500 的提示是「${h2}」`);
  await p.fill("#e-amt", "100"); await p.fill("#e-date", "2026-08-20"); await p.dispatchEvent("#e-date", "change"); await p.waitForTimeout(150);
  const h3 = await text(p, "#e-hint");
  ok(/^記下後，餐飲 8 月還剩/.test(h3), `記到 8 月的提示是「${h3}」`);
  return p;
});
await test("看懂圓餅：「其他」點開會列出包含的類別和金額，點類別看紀錄；只多一類時直接寫類別名稱", async () => {
  const build = n => { const d = structuredClone(FIXTURE);
    for(let i = 0; i < n; i++){ const id = "c-e" + i; d.categories[id] = { id, name: "小類" + i, type: "expense", monthlyLimit: null, warn: false, sort: 30 + i, archived: false };
      d.months["2026-09"].push({ id: "t-e" + i, date: "2026-09-10", type: "expense", categoryId: id, amount: 50 + i, title: "小類" + i, note: "", createdAt: 1789100000000 + i }); }
    return d; };
  const open = async d => { const p = await openApp({ data: d, tab: "report" }); await p.click('[data-rview="pie"]'); await p.waitForTimeout(200); return p; };
  // 3 daily categories in the fixture (房租 is fixed) + 5 small ones = 8: five shown, 其他 3 類
  let p = await open(build(5));
  const row = await text(p, ".dl.dother");
  ok(/其他 3 類/.test(row), `其他那列是「${row}」`);
  ok(await p.$eval("#dsub", e => e.hidden), "其他一開始就展開了");
  await p.click(".dl.dother"); await p.waitForTimeout(150);
  const subs = await p.$$eval("#dsub .dl", l => l.map(e => e.innerText.replace(/\s+/g, " ").trim()));
  ok(subs.length === 3 && subs.every(t => /小類\d/.test(t)), `展開後是「${subs.join(" / ")}」`);
  const sum = subs.reduce((a, t) => a + +t.match(/小類\d (\d+)/)[1], 0);
  ok(row.includes(String(sum)), `其他 ${row} 跟展開的合計 ${sum} 對不上`);
  await p.click("#dsub .dl"); await p.waitForTimeout(250);
  ok(/小類/.test(await text(p, ".sheet .hd")), "點其他裡的類別沒有打開它的紀錄");
  await p.context().close();
  // tapping the grey slice opens it too
  p = await open(build(5));
  await p.dispatchEvent(".donut .arc[data-dother]", "click"); await p.waitForTimeout(150);
  ok(!(await p.$eval("#dsub", e => e.hidden)), "點灰色那塊沒有展開其他");
  await p.context().close();
  // 3 + 3 = 6: the sixth is shown by name, no 其他
  p = await open(build(3));
  ok(!(await p.$(".dl.dother")), "只多一類還是顯示「其他 1 類」");
  ok((await p.$$(".dleg > .dl")).length === 6, "六個類別沒有全部列出");
  return p;
});
await test("明細帳本列：「固定」標籤完整顯示，不會被名稱的截斷框切到", async () => {
  const p = await openApp({ width: 320, tab: "list" });
  const r = await p.$$eval(".tx.lrow .fxtag", l => l.map(t => { const b = t.getBoundingClientRect(), clip = t.closest(".tt");
    const x = b.left + b.width / 2, top = document.elementFromPoint(x, b.top + 1);
    return { inClip: !!clip, topVisible: !!top && (top === t || t.contains(top)) }; }));
  ok(r.length > 0, "測試資料沒有固定支出");
  ok(r.every(x => !x.inClip && x.topVisible), `固定標籤被切到：${JSON.stringify(r)}`);
  return p;
});
await test("記一筆：打開後馬上點摘要打字，游標不會被拉回金額", async () => {
  const p = await openApp();
  // open and tap 摘要 in the same moment (a fast tap), then wait past the sheet's own start-on-amount delay
  await p.evaluate(() => { document.getElementById("fab").click(); document.getElementById("e-title").focus(); }); await p.waitForTimeout(150);
  await p.keyboard.type("咖啡");
  ok(await p.$eval("#e-title", e => e.value) === "咖啡", `摘要是「${await p.$eval("#e-title", e => e.value)}」，字被打到別的欄位`);
  return p;
});
await test("想買：買了 → 可以連結同類別最近 30 天已記的帳；名稱不同記成改買、不算省下，也不會多記一筆", async () => {
  const d = structuredClone(FIXTURE);
  d.wishes.w3 = { id: "w3", name: "按摩", url: "", categoryId: "c-med", need: "want", price: 900, deadline: "", note: "", addedOn: "2026-09-14", createdAt: 1788500000000 };
  const p = await openApp({ data: d, tab: "wish" });
  const count = async () => Object.values((await stored(p)).months).flat().length;
  const before = await count();
  // 藍牙耳機 is 娛樂: the 9/12 演唱會 (娛樂) is offered, 餐飲 records are not
  await p.click('[data-wishbuy="w1"]'); await p.waitForTimeout(200);
  const offered = await p.$$eval(".sheet [data-wlink]", l => l.map(b => b.innerText.replace(/\s+/g, " ").trim()));
  ok(offered.length === 1 && /演唱會/.test(offered[0]), `可以連結的紀錄是「${offered.join(" / ")}」`);
  ok(await p.$(".sheet [data-wnew]"), "沒有「記一筆新的」");
  await p.click(".sheet [data-wlink]"); await p.waitForTimeout(250);
  const w = (await stored(p)).wishes.w1;
  ok(w.purchasedOn === "2026-09-12" && w.altTitle === "演唱會" && w.paid === 2500, `連結後的願望：${JSON.stringify(w)}`);
  ok(await count() === before, "連結已記的帳還多記了一筆");
  const done = await p.$eval(".bought", e => e.textContent.replace(/\s+/g, " "));
  ok(/改買「演唱會」/.test(done) && !/省下/.test(done), `已決定區是「${done}」`);
  // 按摩 (醫療) was added 9/14, after the only 醫療 record (9/8): nothing to link, so 買了 goes straight to 記一筆
  await p.click('[data-wishbuy="w3"]'); await p.waitForTimeout(200);
  ok(await p.$(".sheet #e-amt") && !(await p.$(".sheet [data-wlink]")), "沒有可連結的紀錄時沒有直接打開記一筆");
  return p;
});
await test("存錢罐進度：首頁一個存錢罐一張可滑動的卡片，標題寫總額，快存到的排第一；有目標的顯示進度、沒目標的顯示已存金額；看懂月報寫這期存了多少、用掉多少", async () => {
  const d = structuredClone(FIXTURE);
  // 旅行: 3,000 to start, 2,000 on the 5th each month from July (7/5, 8/5, 9/5) = 9,000; +500 one-off on 9/10; 300 covered an overspend in September
  d.jars = { j1: { id: "j1", name: "旅行", freq: "month", amount: 2000, day: 5, base: 3000, since: "2026-07-01", goal: 20000, createdAt: 1 },
             j2: { id: "j2", name: "緊急預備金", freq: "month", amount: 1000, day: 5, base: 0, since: "2026-07-01", createdAt: 2 },
             // 9,000 of 10,000 (90%), starts saving later: newest, but near its goal so it comes first
             j3: { id: "j3", name: "相機", freq: "month", amount: 500, day: 5, base: 9000, since: "2026-09-20", goal: 10000, createdAt: 3 } };
  d.adjustments = { a1: { id: "a1", kind: "jar-in", moveId: "m1", jarId: "j1", from: "out", amount: -500, at: new Date("2026-09-10T10:00:00").getTime() },
                    a2: { id: "a2", kind: "jar", jarId: "j1", categoryId: "c-fun", period: "2026-09", amount: 300, at: new Date("2026-09-12T10:00:00").getTime() } };
  const p = await openApp({ data: d });
  const rows = await p.$$eval(".jarrow .jcard", l => l.map(e => e.innerText.replace(/\s+/g, " ").trim()));
  ok(rows.length === 3, `首頁存錢罐是「${rows.join(" / ")}」`);
  ok(/^相機 90%/.test(rows[0]), `快存到的沒有排第一：「${rows.join(" / ")}」`);
  ok(/旅行 46% NT\$9,200／20,000 · 約 2027\/03 存到/.test(rows[1]), `旅行那張是「${rows[1]}」`);
  ok(/^緊急預備金 NT\$3,000 每月 5 號存 1,000$/.test(rows[2]), `沒有目標的那張是「${rows[2]}」`);
  const head = await p.$$eval(".hhead h2", l => (l.find(h => /存錢罐/.test(h.innerText)) || {}).innerText || "");
  ok(/共 NT\$21,200/.test(head), `存錢罐標題是「${head}」`);
  const tall = await p.$eval(".jarrow", e => e.getBoundingClientRect().height); const card = await p.$eval(".jarrow .jcard", e => e.getBoundingClientRect().height);
  ok(tall < card * 1.5, `存錢罐區塊沒有維持一張卡片的高度（${tall} / ${card}）`);
  await p.click('[data-tab="report"]'); await p.waitForTimeout(200);
  const ins = await text(p, ".insight");
  // this period: 9/5 automatic for both jars (2,000 + 1,000) + 500 one-off = 3,500 in; 300 used
  ok(/存錢罐目前存了 NT\$3,500，用掉 NT\$300/.test(ins), `看懂摘要是「${ins}」`);
  return p;
});
await test("分期列表：已繳完的收在「已繳完 N 筆」裡，頁籤只算還在繳的", async () => {
  const d = structuredClone(FIXTURE);
  const inst = (id, title, n, start, date) => ({ id, title, categoryId: "c-fun", total: n * 1000, n, per: 1000, first: 1000, date, startPeriod: start, status: "active", createdAt: 1 });
  d.installments = { i1: inst("i1", "防水鞋", 3, "2026-08", "2026-08-03"), i2: inst("i2", "課程一", 2, "2026-05", "2026-05-02"), i3: inst("i3", "課程二", 2, "2026-07", "2026-07-02") };
  const p = await openApp({ data: d });
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.click('[data-fseg="inst"]'); await p.waitForTimeout(200);
  ok(/^分期 1$/.test(await text(p, '[data-fseg="inst"]')), `頁籤是「${await text(p, '[data-fseg="inst"]')}」`);
  const shown = await p.$$eval(".card.setlist > .catrow", l => l.map(e => e.querySelector("b").innerText));
  ok(shown.join() === "防水鞋", `沒收起的是「${shown.join()}」`);
  ok(/已繳完 2 筆/.test(await text(p, ".instdone > summary")) && !(await p.$eval(".instdone", e => e.open)), "已繳完的沒有收起來");
  await p.click(".instdone > summary"); await p.waitForTimeout(150);
  const done = await p.$$eval(".instdone .catrow b", l => l.map(e => e.innerText));
  ok(done.join() === "課程二,課程一", `展開後是「${done.join()}」，最近繳完的應該在上面`);
  // opening an installment and closing it redraws the page: the list stays open
  await p.click('.instdone [data-inst="i3"]'); await p.waitForTimeout(200); await p.click(".sheet [data-x]"); await p.waitForTimeout(200);
  ok(await p.$eval(".instdone", e => e.open), "關掉分期後已繳完又收起來了");
  return p;
});
await test("固定收支每 2 個月：平均分攤時確認會分到兩期；金額變了可以「以後都用」；不是繳費月不會出現；選全部算在繳費月就記一筆", async () => {
  const d = structuredClone(FIXTURE);
  d.recurring["r-mg"] = { id: "r-mg", title: "管理費", amount: 4504, type: "expense", categoryId: "c-food", day: 10, active: true, startMonth: "2026-09", every: 2, spread: true };
  d.recurring["r-ins"] = { id: "r-ins", title: "保險年繳", amount: 12000, type: "expense", categoryId: "c-med", day: 12, active: true, startMonth: "2026-09", every: 12, spread: false };
  d.recurring["r-odd"] = { id: "r-odd", title: "隔月清潔", amount: 800, type: "expense", categoryId: "c-food", day: 3, active: true, startMonth: "2026-08", every: 2, spread: true };
  d.runs["r-odd_2026-08"] = { status: "skipped", at: 1 };   // August was its month (handled); September isn't
  let p = await openApp({ data: d });
  await p.click('[data-act="pend-toggle"]').catch(() => {}); await p.waitForTimeout(150);   // home lists 3 pending items until opened
  const home = await p.evaluate(() => document.body.innerText);
  ok(/管理費/.test(home) && /保險年繳/.test(home), "這個月要繳的沒有出現在需要注意");
  ok(!/隔月清潔/.test(home), "不是繳費月的隔月清潔出現在首頁");
  // 管理費 came to 4,600 this time
  await p.fill("#pa-r-mg_2026-09", "4600"); await p.click('[data-confirm="r-mg_2026-09"]'); await p.waitForTimeout(250);
  let st = await stored(p); const inst = Object.values(st.installments || {}).find(i => i.recurringId === "r-mg");
  ok(inst && inst.total === 4600 && inst.n === 2 && inst.first === 2300 && inst.startPeriod === "2026-09", `管理費沒有分成兩期：${JSON.stringify(inst)}`);
  ok(st.runs["r-mg_2026-09"]?.status === "confirmed", "確認後還是待確認");
  ok(/以後都用 4,600/.test(await text(p, "#toastHost")), `金額變了沒有問：「${await text(p, "#toastHost")}」`);
  await p.click("#toastHost .toastbtn"); await p.waitForTimeout(200);
  ok((await stored(p)).recurring["r-mg"].amount === 4600, "按了以後都用，設定金額沒有變");
  ok(/4,300/.test(await budgetRow(p, "餐飲")), `餐飲這期應該算 2,000 + 2,300：「${await budgetRow(p, "餐飲")}」`);
  // 保險年繳 is counted in the month it's paid: one plain record
  await p.click('[data-tab="home"]'); await p.waitForTimeout(150);
  if(!(await p.$('[data-confirm="r-ins_2026-09"]'))){ await p.click('[data-act="pend-toggle"]'); await p.waitForTimeout(150); }
  await p.click('[data-confirm="r-ins_2026-09"]'); await p.waitForTimeout(250);
  st = await stored(p);
  ok(st.months["2026-09"].some(t => t.recurringId === "r-ins" && t.amount === 12000) && !Object.values(st.installments || {}).some(i => i.recurringId === "r-ins"), "全部算在繳費月沒有記成一筆");
  ok(!/以後都用/.test(await text(p, "#toastHost")), "金額沒變也問了以後都用");
  // the list shows how often, the split, and when the off-month item comes next
  await p.click('[data-act="more"]'); await p.click('[data-m="fixed"]'); await p.waitForTimeout(200);
  const rows = await p.$$eval("[data-rec]", l => Object.fromEntries(l.map(e => [e.dataset.rec, e.innerText.replace(/\s+/g, " ")])));
  ok(/每 2 個月 10 日 · 平均分攤/.test(rows["r-mg"]), `管理費那列是「${rows["r-mg"]}」`);
  ok(/每年 9 月 12 日/.test(rows["r-ins"]) && !/平均分攤/.test(rows["r-ins"]), `保險那列是「${rows["r-ins"]}」`);
  ok(/下次 10\/3/.test(rows["r-odd"]), `隔月清潔那列是「${rows["r-odd"]}」`);
  return p;
});
await test("記一筆裡的快速記帳：從月曆點過去的日子新增，常用記到那一天；首頁的快速記帳記到今天", async () => {
  const d = structuredClone(FIXTURE);
  d.favorites = { f1: { id: "f1", name: "早餐", type: "expense", categoryId: "c-food", amount: 80, title: "早餐", note: "", uses: 5, createdAt: 1, order: 0 } };
  let p = await openApp({ data: d, tab: "list" });
  await p.click('[data-lseg="cal"]'); await p.waitForTimeout(200);
  await p.click('[data-calday="2026-09-10"]'); await p.waitForTimeout(150);
  await p.click('[data-act="cal-add"]'); await p.waitForSelector(".sheet .favbar"); await p.waitForTimeout(150);
  ok(await p.$eval("#e-date", e => e.value) === "2026-09-10", "月曆點的日期沒有帶進記一筆");
  await p.click('.sheet [data-favq="f1"]'); await p.waitForTimeout(250);
  let rec = Object.values((await stored(p)).months).flat().filter(t => t.favoriteId === "f1");
  ok(rec.length === 1 && rec[0].date === "2026-09-10", `快速記帳記到「${rec.map(t => t.date)}」，應該是 2026-09-10`);
  ok(/9\/10 的 早餐/.test(await text(p, "#toastHost")), `提示是「${await text(p, "#toastHost")}」`);
  await p.context().close();
  // the date picked inside the sheet counts too; home's chip stays on today
  p = await openApp({ data: d });
  await p.click('.qchip[data-favq="f1"]'); await p.waitForTimeout(250);
  rec = Object.values((await stored(p)).months).flat().filter(t => t.favoriteId === "f1");
  ok(rec.length === 1 && rec[0].date === "2026-09-15", `首頁快速記帳記到「${rec.map(t => t.date)}」，應該是今天 2026-09-15`);
  await p.click("#fab"); await p.waitForSelector(".sheet .favbar"); await p.fill("#e-date", "2026-09-03"); await p.dispatchEvent("#e-date", "change");
  await p.click('.sheet [data-favq="f1"]'); await p.waitForTimeout(250);
  rec = Object.values((await stored(p)).months).flat().filter(t => t.favoriteId === "f1" && t.date === "2026-09-03");
  ok(rec.length === 1, "在記一筆裡改了日期再點快速記帳，沒有記到改的那天");
  return p;
});
await test("超支向其他類別借：有年度預算的排在後面，第一個選項是沒有年度預算的", async () => {
  const d = structuredClone(FIXTURE);
  // 娛樂 is over by 500 (see 預算進度). 日常 has the most left but a yearly limit; 交通 has less left and none
  d.categories["c-d"] = { id: "c-d", name: "日常", type: "expense", monthlyLimit: 8000, yearlyLimit: 90000, warn: true, toPool: true, sort: 10, archived: false };
  d.categories["c-m"] = { id: "c-m", name: "交通", type: "expense", monthlyLimit: 3000, warn: true, toPool: true, sort: 11, archived: false };
  const p = await openApp({ data: d });
  await p.$eval('[data-overcat="c-fun"]', e => e.click()); await p.waitForTimeout(250);
  const opts = await p.$$eval("#o-cat option", l => l.map(o => o.innerText.replace(/\s+/g, " ")));
  const names = opts.map(t => t.split("（")[0]);
  ok(names.join() === "餐飲,交通,日常", `借款對象的順序是「${names.join()}」，有年度預算的日常應該在最後`);
  ok(/有年度預算/.test(opts[2]) && !/年度/.test(opts[0]) && !/年度/.test(opts[1]), `選項文字是「${opts.join(" / ")}」`);
  ok(await p.$eval("#o-cat", e => e.options[e.selectedIndex].value) === "c-food", "預設選到的不是沒有年度預算、剩最多的餐飲");
  return p;
});

await test("類別間借款統計：預算進度頁列出今年各類別借了多少、幾個月、平均、跟誰借；點進去看明細", async () => {
  const d = structuredClone(FIXTURE);
  const adj = (id, cat, period, amount, peer) => d.adjustments[id] = { id, kind: "borrow-cat", categoryId: cat, period, amount, peer, txId: "t-none", at: new Date(period + "-20T10:00:00").getTime() };
  d.adjustments = {};
  adj("b1", "c-food", "2026-09", 1000, "c-fun"); adj("b2", "c-fun", "2026-09", -1000, "c-food");
  adj("b3", "c-food", "2026-08", 500, "c-fun");  adj("b4", "c-fun", "2026-08", -500, "c-food");
  d.adjustments.n1 = { id: "n1", kind: "borrow-next", categoryId: "c-food", period: "2026-09", amount: 300, txId: "t-none", at: 1 };   // borrowed from next month, not from a category: not counted
  d.adjustments.n2 = { id: "n2", kind: "pool", categoryId: "c-food", period: "2026-08", amount: 200, txId: "t-none", at: 1 };         // from 已節省結餘: not counted
  adj("b5", "c-fun", "2025-12", 700, "c-food");  adj("b6", "c-food", "2025-12", -700, "c-fun");   // last year: not counted in 2026
  const p = await openApp({ data: d });
  await p.click('[data-tab="report"]'); await p.click('[data-rseg="budget"]'); await p.waitForTimeout(250);
  const rows = await p.$$eval("#borrow-stat .bc", l => l.map(e => e.innerText.replace(/\s+/g, " ")));
  ok(rows.length === 1 && /餐飲 1,500/.test(rows[0]), `借款統計是「${rows.join(" / ")}」`);
  ok(/2 個月有借 · 平均每次 750 · 本期 1,000/.test(rows[0]) && /主要跟娛樂借 1,500/.test(rows[0]), `餐飲那列是「${rows[0]}」`);
  ok(!/借出/.test(rows[0]), "餐飲沒有借出，卻寫了借出");
  await p.click('[data-borrow="c-food"]'); await p.waitForTimeout(200);
  const sheet = await text(p, ".sheet");
  ok(/共借了 NT\$ ?1,500，2 個月有借/.test(sheet) && /9 月 · 跟娛樂借/.test(sheet) && /8 月 · 跟娛樂借/.test(sheet), `明細是「${sheet}」`);
  await p.click(".sheet [data-x]"); await p.waitForTimeout(150);
  // the same page for a ledger that never borrowed: no section
  const q = await openApp({ data: FIXTURE });
  await q.click('[data-tab="report"]'); await q.click('[data-rseg="budget"]'); await q.waitForTimeout(200);
  ok(!(await q.$("#borrow-stat")), "沒有借過款還顯示借款統計");
  await q.context().close();
  return p;
});
await test("深色模式、320 寬度：各分頁沒有錯誤", async () => {
  const p = await openApp({ width: 320, theme: "dark" });
  for(const t of ["home", "list", "wish", "report"]){ await p.click(`[data-tab="${t}"]`); await p.waitForTimeout(100); }
  return p;
});

await browser.close(); server.close();
const failed = results.filter(r => !r[0]);
for(const [pass, name, why] of results) console.log(`${pass ? "✓" : "✗"} ${name}${why ? `\n    ${why}` : ""}`);
console.log(`\n${results.length - failed.length} / ${results.length} 通過`);
process.exit(failed.length ? 1 : 0);
