// 実機検証版。実データは利用者の同意とWorkerの有効化が必要。
// Cloudflare版専用ショートカット名。
const SHORTCUT_NAME = "夢占い睡眠取得AI";
// 作成・動作確認後に発行したiCloud共有リンクをここに貼り付ける。
const SHORTCUT_SHARE_URL = "https://www.icloud.com/shortcuts/498d0024ea594d048957c4ccf5fccf04"; // AI版ショートカットの共有リンクを発行後に設定
// CloudflareでWorkerをデプロイしたら、発行されたHTTPSのURLに変更する。
const API_ENDPOINT = "https://dream-fortune-cf-ai.shishamo034.workers.dev/api/dream";
const $ = id => document.getElementById(id);
const gateView = $("gate-view");
const homeView = document.querySelector("#home-view");
const loadingView = document.querySelector("#loading-view");
const resultView = document.querySelector("#result-view");
const homeStatus = document.querySelector("#home-status");
let sleepSummary = null;
let sampleMode = false;
let requestController = null;
let generationId = 0;
const stageAliases = new Map(Object.entries({
  "コア":"core", "コア睡眠":"core", core:"core", "深い":"deep", "深い睡眠":"deep", deep:"deep",
  "レム":"rem", "レム睡眠":"rem", rem:"rem", "覚醒":"awake", "起きている":"awake", awake:"awake",
  "睡眠":"asleep", "睡眠中":"asleep", "睡眠（未分類）":"asleep", asleep:"asleep", asleepunspecified:"asleep",
  "ベッドにいる":"inBed", "就床中":"inBed", inbed:"inBed"
}));
const stageLabels = {core:"コア", deep:"深い", rem:"レム", awake:"覚醒", asleep:"睡眠（詳細なし）", inBed:"就床のみ", unknown:"未分類", conflict:"重複・判定不能"};

function showView(view) {
  [homeView, gateView, loadingView, resultView].forEach(section => {
    section.hidden = section !== view;
  });
}

function appendListItems(list, items) {
  list.replaceChildren(...items.map(text => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
}

// JSON配列を検証し、必要な3項目だけを保持する。
function parseSleepData(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error("JSON配列ではありません。");
  if (!rows.length) throw new Error("睡眠記録がありません。ヘルスケアの記録と読み取り権限を確認してください。");
  if (rows.length > 2000) throw new Error("取得件数が多すぎます。");
  return rows.map((row, i) => {
    if (!row || typeof row.start !== "string" || typeof row.end !== "string" ||
        typeof row.stage !== "string" || !row.stage.trim()) {
      throw new Error(`${i + 1}件目のstart・end・stageが不正です。`);
    }
    const start = Date.parse(row.start), end = Date.parse(row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new Error(`${i + 1}件目の日時が不正です。ISO 8601形式を確認してください。`);
    }
    return {start: row.start, end: row.end, stage: row.stage.trim()};
  }).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

// 重複時間を二重計上しない。詳細ステージと就床・未分類睡眠が重なる場合は詳細を優先。
function summarizeSleep(rows) {
  const intervals = rows.map(r => ({s: Date.parse(r.start), e: Date.parse(r.end),
    stage: stageAliases.get(r.stage.toLowerCase()) || "unknown"}));
  const points = [...new Set(intervals.flatMap(r => [r.s,r.e]))].sort((a,b)=>a-b);
  const span = points.at(-1)-points[0];
  if (span > 48*3600000) throw new Error("取得期間が長すぎます。一晩程度（最大48時間）に絞ってください。");
  const ms = Object.fromEntries(Object.keys(stageLabels).map(k=>[k,0]));
  let gap=0, overlap=0;
  for(let i=0;i<points.length-1;i++) {
    const a=points[i], b=points[i+1], d=b-a;
    const active=intervals.filter(r=>r.s<=a && r.e>=b);
    if(!active.length){gap+=d;continue;}
    if(active.length>1) overlap+=d;
    const set=new Set(active.map(r=>r.stage));
    const detailed=["core","deep","rem","awake"].filter(k=>set.has(k));
    let stage;
    if(detailed.length>1 || (detailed.length===1 && set.has("unknown")) || (detailed[0]==="awake" && set.has("asleep"))) stage="conflict";
    else if(detailed.length===1) stage=detailed[0];
    else if(set.has("asleep") && set.has("unknown")) stage="conflict";
    else if(set.has("asleep")) stage="asleep";
    else if(set.has("unknown")) stage="unknown";
    else stage="inBed";
    ms[stage]+=d;
  }
  const round=m=>Math.round(m/60000*10)/10;
  const sleep=ms.core+ms.deep+ms.rem+ms.asleep;
  const covered=span-gap;
  return {interval_count:rows.length, span_minutes:round(span), recorded_minutes:round(covered),
    sleep_minutes:round(sleep), gap_minutes:round(gap), overlap_minutes:round(overlap),
    stage_minutes:Object.fromEntries(Object.entries(ms).map(([k,v])=>[k,round(v)]))};
}

function updateDreamKeywordUI() {
  const value = $("dream-keyword").value;
  const hasKeyword = value.trim().length > 0;
  $("dream-keyword-count").textContent = `${value.length} / 120`;
  $("dream-keyword-sample").hidden = !sampleMode;
  $("real-notice").hidden = sampleMode && !hasKeyword;
  $("consent-text").textContent =
    `${sampleMode ? "架空の睡眠の集計情報" : "自分自身の睡眠の集計情報"}${hasKeyword ? "と入力した夢のキーワード" : ""}をCloudflare WorkersおよびWorkers AIへ送信して、夢占いを生成することに同意します。利用条件と送信内容を確認しました。`;
  $("ai-consent").checked = false;
}

function renderSleepData(rows, isSample=false) {
  sleepSummary=summarizeSleep(rows);
  if(sleepSummary.sleep_minutes <= 0) throw new Error("睡眠と判定された区間がありません。");
  sampleMode=isSample;
  $("sleep-count").textContent=`${rows.length}区間を取得しました。睡眠と判定された時間：${sleepSummary.sleep_minutes}分。`;
  // 実データの日時や元JSONは受信直後に集計し、結果画面にも残さない。
  $("sleep-json").hidden=!isSample;
  $("sleep-json").textContent=isSample ? JSON.stringify(rows,null,2) : "";
  $("sleep-data-heading").textContent=isSample ? "架空の睡眠データ" : "取得した睡眠データ（集計）";
  $("result-intro").textContent=`${isSample ? "架空の" : ""}眠りの記録から生まれた、創作の夢占いです。`;
  $("gate-prompt").value=JSON.stringify(sleepSummary,null,2);
  $("gate-preview").open=!isSample;
  $("dream-keyword").value = "";
  updateDreamKeywordUI();
  $("sleep-prompt").value=JSON.stringify(sleepSummary,null,2);
  $("gate-summary").textContent=`${isSample ? "架空のデータ：" : "睡眠データ："}${rows.length}区間を取得しました。集計情報と任意のキーワードを、同意後にAIに送信します。`;
  $("gate-status").textContent="";
  $("ai-consent").checked=false;
  showView(gateView);
  window.scrollTo({top:0,behavior:"smooth"});
}

// 注意書き・物語・最後の解釈を、表示時に3つの段落へ分ける。
function formatDreamPrediction(prediction) {
  const text = String(prediction ?? "").trim();
  const notice = "睡眠データから創作的に推測した夢で、実際の夢の記録ではありません。";
  const parts = [];
  let story = text;
  if (story.startsWith(notice)) {
    parts.push(notice);
    story = story.slice(notice.length).trim();
  }

  // 最後の一文の直前にある句点などを探す。元の文章の内容は変更しない。
  const boundaries = [...story.matchAll(/[。！？!?]+[」』）】”’]*/gu)];
  const boundary = boundaries.reverse().find(m => story.slice(m.index + m[0].length).trim());
  if (boundary) {
    const i = boundary.index + boundary[0].length;
    parts.push(story.slice(0, i).trim(), story.slice(i).trim());
  } else if (story) {
    parts.push(story);
  }
  return parts.filter(Boolean).join("\n\n");
}

function renderResult(result, model) {
  const s=sleepSummary;
  const prediction = $("prediction-text");
  // HTMLのbr要素を使う。空白文字の描画に依存せず、AI出力は必ずテキストノードにする。
  const parts = formatDreamPrediction(result.prediction).split("\n\n");
  prediction.replaceChildren();
  parts.forEach((part, i) => {
    if (i > 0) prediction.append(document.createElement("br"), document.createElement("br"));
    prediction.append(document.createTextNode(part));
  });
  appendListItems($("advice-list"),result.advice);
  appendListItems($("evidence-list"),[
    `記録範囲：${s.span_minutes}分、睡眠と判定された時間：${s.sleep_minutes}分（覚醒・就床のみ・不明区間を除外）。`,
    `記録された区分別時間：${Object.entries(s.stage_minutes).filter(([,v])=>v>0).map(([k,v])=>`${stageLabels[k]} ${v}分`).join("、")}。`,
    ...result.evidence]);
  appendListItems($("caveats-list"),[
    `記録なし：${s.gap_minutes}分、重複があった時間：${s.overlap_minutes}分。重複は二重計上せず、矛盾する区分は判定不能としました。`,
    "ヘルスケアの計測値は推定値です。実際の夢・心理状態・健康状態を判定するものではありません。",
    "検索範囲内の記録を集計しています。一晩分とは限りません。表示値は小数第1位に丸めています。",
    ...result.caveats]);
  $("result-meta").textContent=`${sampleMode ? "架空データによるテスト ／ " : ""}生成モデル：${model || "Cloudflare Workers AI"}`;
  showView(resultView);
  window.scrollTo({top:0,behavior:"smooth"});
}

function structuredSummary(){
  const s=sleepSummary;
  return {interval_count:s.interval_count,span_minutes:s.span_minutes,recorded_minutes:s.recorded_minutes,
    sleep_minutes:s.sleep_minutes,gap_minutes:s.gap_minutes,overlap_minutes:s.overlap_minutes,
    stage_minutes:Object.fromEntries(Object.keys(stageLabels).map(k=>[k,s.stage_minutes[k]]))};
}

async function generateDream(){
  if(!sleepSummary || requestController) return;
  if(!$("ai-consent").checked){$("gate-status").textContent="送信に同意してください。";return;}
  if(!API_ENDPOINT.startsWith("https://")){$("gate-status").textContent="AI接続先が未設定です。開発者がCloudflare WorkerのURLを設定してください。";return;}
  const summary=structuredSummary();
  const mode=sampleMode ? "sample" : "real";
  const dreamKeyword=$("dream-keyword").value.trim();
  if ($("dream-keyword").value.length > 120) {
    $("gate-status").textContent="キーワードは120文字以内で入力してください。";
    return;
  }
  const id=++generationId;
  const ctrl=new AbortController();requestController=ctrl;
  const timeout=setTimeout(()=>ctrl.abort(),135000);
  $("loading-title").textContent="夢の物語を準備中";
  $("loading-message").textContent=dreamKeyword ? "AIが睡眠の集計情報と夢のキーワードから物語を創作しています…" : "AIが睡眠の集計情報から夢の物語を創作しています…";
  $("loading-caption").textContent="ゆっくり深呼吸してお待ちください";
  showView(loadingView);
  try {
    // 実データを送信する前に、個人情報を含まないヘルスチェックで許可状態を確認する。
    if(mode==="real" || dreamKeyword){
      const check=await fetch(new URL("/",API_ENDPOINT).href,{method:"GET",signal:ctrl.signal,cache:"no-store",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer"});
      const health=await check.json();
      if(!check.ok || health.status!=="ready" || health.version!=="dream-cf-ai-v2-real")
        throw new Error("Workerの接続設定を確認してください。");
      if(mode==="real" && health.sample_only!==false)
        throw new Error("実データの利用がまだ有効化されていません。架空データでお試しください。");
      if(dreamKeyword && health.keyword_supported!==true)
        throw new Error("Workerのキーワード対応版がまだ反映されていません。");
      if(id!==generationId || ctrl.signal.aborted) return;
    }
    const response=await fetch(API_ENDPOINT,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({summary,mode,consent:true,...(dreamKeyword ? {dream_keyword:dreamKeyword} : {})}),signal:ctrl.signal,cache:"no-store",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer"});
    const body=await response.json();
    if(!response.ok) throw new Error(body.error || "AIへの接続に失敗しました。");
    if(id!==generationId) return;
    $("result-intro").textContent = `${sampleMode ? "架空の" : ""}眠りの記録${dreamKeyword ? "と入力した夢のキーワード" : ""}から生まれた、創作の夢占いです。`;
    $("dream-keyword").value = "";
    updateDreamKeywordUI();
    renderResult(body.result,body.model);
  } catch(e){
    if(id!==generationId) return;
    $("gate-status").textContent=e.name==="AbortError" ? "AIの応答が時間内にありませんでした。再度お試しください。" : (e instanceof TypeError ? "接続に失敗しました。通信状況やWorkerの設定を確認してください。" : e.message);
    showView(gateView);
  } finally {clearTimeout(timeout);if(requestController===ctrl)requestController=null;}
}

function receiveSleepData() {
  const hash = location.hash;
  if (!hash.startsWith("#sleep=")) return;
  // 健康データをURLに残さない（サーバーへはフラグメントを送信しない）。
  history.replaceState(null, "", location.pathname + location.search);
  try {
    if (hash.length > 300000) throw new Error("受信データが大きすぎます。");
    reset();
    renderSleepData(parseSleepData(decodeURIComponent(hash.slice(7))));
  } catch (error) {
    reset();
    homeStatus.textContent = error instanceof SyntaxError || error instanceof URIError ? "受信できませんでした：睡眠データの形式が不正です。" : `受信できませんでした：${error.message}`;
  }
}

function openShortcutSetup() {
  homeStatus.textContent = "";
  let url;
  try {
    url = new URL(SHORTCUT_SHARE_URL);
    if (url.origin !== "https://www.icloud.com" || !/^\/shortcuts\/[a-zA-Z0-9]+\/?$/.test(url.pathname)) throw new Error();
  } catch {
    homeStatus.textContent = "Cloudflare版の共有リンクは準備中です。既存ショートカットを複製して「夢占い睡眠取得AI」とし、新しいURLを設定してください。";
    return;
  }
  location.assign(url.href);
}

function startShortcut() {
  homeStatus.textContent = "";
  if (!/^https?:$/.test(location.protocol)) {
    homeStatus.textContent = "HTTPまたはHTTPSで公開したページをiPhoneのSafariで開いてください。";
    return;
  }
  const returnUrl = new URL(location.href);
  returnUrl.hash = "";
  const shortcutUrl = `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}&input=text&text=${encodeURIComponent(returnUrl.href)}`;
  document.querySelector("#loading-title").textContent = "睡眠データを取得中";
  document.querySelector("#loading-message").textContent = "ショートカットで睡眠データを取得し、このページに戻ります。";
  $("loading-caption").textContent="ショートカットの実行を完了してください";
  showView(loadingView);
  location.href = shortcutUrl;
}

function reset() {
  ++generationId;
  if(requestController) requestController.abort();
  requestController=null;
  sleepSummary=null;
  sampleMode=false;
  $("ai-consent").checked=false;
  $("gate-prompt").value="";
  $("dream-keyword").value="";
  updateDreamKeywordUI();
  $("gate-preview").open=false;
  $("real-notice").hidden=true;
  $("gate-status").textContent="";
  $("result-meta").textContent="";
  document.querySelector("#sleep-json").textContent = "";
  document.querySelector("#sleep-json").hidden=true;
  document.querySelector("#sleep-prompt").value = "";
  document.querySelector("#copy-status").textContent = "";
  document.querySelector("#sleep-count").textContent = "";
  document.querySelector("#prediction-text").textContent = "";
  for (const id of ["advice-list", "evidence-list", "caveats-list"]) document.getElementById(id).replaceChildren();
  homeStatus.textContent = "";
  showView(homeView);
  window.scrollTo({top: 0, behavior: "smooth"});
}

document.querySelector("#setup-button").addEventListener("click", openShortcutSetup);
document.querySelector("#start-button").addEventListener("click", startShortcut);
document.querySelector("#reset-button").addEventListener("click", reset);
document.querySelector("#cancel-button").addEventListener("click", reset);
document.querySelector("#copy-prompt").addEventListener("click", async () => {
  const prompt = document.querySelector("#sleep-prompt");
  const status = document.querySelector("#copy-status");
  try {
    await navigator.clipboard.writeText(prompt.value);
    status.textContent = "コピーしました。";
  } catch {
    prompt.focus();
    prompt.select();
    status.textContent = "自動コピーできませんでした。選択したテキストを手動でコピーしてください。";
  }
});
$("gate-back").addEventListener("click",reset);
$("generate-button").addEventListener("click",generateDream);
$("dream-keyword").addEventListener("input",updateDreamKeywordUI);
$("sample-button").addEventListener("click",()=>{
  // 架空のデータのみ。実際の利用者の記録はコードに含めない。
  const stages=[["コア",100],["深い",45],["コア",100],["レム",45],["覚醒",5],["コア",65],["レム",50]];
  let t=Date.parse("2026-01-01T00:00:00+09:00");
  const rows=stages.map(([stage,m])=>{const start=new Date(t).toISOString();t+=m*60000;return {start,end:new Date(t).toISOString(),stage};});
  renderSleepData(rows,true);
});
window.addEventListener("hashchange", receiveSleepData);
window.addEventListener("pagehide", () => { if(sleepSummary || requestController) reset(); });
receiveSleepData();
