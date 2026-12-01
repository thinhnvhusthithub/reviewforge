/* ReviewForge — web app tĩnh: mở index.html là chạy. Dùng Claude API (gọi thẳng từ trình duyệt)
   + API học thuật mở (OpenAlex, Semantic Scholar, Crossref, Europe PMC, arXiv, CORE, Unpaywall). */
'use strict';
const P = window.RF_PROMPTS;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PRICES = { 'claude-opus-5-5': [4, 20], 'claude-fable-5-2': [8, 40], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5] };
const FALLBACK_OK = new Set(['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5']);

/* ---------------- STATE ---------------- */
const DEFAULT_SETTINGS = { provider: 'gemini', geminiKey: '', geminiModel: 'gemini-flash-latest', geminiBulkModel: 'gemini-flash-latest', apiKey: '', model: 'claude-opus-5-5', bulkModel: 'claude-opus-5-5', lang: 'English', citeStyle: 'IEEE', email: '', openalexKey: '', s2Key: '', coreKey: '' };
const newState = () => ({
  project: { topic: '', aspects: '', journal: '', reviewType: 'narrative/critical review', yearFrom: 2019, yearTo: 2026 },
  keywords: null, queries: '', results: [], library: [], userData: [],
  steps: {}, notes: {}, tpl: {}, usage: { tokens: 0, cost: 0 },
  prisma: { raw: 0, imported: 0, dbs: [] }, exportMeta: { title: '', keywords: '', authors: '' }
});
let S = { settings: { ...DEFAULT_SETTINGS }, ...newState() };
const PDFS = new Map(); // id -> base64 (chỉ trong bộ nhớ phiên)

function load() {
  try { Object.assign(S.settings, JSON.parse(localStorage.getItem('rf_settings') || '{}')); } catch {}
  try { const st = JSON.parse(localStorage.getItem('rf_state') || 'null'); if (st) Object.assign(S, newState(), st, { settings: S.settings }); } catch {}
}
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { settings, ...rest } = S;
    try { localStorage.setItem('rf_state', JSON.stringify(rest)); }
    catch { setStatus('search-status', '⚠ Bộ nhớ trình duyệt đầy — hãy "Tải file dự án" để lưu.'); }
  }, 400);
}
const setStatus = (id, t) => { const el = $('#' + id); if (el) el.textContent = t; };

/* ---------------- CLAUDE ---------------- */
let _sdk, _client, _clientKey, currentStream = null, stopFlag = false;
async function claude() {
  if (!S.settings.apiKey) throw new Error('Chưa nhập Claude API key (tab 0. Cài đặt).');
  if (!_sdk) _sdk = await import('https://esm.sh/@anthropic-ai/sdk');
  if (!_client || _clientKey !== S.settings.apiKey) {
    _client = new _sdk.default({ apiKey: S.settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 4 });
    _clientKey = S.settings.apiKey;
  }
  return _client;
}
function friendlyError(e) {
  const A = _sdk && _sdk.default;
  if (A && e instanceof A.AuthenticationError) return 'API key sai hoặc hết hạn.';
  if (A && e instanceof A.RateLimitError) return 'Vượt giới hạn tốc độ (429) — đợi 1 phút rồi chạy lại.';
  if (A && e instanceof A.BadRequestError) return 'Yêu cầu không hợp lệ (400): ' + (e.message || '');
  if (A && e instanceof A.APIConnectionError) return 'Không kết nối được api.anthropic.com — kiểm tra mạng.';
  if (A && e instanceof A.APIError) return `Lỗi API ${e.status || ''}: ${e.message}`;
  return e.message || String(e);
}
function tally(model, u) {
  if (!u) return;
  const [pi, po] = PRICES[model] || PRICES['claude-opus-5-5'];
  const inT = u.input_tokens || 0, cw = u.cache_creation_input_tokens || 0, cr = u.cache_read_input_tokens || 0, out = u.output_tokens || 0;
  S.usage.tokens += inT + cw + cr + out;
  S.usage.cost += (inT * pi + cw * pi * 1.25 + cr * pi * 0.1 + out * po) / 1e6;
  $('#usage').textContent = `Token: ${S.usage.tokens.toLocaleString()} · ~$${S.usage.cost.toFixed(2)}`;
  save();
}
/* ---------------- GOOGLE GEMINI (free tier) ---------------- */
const GEM_LIMITS = {}; // model -> outputTokenLimit (từ danh sách model)
async function loadGeminiModels() {
  const key = S.settings.geminiKey; if (!key) throw new Error('Chưa nhập Gemini API key.');
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error(geminiErr(r.status, await r.text()));
  const j = await r.json();
  const ms = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/i.test(m.name) && !/embedding|image|tts|audio|live/i.test(m.name));
  ms.forEach(m => GEM_LIMITS[m.name.replace('models/', '')] = m.outputTokenLimit);
  return ms.map(m => ({ id: m.name.replace('models/', ''), label: m.displayName || m.name }));
}
async function geminiFallbacks(current) {
  if (!Object.keys(GEM_LIMITS).length) { try { await loadGeminiModels(); } catch {} }
  const ids = Object.keys(GEM_LIMITS).filter(id => /flash/i.test(id) && id !== current && !/image|tts|audio|live|thinking/i.test(id));
  ids.sort((a, b) => (/preview|exp/i.test(a) - /preview|exp/i.test(b)) || b.localeCompare(a)); // ưu tiên bản ổn định, mới hơn
  return [...new Set(['gemini-flash-lite-latest', ...ids])].filter(id => id !== current).slice(0, 4);
}
let toastTimer;
function toast(msg, ms = 4000) {
  let el = $('#toast'); if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg; el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}
function geminiErr(status, body) {
  let msg = ''; try { msg = JSON.parse(body).error.message; } catch { msg = String(body).slice(0, 200); }
  if (status === 400 && /API key/i.test(msg)) return 'Gemini API key sai. Lấy lại tại aistudio.google.com/apikey.';
  if (status === 403) return 'Gemini key không có quyền (403): ' + msg;
  if (status === 429) return 'Hết lượt miễn phí của Gemini (429). Đợi vài phút hoặc sang ngày mai, hoặc chọn model Flash-Lite.';
  if (status === 404) return 'Model Gemini không tồn tại (404). Bấm "Tải danh sách model Gemini" ở tab Cài đặt.';
  if (status === 503) return 'Máy chủ Gemini đang quá tải (503) với mọi model đã thử. Key của bạn vẫn đúng — hãy thử lại sau 5–15 phút.';
  return `Lỗi Gemini ${status}: ${msg}`;
}
async function askGemini({ system, content, bulk, maxTokens, schema, onText }) {
  const key = S.settings.geminiKey; if (!key) throw new Error('Chưa nhập Gemini API key (tab 0. Cài đặt).');
  const model = bulk ? S.settings.geminiBulkModel : S.settings.geminiModel;
  const sys = typeof system === 'string' ? system : system.map(b => b.text).join('\n\n');
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const parts = blocks.map(b => b.type === 'document' ? { inline_data: { mime_type: 'application/pdf', data: b.source.data } } : { text: b.text });
  if (schema) parts.push({ text: 'Return ONLY valid JSON (no markdown fences, no comments) that matches this JSON Schema exactly:\n' + JSON.stringify(schema) });
  const body = { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts }],
    generationConfig: { maxOutputTokens: Math.min(maxTokens, GEM_LIMITS[model] || 65536), ...(schema ? { responseMimeType: 'application/json' } : {}) } };
  const ctrl = new AbortController(); currentStream = { abort: () => ctrl.abort() };
  try {
    // 503 (quá tải) → thử lại ngắn rồi chuyển model dự phòng; 429 (hết lượt) → chờ lâu hơn
    const candidates = [model, ...(await geminiFallbacks(model))];
    let r, used = model;
    outer: for (const m of candidates) {
      used = m;
      for (let attempt = 0; attempt < 3; attempt++) {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: ctrl.signal });
        if (r.ok) break outer;
        if (r.status === 503 && attempt < 1) { toast(`Gemini (${m}) đang quá tải — thử lại sau 5 giây…`); await sleep(5000); continue; }
        if (r.status === 503 || r.status === 404) { toast(`${m} không sẵn sàng (${r.status}) — chuyển sang model khác…`); continue outer; }
        if (r.status === 429 && attempt < 2) { const w = 30 * (attempt + 1); toast(`Hết lượt/phút của Gemini — chờ ${w} giây rồi thử lại…`); await sleep(w * 1000); continue; }
        break outer;
      }
    }
    if (!r.ok) throw new Error(geminiErr(r.status, await r.text()));
    if (used !== model) toast(`Đã dùng model dự phòng: ${used}`, 6000);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', text = '', usage = null, finish = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        const c = ev.candidates?.[0];
        for (const p of c?.content?.parts || []) if (p.text && !p.thought) { text += p.text; onText && onText(p.text); }
        if (c?.finishReason) finish = c.finishReason;
        if (ev.usageMetadata) usage = ev.usageMetadata;
        if (ev.promptFeedback?.blockReason) throw new Error('Gemini chặn yêu cầu: ' + ev.promptFeedback.blockReason);
      }
    }
    if (usage) { S.usage.tokens += (usage.promptTokenCount || 0) + (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0); updateUsage(); save(); }
    if (finish === 'SAFETY' || finish === 'RECITATION') throw new Error('Gemini dừng vì bộ lọc ' + finish + '.');
    if (schema) {
      if (finish === 'MAX_TOKENS') throw new Error('Kết quả bị cắt do quá dài (MAX_TOKENS).');
      return parseLooseJSON(text, schema);
    }
    return text;
  } finally { currentStream = null; }
}
/** Đọc JSON "dễ tính": bỏ ```fences```, dấu phẩy thừa; nếu vẫn hỏng và schema là {results:[...]} thì cứu từng phần tử đọc được. */
function parseLooseJSON(text, schema) {
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const tries = [t, t.replace(/,\s*([\]}])/g, '$1')];
  const m = t.match(/\{[\s\S]*\}/); if (m) tries.push(m[0], m[0].replace(/,\s*([\]}])/g, '$1'));
  for (const s of tries) { try { return JSON.parse(s); } catch {} }
  const keys = schema && schema.properties ? Object.keys(schema.properties) : [];
  const arrKey = keys.length === 1 && schema.properties[keys[0]].type === 'array' ? keys[0] : null;
  if (arrKey) {
    const items = [];
    for (const o of t.match(/\{[^{}]*\}/g) || []) { try { items.push(JSON.parse(o)); } catch {} }
    if (items.length) { const res = { [arrKey]: items, _partial: true }; return res; }
  }
  const e = new Error('AI trả về JSON bị lỗi định dạng.'); e.badJSON = true; throw e;
}
function updateUsage() { $('#usage').textContent = S.settings.provider === 'gemini' ? `Token: ${S.usage.tokens.toLocaleString()} · Gemini free tier` : `Token: ${S.usage.tokens.toLocaleString()} · ~$${S.usage.cost.toFixed(2)}`; }

/** Gọi AI (streaming). system: string|blocks; content: string|blocks; schema: JSON schema (structured output). bulk: dùng model hàng loạt. */
async function ask({ system, content, bulk = false, effort = 'high', maxTokens = 32000, schema = null, onText = null }) {
  if (S.settings.provider === 'gemini') return askGemini({ system, content, bulk, maxTokens, schema, onText });
  const c = await claude();
  const model = bulk ? S.settings.bulkModel : S.settings.model;
  const params = {
    model, max_tokens: maxTokens, system,
    messages: [{ role: 'user', content }],
    output_config: schema ? { effort, format: { type: 'json_schema', schema } } : { effort }
  };
  if (FALLBACK_OK.has(model)) { params.betas = ['server-side-fallback-2026-07-01']; params.fallbacks = 'default'; }
  const stream = c.beta.messages.stream(params);
  currentStream = stream;
  if (onText) stream.on('text', onText);
  let msg;
  try { msg = await stream.finalMessage(); } finally { currentStream = null; }
  tally(model, msg.usage);
  if (msg.stop_reason === 'refusal') throw new Error('Claude từ chối yêu cầu này (refusal' + (msg.stop_details?.category ? ': ' + msg.stop_details.category : '') + ').');
  const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('');
  if (msg.stop_reason === 'max_tokens' && schema) throw new Error('Kết quả bị cắt do quá dài (max_tokens).');
  if (schema) return parseLooseJSON(text, schema);
  return text;
}
const str = { type: 'string' }, int = { type: 'integer' };
const arr = items => ({ type: 'array', items });
const obj = props => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });

/* ---------------- VARS ---------------- */
function vars(extra = {}) {
  const p = S.project, k = S.keywords || {};
  const aspects = (p.aspects.trim() ? p.aspects.split('\n').map(s => s.trim()).filter(Boolean) : (k.aspects || []));
  return {
    topic: p.topic || '(chưa nhập đề tài)', aspects: aspects.join('; ') || 'as appropriate for the topic',
    journal: p.journal || 'a high-impact international peer-reviewed journal', reviewType: p.reviewType,
    lang: S.settings.lang, years: `${p.yearFrom}–${p.yearTo}`,
    metrics: (k.key_metrics || []).join('; ') || 'the key quantitative metrics reported in the corpus',
    sections: (k.suggested_sections || []).join('; ') || 'as appropriate',
    inclusion: (k.inclusion_criteria || []).join('; ') || 'directly addresses the topic',
    exclusion: (k.exclusion_criteria || []).join('; ') || 'off-topic, non-scholarly',
    databases: [...new Set(S.prisma.dbs)].join(', ') || 'OpenAlex, Semantic Scholar, Crossref',
    prisma: prismaText(), authorNotes: '', ...extra
  };
}
const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
function prismaText() {
  const screened = S.results.filter(r => r.decision).length;
  return `records identified: ${S.prisma.raw + S.prisma.imported} (API search ${S.prisma.raw}, imported from databases ${S.prisma.imported}); after duplicate removal: ${S.results.length}; screened by title/abstract: ${screened}; excluded at screening: ${S.results.filter(r => r.decision === 'exclude').length}; studies included in the review: ${S.library.length}`;
}

/* ---------------- TABS & SETTINGS ---------------- */
function initTabs() {
  $('#tabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-tab]'); if (!b) return;
    $$('#tabs button').forEach(x => x.classList.toggle('active', x === b));
    $$('.tab').forEach(t => t.classList.toggle('active', t.id === b.dataset.tab));
    if (b.dataset.tab === 't-data') renderData();
    if (b.dataset.tab === 't-write') renderSteps();
  });
}
const SKEYS = Object.keys(DEFAULT_SETTINGS);
function fillSettings() {
  for (const id of ['geminiModel', 'geminiBulkModel']) { const el = $('#s-' + id), v = S.settings[id]; if (v && ![...el.options].some(o => o.value === v)) el.add(new Option(v, v)); }
  SKEYS.forEach(k => { const el = $('#s-' + k); if (el) el.value = S.settings[k] ?? ''; });
  toggleProvider();
}
function readSettings() { SKEYS.forEach(k => { const el = $('#s-' + k); if (el) S.settings[k] = el.value.trim(); }); localStorage.setItem('rf_settings', JSON.stringify(S.settings)); updateUsage(); }
function toggleProvider() { const g = $('#s-provider').value === 'gemini'; $('#box-gemini').style.display = g ? '' : 'none'; $('#box-claude').style.display = g ? 'none' : ''; }
async function fillGeminiModels() {
  readSettings(); setStatus('gm-status', 'Đang tải…');
  try {
    const ms = await loadGeminiModels();
    for (const id of ['geminiModel', 'geminiBulkModel']) {
      const el = $('#s-' + id), cur = S.settings[id];
      el.innerHTML = '<option value="gemini-flash-latest">gemini-flash-latest (tự động bản Flash mới nhất)</option>' + ms.map(m => `<option value="${esc(m.id)}">${esc(m.label)} — ${esc(m.id)}</option>`).join('');
      el.value = [...el.options].some(o => o.value === cur) ? cur : 'gemini-flash-latest';
    }
    setStatus('gm-status', `✓ ${ms.length} model. Free tier: dùng Flash / Flash-Lite (Pro thường giới hạn rất thấp).`);
  } catch (e) { setStatus('gm-status', '✗ ' + e.message); }
}
const PKEYS = ['topic', 'aspects', 'journal', 'reviewType', 'yearFrom', 'yearTo'];
function fillProject() { PKEYS.forEach(k => $('#p-' + k).value = S.project[k] ?? ''); $('#q-queries').value = S.queries || ''; }
function bindProject() {
  PKEYS.forEach(k => $('#p-' + k).addEventListener('input', e => { S.project[k] = e.target.value; save(); }));
  $('#q-queries').addEventListener('input', e => { S.queries = e.target.value; renderDeeplinks(); save(); });
}

/* ---------------- STEP 1: KEYWORDS ---------------- */
const KW_SCHEMA = obj({
  refined_title_en: str, aspects: arr(str), core_concepts: arr(obj({ concept: str, synonyms: arr(str) })),
  api_queries: arr(str), scopus_query: str, wos_query: str, google_scholar_query: str, pubmed_query: str,
  inclusion_criteria: arr(str), exclusion_criteria: arr(str), key_metrics: arr(str), suggested_sections: arr(str), seminal_topics: arr(str)
});
async function runKeywords() {
  if (!S.project.topic.trim()) return alert('Nhập tên đề tài trước.');
  const btn = $('#btn-keywords'); btn.disabled = true; setStatus('kw-status', 'Claude đang phân tích đề tài…');
  try {
    S.keywords = await ask({ system: P.KEYWORDS_SYSTEM, content: fill(P.KEYWORDS_USER, vars()), effort: 'high', maxTokens: 16000, schema: KW_SCHEMA });
    S.queries = S.keywords.api_queries.join('\n'); $('#q-queries').value = S.queries;
    if (!S.exportMeta.title) S.exportMeta.title = S.keywords.refined_title_en;
    save(); renderKeywords(); renderDeeplinks(); setStatus('kw-status', '✓ Xong. Sang bước 2 để tìm bài.');
  } catch (e) { setStatus('kw-status', '✗ ' + friendlyError(e)); }
  btn.disabled = false;
}
function renderKeywords() {
  const k = S.keywords; if (!k) return;
  const li = a => '<ul>' + (a || []).map(x => `<li>${esc(x)}</li>`).join('') + '</ul>';
  $('#kw-out').innerHTML = `
  <div class="card"><h4>Tiêu đề đề xuất</h4><b>${esc(k.refined_title_en)}</b></div>
  <div class="grid2">
   <div class="card"><h4>Khía cạnh phân tích</h4>${li(k.aspects)}</div>
   <div class="card"><h4>Số liệu cần trích (key metrics)</h4>${li(k.key_metrics)}</div>
   <div class="card"><h4>Khái niệm & từ đồng nghĩa</h4>${(k.core_concepts || []).map(c => `<p><b>${esc(c.concept)}</b>: ${esc(c.synonyms.join(', '))}</p>`).join('')}</div>
   <div class="card"><h4>Dàn ý đề xuất</h4><ol>${(k.suggested_sections || []).map(x => `<li>${esc(x)}</li>`).join('')}</ol></div>
   <div class="card"><h4>Tiêu chí chọn</h4>${li(k.inclusion_criteria)}</div>
   <div class="card"><h4>Tiêu chí loại</h4>${li(k.exclusion_criteria)}</div>
  </div>
  <div class="card"><h4>Truy vấn cho CSDL trả phí (copy dán vào)</h4>
   <p>Scopus (Advanced search):</p><pre class="query">${esc(k.scopus_query)}</pre>
   <p>Web of Science (Advanced search):</p><pre class="query">${esc(k.wos_query)}</pre>
   <p>Google Scholar:</p><pre class="query">${esc(k.google_scholar_query)}</pre>
   <p>PubMed:</p><pre class="query">${esc(k.pubmed_query)}</pre>
   <p class="muted">Sau khi tìm trên Scopus/WoS: Export → RIS hoặc CSV → nhập vào tab 2 bằng nút "Nhập từ Scopus / WoS".</p></div>
  <div class="card"><h4>Chủ đề nền tảng cần đảm bảo có trong bài</h4>${li(k.seminal_topics)}</div>`;
}
function renderDeeplinks() {
  const q1 = (S.queries || '').split('\n').find(x => x.trim()) || S.project.topic || '';
  const gs = S.keywords?.google_scholar_query || q1, e = encodeURIComponent;
  const L = [['Google Scholar', 'https://scholar.google.com/scholar?q=' + e(gs)], ['ScienceDirect', 'https://www.sciencedirect.com/search?qs=' + e(q1)],
    ['IEEE Xplore', 'https://ieeexplore.ieee.org/search/searchresult.jsp?queryText=' + e(q1)], ['SpringerLink', 'https://link.springer.com/search?query=' + e(q1)],
    ['Wiley', 'https://onlinelibrary.wiley.com/action/doSearch?AllField=' + e(q1)], ['ACS', 'https://pubs.acs.org/action/doSearch?AllField=' + e(q1)],
    ['RSC', 'https://pubs.rsc.org/en/results?searchtext=' + e(q1)], ['MDPI', 'https://www.mdpi.com/search?q=' + e(q1)],
    ['Optica', 'https://opg.optica.org/search.cfm?q=' + e(q1)], ['Frontiers', 'https://www.frontiersin.org/search?query=' + e(q1)],
    ['Semantic Scholar', 'https://www.semanticscholar.org/search?q=' + e(q1)], ['OpenAlex', 'https://openalex.org/works?search=' + e(q1)],
    ['CORE', 'https://core.ac.uk/search?q=' + e(q1)], ['arXiv', 'https://arxiv.org/search/?searchtype=all&query=' + e(q1)],
    ['DOAJ', 'https://doaj.org/search/articles'], ['ResearchGate', 'https://www.researchgate.net/search/publication?q=' + e(q1)],
    ['Academia.edu', 'https://www.academia.edu/search?q=' + e(q1)],
    ['Google Patents', 'https://patents.google.com/?q=' + e(q1)], ['Espacenet', 'https://worldwide.espacenet.com/patent/search?q=' + e(q1)],
    ['Laser Focus World', 'https://www.laserfocusworld.com'],
    ['Lens.org', 'https://www.lens.org/lens/search/scholar/list?q=' + e(q1)], ['PubMed', 'https://pubmed.ncbi.nlm.nih.gov/?term=' + e(q1)],
    ['Consensus', 'https://consensus.app/results/?q=' + e(q1)], ['Perplexity', 'https://www.perplexity.ai/search?q=' + e(q1)],
    ['Scopus', 'https://www.scopus.com/search/form.uri?display=advanced'], ['Web of Science', 'https://www.webofscience.com/wos/woscc/advanced-search'],
    ['Elicit', 'https://elicit.com'], ['ResearchRabbit', 'https://www.researchrabbit.ai'], ['Connected Papers', 'https://www.connectedpapers.com/search?q=' + e(q1)]];
  $('#deeplinks').innerHTML = q1 ? '<span class="muted">Mở cùng truy vấn trên:</span> ' + L.map(([n, u]) => `<a href="${u}" target="_blank" rel="noopener">${n}</a>`).join('') : '';
}

/* ---------------- STEP 2: SEARCH ---------------- */
const normTitle = t => String(t || '').toLowerCase().replace(/<[^>]+>/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const normDoi = d => String(d || '').toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').trim();
const rkey = r => normDoi(r.doi) || normTitle(r.title).slice(0, 120);
function invAbstract(inv) { if (!inv) return ''; const w = []; for (const [t, ps] of Object.entries(inv)) ps.forEach(p => w[p] = t); return w.join(' '); }
/* fetch trực tiếp; nếu bị chặn CORS (arXiv, Semantic Scholar khi 429) và đang chạy qua serve.ps1 thì đi qua /proxy */
const PROXY_HOSTS = ['export.arxiv.org', 'api.semanticscholar.org'];
async function xfetch(url, headers = {}) {
  const viaProxy = () => fetch('/proxy?url=' + encodeURIComponent(url), { headers });
  const isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname), proxyable = PROXY_HOSTS.includes(new URL(url).hostname);
  try {
    const r = await fetch(url, { headers });
    if (r.status === 429 && isLocal && proxyable) { await sleep(1500); return viaProxy(); }
    return r;
  } catch (e) { if (isLocal && proxyable) return viaProxy(); throw e; }
}
async function getJSON(url, headers = {}) { const r = await xfetch(url, headers); if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`); return r.json(); }

const SEARCHERS = {
  async openalex(q, n) {
    const p = S.project, s = S.settings;
    let f = `from_publication_date:${p.yearFrom}-01-01,to_publication_date:${p.yearTo}-12-31`;
    if ($('#q-reviewOnly').checked) f += ',type:review';
    const u = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&filter=${f}&per-page=${Math.min(n, 200)}` + (s.email ? `&mailto=${encodeURIComponent(s.email)}` : '') + (s.openalexKey ? `&api_key=${encodeURIComponent(s.openalexKey)}` : '');
    const j = await getJSON(u);
    return j.results.map(w => ({ title: w.display_name, authors: (w.authorships || []).map(a => a.author?.display_name).filter(Boolean), year: w.publication_year, venue: w.primary_location?.source?.display_name || '', doi: normDoi(w.doi), abstract: invAbstract(w.abstract_inverted_index), cites: w.cited_by_count, oa: w.open_access?.oa_url || '', type: w.type, oaid: (w.id || '').split('/').pop() }));
  },
  async s2(q, n) {
    const p = S.project, h = S.settings.s2Key ? { 'x-api-key': S.settings.s2Key } : {};
    const u = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q)}&limit=${Math.min(n, 100)}&year=${p.yearFrom}-${p.yearTo}&fields=title,year,authors,venue,citationCount,externalIds,abstract,openAccessPdf,publicationTypes` + ($('#q-reviewOnly').checked ? '&publicationTypes=Review' : '');
    const j = await getJSON(u, h);
    return (j.data || []).map(w => ({ title: w.title, authors: (w.authors || []).map(a => a.name), year: w.year, venue: w.venue, doi: normDoi(w.externalIds?.DOI), abstract: w.abstract || '', cites: w.citationCount, oa: w.openAccessPdf?.url || '', type: (w.publicationTypes || []).join(',') }));
  },
  async crossref(q, n) {
    const p = S.project, s = S.settings;
    const u = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=${Math.min(n, 100)}&filter=from-pub-date:${p.yearFrom},until-pub-date:${p.yearTo},type:journal-article&select=DOI,title,author,issued,container-title,abstract,is-referenced-by-count` + (s.email ? `&mailto=${encodeURIComponent(s.email)}` : '');
    const j = await getJSON(u);
    return j.message.items.map(w => ({ title: (w.title || [''])[0], authors: (w.author || []).map(a => [a.given, a.family].filter(Boolean).join(' ')), year: w.issued?.['date-parts']?.[0]?.[0], venue: (w['container-title'] || [''])[0], doi: normDoi(w.DOI), abstract: String(w.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), cites: w['is-referenced-by-count'], oa: '' }));
  },
  async europepmc(q, n) {
    const p = S.project;
    const u = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`(${q}) AND PUB_YEAR:[${p.yearFrom} TO ${p.yearTo}]`)}&format=json&pageSize=${Math.min(n, 100)}&resultType=core`;
    const j = await getJSON(u);
    return (j.resultList?.result || []).map(w => ({ title: w.title, authors: String(w.authorString || '').split(', '), year: +w.pubYear, venue: w.journalInfo?.journal?.title || w.journalTitle || '', doi: normDoi(w.doi), abstract: String(w.abstractText || '').replace(/<[^>]+>/g, ' '), cites: w.citedByCount, oa: (w.fullTextUrlList?.fullTextUrl || []).find(x => x.availabilityCode === 'OA')?.url || '' }));
  },
  async arxiv(q, n) {
    const terms = q.split(/\s+/).filter(Boolean).map(t => 'all:' + t).join('+AND+');
    const r = await xfetch(`https://export.arxiv.org/api/query?search_query=${terms}&max_results=${Math.min(n, 100)}&sortBy=relevance`);
    if (!r.ok) throw new Error('arXiv ' + r.status);
    const x = new DOMParser().parseFromString(await r.text(), 'application/xml');
    return $$('entry', x).map(e => ({ title: e.querySelector('title')?.textContent.replace(/\s+/g, ' ').trim(), authors: $$('author name', e).map(a => a.textContent), year: +(e.querySelector('published')?.textContent || '').slice(0, 4), venue: 'arXiv (preprint)', doi: normDoi(e.getElementsByTagName('arxiv:doi')[0]?.textContent || ''), abstract: e.querySelector('summary')?.textContent.replace(/\s+/g, ' ').trim(), cites: null, oa: (e.querySelector('id')?.textContent || '').replace('/abs/', '/pdf/') }))
      .filter(w => w.year >= S.project.yearFrom && w.year <= S.project.yearTo);
  },
  async core(q, n) {
    if (!S.settings.coreKey) throw new Error('CORE cần API key');
    const j = await getJSON(`https://api.core.ac.uk/v3/search/works?q=${encodeURIComponent(q)}&limit=${Math.min(n, 100)}`, { Authorization: 'Bearer ' + S.settings.coreKey });
    return (j.results || []).map(w => ({ title: w.title, authors: (w.authors || []).map(a => a.name), year: w.yearPublished, venue: w.publisher || '', doi: normDoi(w.doi), abstract: w.abstract || '', cites: w.citationCount, oa: w.downloadUrl || '' }));
  }
};
const SRC_NAMES = { openalex: 'OpenAlex', s2: 'Semantic Scholar', crossref: 'Crossref', europepmc: 'Europe PMC', arxiv: 'arXiv', core: 'CORE', import: 'Import', snowball: 'Snowball' };

function mergeResults(items, src) {
  const idx = new Map(S.results.map(r => [rkey(r), r]));
  let added = 0;
  for (const it of items) {
    if (!it.title) continue;
    const k = rkey(it); if (!k) continue;
    const ex = idx.get(k);
    if (ex) {
      if (!ex.sources.includes(src)) ex.sources.push(src);
      for (const f of ['abstract', 'doi', 'oa', 'venue', 'oaid']) if (!ex[f] && it[f]) ex[f] = it[f];
      if ((it.cites || 0) > (ex.cites || 0)) ex.cites = it.cites;
    } else {
      const r = { ...it, sources: [src], selected: false, decision: '', score: null, reason: '' };
      S.results.push(r); idx.set(k, r); added++;
    }
  }
  return added;
}
async function runSearch() {
  const qs = (S.queries || '').split('\n').map(s => s.trim()).filter(Boolean);
  if (!qs.length) return alert('Nhập ít nhất 1 truy vấn (hoặc chạy bước 1).');
  const srcs = $$('.src:checked').map(x => x.value), n = +$('#q-per').value || 40;
  const btn = $('#btn-search'); btn.disabled = true;
  let raw = 0, added = 0, errs = [];
  for (const q of qs) for (const s of srcs) {
    setStatus('search-status', `Đang tìm "${q}" trên ${SRC_NAMES[s]}…`);
    try { const items = await SEARCHERS[s](q, n); raw += items.length; added += mergeResults(items, SRC_NAMES[s]); S.prisma.dbs.push(SRC_NAMES[s]); }
    catch (e) { errs.push(`${SRC_NAMES[s]}: ${e.message}` + (s === 's2' && !S.settings.s2Key ? ' (cần Semantic Scholar API key miễn phí — xin tại semanticscholar.org/product/api)' : '')); }
    if (s === 's2') await sleep(S.settings.s2Key ? 1100 : 3000); // tôn trọng rate limit
  }
  S.prisma.raw += raw; save(); renderResults();
  setStatus('search-status', `✓ ${raw} kết quả, thêm ${added} bài mới (đã loại trùng). Tổng: ${S.results.length}.` + (errs.length ? ' Lỗi: ' + errs.join(' | ') : ''));
  btn.disabled = false;
}

/* Import Scopus/WoS/PubMed/Zotero */
function parseTagged(text) {
  const recs = []; let cur = null, last = null;
  const push = () => { if (cur && Object.keys(cur).length) recs.push(cur); cur = {}; };
  for (const line of text.split(/\r?\n/)) {
    let m = line.match(/^([A-Z][A-Z0-9]{1,3})\s*-\s?(.*)$/) || line.match(/^([A-Z][A-Z0-9])\s(.*)$/);
    if (m) {
      const [, tag, val] = m;
      if (['TY', 'PT', 'PMID'].includes(tag) || !cur) push();
      if (tag === 'ER') { push(); last = null; continue; }
      (cur[tag] = cur[tag] || []).push(val.trim()); last = tag;
    } else if (/^\s{2,}\S/.test(line) && cur && last) {
      const a = cur[last]; if (['AU', 'AF', 'FAU'].includes(last)) a.push(line.trim()); else a[a.length - 1] += ' ' + line.trim();
    } else if (!line.trim()) last = null;
  }
  push();
  const g = (r, ...t) => { for (const x of t) if (r[x]) return r[x]; return null; };
  return recs.map(r => ({
    title: (g(r, 'TI', 'T1') || [''])[0], authors: g(r, 'AU', 'A1', 'FAU', 'AF') || [],
    year: +String((g(r, 'PY', 'Y1', 'DP') || [''])[0]).slice(0, 4) || null,
    venue: (g(r, 'JO', 'JF', 'T2', 'SO', 'JT') || [''])[0],
    doi: normDoi((g(r, 'DO', 'DI') || [''])[0] || ((r.AID || []).find(x => /\[doi\]/.test(x)) || '').replace(/\s*\[doi\]/, '')),
    abstract: (g(r, 'AB', 'N2') || []).join(' '), cites: +((g(r, 'TC') || [''])[0]) || null, oa: ''
  })).filter(r => r.title);
}
function parseBib(text) {
  const out = [];
  for (const m of text.matchAll(/@\w+\s*\{[^,]*,([\s\S]*?)\n\s*\}/g)) {
    const f = {}; for (const x of m[1].matchAll(/(\w+)\s*=\s*[{"]([\s\S]*?)[}"]\s*,?\s*$/gm)) f[x[1].toLowerCase()] = x[2].replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
    if (f.title) out.push({ title: f.title, authors: (f.author || '').split(/\s+and\s+/i), year: +f.year || null, venue: f.journal || f.booktitle || '', doi: normDoi(f.doi), abstract: f.abstract || '', cites: null, oa: '' });
  }
  return out;
}
function parseSheet(rows) {
  const pick = (r, re) => { const k = Object.keys(r).find(k => re.test(k.trim())); return k ? r[k] : ''; };
  return rows.map(r => ({
    title: pick(r, /^(title|article title|document title)$/i), authors: String(pick(r, /^(authors?|author full names|author\(s\))$/i)).split(/;\s*/),
    year: +pick(r, /^(year|publication year|py)$/i) || null, venue: pick(r, /^(source title|journal|source|publication title|journal\/book)$/i),
    doi: normDoi(pick(r, /^doi$/i)), abstract: pick(r, /^abstract$/i), cites: +pick(r, /^(cited by|times cited.*)$/i) || null, oa: ''
  })).filter(r => r.title);
}
async function importFiles(files) {
  let total = 0, added = 0;
  for (const f of files) {
    let items = [];
    if (/\.(xlsx|xls|csv)$/i.test(f.name)) { const wb = XLSX.read(await f.arrayBuffer()); items = parseSheet(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' })); }
    else { const t = await f.text(); items = /\.bib$/i.test(f.name) || /^\s*@\w+\{/m.test(t) ? parseBib(t) : parseTagged(t); }
    total += items.length; added += mergeResults(items, 'Import');
  }
  S.prisma.imported += total; S.prisma.dbs.push('Scopus/Web of Science export'); save(); renderResults();
  setStatus('search-status', `✓ Nhập ${total} bản ghi, thêm ${added} bài mới.`);
}

/* AI screening */
const SCREEN_SCHEMA = obj({ results: arr(obj({ id: str, score: int, decision: { type: 'string', enum: ['include', 'maybe', 'exclude'] }, reason: str })) });
async function runScreen() {
  const todo = S.results.filter(r => !r.decision);
  if (!todo.length) return setStatus('search-status', 'Không còn bài nào chưa sàng lọc.');
  const btn = $('#btn-screen'); btn.disabled = true; stopFlag = false;
  const sys = fill(P.SCREEN_SYSTEM, vars());
  const size = S.settings.provider === 'gemini' ? 15 : 30;
  // Gửi 1 lô; nếu AI trả JSON hỏng / thiếu bài → thử lại 1 lần rồi chia đôi lô; bài vẫn lỗi để trống (bấm lại sau).
  async function screenBatch(batch, depth = 0) {
    const text = batch.map((r, j) => `id: ${j}\nTitle: ${r.title}\nYear: ${r.year} | Venue: ${r.venue} | Type: ${r.type || ''}\nAbstract: ${(r.abstract || '(no abstract)').slice(0, 1500)}`).join('\n\n---\n\n');
    let out;
    try {
      out = await ask({ system: sys, content: 'Screen these records. Keep each "reason" under 20 words and do not use double quotes inside it.\n\n' + text, bulk: true, effort: 'low', maxTokens: 16000, schema: SCREEN_SCHEMA });
    } catch (e) {
      if (!(e.badJSON || /MAX_TOKENS|max_tokens/.test(e.message))) throw e;
      out = { results: [] };
    }
    const missed = [];
    const got = new Set();
    for (const o of out.results || []) { const r = batch[+o.id]; if (r && o.decision) { Object.assign(r, { score: o.score, decision: o.decision, reason: o.reason }); got.add(+o.id); } }
    batch.forEach((r, j) => { if (!got.has(j)) missed.push(r); });
    save(); renderResults();
    if (missed.length && depth < 3 && !stopFlag) {
      if (missed.length === 1 || depth >= 1) {
        const h = Math.ceil(missed.length / 2);
        await screenBatch(missed.slice(0, h), depth + 1);
        if (missed.length > 1) await screenBatch(missed.slice(h), depth + 1);
      } else await screenBatch(missed, depth + 1);
    }
  }
  try {
    for (let i = 0; i < todo.length && !stopFlag; i += size) {
      const batch = todo.slice(i, i + size);
      setStatus('search-status', `AI sàng lọc ${i + 1}–${i + batch.length}/${todo.length}…`);
      await screenBatch(batch);
    }
    const left = S.results.filter(r => !r.decision).length;
    setStatus('search-status', left ? `✓ Sàng lọc xong, còn ${left} bài AI chưa chấm được — bấm "AI sàng lọc" lần nữa để chấm nốt.` : '✓ Sàng lọc xong. Kiểm tra lại quyết định của AI — bạn là người quyết định cuối cùng.');
  } catch (e) { setStatus('search-status', '✗ ' + friendlyError(e) + ' — bấm "AI sàng lọc" lại để tiếp tục (bài đã chấm được giữ nguyên).'); }
  btn.disabled = false;
}
/* Snowballing qua OpenAlex */
async function runSnowball() {
  const sel = S.results.filter(r => r.selected).slice(0, 15);
  if (!sel.length) return alert('Chọn vài bài "hạt giống" (bài review hoặc bài rất liên quan) trước.');
  const s = S.settings, tail = (s.email ? `&mailto=${encodeURIComponent(s.email)}` : '') + (s.openalexKey ? `&api_key=${encodeURIComponent(s.openalexKey)}` : '');
  let added = 0;
  for (const r of sel) {
    try {
      setStatus('search-status', `Snowball: ${r.title.slice(0, 60)}…`);
      const w = await getJSON(r.oaid ? `https://api.openalex.org/works/${r.oaid}?x=1${tail}` : `https://api.openalex.org/works/doi:${r.doi}?x=1${tail}`);
      const conv = w => ({ title: w.display_name, authors: (w.authorships || []).map(a => a.author?.display_name), year: w.publication_year, venue: w.primary_location?.source?.display_name || '', doi: normDoi(w.doi), abstract: invAbstract(w.abstract_inverted_index), cites: w.cited_by_count, oa: w.open_access?.oa_url || '', oaid: (w.id || '').split('/').pop() });
      const id = w.id.split('/').pop(); r.oaid = id;
      const citing = await getJSON(`https://api.openalex.org/works?filter=cites:${id}&sort=cited_by_count:desc&per-page=25${tail}`);
      added += mergeResults(citing.results.map(conv), 'Snowball');
      const refs = (w.referenced_works || []).map(x => x.split('/').pop()).slice(0, 50);
      if (refs.length) { const rr = await getJSON(`https://api.openalex.org/works?filter=openalex_id:${refs.join('|')}&per-page=50${tail}`); added += mergeResults(rr.results.map(conv), 'Snowball'); }
    } catch (e) { console.warn(e); }
  }
  save(); renderResults(); setStatus('search-status', `✓ Snowball thêm ${added} bài (trích dẫn tới & được trích dẫn). Hãy chạy AI sàng lọc cho bài mới.`);
}
async function runUnpaywall() {
  if (!S.settings.email) return alert('Unpaywall cần email (tab Cài đặt).');
  const sel = S.results.filter(r => r.selected && r.doi && !r.oa); let found = 0;
  for (const r of sel) {
    try { const j = await getJSON(`https://api.unpaywall.org/v2/${encodeURIComponent(r.doi)}?email=${encodeURIComponent(S.settings.email)}`); const l = j.best_oa_location; if (l) { r.oa = l.url_for_pdf || l.url; found++; } } catch {}
    setStatus('search-status', `Unpaywall… ${found} PDF mở`);
  }
  save(); renderResults(); setStatus('search-status', `✓ Tìm được ${found}/${sel.length} bản Open Access hợp pháp.`);
}
function renderResults() {
  const ft = $('#f-text').value.toLowerCase(), fd = $('#f-decision').value;
  let rows = S.results.filter(r => (!ft || (r.title + ' ' + r.venue + ' ' + (r.abstract || '')).toLowerCase().includes(ft)) && (!fd || (fd === 'sel' ? r.selected : r.decision === fd)));
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.cites || 0) - (a.cites || 0));
  const shown = rows.slice(0, 600);
  $('#results').innerHTML = `<tr><th><input type="checkbox" id="sel-all-vis"></th><th>AI</th><th>Bài báo</th><th>Năm</th><th>Trích dẫn</th><th>Nguồn</th><th>Link</th></tr>` +
    shown.map(r => { const i = S.results.indexOf(r); return `<tr>
      <td><input type="checkbox" data-sel="${i}" ${r.selected ? 'checked' : ''}></td>
      <td>${r.decision ? `<span class="badge b-${r.decision}">${r.score} ${r.decision}</span><div class="muted">${esc(r.reason)}</div>` : ''}</td>
      <td class="t" title="${esc((r.abstract || '').slice(0, 900))}"><b>${esc(r.title)}</b><div class="muted">${esc((r.authors || []).slice(0, 3).join(', '))}${(r.authors || []).length > 3 ? ' et al.' : ''} — <i>${esc(r.venue)}</i>${r.type ? ' · ' + esc(r.type) : ''}</div></td>
      <td>${r.year || ''}</td><td>${r.cites ?? ''}</td><td class="muted">${esc(r.sources.join(', '))}</td>
      <td>${r.doi ? `<a href="https://doi.org/${esc(r.doi)}" target="_blank">DOI</a>` : ''} ${r.oa ? `<a href="${esc(r.oa)}" target="_blank">PDF mở</a>` : ''}</td></tr>`; }).join('');
  const sel = S.results.filter(r => r.selected).length;
  $('#prisma').textContent = `Hiển thị ${shown.length}/${rows.length} · Tổng ${S.results.length} · Đã chọn ${sel} · Trong thư viện ${S.library.length}`;
}

/* ---------------- STEP 3: LIBRARY ---------------- */
const nextId = () => 'P' + (S.library.reduce((m, p) => Math.max(m, +p.id.slice(1)), 0) + 1);
function toLibrary() {
  const sel = S.results.filter(r => r.selected); let n = 0;
  const have = new Set(S.library.map(p => rkey(p)));
  for (const r of sel) { if (have.has(rkey(r))) continue; S.library.push({ id: nextId(), title: r.title, authors: r.authors || [], year: r.year, venue: r.venue, doi: r.doi, abstract: r.abstract, oa: r.oa, fileName: '', ext: null, status: '' }); n++; }
  save(); renderLibrary(); setStatus('search-status', `✓ Đã thêm ${n} bài vào Thư viện. Sang tab 3 để upload PDF và trích xuất.`);
}
const toB64 = buf => { let s = ''; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
function tokSet(s) { return new Set(normTitle(s).split(' ').filter(w => w.length > 3)); }
async function addPdfs(files, targetId = null) {
  for (const f of files) {
    if (f.size > 30e6) { alert(f.name + ' > 30MB — quá lớn cho 1 lần gửi.'); continue; }
    const b64 = toB64(await f.arrayBuffer());
    let p = targetId ? S.library.find(x => x.id === targetId) : null;
    if (!p) { // khớp theo tên file ~ tiêu đề
      const ft = tokSet(f.name.replace(/\.pdf$/i, ''));
      let best = null, bs = 0;
      for (const x of S.library.filter(x => !PDFS.has(x.id))) { const tt = tokSet(x.title); const inter = [...ft].filter(w => tt.has(w)).length; const sc = inter / Math.max(1, Math.min(ft.size, tt.size)); if (sc > bs) { bs = sc; best = x; } }
      p = bs >= 0.6 ? best : null;
    }
    if (!p) { p = { id: nextId(), title: f.name.replace(/\.pdf$/i, ''), authors: [], year: null, venue: '', doi: '', abstract: '', oa: '', fileName: '', ext: null, status: '' }; S.library.push(p); }
    p.fileName = f.name; p.status = 'PDF sẵn sàng'; PDFS.set(p.id, b64);
  }
  save(); renderLibrary();
}
const EXTRACT_SCHEMA = obj({
  title: str, authors: arr(str), year: str, journal: str, doi: str,
  article_type: { type: 'string', enum: ['original research', 'review', 'perspective', 'other'] },
  aim: str, methods: str, key_findings: arr(str), limitations: arr(str), relevance: str,
  aspects: arr(obj({ aspect: str, summary: str })),
  data_points: arr(obj({ entity: str, property: str, value: str, unit: str, conditions: str, source: str }))
});
async function extractOne(p) {
  const sys = fill(P.EXTRACT_SYSTEM, vars());
  const content = [];
  if (PDFS.has(p.id)) content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDFS.get(p.id) }, title: p.fileName || p.title });
  else if (!p.abstract) throw new Error('Không có PDF và không có abstract.');
  content.push({ type: 'text', text: (PDFS.has(p.id) ? 'Extract the record from the attached paper.' : `Only the abstract is available — extract what you can and leave data_points limited to numbers stated in the abstract.\nTitle: ${p.title}\nAuthors: ${(p.authors || []).join(', ')}\nYear: ${p.year}\nJournal: ${p.venue}\nDOI: ${p.doi}\nAbstract: ${p.abstract}`) });
  const e = await ask({ system: sys, content, bulk: true, effort: 'medium', maxTokens: 32000, schema: EXTRACT_SCHEMA });
  p.ext = e; p.ext.fromPdf = PDFS.has(p.id);
  if (e.title && (!p.title || p.title === p.fileName?.replace(/\.pdf$/i, ''))) p.title = e.title;
  if (!(p.authors || []).length && e.authors.length) p.authors = e.authors;
  if (!p.year && +e.year) p.year = +e.year;
  if (!p.venue && e.journal) p.venue = e.journal;
  if (!p.doi && e.doi) p.doi = normDoi(e.doi);
}
async function extractAll(ids = null) {
  const todo = S.library.filter(p => ids ? ids.includes(p.id) : !p.ext);
  if (!todo.length) return setStatus('lib-status', 'Không có bài cần trích xuất.');
  stopFlag = false; let done = 0;
  const worker = async () => {
    while (todo.length && !stopFlag) {
      const p = todo.shift(); p.status = '⏳ đang trích xuất…'; renderLibrary();
      try { await extractOne(p); p.status = p.ext.fromPdf ? '✓ từ PDF' : '✓ từ abstract (độ tin cậy thấp)'; }
      catch (e) { p.status = '✗ ' + friendlyError(e); }
      done++; setStatus('lib-status', `Đã xử lý ${done} bài…`); save(); renderLibrary();
    }
  };
  await Promise.all(S.settings.provider === 'gemini' ? [worker()] : [worker(), worker()]); // free tier: 1 bài/lần
  setStatus('lib-status', `✓ Xong ${done} bài. Kiểm tra số liệu ở tab 4 (đối chiếu cột "Vị trí").`);
}
function renderLibrary() {
  $('#library').innerHTML = S.library.length ? S.library.map(p => {
    const e = p.ext;
    return `<div class="card" data-pid="${p.id}">
      <h4>[${p.id}] ${esc(p.title)} <span class="muted">${PDFS.has(p.id) ? '📄 ' + esc(p.fileName) : (p.fileName ? '(PDF chưa nạp lại trong phiên này)' : '(chưa có PDF)')}</span></h4>
      <div class="row">
        <input data-f="title" value="${esc(p.title)}" style="flex:3" placeholder="Tiêu đề">
        <input data-f="authors" value="${esc((p.authors || []).join('; '))}" style="flex:2" placeholder="Tác giả; cách nhau ;">
        <input data-f="year" value="${esc(p.year || '')}" style="width:70px" placeholder="Năm">
        <input data-f="venue" value="${esc(p.venue || '')}" style="flex:1" placeholder="Tạp chí">
        <input data-f="doi" value="${esc(p.doi || '')}" style="flex:1" placeholder="DOI">
      </div>
      <div class="row">
        <label class="filebtn">Gắn PDF<input type="file" accept="application/pdf" data-attach="${p.id}" hidden></label>
        ${p.oa ? `<a href="${esc(p.oa)}" target="_blank">Mở PDF Open Access</a>` : ''}
        <button data-extract="${p.id}">${e ? 'Trích xuất lại' : 'Trích xuất'}</button>
        <button data-del="${p.id}" class="danger">Xóa</button>
        <span class="status">${esc(p.status || '')}</span>
      </div>
      ${e ? `<details><summary>Kết quả trích xuất: ${e.article_type} · ${e.key_findings.length} kết quả chính · ${e.data_points.length} điểm dữ liệu</summary>
        <div class="kv"><div>Mục tiêu</div><div>${esc(e.aim)}</div><div>Phương pháp</div><div>${esc(e.methods)}</div>
        <div>Kết quả chính</div><div><ul>${e.key_findings.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div>Hạn chế</div><div><ul>${e.limitations.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div>Theo khía cạnh</div><div>${e.aspects.map(a => `<b>${esc(a.aspect)}:</b> ${esc(a.summary)}`).join('<br>')}</div></div>
        <div class="tablewrap" style="max-height:300px;margin-top:8px"><table><tr><th>Thực thể</th><th>Thuộc tính</th><th>Giá trị</th><th>Đơn vị</th><th>Điều kiện</th><th>Vị trí</th></tr>
        ${e.data_points.map(d => `<tr><td>${esc(d.entity)}</td><td>${esc(d.property)}</td><td>${esc(d.value)}</td><td>${esc(d.unit)}</td><td>${esc(d.conditions)}</td><td>${esc(d.source)}</td></tr>`).join('')}</table></div></details>` : ''}
    </div>`;
  }).join('') : '<p class="muted">Thư viện trống. Đưa bài từ tab 2 sang, hoặc upload PDF.</p>';
}

/* ---------------- STEP 4: DATA ---------------- */
function allData() {
  const rows = [];
  for (const p of S.library) for (const d of (p.ext?.data_points || [])) rows.push({ pid: p.id, ...d });
  for (const d of S.userData) rows.push({ pid: 'Own', ...d });
  return rows;
}
const num = v => { const m = String(v).replace(/,/g, '').replace(/[×x]\s*10\^?(-?\d+)/, 'e$1').match(/-?\d+(\.\d+)?(e-?\d+)?/i); return m ? parseFloat(m[0]) : NaN; };
const propKey = d => `${String(d.property).trim().toLowerCase()}${d.unit ? ' (' + String(d.unit).trim() + ')' : ''}`;
function renderData() {
  const f = $('#d-filter').value.toLowerCase();
  const rows = allData().filter(d => !f || Object.values(d).join(' ').toLowerCase().includes(f));
  $('#datatable').innerHTML = '<tr><th>Bài</th><th>Thực thể</th><th>Thuộc tính</th><th>Giá trị</th><th>Đơn vị</th><th>Điều kiện</th><th>Vị trí trong bài</th></tr>' +
    rows.map(d => `<tr><td>${d.pid}</td><td>${esc(d.entity)}</td><td>${esc(d.property)}</td><td>${esc(d.value)}</td><td>${esc(d.unit)}</td><td>${esc(d.conditions)}</td><td>${esc(d.source)}</td></tr>`).join('');
  // options cho biểu đồ
  const cnt = {}; for (const d of allData()) if (!isNaN(num(d.value))) cnt[propKey(d)] = (cnt[propKey(d)] || 0) + 1;
  const keys = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]);
  for (const id of ['#d-x', '#d-y']) { const cur = $(id).value; $(id).innerHTML = keys.map(k => `<option ${k === cur ? 'selected' : ''}>${esc(k)}</option>`).join(''); }
  if (!$('#d-y').value && keys[1]) $('#d-y').value = keys[1];
  // pivot: top 8 thuộc tính
  const top = keys.slice(0, 8), ent = new Map();
  for (const d of rows) { const k = propKey(d); if (!top.includes(k)) continue; const e = `${d.entity} [${d.pid}]`; if (!ent.has(e)) ent.set(e, {}); ent.get(e)[k] = d.value; }
  $('#pivot').innerHTML = top.length ? `<tr><th>Thực thể [bài]</th>${top.map(k => `<th>${esc(k)}</th>`).join('')}</tr>` + [...ent].map(([e, v]) => `<tr><td>${esc(e)}</td>${top.map(k => `<td>${esc(v[k] ?? '')}</td>`).join('')}</tr>`).join('') : '<tr><td class="muted">Chưa có dữ liệu — trích xuất bài ở tab 3.</td></tr>';
}
function plot() {
  const X = $('#d-x').value, Y = $('#d-y').value, lx = $('#d-logx').checked, ly = $('#d-logy').checked;
  const g = new Map();
  for (const d of allData()) { const k = propKey(d), v = num(d.value); if (isNaN(v) || (k !== X && k !== Y)) continue; const id = d.pid + '|' + d.entity; if (!g.has(id)) g.set(id, { label: `${d.entity} [${d.pid}]`, pid: d.pid }); g.get(id)[k === X ? 'x' : 'y'] = v; }
  const pts = [...g.values()].filter(p => p.x != null && p.y != null && (!lx || p.x > 0) && (!ly || p.y > 0));
  if (!pts.length) { $('#plot').innerHTML = '<p class="muted">Không có thực thể nào có đủ cả 2 thuộc tính đã chọn.</p>'; return; }
  const W = 900, H = 500, m = { l: 70, r: 130, t: 20, b: 55 };
  const tf = (v, lg) => lg ? Math.log10(v) : v;
  const xs = pts.map(p => tf(p.x, lx)), ys = pts.map(p => tf(p.y, ly));
  const pad = (a, b) => { const d = (b - a) || Math.abs(a) || 1; return [a - d * 0.08, b + d * 0.08]; };
  const [x0, x1] = pad(Math.min(...xs), Math.max(...xs)), [y0, y1] = pad(Math.min(...ys), Math.max(...ys));
  const sx = v => m.l + (v - x0) / (x1 - x0) * (W - m.l - m.r), sy = v => H - m.b - (v - y0) / (y1 - y0) * (H - m.t - m.b);
  const ticks = (a, b) => Array.from({ length: 6 }, (_, i) => a + (b - a) * i / 5);
  const fmt = (v, lg) => { const r = lg ? 10 ** v : v; return Math.abs(r) >= 1e4 || (Math.abs(r) < 1e-2 && r !== 0) ? r.toExponential(1) : +r.toPrecision(3); };
  const pids = [...new Set(pts.map(p => p.pid))], col = i => `hsl(${(i * 137) % 360} 65% 42%)`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Arial" font-size="11">
   <rect width="${W}" height="${H}" fill="#fff"/>
   ${ticks(x0, x1).map(t => `<line x1="${sx(t)}" x2="${sx(t)}" y1="${m.t}" y2="${H - m.b}" stroke="#eee"/><text x="${sx(t)}" y="${H - m.b + 16}" text-anchor="middle" fill="#555">${fmt(t, lx)}</text>`).join('')}
   ${ticks(y0, y1).map(t => `<line x1="${m.l}" x2="${W - m.r}" y1="${sy(t)}" y2="${sy(t)}" stroke="#eee"/><text x="${m.l - 6}" y="${sy(t) + 4}" text-anchor="end" fill="#555">${fmt(t, ly)}</text>`).join('')}
   <rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="none" stroke="#333"/>
   <text x="${(W + m.l) / 2}" y="${H - 12}" text-anchor="middle" font-size="13">${esc(X)}${lx ? ' (log)' : ''}</text>
   <text transform="translate(16 ${(H - m.b) / 2}) rotate(-90)" text-anchor="middle" font-size="13">${esc(Y)}${ly ? ' (log)' : ''}</text>
   ${pts.map(p => { const c = col(pids.indexOf(p.pid)); return `<circle cx="${sx(tf(p.x, lx))}" cy="${sy(tf(p.y, ly))}" r="5" fill="${c}" fill-opacity=".8"><title>${esc(p.label)}: ${p.x}, ${p.y}</title></circle><text x="${sx(tf(p.x, lx)) + 7}" y="${sy(tf(p.y, ly)) - 5}" fill="${c}" font-size="10">${esc(p.label.length > 28 ? p.label.slice(0, 26) + '…' : p.label)}</text>`; }).join('')}
  </svg>`;
  $('#plot').innerHTML = svg;
}
async function importUserData(f) {
  const wb = XLSX.read(await f.arrayBuffer()), rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  const pick = (r, n) => { const k = Object.keys(r).find(k => k.trim().toLowerCase() === n); return k ? String(r[k]) : ''; };
  const add = rows.map(r => ({ entity: pick(r, 'entity'), property: pick(r, 'property'), value: pick(r, 'value'), unit: pick(r, 'unit'), conditions: pick(r, 'conditions'), source: pick(r, 'source') || 'own data' })).filter(r => r.property && r.value !== '');
  S.userData.push(...add); save(); renderData(); alert(`Đã thêm ${add.length} dòng dữ liệu của bạn.`);
}
function dataSheet() { return allData().map(d => ({ paper: d.pid, entity: d.entity, property: d.property, value: d.value, unit: d.unit, conditions: d.conditions, location: d.source })); }

/* ---------------- STEP 5: WRITE ---------------- */
function corpusText() {
  return S.library.map(p => {
    const e = p.ext, head = `[${p.id}] ${(p.authors || []).slice(0, 4).join(', ')}${(p.authors || []).length > 4 ? ' et al.' : ''} (${p.year || 'n.d.'}). ${p.title}. ${p.venue || ''}. ${p.doi ? 'doi:' + p.doi : ''}`;
    if (!e) return head + `\nAbstract (not full-text extracted): ${p.abstract || 'N/A'}`;
    return `${head}\nType: ${e.article_type}${e.fromPdf ? '' : ' (from abstract only)'}\nAim: ${e.aim}\nMethods: ${e.methods}\nKey findings:\n${e.key_findings.map(x => '- ' + x).join('\n')}\nLimitations: ${e.limitations.join('; ')}\n${e.aspects.map(a => `Aspect "${a.aspect}": ${a.summary}`).join('\n')}\nData points:\n${e.data_points.map(d => `- ${d.entity} | ${d.property} = ${d.value} ${d.unit}${d.conditions ? ' (' + d.conditions + ')' : ''} [${d.source}]`).join('\n')}`;
  }).join('\n\n') + (S.userData.length ? `\n\n[Own] Author's own experimental data (cite as "this work"):\n${S.userData.map(d => `- ${d.entity} | ${d.property} = ${d.value} ${d.unit} (${d.conditions})`).join('\n')}` : '');
}
function renderSteps() {
  $('#steps').innerHTML = P.STEPS.map(st => {
    const out = S.steps[st.id] || '';
    return `<div class="step" data-step="${st.id}"><header><div><div class="stage">${st.stage}</div><b>${st.title}</b> ${out ? '<span class="done">✓</span>' : ''}</div>
      <div class="row" style="margin:0"><button data-run="${st.id}" class="primary">${out ? 'Viết lại' : 'Chạy'}</button><button data-clear="${st.id}">Xóa kết quả</button></div></header>
      <div class="body"><div>
        <label>Prompt (sửa được — {biến} sẽ được điền tự động)<textarea rows="9" data-tpl="${st.id}">${esc(S.tpl[st.id] || st.tpl)}</textarea></label>
        <label>Ghi chú / ý tưởng của bạn cho bước này (rất nên có ở Discussion)<textarea rows="3" data-note="${st.id}">${esc(S.notes[st.id] || '')}</textarea></label>
        <label>Kết quả (Markdown, sửa trực tiếp)<textarea rows="12" data-out="${st.id}">${esc(out)}</textarea></label>
      </div><div class="preview" data-prev="${st.id}">${out ? marked.parse(out) : '<p class="muted">Chưa có kết quả.</p>'}</div></div></div>`;
  }).join('');
}
async function runStep(id) {
  if (!S.library.length) return alert('Thư viện trống — cần bài báo để viết.');
  const st = P.STEPS.find(s => s.id === id), v = vars({ authorNotes: S.notes[id] || '(none)' });
  const system = [{ type: 'text', text: fill(P.WRITER_SYSTEM, v) }, { type: 'text', text: P.CORPUS_HEADER + '\n\n' + corpusText(), cache_control: { type: 'ephemeral' } }];
  const uses = st.uses[0] === 'ALL' ? ['p10', 'p6', 'p7', 'p2', 'p3', 'p4', 'p5', 'p8', 'p9'] : st.uses;
  const prior = uses.filter(u => S.steps[u]).map(u => `=== ${P.STEPS.find(s => s.id === u).title} ===\n${S.steps[u]}`).join('\n\n');
  let task = fill(S.tpl[id] || st.tpl, v);
  if (S.notes[id] && !(S.tpl[id] || st.tpl).includes('{authorNotes}')) task += `\n\nAuthor's notes to integrate: ${S.notes[id]}`;
  const content = (prior ? `PREVIOUSLY WRITTEN SECTIONS (for context and consistency):\n\n${prior}\n\n` : '') + 'TASK:\n' + task;
  const ta = $(`[data-out="${id}"]`), pv = $(`[data-prev="${id}"]`);
  let buf = '', t0 = 0;
  setStatus('write-status', `Đang viết: ${st.title}…`);
  const out = await ask({ system, content, effort: st.effort, maxTokens: 64000, onText: d => { buf += d; if (Date.now() - t0 > 300) { t0 = Date.now(); if (ta) ta.value = buf; if (pv) pv.innerHTML = marked.parse(buf); } } });
  S.steps[id] = out.trim(); save(); renderSteps();
}
async function runAll() {
  stopFlag = false;
  for (const st of P.STEPS) {
    if (stopFlag) break; if (S.steps[st.id]) continue;
    try { await runStep(st.id); } catch (e) { setStatus('write-status', '✗ ' + friendlyError(e)); return; }
  }
  setStatus('write-status', stopFlag ? 'Đã dừng.' : '✓ Hoàn tất các bước. Sang tab 6 để ghép bản thảo.');
}

/* ---------------- STEP 6: EXPORT ---------------- */
const ORDER = ['p6', 'p7', 'p2', 'p3', 'p4', 'p5', 'p8', 'p9'];
const lastName = a => { a = String(a || '').trim(); return a.includes(',') ? a.split(',')[0].trim() : a.split(/\s+/).pop(); };
function fmtRef(p, style) {
  const A = p.authors || [];
  if (style === 'APA') {
    const au = A.length ? (A.length > 20 ? A.slice(0, 19).join(', ') + ', … ' + A[A.length - 1] : A.length > 1 ? A.slice(0, -1).join(', ') + ', & ' + A[A.length - 1] : A[0]) : '';
    return `${au} (${p.year || 'n.d.'}). ${p.title}. *${p.venue || ''}*.${p.doi ? ' https://doi.org/' + p.doi : ''}`;
  }
  const au = A.length > 6 ? A.slice(0, style === 'IEEE' ? 1 : 6).join(', ') + ' et al.' : A.join(', ');
  return style === 'IEEE' ? `${au}, "${p.title}," *${p.venue || ''}*, ${p.year || ''}${p.doi ? ', doi: ' + p.doi : ''}.` : `${au}. ${p.title}. ${p.venue || ''}. ${p.year || ''}${p.doi ? '. doi:' + p.doi : ''}.`;
}
function convertCitations(md, style) {
  const lib = new Map(S.library.map(p => [p.id, p])), order = [];
  const out = md.replace(/\[((?:P\d+|Own)(?:\s*[,;–-]\s*(?:P\d+|Own))*)\]/g, (m, inner) => {
    const ids = inner.split(/\s*[,;–-]\s*/).filter(x => x !== 'Own' && lib.has(x));
    const own = inner.includes('Own');
    ids.forEach(id => { if (!order.includes(id)) order.push(id); });
    if (style === 'APA') {
      const parts = ids.map(id => { const p = lib.get(id), A = p.authors || []; return `${A.length > 2 ? lastName(A[0]) + ' et al.' : A.map(lastName).join(' & ') || 'Anon.'}, ${p.year || 'n.d.'}`; });
      if (own) parts.push('this work'); return parts.length ? '(' + parts.join('; ') + ')' : m;
    }
    const nums = ids.map(id => order.indexOf(id) + 1).sort((a, b) => a - b);
    const ranges = []; for (let i = 0; i < nums.length; i++) { let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++; ranges.push(j - i >= 2 ? `${nums[i]}–${nums[j]}` : nums.slice(i, j + 1).join(', ')); i = j; }
    const s = ranges.join(', ') + (own ? (ranges.length ? ', this work' : 'this work') : '');
    return s ? `[${s}]` : m;
  });
  let refs = order.map(id => lib.get(id));
  if (style === 'APA') refs = refs.sort((a, b) => lastName((a.authors || [''])[0]).localeCompare(lastName((b.authors || [''])[0])));
  const refMd = refs.map((p, i) => style === 'APA' ? `- ${fmtRef(p, style)}` : `${i + 1}. ${fmtRef(p, style)}`).join('\n');
  return { md: out, refMd, cited: order };
}
function rawDraft() {
  const em = S.exportMeta;
  let md = `# ${em.title || S.keywords?.refined_title_en || S.project.topic}\n\n${em.authors ? em.authors + '\n\n' : ''}`;
  if (S.steps.p10) md += S.steps.p10.replace(/##\s*Graphical abstract idea[\s\S]*$/i, '') + '\n\n';
  if (em.keywords) md += `**Keywords:** ${em.keywords}\n\n`;
  for (const id of ORDER) if (S.steps[id]) md += S.steps[id] + '\n\n';
  md += `## Declaration of generative AI and AI-assisted technologies in the writing process\n\nDuring the preparation of this work the author(s) used Claude (Anthropic) via the ReviewForge workflow to assist with literature screening, data extraction and language drafting. After using this tool, the author(s) reviewed and edited the content as needed and take(s) full responsibility for the content of the publication.\n\n`;
  return md;
}
function assemble() {
  const style = S.settings.citeStyle, { md, refMd } = convertCitations(rawDraft(), style);
  const full = md + '## References\n\n' + refMd + '\n';
  $('#manuscript').innerHTML = marked.parse(full);
  return full;
}
function checkDraft() {
  const raw = rawDraft(), lib = new Map(S.library.map(p => [p.id, p])), flags = [];
  const bad = [...new Set([...raw.matchAll(/\bP(\d+)\b/g)].map(m => 'P' + m[1]).filter(id => !lib.has(id)))];
  if (bad.length) flags.push(`Trích dẫn tới bài KHÔNG có trong thư viện: ${bad.join(', ')}`);
  const cn = (raw.match(/\[CITATION NEEDED\]/g) || []).length; if (cn) flags.push(`${cn} chỗ [CITATION NEEDED] — cần tìm thêm tài liệu hoặc viết lại.`);
  const missing = ORDER.concat('p10').filter(id => !S.steps[id]).map(id => P.STEPS.find(s => s.id === id).title);
  if (missing.length) flags.push('Chưa viết: ' + missing.join('; '));
  // số liệu trong câu có trích dẫn phải xuất hiện trong dữ liệu/kết quả của bài đó
  let checked = 0;
  for (const sent of raw.split(/(?<=[.!?])\s+/)) {
    const ids = [...sent.matchAll(/P(\d+)/g)].map(m => 'P' + m[1]).filter(id => lib.get(id)?.ext);
    if (!ids.length) continue;
    const nums = [...sent.replace(/\[[^\]]*\]/g, '').matchAll(/(?<![\w.])(\d+(?:\.\d+)?)(?![\w.])/g)].map(m => m[1]).filter(n => !/^(19|20)\d\d$/.test(n) && +n > 1);
    for (const n of nums) {
      checked++;
      const hay = ids.map(id => { const e = lib.get(id).ext; return JSON.stringify(e.data_points) + e.key_findings.join(' ') + (lib.get(id).abstract || ''); }).join(' ');
      if (!hay.includes(n)) flags.push(`Số "${n}" không tìm thấy trong dữ liệu của ${ids.join(', ')}: “${sent.slice(0, 160)}…”`);
    }
  }
  $('#check-out').innerHTML = (flags.length ? flags.map(f => `<div class="flag">⚠ ${esc(f)}</div>`).join('') : '') + `<div class="okbox">Đã kiểm tra ${checked} con số có trích dẫn. ${flags.length ? 'Hãy xem các cảnh báo ở trên (có thể là số được tính toán/quy đổi hợp lệ).' : 'Không phát hiện vấn đề.'}</div>`;
}
function download(name, text, type = 'text/plain') { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }
const slug = () => (S.exportMeta.title || S.project.topic || 'review').replace(/[^\w]+/g, '_').slice(0, 50);
function bibtex() { return S.library.map(p => `@article{${lastName((p.authors || ['anon'])[0]).replace(/\W/g, '')}${p.year || ''}_${p.id},\n  title = {${p.title}},\n  author = {${(p.authors || []).join(' and ')}},\n  journal = {${p.venue || ''}},\n  year = {${p.year || ''}},\n  doi = {${p.doi || ''}}\n}`).join('\n\n'); }
function ris() { return S.library.map(p => ['TY  - JOUR', `TI  - ${p.title}`, ...(p.authors || []).map(a => `AU  - ${a}`), `PY  - ${p.year || ''}`, `JO  - ${p.venue || ''}`, `DO  - ${p.doi || ''}`, `AB  - ${p.abstract || ''}`, `N1  - ReviewForge ${p.id}`, 'ER  - '].join('\r\n')).join('\r\n\r\n'); }

/* ---------------- SOURCES TAB ---------------- */
function renderSources() {
  $('#sources').innerHTML = window.RF_SOURCES.map(g => `<h3>${esc(g.group)}</h3><div class="src-grid">${g.items.map(([n, u, t, d]) => `<div class="src-item"><a href="${u}" target="_blank" rel="noopener">${esc(n)}</a><span class="tag ${t}">${{ free: 'Miễn phí', paid: 'Trả phí', freemium: 'Freemium' }[t]}</span><div class="muted">${esc(d)}</div></div>`).join('')}</div>`).join('') +
    `<p class="note">Lưu ý đạo đức: hầu hết NXB (Elsevier, Springer Nature, Wiley, IEEE, ACS, MDPI) cho phép dùng AI hỗ trợ viết nhưng <b>bắt buộc khai báo</b>, AI không được đứng tên tác giả, tác giả chịu trách nhiệm toàn bộ nội dung và mọi trích dẫn/số liệu phải được kiểm tra với bài gốc. Không dùng AI để tạo/sửa hình ảnh dữ liệu. Kiểm tra trùng lặp (iThenticate/Turnitin) trước khi nộp.</p>`;
}

/* ---------------- EVENTS ---------------- */
function bind() {
  $('#btn-save-settings').onclick = () => { readSettings(); setStatus('api-status', '✓ Đã lưu.'); };
  $('#btn-test-api').onclick = async () => { readSettings(); setStatus('api-status', 'Đang kiểm tra…'); try { const t = await ask({ system: 'Reply with exactly: OK', content: 'ping', effort: 'low', maxTokens: 2000 }); setStatus('api-status', `✓ Kết nối được ${S.settings.provider === 'gemini' ? 'Gemini' : 'Claude'}: ` + t.slice(0, 40)); } catch (e) { setStatus('api-status', '✗ ' + friendlyError(e)); } };
  $('#s-provider').onchange = () => { toggleProvider(); readSettings(); };
  $('#btn-gemini-models').onclick = fillGeminiModels;
  $('#btn-export-project').onclick = () => { const { settings, ...rest } = S; download(slug() + '.reviewforge.json', JSON.stringify(rest, null, 1), 'application/json'); };
  $('#in-project').onchange = async e => { const f = e.target.files[0]; if (!f) return; Object.assign(S, newState(), JSON.parse(await f.text()), { settings: S.settings }); save(); renderAll(); alert('Đã mở dự án. (PDF cần upload lại nếu muốn trích xuất lại.)'); };
  $('#btn-reset').onclick = () => { if (confirm('Xóa toàn bộ dự án hiện tại (không xóa cài đặt)? Hãy tải file dự án trước nếu cần.')) { Object.assign(S, newState()); PDFS.clear(); save(); renderAll(); } };
  $('#btn-keywords').onclick = runKeywords;
  $('#btn-search').onclick = runSearch;
  $('#in-import').onchange = e => importFiles([...e.target.files]).catch(err => alert(err.message));
  $('#btn-screen').onclick = runScreen;
  $('#btn-snowball').onclick = runSnowball;
  $('#btn-oa').onclick = runUnpaywall;
  $('#btn-to-library').onclick = toLibrary;
  $('#f-text').oninput = renderResults; $('#f-decision').onchange = renderResults;
  $('#btn-sel-include').onclick = () => { S.results.forEach(r => { if (r.decision === 'include') r.selected = true; }); save(); renderResults(); };
  $('#btn-sel-none').onclick = () => { S.results.forEach(r => r.selected = false); save(); renderResults(); };
  $('#results').addEventListener('change', e => {
    if (e.target.id === 'sel-all-vis') { $$('[data-sel]').forEach(c => { c.checked = e.target.checked; S.results[+c.dataset.sel].selected = e.target.checked; }); }
    else if (e.target.dataset.sel != null) S.results[+e.target.dataset.sel].selected = e.target.checked;
    save(); $('#prisma').textContent = `Tổng ${S.results.length} · Đã chọn ${S.results.filter(r => r.selected).length} · Trong thư viện ${S.library.length}`;
  });
  $('#in-pdf').onchange = e => addPdfs([...e.target.files]);
  $('#btn-extract-all').onclick = () => extractAll();
  $('#btn-add-manual').onclick = () => { S.library.push({ id: nextId(), title: '', authors: [], year: null, venue: '', doi: '', abstract: '', oa: '', fileName: '', ext: null, status: '' }); save(); renderLibrary(); };
  $('#library').addEventListener('change', e => {
    const card = e.target.closest('[data-pid]'); if (!card) return; const p = S.library.find(x => x.id === card.dataset.pid);
    if (e.target.dataset.attach) return addPdfs([...e.target.files], p.id);
    const f = e.target.dataset.f; if (!f) return;
    p[f] = f === 'authors' ? e.target.value.split(/;\s*/).filter(Boolean) : f === 'year' ? (+e.target.value || null) : f === 'doi' ? normDoi(e.target.value) : e.target.value; save();
  });
  $('#library').addEventListener('click', e => {
    const x = e.target.dataset.extract, d = e.target.dataset.del;
    if (x) extractAll([x]);
    if (d && confirm('Xóa bài ' + d + ' khỏi thư viện?')) { S.library = S.library.filter(p => p.id !== d); PDFS.delete(d); save(); renderLibrary(); }
  });
  $('#in-userdata').onchange = e => e.target.files[0] && importUserData(e.target.files[0]);
  $('#d-filter').oninput = renderData;
  $('#btn-data-csv').onclick = () => { const ws = XLSX.utils.json_to_sheet(dataSheet()); download(slug() + '_data.csv', '﻿' + XLSX.utils.sheet_to_csv(ws), 'text/csv'); };
  $('#btn-data-xlsx').onclick = () => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dataSheet()), 'data'); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(S.library.map(p => ({ id: p.id, title: p.title, authors: (p.authors || []).join('; '), year: p.year, journal: p.venue, doi: p.doi, type: p.ext?.article_type || '', aim: p.ext?.aim || '', methods: p.ext?.methods || '', findings: (p.ext?.key_findings || []).join(' | '), limitations: (p.ext?.limitations || []).join(' | ') }))), 'evidence_matrix'); XLSX.writeFile(wb, slug() + '_data.xlsx'); };
  $('#btn-plot').onclick = plot;
  $('#btn-plot-svg').onclick = () => { const s = $('#plot svg'); if (s) download(slug() + '_plot.svg', s.outerHTML, 'image/svg+xml'); };
  $('#btn-run-all').onclick = runAll;
  $('#btn-stop').onclick = () => { stopFlag = true; if (currentStream) currentStream.abort(); setStatus('write-status', 'Đang dừng…'); };
  $('#steps').addEventListener('input', e => {
    const t = e.target;
    if (t.dataset.tpl) S.tpl[t.dataset.tpl] = t.value;
    if (t.dataset.note) S.notes[t.dataset.note] = t.value;
    if (t.dataset.out) { S.steps[t.dataset.out] = t.value; $(`[data-prev="${t.dataset.out}"]`).innerHTML = marked.parse(t.value || ''); }
    save();
  });
  $('#steps').addEventListener('click', async e => {
    const r = e.target.dataset.run, c = e.target.dataset.clear;
    if (r) { e.target.disabled = true; try { await runStep(r); setStatus('write-status', '✓ Xong.'); } catch (err) { setStatus('write-status', '✗ ' + friendlyError(err)); e.target.disabled = false; } }
    if (c && confirm('Xóa kết quả bước này?')) { delete S.steps[c]; save(); renderSteps(); }
  });
  ['title', 'keywords', 'authors'].forEach(k => $('#e-' + k).addEventListener('input', e => { S.exportMeta[k] = e.target.value; save(); }));
  $('#btn-assemble').onclick = assemble;
  $('#btn-check').onclick = checkDraft;
  $('#btn-dl-md').onclick = () => download(slug() + '.md', assemble(), 'text/markdown');
  $('#btn-dl-doc').onclick = () => { const html = marked.parse(assemble()); download(slug() + '.doc', `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><style>body{font-family:'Times New Roman';font-size:12pt;line-height:1.5}table{border-collapse:collapse}td,th{border:1px solid #999;padding:3px 6px;font-size:10pt}</style></head><body>${html}</body></html>`, 'application/msword'); };
  $('#btn-dl-bib').onclick = () => download(slug() + '.bib', bibtex());
  $('#btn-dl-ris').onclick = () => download(slug() + '.ris', ris());
}
function renderAll() {
  fillSettings(); fillProject(); renderKeywords(); renderDeeplinks(); renderResults(); renderLibrary(); renderSteps(); renderSources();
  ['title', 'keywords', 'authors'].forEach(k => $('#e-' + k).value = S.exportMeta[k] || '');
  if (!S.exportMeta.keywords && S.keywords) $('#e-keywords').value = S.exportMeta.keywords = (S.keywords.core_concepts || []).map(c => c.concept).slice(0, 6).join('; ');
  updateUsage();
  if (!S.keywords) $('#kw-out').innerHTML = '';
}
load(); initTabs(); bindProject(); bind(); renderAll();
if (!(S.settings.provider === 'gemini' ? S.settings.geminiKey : S.settings.apiKey)) setStatus('kw-status', 'Bắt đầu: vào tab "0. Cài đặt", chọn Google Gemini (miễn phí) và dán Gemini API key.');
