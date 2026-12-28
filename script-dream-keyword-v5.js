// ファイル読み込み対応版。index.html と script-dream-keyword-v5.js の内容を更新する。
// 実機検証版。実データは利用者の同意とWorkerの有効化が必要。
// Cloudflare版専用ショートカット名。
const SHORTCUT_NAME = "夢占い睡眠取得AI";
// 作成・動作確認後に発行したiCloud共有リンクをここに貼り付ける。
const SHORTCUT_SHARE_URL = "https://www.icloud.com/shortcuts/498d0024ea594d048957c4ccf5fccf04";
// CloudflareでWorkerをデプロイしたら、発行されたHTTPSのURLに変更する。
const API_ENDPOINT = "https://dream-fortune-cf-ai.shishamo034.workers.dev/api/dream";
const $ = id => document.getElementById(id);
const gateView = $("gate-view");
const shortcutSessionView = $("shortcut-session-view");
const homeView = document.querySelector("#home-view");
const loadingView = document.querySelector("#loading-view");
const resultView = document.querySelector("#result-view");
const homeStatus = document.querySelector("#home-status");
let sleepSummary = null;
let sleepIntervals = null;
let sampleMode = false;
let requestController = null;
let generationId = 0;
const stageAliases = new Map(Object.entries({
  "light":"core", "浅い":"core", "浅い睡眠":"core", "light sleep":"core", "wake":"awake", "awake":"awake", "restless":"unknown", "unknown":"unknown", "sleep":"asleep", "コア":"core", "コア睡眠":"core", core:"core", "深い":"deep", "深い睡眠":"deep", deep:"deep",
  "レム":"rem", "レム睡眠":"rem", rem:"rem", "覚醒":"awake", "起きている":"awake", awake:"awake",
  "睡眠":"asleep", "睡眠中":"asleep", "睡眠（未分類）":"asleep", asleep:"asleep", asleepunspecified:"asleep",
  "ベッドにいる":"inBed", "就床中":"inBed", inbed:"inBed"
}));
const stageLabels = {core:"コア／浅い睡眠", deep:"深い", rem:"レム", awake:"覚醒", asleep:"睡眠（詳細なし）", inBed:"就床のみ", unknown:"未分類", conflict:"重複・判定不能"};

function showView(view) {
  [homeView, shortcutSessionView, gateView, loadingView, resultView].forEach(section => {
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

// 選択した全区間の開始・終了の実際の日時と段階を統一する。
// UTC表記に変換するが、元の日時（瞬間）・区間の長さ・重複・欠落は変更しない。
function normalizeIntervals(rows) {
  return rows.map(r => ({
    start: new Date(Date.parse(r.start)).toISOString(),
    end: new Date(Date.parse(r.end)).toISOString(),
    stage: stageAliases.get(r.stage.toLowerCase()) || "unknown"
  })).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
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
  const knownStages=["core","deep","rem","awake","asleep"];
  const sleepStages=["core","deep","rem","asleep"];
  const phaseTotals=Array.from({length:3},()=>Object.fromEntries(knownStages.map(k=>[k,0])));
  let previous=null, awakeEpisodes=0, transitions=0;
  function countSlice(stage,a,b) {
    if(stage==="awake" && previous!=="awake") awakeEpisodes++;
    if(knownStages.includes(stage) && knownStages.includes(previous) && stage!==previous) transitions++;
    previous=knownStages.includes(stage)?stage:null;
    if(!knownStages.includes(stage)) return;
    for(let i=0;i<3;i++){
      const start=points[0]+span*i/3, end=points[0]+span*(i+1)/3;
      const duration=Math.max(0,Math.min(b,end)-Math.max(a,start));
      phaseTotals[i][stage]+=duration;
    }
  }
  for(let i=0;i<points.length-1;i++) {
    const a=points[i], b=points[i+1], d=b-a;
    const active=intervals.filter(r=>r.s<=a && r.e>=b);
    if(!active.length){gap+=d;countSlice(null,a,b);continue;}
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
    countSlice(stage,a,b);
  }
  const round=m=>Math.round(m/60000*10)/10;
  const sleep=ms.core+ms.deep+ms.rem+ms.asleep;
  const covered=span-gap;
  const stageMinutes=Object.fromEntries(Object.entries(ms).map(([k,v])=>[k,round(v)]));
  const percentDenominator=sleepStages.reduce((sum,k)=>sum+stageMinutes[k],0);
  const percentages=Object.fromEntries(sleepStages.map(k=>[
    k,percentDenominator>0?Math.round(stageMinutes[k]/percentDenominator*1000)/10:0
  ]));
  const phases=phaseTotals.map(t=>{
    const measured=Object.values(t).reduce((a,b)=>a+b,0);
    // 記録の3分の1ごと。既知の状態が半分未満なら判定しない。
    if(measured<=0 || measured+0.001<span/6) return "unavailable";
    const highest=Math.max(...Object.values(t));
    const top=knownStages.filter(k=>Math.abs(t[k]-highest)<0.001);
    return top.length===1?top[0]:"mixed";
  });
  return {interval_count:rows.length, span_minutes:round(span), recorded_minutes:round(covered),
    sleep_minutes:round(sleep), gap_minutes:round(gap), overlap_minutes:round(overlap),
    stage_minutes:stageMinutes,
    features:{
      awake_episode_count:awakeEpisodes,
      stage_transition_count:transitions,
      sleep_stage_percentages:percentages,
      phase_dominant_stages:phases
    }};
}

// ファイルは端末内で読み取り、同意後に選択した区間と集計値だけを送る。ファイル名・他の項目は送らない。
let importedSessions = [];
// ショートカット側も端末内で同じ基準により分割する。
let shortcutSessions = [];
let fileReadId = 0;
const MAX_FILE_BYTES = 5*1024*1024;
const MAX_FILE_ROWS = 20000;
const SESSION_GAP = 3*3600000;
function dateForFile(value, allowLocal=false) {
  if(typeof value !== "string") throw new Error("日時が文字列ではありません。");
  let v=value.trim().replace(" ","T");
  const m=v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/);
  if(!m || (!m[7] && !allowLocal)) throw new Error("日時は2026-01-01T23:00:00+09:00のような形式にしてください。");
  const [y,mo,d,h,min,sec]=m.slice(1,7).map(x=>Number(x||0));
  if(y<1900||mo<1||mo>12||d<1||d>new Date(Date.UTC(y,mo,0)).getUTCDate()||h>23||min>59||sec>59) throw new Error("存在しない日時があります。");
  const n=Date.parse(v);
  if(!Number.isFinite(n)) throw new Error("日時が不正です。");
  return n;
}
function fileInterval(start,end,stage,allowLocal=false) {
  const s=dateForFile(start,allowLocal), e=dateForFile(end,allowLocal);
  if(e<=s || e-s>48*3600000 || typeof stage!=="string" || !stage.trim()) throw new Error("終了日時・睡眠段階を確認してください。");
  const mapped=stageAliases.get(stage.trim().toLowerCase()) || "unknown";
  return {start:new Date(s).toISOString(),end:new Date(e).toISOString(),stage:mapped};
}
function parseCSV(text) {
  const rows=[]; let row=[], value="", quoted=false, afterQuote=false;
  const pushField=()=>{row.push(value);value="";afterQuote=false;};
  const pushRow=()=>{pushField();if(row.some(s=>s.trim())) rows.push(row);row=[];if(rows.length>MAX_FILE_ROWS+1) throw new Error("CSVが大きすぎます。");};
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(c==='"' && text[i+1]==='"'){value+='"';i++;}
      else if(c==='"'){quoted=false;afterQuote=true;}
      else value+=c;
    } else if(c===","){pushField();}
    else if(c==="\n" || c==="\r"){if(c==="\r"&&text[i+1]==="\n") i++;pushRow();}
    else if(c==='"' && !value && !afterQuote){quoted=true;}
    else if(afterQuote || c==='"'){throw new Error("CSVの引用符が不正です。");}
    else value+=c;
  }
  if(quoted) throw new Error("CSVの引用符が閉じられていません。");
  if(value || row.length || afterQuote) pushRow();
  if(rows.length<2) throw new Error("CSVに睡眠記録がありません。");
  const headers=rows.shift().map(h=>h.trim().toLowerCase());
  const findHeader=names=>headers.findIndex(h=>names.includes(h));
  const si=findHeader(["start","starttime","start_time","開始","開始日時"]);
  const ei=findHeader(["end","endtime","end_time","終了","終了日時"]);
  const ti=findHeader(["stage","sleepstage","sleep_stage","睡眠段階","ステージ"]);
  if([si,ei,ti].includes(-1)) throw new Error("CSVにはstart・end・stageの列が必要です。");
  return rows.map((r,i)=>{
    if(r.length!==headers.length) throw new Error(`CSVの${i+2}行目の列数が異なります。`);
    return fileInterval(r[si],r[ei],r[ti]);
  });
}
function splitIntervals(rows){
  if(rows.length>MAX_FILE_ROWS) throw new Error("記録件数が多すぎます。期間を絞ってください。");
  rows.sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
  let end=-Infinity, group=[], groups=[];
  for(const r of rows){
    const st=Date.parse(r.start), en=Date.parse(r.end);
    if(group.length && st-end>=SESSION_GAP){groups.push(group);group=[];end=-Infinity;}
    group.push(r);end=Math.max(end,en);
  }
  if(group.length) groups.push(group);
  return groups;
}
// Fitbit形式のうち、levels.data と levels.shortData に記録された睡眠段階に対応。
// shortDataの覚醒を優先し、元の段階と同じ時間を二重計上しない。
function parseFitbitSession(session) {
  const data=session.levels.data;
  const short=session.levels.shortData ?? [];
  if(!Array.isArray(short) || !data.length || data.length+short.length>2000) throw new Error("睡眠段階がないか、1回の記録件数が多すぎます。");
  const entry=x=>{
    if(!x || !Number.isFinite(x.seconds) || x.seconds<=0 || x.seconds>172800 || typeof x.level!=="string") throw new Error("Fitbit形式の睡眠段階が不正です。");
    const s=dateForFile(x.dateTime,true);
    return {s,e:s+x.seconds*1000,stage:stageAliases.get(x.level.toLowerCase())||"unknown"};
  };
  const base=data.map(entry), wake=short.map(entry);
  // shortData は本来の区間内の短い覚醒を表す。範囲外の短時間記録は採用しない。
  if(wake.some(x=>x.stage!=="awake" || !base.some(b=>b.s<x.e&&b.e>x.s))) throw new Error("短い覚醒区間の形式が不正です。");
  const points=[...new Set([...base,...wake].flatMap(x=>[x.s,x.e]))].sort((a,b)=>a-b);
  const out=[];
  for(let i=0;i<points.length-1;i++){
    const s=points[i],e=points[i+1],a=base.filter(x=>x.s<=s&&x.e>=e);
    if(!a.length) continue;
    const stages=[...new Set(a.map(x=>x.stage))];
    const stage=wake.some(x=>x.s<=s&&x.e>=e)?"awake":stages.length===1?stages[0]:"unknown";
    const last=out.at(-1);
    if(last && last.stage===stage && Date.parse(last.end)===s) last.end=new Date(e).toISOString();
    else out.push({start:new Date(s).toISOString(),end:new Date(e).toISOString(),stage});
  }
  return out;
}
function parseFileSessions(text,format){
  const clean=text.replace(/^\uFEFF/,"");
  let groups, localTime=false;
  if(format==="csv") groups=splitIntervals(parseCSV(clean));
  else{
    const obj=JSON.parse(clean);
    const records=Array.isArray(obj)?obj:Array.isArray(obj?.sleep)?obj.sleep:Array.isArray(obj?.records)?obj.records:Array.isArray(obj?.intervals)?obj.intervals:obj?.levels?[obj]:null;
    if(!records || !records.length) throw new Error("対応する睡眠データの配列がありません。");
    if(records.length>MAX_FILE_ROWS) throw new Error("記録件数が多すぎます。");
    if(records.every(x=>Array.isArray(x?.levels?.data))){
      localTime=records.some(x=>[...x.levels.data,...(Array.isArray(x.levels.shortData)?x.levels.shortData:[])].some(v=>typeof v?.dateTime==="string"&&!/(?:Z|[+-]\d{2}:\d{2})$/.test(v.dateTime)));
      groups=records.map(parseFitbitSession);
    } else {
      groups=splitIntervals(records.map(x=>{
        if(!x || typeof x!=="object") throw new Error("JSONに不正な行があります。");
        return fileInterval(x.start??x.startTime??x.start_time,x.end??x.endTime??x.end_time,x.stage??x.sleepStage??x.sleep_stage);
      }));
    }
  }
  return {sessions:summarizeSessions(groups),localTime};
}

// ファイル・ショートカット共通。候補の区間を端末内に保持し、選んだ記録だけを送信する。
function summarizeSessions(groups){
  if(groups.length>400) throw new Error("睡眠記録が多すぎます。期間を絞ってください。");
  const sessions=[];
  for(const g of groups){
    if(!g.length) continue;
    if(g.length>2000) throw new Error("1回の睡眠記録の件数が2000件を超えています。取得期間を絞ってください。");
    const intervals=normalizeIntervals(g);
    const summary=summarizeSleep(intervals);
    if(summary.sleep_minutes<=0) continue;
    const start=Math.min(...g.map(x=>Date.parse(x.start))),end=Math.max(...g.map(x=>Date.parse(x.end)));
    const periodLabel=`${new Date(start).toLocaleString("ja-JP",{month:"numeric",day:"numeric",year:"numeric",hour:"2-digit",minute:"2-digit"})} 〜 ${new Date(end).toLocaleString("ja-JP",{month:"numeric",day:"numeric",year:"numeric",hour:"2-digit",minute:"2-digit"})}`;
    const label=`${periodLabel}（睡眠 ${summary.sleep_minutes}分）`;
    sessions.push({intervals,summary,label,periodLabel,end});
  }
  if(!sessions.length) throw new Error("睡眠と判定できる段階がありません。");
  return sessions.sort((a,b)=>b.end-a.end);
}
// 複数記録があるときだけiPhone用の選択画面を開く。
// 選択中の候補は端末内だけに保持し、未選択の記録は送信しない。
function clearShortcutSessions(){
  shortcutSessions=[];
  $("shortcut-session-list").replaceChildren();
  $("shortcut-session-summary").textContent="";
  $("shortcut-session-use").disabled=true;
}

function formatSessionDuration(minutes){
  const rounded=Math.round(minutes);
  if(rounded<1) return minutes+"分";
  const h=Math.floor(rounded/60), m=rounded%60;
  return "約"+(h ? h+"時間" : "")+(m || !h ? m+"分" : "");
}

function showShortcutSessions(sessions){
  clearShortcutSessions();
  if(sessions.length===1){
    renderSleepSummary(sessions[0].summary,false,sessions[0].intervals);
    return;
  }
  shortcutSessions=sessions;
  $("shortcut-session-summary").textContent=
    `${sessions.length}件の睡眠記録が見つかりました。夢占いに使う記録を1件選んでください。`;
  for(const [i,item] of sessions.entries()){
    const label=document.createElement("label");
    label.className="shortcut-session-option";
    const radio=document.createElement("input");
    radio.type="radio";
    radio.name="shortcut-session";
    radio.value=String(i);
    const content=document.createElement("span");
    content.className="shortcut-session-content";
    const date=document.createElement("span");
    date.className="shortcut-session-period";
    date.textContent=item.periodLabel;
    const duration=document.createElement("strong");
    duration.className="shortcut-session-duration";
    duration.textContent=formatSessionDuration(item.summary.sleep_minutes);
    const detail=document.createElement("span");
    detail.className="shortcut-session-detail";
    detail.textContent=`睡眠 ${item.summary.sleep_minutes}分 ／ ${item.summary.interval_count}区間`;
    content.append(date,duration,detail);
    label.append(radio,content);
    $("shortcut-session-list").append(label);
  }
  showView(shortcutSessionView);
  window.scrollTo({top:0,behavior:"smooth"});
  $("shortcut-session-title").focus({preventScroll:true});
}

function useShortcutSession(){
  const checked=$("shortcut-session-list").querySelector('input[name="shortcut-session"]:checked');
  if(!checked) return;
  const i=Number(checked.value);
  if(!Number.isInteger(i) || !shortcutSessions[i]) return;
  const {summary,intervals}=shortcutSessions[i];
  clearShortcutSessions(); // 選択した記録だけを残す。
  renderSleepSummary(summary,false,intervals);
}

function clearFileImport(){
  fileReadId++;
  importedSessions=[];
  $("sleep-file").value="";
  $("file-status").textContent="";
  $("file-session").replaceChildren();
  $("file-options").hidden=true;
  $("file-panel").hidden=true;
}
async function readSleepFile(file){
  if(!file) return;
  clearFileImport();
  const id=fileReadId;
  $("file-panel").hidden=false;
  $("file-status").textContent="端末内でファイルを読み込んでいます…";
  try{
    const ext=file.name.split(".").pop().toLowerCase();
    if(!["csv","json"].includes(ext)) throw new Error("CSVまたはJSONの睡眠ファイルを選んでください。ZIPは解凍し、対応する睡眠ファイルを選んでください。");
    if(file.size<=0 || file.size>MAX_FILE_BYTES) throw new Error("ファイルは5MB以下にしてください。");
    const bytes=await file.arrayBuffer();
    if(id!==fileReadId) return;
    const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    const result=parseFileSessions(text,ext);
    if(id!==fileReadId) return;
    importedSessions=result.sessions;
    for(const [i,item] of importedSessions.entries()){
      const option=document.createElement("option");
      option.value=String(i);option.textContent=item.label;
      $("file-session").append(option);
    }
    $("file-session").value="0";
    $("file-options").hidden=false;
    $("file-status").textContent=`${importedSessions.length}件の睡眠記録が見つかりました。${result.localTime?" タイムゾーンのないFitbit形式の日時は端末の現地時刻として解釈しています。":""}使用する記録を選択してください。`;
  } catch(e){
    if(id!==fileReadId) return;
    importedSessions=[];
    $("file-options").hidden=true;
    $("file-status").textContent="読み込めませんでした：" + (e instanceof SyntaxError?"JSONの形式が不正です。":e instanceof TypeError?"UTF-8形式のCSV・JSONを使用してください。":e.message);
  }
}

function updateDreamKeywordUI() {
  const value = $("dream-keyword").value;
  const hasKeyword = value.trim().length > 0;
  $("dream-keyword-count").textContent = `${value.length} / 120`;
  $("dream-keyword-sample").hidden = !sampleMode;
  $("real-notice").hidden = sampleMode && !hasKeyword;
  $("consent-text").textContent =
    `${sampleMode ? "架空の睡眠区間データと集計情報" : "自分自身の睡眠区間データ（実際の開始・終了日時、睡眠段階）と集計情報"}${hasKeyword ? "と入力した夢のキーワード" : ""}をCloudflare WorkersおよびWorkers AIへ送信して、夢占いを生成することに同意します。利用条件と送信内容を確認しました。`;
  $("ai-consent").checked = false;
  $("gate-prompt").value = sleepSummary && sleepIntervals
    ? JSON.stringify(aiInput(value.trim()),null,2) : "";
}

function renderSleepData(rows, isSample=false) {
  const intervals=normalizeIntervals(rows);
  renderSleepSummary(summarizeSleep(intervals), isSample, intervals);
}
function renderSleepSummary(summary, isSample=false, intervals) {
  if(!Array.isArray(intervals) || intervals.length!==summary.interval_count) throw new Error("睡眠区間データを取得できませんでした。");
  sleepSummary=summary;
  sleepIntervals=intervals;
  if(sleepSummary.sleep_minutes <= 0) throw new Error("睡眠と判定された区間がありません。");
  sampleMode=isSample;
  $("sleep-count").textContent=`${summary.interval_count}区間を取得しました。睡眠と判定された時間：${sleepSummary.sleep_minutes}分。`;
  // 送信データの確認は下記のtextareaに一元化する。
  $("sleep-json").hidden=true;
  $("sleep-json").textContent="";
  $("sleep-data-heading").textContent=isSample ? "架空の睡眠データ" : "取得した睡眠データ（元データ・集計）";
  $("result-intro").textContent=`${isSample ? "架空の" : ""}眠りの記録から生まれた、創作の夢占いです。`;
  $("gate-preview").open=!isSample;
  $("dream-keyword").value = "";
  updateDreamKeywordUI();
  $("sleep-prompt").value="";
  $("gate-summary").textContent=`${isSample ? "架空のデータ：" : "睡眠データ："}${summary.interval_count}区間（睡眠 ${summary.sleep_minutes}分）。この記録の全区間（開始・終了日時、睡眠段階）、集計情報、任意のキーワードを、同意後にAIに送信します。`;
  $("gate-status").textContent="";
  $("ai-consent").checked=false;
  showView(gateView);
  window.scrollTo({top:0,behavior:"smooth"});
}

// 注意文は固定し、AIから独立して受け取った本文と解釈をそのまま表示する。
const DREAM_NOTICE = "睡眠データから創作的に推測した夢で、実際の夢の記録ではありません。";
function getDreamParagraphs(result) {
  if (!result || typeof result.story !== "string" || !result.story.trim() ||
      typeof result.interpretation !== "string" || !result.interpretation.trim()) {
    throw new Error("AIから夢の物語と解釈の両方を取得できませんでした。再度お試しください。");
  }
  return [DREAM_NOTICE, result.story.trim(), result.interpretation.trim()];
}

function displaySleepFeatures(summary){
  const f=summary.features;
  if(!f) return [];
  const label=k=>k==="unavailable"?"判定不可":k==="mixed"?"同率":stageLabels[k]||"不明";
  const percentItems=Object.entries(f.sleep_stage_percentages);
  const pct=percentItems.reduce((sum,[,v])=>sum+v,0)>0
    ? percentItems.map(([k,v])=>`${label(k)} ${v}%`).join("、") : "集計不可";
  return [
    `記録上の連続覚醒区間：${f.awake_episode_count}回、隣接する既知の睡眠・覚醒状態の切り替わり：${f.stage_transition_count}回。`,
    `睡眠時間に占める割合（覚醒等を除く）：${pct}。`,
    `記録の前半／中盤／後半で最も長く記録された状態：${f.phase_dominant_stages.map(label).join(" → ")}。`
  ];
}

function renderResult(result, model) {
  const s=sleepSummary;
  const prediction = $("prediction-text");
  // HTMLのbr要素を使う。空白文字の描画に依存せず、AI出力は必ずテキストノードにする。
  const parts = getDreamParagraphs(result);
  prediction.replaceChildren();
  parts.forEach((part, i) => {
    if (i > 0) prediction.append(document.createElement("br"), document.createElement("br"));
    prediction.append(document.createTextNode(part));
  });
  appendListItems($("advice-list"),result.advice);
  appendListItems($("evidence-list"),[
    `記録範囲：${s.span_minutes}分、睡眠と判定された時間：${s.sleep_minutes}分（覚醒・就床のみ・不明区間を除外）。`,
    `記録された区分別時間：${Object.entries(s.stage_minutes).filter(([,v])=>v>0).map(([k,v])=>`${stageLabels[k]} ${v}分`).join("、")}。`,
    ...displaySleepFeatures(s),
    ...result.evidence]);
  appendListItems($("caveats-list"),[
    `記録なし：${s.gap_minutes}分、重複があった時間：${s.overlap_minutes}分。重複は二重計上せず、矛盾する区分は判定不能としました。`,
    "ヘルスケアの計測値は推定値です。実際の夢・心理状態・健康状態を判定するものではありません。",
    "検索範囲内の記録を集計しています。一晩分とは限りません。表示値は小数第1位に丸めています。",
    "覚醒区間数は連続する覚醒の記録をまとめた数で、実際に起きた回数とは限りません。切り替わりは連続した既知の区間のみ数えています。推移は記録範囲を3等分して最長の状態を示した概要です。",
    ...result.caveats]);
  $("result-meta").textContent=`${sampleMode ? "架空データによるテスト ／ " : ""}生成モデル：${model || "Cloudflare Workers AI"}`;
  showView(resultView);
  window.scrollTo({top:0,behavior:"smooth"});
}

function structuredSummary(){
  const s=sleepSummary;
  return {interval_count:s.interval_count,span_minutes:s.span_minutes,recorded_minutes:s.recorded_minutes,
    sleep_minutes:s.sleep_minutes,gap_minutes:s.gap_minutes,overlap_minutes:s.overlap_minutes,
    stage_minutes:Object.fromEntries(Object.keys(stageLabels).map(k=>[k,s.stage_minutes[k]])),
    features:{
      awake_episode_count:s.features.awake_episode_count,
      stage_transition_count:s.features.stage_transition_count,
      sleep_stage_percentages:Object.fromEntries(["core","deep","rem","asleep"].map(k=>[k,s.features.sleep_stage_percentages[k]])),
      phase_dominant_stages:[...s.features.phase_dominant_stages]
    }};
}

// AIに渡すJSONと同じキー・順序でプレビューを作成する。
function aiInput(dreamKeyword=""){
  return {sleep_intervals:sleepIntervals, sleep_summary:structuredSummary(),
    ...(dreamKeyword ? {dream_keyword:dreamKeyword} : {})};
}

async function generateDream(){
  if(!sleepSummary || !sleepIntervals || requestController) return;
  if(!$("ai-consent").checked){$("gate-status").textContent="送信に同意してください。";return;}
  if(!API_ENDPOINT.startsWith("https://")){$("gate-status").textContent="AI接続先が未設定です。開発者がCloudflare WorkerのURLを設定してください。";return;}
  const mode=sampleMode ? "sample" : "real";
  const dreamKeyword=$("dream-keyword").value.trim();
  if ($("dream-keyword").value.length > 120) {
    $("gate-status").textContent="キーワードは120文字以内で入力してください。";
    return;
  }
  const input=aiInput(dreamKeyword);
  const id=++generationId;
  const ctrl=new AbortController();requestController=ctrl;
  const timeout=setTimeout(()=>ctrl.abort(),135000);
  $("loading-title").textContent="夢の物語を準備中";
  $("loading-message").textContent=dreamKeyword ? "AIが睡眠区間・集計情報と夢のキーワードから物語を創作しています…" : "AIが睡眠区間と集計情報から夢の物語を創作しています…";
  $("loading-caption").textContent="ゆっくり深呼吸してお待ちください";
  showView(loadingView);
  try {
    // 実データを送信する前に、個人情報を含まないヘルスチェックで許可状態を確認する。
    {
      const check=await fetch(new URL("/",API_ENDPOINT).href,{method:"GET",signal:ctrl.signal,cache:"no-store",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer"});
      const health=await check.json();
      if(!check.ok || health.status!=="ready" || health.version!=="dream-cf-ai-v2-real")
        throw new Error("Workerの接続設定を確認してください。");
      if(health.sleep_features_supported!==true)
        throw new Error("睡眠データの詳細に対応したWorkerがまだ反映されていません。先にWorkerを更新してください。");
      if(health.structured_dream_supported!==true)
        throw new Error("物語と解釈の分離に対応したWorkerがまだ反映されていません。先にWorkerを更新してください。");
      if(health.sleep_intervals_supported!==true)
        throw new Error("元の睡眠区間データに対応したWorkerがまだ反映されていません。先にWorkerを更新してください。");
      if(mode==="real" && health.sample_only!==false)
        throw new Error("実データの利用がまだ有効化されていません。架空データでお試しください。");
      if(dreamKeyword && health.keyword_supported!==true)
        throw new Error("Workerのキーワード対応版がまだ反映されていません。");
      if(id!==generationId || ctrl.signal.aborted) return;
    }
    const response=await fetch(API_ENDPOINT,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...input,mode,consent:true}),signal:ctrl.signal,cache:"no-store",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer"});
    const body=await response.json();
    if(!response.ok) throw new Error(body.error || "AIへの接続に失敗しました。");
    if(id!==generationId) return;
    $("result-intro").textContent = `${sampleMode ? "架空の" : ""}眠りの記録${dreamKeyword ? "と入力した夢のキーワード" : ""}から生まれた、創作の夢占いです。`;
    $("sleep-prompt").value=JSON.stringify(input,null,2);
    renderResult(body.result,body.model);
    $("dream-keyword").value = "";
    updateDreamKeywordUI();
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
    const rows=parseSleepData(decodeURIComponent(hash.slice(7)));
    showShortcutSessions(summarizeSessions(splitIntervals(rows)));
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
  clearFileImport();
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
  clearFileImport();
  clearShortcutSessions();
  ++generationId;
  if(requestController) requestController.abort();
  requestController=null;
  sleepSummary=null;
  sleepIntervals=null;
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

$("file-start").addEventListener("click",()=>{$("sleep-file").click();});
$("sleep-file").addEventListener("change",event=>{
  const file=event.target.files?.[0];
  if(file) readSleepFile(file);
});
$("file-clear").addEventListener("click",clearFileImport);
$("file-use").addEventListener("click",()=>{
  const selected=importedSessions[Number($("file-session").value)];
  if(!selected) return;
  const {summary,intervals}=selected;
  clearFileImport();
  renderSleepSummary(summary,false,intervals);
});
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
$("shortcut-session-list").addEventListener("change",event=>{
  if(event.target?.name==="shortcut-session"){
    $("shortcut-session-use").disabled=!$("shortcut-session-list").querySelector('input[name="shortcut-session"]:checked');
  }
});
$("shortcut-session-use").addEventListener("click",useShortcutSession);
$("shortcut-session-back").addEventListener("click",reset);
$("gate-back").addEventListener("click",reset);
$("generate-button").addEventListener("click",generateDream);
$("dream-keyword").addEventListener("input",updateDreamKeywordUI);
$("sample-button").addEventListener("click",()=>{
  clearFileImport();
  // 架空のデータのみ。実際の利用者の記録はコードに含めない。
  const stages=[["コア",100],["深い",45],["コア",100],["レム",45],["覚醒",5],["コア",65],["レム",50]];
  let t=Date.parse("2026-01-01T00:00:00+09:00");
  const rows=stages.map(([stage,m])=>{const start=new Date(t).toISOString();t+=m*60000;return {start,end:new Date(t).toISOString(),stage};});
  renderSleepData(rows,true);
});
window.addEventListener("hashchange", receiveSleepData);
window.addEventListener("pagehide", () => { if(sleepSummary || requestController || shortcutSessions.length) reset(); else {clearFileImport();clearShortcutSessions();} });
receiveSleepData();
