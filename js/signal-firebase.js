// 部屋番号でつなぐための、接続情報の受け渡し（Firebase Realtime Database）
//
// WebRTC の接続情報（SDP）を Firebase に書いて受け渡すだけ。
// つながったあとのデータ（LED・センサボード・チャット）は Firebase を通らない。
// あとで自社サーバーなどに替えるときは、このファイルを同じ関数をもつ別のファイルに差し替える。
//
// データベースの形
//   rooms/<4けたの部屋番号>/
//     created : 部屋を作った時刻
//     hubName : 親のニックネーム
//     joins/<参加ID>/
//       name   : 参加する人のニックネーム
//       offer  : 参加する人の接続情報（SDP）
//       answer : 親の返事（SDP）。満員のときは 'FULL'
//
// 部屋は親が「つなぐのを終わる」を押すか、画面を閉じると消える。
// 参加の記録（joins/<参加ID>）は、つながったら消す。
//
// Firebase の無料プランは、同時につながれる数が 100 まで。そのため、Firebase とつながるのは
// 確認のときと、部屋を開いている間（親）・参加の申し込みの間（子）だけにして、ほかは切っておく。

import { firebaseConfig } from './firebase-config.js';

const CHECK_TIMEOUT_MS = 5000;        // Firebase につながるかを確かめる時間
const ROOM_MAX_AGE_MS = 3 * 3600e3;   // これより古い部屋は、残っていても使ってよい（親が電源を切ったときなど）

let db = null, fb = null, availablePromise = null;

// Firebase が使えるか（設定があり、数秒以内につながるか）。結果は覚えておく
export function available() {
  if (!availablePromise) availablePromise = check();
  return availablePromise;
}
async function check() {
  if (!firebaseConfig || !firebaseConfig.databaseURL) return false;
  try {
    fb = await import('../lib/firebase-db.js');
    const app = fb.initializeApp(firebaseConfig);
    db = fb.getDatabase(app);
  } catch (e) {
    console.warn('Firebase を読み込めませんでした', e);
    return false;
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => { unsub(); resolve(false); }, CHECK_TIMEOUT_MS);
    const unsub = fb.onValue(fb.ref(db, '.info/connected'), snap => {
      if (snap.val() === true) { clearTimeout(timer); unsub(); fb.goOffline(db); resolve(true); }
    });
  });
}

const roomRef = code => fb.ref(db, 'rooms/' + code);

// 親: 部屋を作る。参加の申し込みがあるたびに onJoin({id, name, offer}) を呼ぶ。
// onJoin の戻り値（返事の SDP、または 'FULL'）を書き込んで相手に返す。
export async function createRoom(hubName, onJoin) {
  if (!(await available())) throw new Error('Firebase が使えません');
  fb.goOnline(db);
  let code = null;
  for (let i = 0; i < 20 && !code; i++) {
    const c = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    const snap = await fb.get(roomRef(c));
    const v = snap.val();
    if (!v || !v.created || Date.now() - v.created > ROOM_MAX_AGE_MS) code = c;
  }
  if (!code) { fb.goOffline(db); throw new Error('空いている部屋番号が見つかりませんでした'); }

  const ref = roomRef(code);
  await fb.set(ref, { created: fb.serverTimestamp(), hubName });
  fb.onDisconnect(ref).remove();   // 親の画面が閉じたら、部屋を消す

  const seen = new Set();
  const unsub = fb.onChildAdded(fb.ref(db, 'rooms/' + code + '/joins'), async snap => {
    const id = snap.key, v = snap.val() || {};
    if (seen.has(id) || !v.offer || v.answer) return;
    seen.add(id);
    let answer;
    try { answer = await onJoin({ id, name: String(v.name || '?').slice(0, 10), offer: v.offer }); }
    catch (e) { console.warn(e); answer = null; }
    if (answer) await fb.set(fb.ref(db, 'rooms/' + code + '/joins/' + id + '/answer'), answer);
  });

  return {
    code,
    // 参加の記録を消す（つながったあと）
    done: id => fb.remove(fb.ref(db, 'rooms/' + code + '/joins/' + id)),
    // 部屋を閉じる
    close: async () => {
      unsub();
      fb.onDisconnect(ref).cancel();
      await fb.remove(ref);
      fb.goOffline(db);
    },
  };
}

// 子: 部屋番号の部屋に申し込み、親の返事（SDP）を待つ。
// 失敗したときは、理由を書いた Error を投げる
export async function joinRoom(code, name, offerSdp, timeoutMs = 10000) {
  if (!(await available())) throw new Error('部屋番号は使えません。QRコードで参加してください');
  if (!/^[0-9]{4}$/.test(code)) throw new Error('部屋番号は4けたの数字です');
  fb.goOnline(db);
  try {
    return await askRoom(code, name, offerSdp, timeoutMs);
  } finally {
    fb.goOffline(db);   // 申し込みが終わったら（うまくいっても、いかなくても）切る
  }
}
async function askRoom(code, name, offerSdp, timeoutMs) {
  const room = (await fb.get(roomRef(code))).val();
  if (!room || !room.created) throw new Error('部屋 ' + code + ' はありません。番号を確かめてください');

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ref = fb.ref(db, 'rooms/' + code + '/joins/' + id);
  await fb.set(ref, { name, offer: offerSdp });
  fb.onDisconnect(ref).remove();

  return new Promise((resolve, reject) => {
    const finish = (fn, v) => { clearTimeout(timer); unsub(); fn(v); };
    const timer = setTimeout(() => {
      fb.remove(ref);
      finish(reject, new Error('親から返事がありませんでした。QRコードで参加してください'));
    }, timeoutMs);
    const unsub = fb.onValue(fb.ref(db, 'rooms/' + code + '/joins/' + id + '/answer'), snap => {
      const a = snap.val();
      if (!a) return;
      if (a === 'FULL') { fb.remove(ref); finish(reject, new Error('この部屋はいっぱいです')); }
      else finish(resolve, { hubName: room.hubName, answer: a, id });
    });
  });
}
