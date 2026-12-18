// AI_Chat_App のプログラム（ES モジュール）
// QRコードでつなぎ（WebRTC）、LED の色とチャットを送り合う。
// 受け取った LED の色は comm でマイコン（AI-1）に送る。
//
// つなぎ方はスター型: 1台が「親」になり、参加する人（子）と1人ずつつながる。
// 子のつなぎ方は2つ。どちらで参加しても同じように使える。
//   部屋番号: 親の画面の4けたの番号を入れる（Firebase で接続情報を受け渡す。Firebase が使えるときだけ）
//   QRコード: 親のQRコードを読み、返事のQRコードを親のカメラに見せる（インターネットがなくても使える）
// 子は親とだけつながり、子どうしのデータは親が中継する。
//
// やり取りするデータ（JSON）。どれにも from（送った人のID）・name（ニックネーム）・to（'all' か 相手のID）が付く
//   {type:'hello'}                          子 → 親: つながったときに名前を知らせる
//   {type:'members', list:[{id,name,hub}]}  親 → 子: メンバーが変わったとき
//   {type:'chat', text, t}                  チャット（to は 'all'）
//   {type:'led', value, msgId}              LED の色（to は 'all' か 1人）
//   {type:'output', value, msgId}           センサボードの OUTPUT（50〜53。to は 'all' か 1人）
//   {type:'ledDone', msgId, ok}             LED・センサボードをマイコンに送り終わった返事（to は送った人）

import { comm } from './comm/comm.js';
import * as signal from './signal-firebase.js';   // 部屋番号でつなぐ（Firebase）

const $ = id => document.getElementById(id);

const MAX_CHILDREN = 5;        // 親がつなげる人数（4人くらいでの利用を想定）
const CHAT_MAX = 200;          // チャット1回の文字数
const ACK_TIMEOUT_MS = 5000;   // LED の返事を待つ時間

const myId = Math.random().toString(36).slice(2, 8);   // この端末のID（ページを開くたびに変わる）
let myName = '';
let role = null;               // 'hub'（親）か 'child'（子）
let members = [];              // [{id, name, hub}] 自分も含む

// 親が使う
const children = new Map();    // 子のID → {pc, dc, name}
let pending = null;            // いまつないでいる途中の {pc, dc}
// 子が使う
let up = null;                 // 親との {pc, dc}

function log(msg) {
  $('log').textContent = new Date().toLocaleTimeString() + ' ' + msg + '\n' + $('log').textContent;
}
function setState(s) { $('state').textContent = s; log('状態: ' + s); }
const isOpen = dc => dc && dc.readyState === 'open';

/* ---------- ニックネーム ---------- */
try { $('nickname').value = localStorage.getItem('nickname') || ''; } catch (e) { /* 使えない環境では覚えない */ }
function takeName() {
  const n = $('nickname').value.trim().slice(0, 10);
  if (!n) { alert('ニックネームを入れてください'); $('nickname').focus(); return false; }
  myName = n;
  $('nickname').value = n;
  $('nickname').disabled = true;   // つないだあとは変えない
  try { localStorage.setItem('nickname', n); } catch (e) { /* 覚えられなくても続ける */ }
  return true;
}

/* ---------- マイコン（comm: iPad は FSK、Windows・ChromeOS は HID） ---------- */
function showMcuState() {
  const how = comm.mode === 'hid' ? 'USB' : '音声';
  $('mcuState').textContent = comm.connected ? `つながっています（${how}）` : `未接続（${how}でつなぎます）`;
  $('btnMcu').disabled = comm.connected;
}
showMcuState();
comm.addEventListener('status', showMcuState);

$('btnMcu').onclick = async () => {
  $('btnMcu').disabled = true;
  const ok = await comm.connect();   // クリックの中で呼ぶ（マイク許可・USBの選択画面）
  if (ok) {
    log('マイコンに接続（' + comm.mode + '）');
    await comm.sendHello();
  } else {
    log('マイコンに接続できませんでした: ' + (comm.lastError ? comm.lastError.message : ''));
  }
  showMcuState();
};

/* ---------- 送る・中継する ---------- */
function isConnected() {
  if (role === 'child') return isOpen(up && up.dc);
  if (role === 'hub') return [...children.values()].some(c => isOpen(c.dc));
  return false;
}

// 自分から送る（from・name を付ける）
function post(msg) {
  msg = { ...msg, from: myId, name: myName };
  if (role === 'child') { if (isOpen(up && up.dc)) up.dc.send(JSON.stringify(msg)); }
  else if (role === 'hub') route(msg, null);
}

// 親: 宛先を見て届ける。fromChild は受け取った子のID（親が自分で送るときは null）
function route(msg, fromChild) {
  const text = JSON.stringify(msg);
  if (msg.to === 'all') {
    for (const [id, c] of children) if (id !== fromChild && isOpen(c.dc)) c.dc.send(text);
    if (fromChild) handle(msg);              // 子から来た「全員あて」は親も受け取る
  } else if (msg.to === myId) {
    handle(msg);
  } else {
    const c = children.get(msg.to);
    if (c && isOpen(c.dc)) c.dc.send(text);
  }
}

// 自分あてのデータを受け取ったとき
function handle(m) {
  if (m.type === 'members' && role === 'child') setMembers(m.list);
  else if (m.type === 'chat' && typeof m.text === 'string') addChat('other', m.text.slice(0, CHAT_MAX), m.t, m.name);
  else if (m.type === 'led') receiveColor(m);
  else if (m.type === 'output') receiveOutput(m);
  else if (m.type === 'ledDone') onDone(m);
}

/* ---------- メンバー ---------- */
function setMembers(list) {
  const before = new Map(members.map(m => [m.id, m.name]));
  const after = new Map(list.map(m => [m.id, m.name]));
  if (members.length) {   // 最初の一覧では知らせない
    for (const [id, n] of after) if (!before.has(id)) addSystem(n + 'さんが入りました');
    for (const [id, n] of before) if (!after.has(id)) addSystem(n + 'さんが抜けました');
  }
  members = list;
  $('memberList').textContent = list.length
    ? list.map(m => m.name + (m.hub ? '（親）' : '') + (m.id === myId ? '［自分］' : '')).join('、')
    : '-';
  fillTargets($('ledTo'));
  fillTargets($('outTo'));
  refreshUI();
}

// 送り先の選択肢（全員 ＋ 自分以外の各メンバー）
function fillTargets(sel) {
  const keep = sel.value;
  sel.innerHTML = '<option value="all">全員</option>';
  members.filter(m => m.id !== myId).forEach(m => {
    const o = document.createElement('option');
    o.value = m.id; o.textContent = m.name;
    sel.appendChild(o);
  });
  sel.value = [...sel.options].some(o => o.value === keep) ? keep : 'all';
}

// 親: いまのメンバーを全員に知らせる
function broadcastMembers() {
  const list = [{ id: myId, name: myName, hub: true },
    ...[...children].map(([id, c]) => ({ id, name: c.name, hub: false }))];
  setMembers(list);
  const text = JSON.stringify({ type: 'members', from: myId, name: myName, to: 'all', list });
  for (const c of children.values()) if (isOpen(c.dc)) c.dc.send(text);
}

function refreshUI() {
  const on = isConnected();
  setButtons('.ledBtn', on && !waiting);
  setButtons('.outBtn', on && !waiting);
  setChatEnabled(on);
  if (role === 'hub') {
    const full = children.size >= MAX_CHILDREN;
    $('btnAdd').disabled = full;
    $('addNote').textContent = full ? 'これ以上はつなげません' : children.size + '人とつながっています';
  }
}
function setButtons(selector, enabled) {
  document.querySelectorAll(selector).forEach(b => b.disabled = !enabled);
}

/* ---------- LED・センサボード共通: 送る・返事を待つ ---------- */
// どちらも、受け取った人が自分のマイコンに [248, 240, 数字] を送る。
// 送り先の全員から返事（ledDone）が来るまで、LED とセンサボードのボタンを両方とも押せなくする。
let waiting = null;   // {msgId, left: Map(ID→名前), results: [], okText, msgEl, timer}

// 送る。送れたら true
function sendCommand(type, value, selId, msgEl, label, okText) {
  if (waiting || !isConnected()) return false;
  const to = $(selId).value;
  const others = members.filter(m => m.id !== myId);
  const targets = to === 'all' ? others : others.filter(m => m.id === to);
  if (!targets.length) { msgEl.textContent = '送る相手がいません'; return false; }

  const msgId = myId + '-' + Date.now();
  waiting = { msgId, left: new Map(targets.map(m => [m.id, m.name])), results: [], okText, msgEl };
  refreshUI();
  msgEl.textContent = label + 'を送っています…';
  post({ type, to, value, msgId });
  waiting.timer = setTimeout(finishWaiting, ACK_TIMEOUT_MS);
  return true;
}
const targetLabel = selId => {
  const sel = $(selId);
  return sel.value === 'all' ? ' → 全員' : ' → ' + sel.options[sel.selectedIndex].text;
};
function onDone(m) {
  if (!waiting || m.msgId !== waiting.msgId || !waiting.left.has(m.from)) return;
  waiting.left.delete(m.from);
  waiting.results.push(m.name + ': ' + (m.ok ? waiting.okText : 'マイコン未接続'));
  if (waiting.left.size === 0) finishWaiting();
}
function finishWaiting() {
  if (!waiting) return;
  clearTimeout(waiting.timer);
  const lines = waiting.results.concat([...waiting.left.values()].map(n => n + ': 返事なし'));
  waiting.msgEl.textContent = lines.join(' ／ ');
  waiting = null;
  refreshUI();
}

// 受け取る側: マイコンに [248, 240, 数字] を送り、終わったら返事をする
async function sendToMcuAndReply(m) {
  let ok = false;
  if (comm.connected) {
    ok = (await comm.sendLed(m.value)) !== false;
    log('マイコンへ送信: [248, 240, ' + m.value + ']');
  } else {
    log('マイコンにつながっていないので送れませんでした');
  }
  post({ type: 'ledDone', to: m.from, msgId: m.msgId, ok });
}

/* ---------- LED ---------- */
// 送る数字（赤1 + 緑2 + 青4 の足し算、消灯は 0）
const COLORS = [
  { name: '赤',   value: 1, css: '#e53935' },
  { name: '緑',   value: 2, css: '#43a047' },
  { name: '青',   value: 4, css: '#1e88e5' },
  { name: '黄色', value: 3, css: '#fdd835', light: true },
  { name: '紫',   value: 5, css: '#8e24aa' },
  { name: '水色', value: 6, css: '#4fc3f7', light: true },
  { name: '白',   value: 7, css: '#ffffff', light: true },
  { name: '消灯', value: 0, css: '#333333' },
];
const colorOf = v => COLORS.find(c => c.value === v);

COLORS.forEach(c => {
  const b = document.createElement('button');
  b.className = 'ledBtn' + (c.light ? ' light' : '');
  b.style.background = c.css;
  b.textContent = c.name;
  b.disabled = true;
  b.onclick = () => sendColor(c);
  $('ledGrid').appendChild(b);
});
function showLamp(lampId, nameId, c, label) {
  $(lampId).style.background = c.css;
  $(nameId).textContent = c.name + '（' + c.value + '）' + label;
}
function sendColor(c) {
  const label = targetLabel('ledTo');
  if (sendCommand('led', c.value, 'ledTo', $('ledMsg'), c.name, '光りました')) showLamp('sentLamp', 'sentName', c, label);
}
function receiveColor(m) {
  const c = colorOf(m.value);
  if (!c) return;
  showLamp('recvLamp', 'recvName', c, ' ← ' + m.name);
  sendToMcuAndReply(m);
}

/* ---------- センサボード ---------- */
const OUTPUTS = [
  { name: 'OUTPUT1オン',  value: 50, port: 1, on: true },
  { name: 'OUTPUT2オン',  value: 51, port: 2, on: true },
  { name: 'OUTPUT1オフ', value: 52, port: 1, on: false },
  { name: 'OUTPUT2オフ', value: 53, port: 2, on: false },
];
const outputOf = v => OUTPUTS.find(o => o.value === v);
const recvOut = { 1: null, 2: null };   // 受け取ったいまの状態（true=オン / false=オフ / null=まだ）

OUTPUTS.forEach(o => {
  const b = document.createElement('button');
  b.className = 'outBtn ' + (o.on ? 'on' : 'off');
  b.textContent = o.name;
  b.disabled = true;
  b.onclick = () => sendOutput(o);
  $('outGrid').appendChild(b);
});
function sendOutput(o) {
  const label = targetLabel('outTo');
  if (sendCommand('output', o.value, 'outTo', $('outMsg'), o.name, '送りました')) {
    $('outSent').textContent = o.name + '（' + o.value + '）' + label;
  }
}
function receiveOutput(m) {
  const o = outputOf(m.value);
  if (!o) return;
  recvOut[o.port] = o.on;
  [1, 2].forEach(p => {
    const el = $('outState' + p);
    el.textContent = recvOut[p] === null ? '-' : recvOut[p] ? 'オン' : 'オフ';
    el.className = 'outState' + (recvOut[p] ? ' on' : '');
  });
  $('outFrom').textContent = o.name + ' ← ' + m.name;
  sendToMcuAndReply(m);
}

/* ---------- チャット ---------- */
function setChatEnabled(on) { $('chatText').disabled = !on; $('chatSend').disabled = !on; }
function addChat(who, text, t, name) {
  const div = document.createElement('div');
  div.className = 'msg ' + who;
  if (who === 'other') {
    const n = document.createElement('div');
    n.className = 'name';
    n.textContent = name || '?';
    div.appendChild(n);
  }
  const b = document.createElement('div');
  b.className = 'bubble';
  b.textContent = text;   // 文字として表示する（HTMLとしては扱わない）
  div.appendChild(b);
  if (who !== 'system') {
    const tm = document.createElement('time');
    tm.textContent = new Date(t || Date.now()).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    div.appendChild(tm);
  }
  $('chatList').appendChild(div);
  $('chatList').scrollTop = $('chatList').scrollHeight;
}
const addSystem = text => addChat('system', text);

$('chatForm').onsubmit = e => {
  e.preventDefault();
  const text = $('chatText').value.trim().slice(0, CHAT_MAX);
  if (!text || !isConnected()) return;
  const t = Date.now();
  post({ type: 'chat', to: 'all', text, t });
  addChat('me', text, t);
  $('chatText').value = '';
  $('chatText').focus();
};

/* ---------- 接続情報を短くする／元に戻す ---------- */
// 短い形: W2|o か a|ufrag|pwd|指紋(base64)|setup|候補1,候補2...（候補は「IP ポート」）
// 短くできないときは W1|o か a|SDPをdeflateしてbase64
const SETUP = { actpass: 'p', active: 'a', passive: 's' };
const SETUP_BACK = { p: 'actpass', a: 'active', s: 'passive' };

function hexToB64(hex) {
  const bytes = hex.split(':').map(h => parseInt(h, 16));
  return btoa(String.fromCharCode(...bytes));
}
function b64ToHex(b64) {
  return Array.from(atob(b64), c => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join(':');
}

function compactSdp(desc) {
  const lines = desc.sdp.split(/\r?\n/);
  const get = p => (lines.find(l => l.startsWith(p)) || '').slice(p.length);
  const ufrag = get('a=ice-ufrag:'), pwd = get('a=ice-pwd:');
  const fp = get('a=fingerprint:'), setup = get('a=setup:'), mid = get('a=mid:');
  if (!ufrag || !pwd || !fp.startsWith('sha-256 ') || !SETUP[setup] || mid !== '0') return null;
  if (!lines.some(l => l.startsWith('m=application'))) return null;
  const cands = lines.filter(l => l.startsWith('a=candidate:'))
    .map(l => l.split(' '))
    .filter(p => p[2].toLowerCase() === 'udp' && p[7] === 'host')
    .map(p => p[4] + ' ' + p[5]);
  if (cands.length === 0) return null;
  return ['W2', desc.type === 'offer' ? 'o' : 'a', ufrag, pwd, hexToB64(fp.slice(8)), SETUP[setup], cands.join(',')].join('|');
}

function expandSdp(text) {
  const [, t, ufrag, pwd, fp, setup, candStr] = text.split('|');
  const cands = candStr.split(',').map((c, i) => {
    const [ip, port] = c.split(' ');
    return `a=candidate:${i + 1} 1 udp ${2122260223 - i} ${ip} ${port} typ host`;
  });
  const sdp = [
    'v=0', 'o=- ' + Date.now() + ' 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    ...cands,
    'a=ice-ufrag:' + ufrag, 'a=ice-pwd:' + pwd,
    'a=fingerprint:sha-256 ' + b64ToHex(fp),
    'a=setup:' + SETUP_BACK[setup], 'a=mid:0',
    'a=sctp-port:5000', 'a=max-message-size:262144', ''
  ].join('\r\n');
  return { type: t === 'o' ? 'offer' : 'answer', sdp };
}

async function deflateB64(str) {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter(); w.write(new TextEncoder().encode(str)); w.close();
  const u = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  let s = ''; u.forEach(b => s += String.fromCharCode(b)); return btoa(s);
}
async function inflateB64(b64) {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const ds = new DecompressionStream('deflate-raw');
  const w = ds.writable.getWriter(); w.write(bytes); w.close();
  return new TextDecoder().decode(await new Response(ds.readable).arrayBuffer());
}

// tag: 返事の最後に、どの接続情報への返事かを付ける（親の ice-ufrag）。親は古い返事を読んでも無視できる
async function encodeDesc(desc, tag) {
  const end = tag ? '|' + tag : '';
  if (!$('fullInfo').checked) {
    const c = compactSdp(desc);
    if (c) return c + end;
    log('短い形にできないので、そのまま送ります');
  }
  return 'W1|' + (desc.type === 'offer' ? 'o' : 'a') + '|' + await deflateB64(desc.sdp) + end;
}
const ufragOf = sdp => ((sdp.split(/\r?\n/).find(l => l.startsWith('a=ice-ufrag:')) || '').slice(12));
// 返事の文字列から、付けた tag を取り出す（W2 は8番目、W1 は4番目）
function tagOf(text) {
  const p = text.trim().split('|');
  return (p[0] === 'W2' ? p[7] : p[3]) || '';
}
async function decodeDesc(text) {
  text = text.trim();
  if (text.startsWith('W2|')) return expandSdp(text);
  if (text.startsWith('W1|')) {
    const [, t, b64] = text.split('|');
    return { type: t === 'o' ? 'offer' : 'answer', sdp: await inflateB64(b64) };
  }
  throw new Error('このアプリの接続情報ではありません');
}

/* ---------- QRコードの表示 ---------- */
function drawQr(canvas, text) {
  const qr = qrcode(0, 'L');
  qr.addData(text); qr.make();
  const n = qr.getModuleCount(), cell = 6, margin = 4 * cell;
  canvas.width = canvas.height = n * cell + margin * 2;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++)
    if (qr.isDark(y, x)) ctx.fillRect(margin + x * cell, margin + y * cell, cell, cell);
  log('QRコードを表示（' + text.length + '文字、' + n + '×' + n + '）');
}

/* ---------- カメラでQRコードを読み取る ---------- */
// video 要素ごとに1つ作る。onText(文字列) が true を返すと読み取りをやめる
function makeScanner(video) {
  let stream = null, timer = null, facing = 'environment', onText = null;
  const canvas = document.createElement('canvas');

  function loop() {
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 800 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const found = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      if (found && found.data.startsWith('W') && onText && onText(found.data) === true) { stop(); return; }
    }
    timer = setTimeout(loop, 120);   // 1秒に8回くらい読む（iPad の負担を減らす）
  }
  async function open() {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing }, audio: false });
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');   // インカメラは鏡のように見せる
    await video.play();
  }
  async function start(face, cb) {
    stop();
    facing = face; onText = cb;
    await open();
    loop();
  }
  function stop() {
    clearTimeout(timer); timer = null;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
  }
  async function switchCam() {
    if (!stream) return;
    facing = facing === 'environment' ? 'user' : 'environment';
    try { await open(); } catch (e) { log('カメラを切り替えられませんでした: ' + e.name); }
  }
  return { start, stop, switchCam, get running() { return !!stream; } };
}

// 子: 背面カメラで親のQRコードを1回読み取る
const childScanner = makeScanner($('video'));
let scanResolve = null;
async function scanQr() {
  $('cameraBox').hidden = false;
  log('QRコードを読み取り中');
  return new Promise(async resolve => {
    scanResolve = resolve;
    try {
      await childScanner.start('environment', text => {
        $('cameraBox').hidden = true;
        const r = scanResolve; scanResolve = null; r && r(text);
        return true;
      });
    } catch (e) {
      log('カメラを使えませんでした: ' + e.name);
      $('cameraBox').hidden = true;
      scanResolve = null; resolve(null);
    }
  });
}
$('switchCam').onclick = () => childScanner.switchCam();
$('stopCam').onclick = () => {
  childScanner.stop(); $('cameraBox').hidden = true;
  const r = scanResolve; scanResolve = null; r && r(null);
};

/* ---------- WebRTC ---------- */
function newPeer() {
  const pc = new RTCPeerConnection({ iceServers: [] }); // 外部サーバーなし
  pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) log('接続候補: ' + e.candidate.candidate); };
  pc.oniceconnectionstatechange = () => log('ICE: ' + pc.iceConnectionState);
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') setState('つながりませんでした（端末同士の通信が止められている可能性）');
  };
  return pc;
}
function waitIceComplete(pc, timeoutMs = 4000) {
  return new Promise(resolve => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
    });
  });
}
function parse(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}
async function copyText(ta) {
  try { await navigator.clipboard.writeText(ta.value); log('コピーしました'); }
  catch (e) { ta.select(); document.execCommand('copy'); log('コピーしました（選択）'); }
}

/* ----- 親 ----- */
// 「親になる」を押すと、モーダルウィンドウに親のQRコードとインカメラを出す。
// 返事のQRコードをインカメラに見せてもらうと自動でつながり、次の人のQRコードに切り替わる。
const CONNECT_TIMEOUT_MS = 10000;   // 返事を読んでから、つながるまで待つ時間
const hubScanner = makeScanner($('hubVideo'));

$('btnConnect').onclick = () => {
  if (!takeName()) return;
  role = 'hub';
  $('roleBox').hidden = true; $('parentBox').hidden = false;
  setMembers([{ id: myId, name: myName, hub: true }]);
  openHubModal();
};
$('btnAdd').onclick = () => openHubModal();
$('hubDone').onclick = () => closeHubModal();
$('hubSwitchCam').onclick = () => hubScanner.switchCam();

function openHubModal() {
  $('hubModal').hidden = false;
  document.body.classList.add('modalOpen');
  hubNews('');
  showHubJoined();
  openRoom();
  startOffer();
}
function closeHubModal() {
  $('hubModal').hidden = true;
  document.body.classList.remove('modalOpen');
  hubScanner.stop();
  dropPending();
  closeRoom();
  refreshUI();
}
function hubNews(text) { $('hubNews').textContent = text; }

/* ----- 親: 部屋番号（Firebase） ----- */
let room = null;                 // signal.createRoom の結果 {code, done, close}
const roomPcs = new Set();       // 部屋番号で申し込まれて、つないでいる途中の接続

async function openRoom() {
  if (room) { showRoom(); return; }
  $('roomCodeShow').textContent = '…';
  $('roomNote').textContent = '部屋番号を準備しています…';
  if (!(await signal.available())) {
    $('roomCodeShow').textContent = '-';
    $('roomNote').textContent = '部屋番号は使えません。QRコードでつないでください。';
    return;
  }
  try {
    const r = await signal.createRoom(myName, onRoomJoin);
    if (!hubModalOpen()) { r.close(); return; }   // 準備中に閉じられた
    room = r;
    log('部屋 ' + room.code + ' を作りました');
    showRoom();
  } catch (e) {
    log('部屋を作れませんでした: ' + e.message);
    $('roomCodeShow').textContent = '-';
    $('roomNote').textContent = '部屋番号は使えません。QRコードでつないでください。';
  }
}
function showRoom() {
  $('roomCodeShow').textContent = room.code;
  $('roomNote').textContent = '「部屋番号で参加」にこの番号を入れても参加できます。';
}
function closeRoom() {
  if (room) { room.close().catch(e => log('部屋を閉じられませんでした: ' + e.message)); room = null; }
  for (const pc of roomPcs) pc.close();
  roomPcs.clear();
}

// 部屋番号での申し込み: 子の接続情報（offer）に返事（answer）を作って返す
async function onRoomJoin({ id, name, offer }) {
  if (children.size >= MAX_CHILDREN || !hubModalOpen()) return 'FULL';
  hubNews(name + 'さんが部屋番号で参加しようとしています…');
  const pc = newPeer();
  roomPcs.add(pc);
  const r = room;
  pc.ondatachannel = e => {
    setupHubChannel(pc, e.channel);
    e.channel.addEventListener('open', () => { roomPcs.delete(pc); if (r) r.done(id); });
  };
  setTimeout(() => {   // つながらなかったら片付ける
    if (!roomPcs.has(pc)) return;
    roomPcs.delete(pc); pc.close(); if (r) r.done(id);
    hubNews(name + 'さんは部屋番号ではつながりませんでした。QRコードでつないでください。');
  }, 20000);
  await pc.setRemoteDescription({ type: 'offer', sdp: offer });
  await pc.setLocalDescription(await pc.createAnswer());
  await waitIceComplete(pc);
  return pc.localDescription.sdp;
}
const hubModalOpen = () => !$('hubModal').hidden;
function hubMsg(text) { $('hubMsg').textContent = text; }
function showHubJoined() {
  const names = [...children.values()].map(c => c.name);
  $('hubJoined').textContent = names.length ? names.join('、') + '（' + names.length + '人）' : 'まだいません';
}
function dropPending() {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.pc.close();
  pending = null;
}

// 次の1人のための接続を作り、QRコードを出す
async function startOffer() {
  dropPending();
  $('offerOut').value = ''; $('answerIn').value = '';
  if (children.size >= MAX_CHILDREN) {
    $('hubQrArea').hidden = true;
    hubScanner.stop();
    hubMsg('これ以上はつなげません（' + MAX_CHILDREN + '人まで）。「つなぐのを終わる」を押してください。');
    return;
  }
  $('hubQrArea').hidden = false;
  if (!hubScanner.running) {
    try { await hubScanner.start('user', onHubScan); }
    catch (e) { log('カメラを使えませんでした: ' + e.name); hubMsg('カメラを使えません。下の「QRコードが使えないとき」で文字を使ってつないでください。'); }
  }
  const pc = newPeer();
  const dc = pc.createDataChannel('iot');
  const p = { pc, dc, key: '', applied: false, timer: null };
  pending = p;
  setupHubChannel(pc, dc);
  $('offerQr').style.visibility = 'hidden';
  hubMsg('QRコードを準備しています…');
  await pc.setLocalDescription(await pc.createOffer());
  await waitIceComplete(pc);
  if (pending !== p) return;   // 準備中に閉じられた
  p.key = ufragOf(pc.localDescription.sdp);
  const text = await encodeDesc(pc.localDescription);
  $('offerOut').value = text;
  drawQr($('offerQr'), text);
  $('offerQr').style.visibility = '';
  hubMsg('参加する人は「QRコードを読み取って参加」を押して、①のQRコードを読み取ってください。');
  setState('参加する人を待っています');
}

// インカメラで読み取った文字（ずっと呼ばれる）
function onHubScan(text) {
  if (text.split('|')[1] !== 'a') return false;              // 返事のQRコードだけを使う
  if (!pending || pending.applied || !pending.key) return false;
  if (tagOf(text) !== pending.key) return false;              // 前の人の返事など、今のQRコードへの返事ではない
  applyAnswer(text);
  return false;                                               // 読み取りは続ける
}

async function applyAnswer(text) {
  const p = pending;
  if (!p || p.applied) return;
  p.applied = true;
  hubMsg('つないでいます…');
  try {
    await p.pc.setRemoteDescription(await decodeDesc(text));
  } catch (e) {
    log('返事を読み込めませんでした: ' + e.message);
    p.applied = false;
    hubMsg('返事を読み込めませんでした。もう一度カメラに見せてください。');
    return;
  }
  p.timer = setTimeout(() => {
    if (pending !== p) return;
    log('つながりませんでした');
    startOffer().then(() => hubMsg('つながりませんでした。もう一度①のQRコードから読み取ってください。'));
  }, CONNECT_TIMEOUT_MS);
}
$('applyAnswerText').onclick = () => {
  const text = $('answerIn').value;
  if (pending && (tagOf(text) === '' || tagOf(text) === pending.key)) applyAnswer(text);
  else log('今のQRコードへの返事ではありません');
};

function setupHubChannel(pc, dc) {
  let childId = null, viaQr = false;
  dc.onopen = () => {
    if (pending && pending.dc === dc) { clearTimeout(pending.timer); pending = null; viaQr = true; }
    setState('つながりました');
    refreshUI();
  };
  dc.onmessage = e => {
    log('受信: ' + e.data);
    const m = parse(e.data);
    if (!m) return;
    if (m.type === 'hello' && !childId) {
      childId = String(m.from);
      const name = String(m.name || '?').slice(0, 10);
      children.set(childId, { pc, dc, name });
      broadcastMembers();
      showHubJoined();
      hubNews(name + 'さんがつながりました。');
      // QRコードでつながったときは、次の人用のQRコードを出す（部屋番号でつながったときは、今のQRコードのまま）
      if (hubModalOpen() && (viaQr || children.size >= MAX_CHILDREN)) startOffer();
      return;
    }
    if (!childId) return;
    m.from = childId; m.name = children.get(childId).name;   // 送り主は親が決める
    route(m, childId);
  };
  // 抜けたとき（画面を閉じた・Wi-Fiが切れたなど）。dc の close は遅れることがあるので、接続の状態も見る
  const leave = () => {
    if (childId && children.get(childId) && children.get(childId).dc === dc) {
      children.delete(childId);
      broadcastMembers();
      showHubJoined();
      if (hubModalOpen() && !pending) startOffer();   // 満員で止めていたら、また受け付ける
    }
    pc.close();
    refreshUI();
  };
  dc.onclose = leave;
  pc.addEventListener('connectionstatechange', () => {
    if (['disconnected', 'failed', 'closed'].includes(pc.connectionState) && childId) leave();
  });
}

/* ----- 子 ----- */
$('btnJoin').onclick = () => {
  if (!takeName()) return;
  role = 'child';
  $('roleBox').hidden = true;
  roleMsg('');
  joinHub();
};
$('btnRescan').onclick = () => joinHub();

// 部屋番号で参加する（Firebase が使えるときだけボタンを出す）
signal.available().then(ok => {
  $('roomJoinBox').hidden = !ok;
  log(ok ? 'Firebase: 使えます（部屋番号でつなげます）' : 'Firebase: 使えません（QRコードでつなぎます）');
});
function roleMsg(text) { $('roleMsg').textContent = text; }

$('btnRoomJoin').onclick = async () => {
  const code = $('roomCode').value.trim();
  if (!/^[0-9]{4}$/.test(code)) { roleMsg('部屋番号は4けたの数字です'); return; }
  if (!takeName()) return;
  role = 'child';
  $('btnConnect').hidden = true;
  $('childBox').hidden = true;
  childScanner.stop(); $('cameraBox').hidden = true;
  $('btnRoomJoin').disabled = true;
  roleMsg('部屋 ' + code + ' に参加しています…');
  if (up) up.pc.close();
  up = { pc: newPeer(), dc: null };
  const myUp = up;
  setupChildChannel(myUp.pc.createDataChannel('iot'));   // 部屋番号のときは、子から接続を申し込む
  try {
    await myUp.pc.setLocalDescription(await myUp.pc.createOffer());
    await waitIceComplete(myUp.pc);
    const r = await signal.joinRoom(code, myName, myUp.pc.localDescription.sdp);
    if (up !== myUp) return;
    roleMsg(r.hubName + 'さんの部屋につないでいます…');
    await myUp.pc.setRemoteDescription({ type: 'answer', sdp: r.answer });
    setTimeout(() => {
      if (up === myUp && !isOpen(myUp.dc)) {
        roleMsg('つながりませんでした。QRコードで参加してください。');
        $('btnRoomJoin').disabled = false;
      }
    }, 10000);
  } catch (e) {
    log('部屋番号で参加できませんでした: ' + e.message);
    if (up === myUp) { roleMsg(e.message); $('btnRoomJoin').disabled = false; }
  }
};

// 親のQRコードを読み取って、返事のQRコードを出す
async function joinHub() {
  if (up) up.pc.close();
  up = { pc: newPeer(), dc: null };
  up.pc.ondatachannel = e => setupChildChannel(e.channel);
  $('childBox').hidden = false;
  $('answerArea').hidden = true;
  $('childHint').textContent = '親のiPadに出ている①のQRコードに、カメラを向けてください。';
  const text = await scanQr();
  if (text) await makeAnswer(text);
  else $('childHint').textContent = '「もう一度読み取る」を押して、親のQRコードを読み取ってください。';
}

function setupChildChannel(dc) {
  const myUp = up;
  myUp.dc = dc;
  dc.onopen = () => {
    setState('つながりました');
    $('childBox').hidden = true;
    $('roleBox').hidden = true;
    roleMsg('');
    dc.send(JSON.stringify({ type: 'hello', from: myId, name: myName, to: 'hub' }));
    refreshUI();
  };
  dc.onmessage = e => {
    log('受信: ' + e.data);
    const m = parse(e.data);
    if (m) handle(m);
  };
  let closed = false;
  const lost = () => {
    if (closed || up !== myUp) return;   // 読み取り直して、もう使っていない接続なら何もしない
    closed = true;
    setState('親との接続が切れました');
    addSystem('親との接続が切れました');
    members = [];
    setMembers([]);
    finishWaiting();
    refreshUI();
    $('childBox').hidden = true;       // もう一度参加できるようにする（部屋番号かQRコードで）
    $('roleBox').hidden = false;
    $('btnConnect').hidden = true;
    $('btnRoomJoin').disabled = false;
    roleMsg('部屋番号か、QRコードで、もう一度参加できます。');
  };
  dc.onclose = lost;
  myUp.pc.addEventListener('connectionstatechange', () => {
    if (['disconnected', 'failed', 'closed'].includes(myUp.pc.connectionState)) lost();
  });
}

async function makeAnswer(text) {
  const myUp = up;
  try {
    const desc = await decodeDesc(text);
    if (desc.type !== 'offer') { log('接続のQRコードではありません'); $('childHint').textContent = '親の①のQRコードではありません。「もう一度読み取る」を押してください。'; return; }
    await myUp.pc.setRemoteDescription(desc);
    await myUp.pc.setLocalDescription(await myUp.pc.createAnswer());
    $('childHint').textContent = '返事のQRコードを作っています…';
    await waitIceComplete(myUp.pc);
    if (up !== myUp) return;
    const ans = await encodeDesc(myUp.pc.localDescription, ufragOf(desc.sdp));
    $('answerOut').value = ans;
    drawQr($('answerQr'), ans);
    $('answerArea').hidden = false;
    $('childHint').textContent = '読み取りました。';
    setState('返事のQRコードを親に見せてください');
  } catch (e) { log('接続情報を読み込めませんでした: ' + e.message); }
}
$('applyOfferText').onclick = () => {
  if (!up) return;
  $('stopCam').click();   // カメラでの読み取りはやめる
  makeAnswer($('offerIn').value);
};
$('copyOffer').onclick = () => copyText($('offerOut'));
$('copyAnswer').onclick = () => copyText($('answerOut'));

// 画面を閉じるときは、接続をきちんと閉じて相手にすぐ伝える
window.addEventListener('pagehide', () => {
  if (up) up.pc.close();
  for (const c of children.values()) c.pc.close();
  if (pending) pending.pc.close();
  closeRoom();
});
