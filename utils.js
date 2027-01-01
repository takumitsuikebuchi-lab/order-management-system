// @ts-check
// 受注管理システム 共通純関数ユーティリティ
// - DOM や運用中のグローバル変数（orders, currentMonth など）に依存しない純関数のみ
// - index.html 内のメイン <script> より前に読み込み、グローバル関数として公開する
// - 既存の inline onclick/onchange から直接呼ばれる前提のため、module 化しない

/**
 * ローカルID生成（UUID v4）。クラウド同期後は Supabase 側の UUID に上書きされる。
 * @returns {string} UUID v4 文字列
 */
function generateLocalId() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
    } catch (_) {}
    // フォールバック: 旧ブラウザ用の簡易 UUID
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0;
        var v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

/**
 * HTML 特殊文字エスケープ（XSS 防止）
 * @param {unknown} s
 * @returns {string}
 */
function escHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 文字列を数値に。カンマ・通貨記号を除去。失敗時は 0。
 * @param {unknown} v
 * @returns {number}
 */
function toNumber(v) {
    if (v === null || v === undefined) return 0;
    const s = String(v).replace(/[^\d.-]/g, '');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
}

/**
 * ISO 風日付文字列を YYYY/MM/DD に整形。変換失敗時はそのまま返す。
 * @param {string|number|Date|null|undefined} isoLike
 * @returns {string}
 */
function fmtDate(isoLike) {
    if (!isoLike) return '';
    const d = new Date(isoLike);
    if (isNaN(d.getTime())) return String(isoLike);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}/${mm}/${dd}`;
}

/**
 * 一覧表示用の日付（MM/DD）
 * @param {string|number|Date} dateStr
 * @returns {string}
 */
function formatDate(dateStr) {
    const date = new Date(dateStr);
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${month}/${day}`;
}

/**
 * RFC 4180 準拠 CSV の1行パーサ（空フィールド・クォートエスケープ対応）
 * @param {string} line
 * @returns {string[]}
 */
function parseCsvLine(line) {
    const result = [];
    let i = 0, len = line.length;
    while (i <= len) {
        if (i === len) { result.push(''); break; }
        if (line[i] === '"') {
            let val = '';
            i++; // skip opening quote
            while (i < len) {
                if (line[i] === '"') {
                    if (i + 1 < len && line[i + 1] === '"') { val += '"'; i += 2; }
                    else { i++; break; }
                } else { val += line[i]; i++; }
            }
            result.push(val);
            if (i < len && line[i] === ',') i++; // skip comma
        } else {
            const next = line.indexOf(',', i);
            if (next === -1) { result.push(line.substring(i)); break; }
            result.push(line.substring(i, next));
            i = next + 1;
        }
    }
    return result;
}

/**
 * CSV フィールドクォート（ダブルクォートをエスケープ）
 * @param {unknown} v
 * @returns {string}
 */
function csvQ(v) {
    return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

/**
 * CSV ファイルの中身を文字列にする。UTF-8 として読めなければ Shift_JIS（Excel の「CSV（コンマ区切り）」）として読む。
 * 先頭の BOM は取り除く。
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function decodeCsvBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    const hasBom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
    let text = new TextDecoder('utf-8').decode(bytes);
    // 読めない文字は U+FFFD になる。ほとんど読めなければ Shift_JIS。少しだけなら、UTF-8 のファイルの一部が壊れている
    // （そこで Shift_JIS として読むと、残りの日本語まで全部化ける。U+FFFD は取り込む側で見つけて知らせる）
    const broken = (text.match(/\uFFFD/g) || []).length;
    const readable = (text.match(/[^\x00-\x7F\uFFFD]/g) || []).length;
    if (!hasBom && broken > readable) text = new TextDecoder('shift_jis').decode(bytes);
    return text.replace(/^\uFEFF/, '');
}

/**
 * CSV の数字を読む。全角・桁区切り・円記号は読み替える。
 * 数字として読めない値（「未定」「1e3」など）とマイナス（「-500」「▲1,000」）は NaN を返す
 * （0円や別の金額として黙って取り込まないため。toNumber とは役割が違う）。
 * @param {unknown} v
 * @returns {number}
 */
function parseCsvNumber(v) {
    let s = String(v == null ? '' : v);
    try { s = s.normalize('NFKC'); } catch (_) {}
    s = s.replace(/[\s,¥\\]/g, '').replace(/円$/, '');
    return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

/**
 * 検索用の文字列正規化: 半角/全角カナ・英数字の揺れを NFKC で吸収し小文字化
 * @param {unknown} s
 * @returns {string}
 */
function normalizeForSearch(s) {
    try {
        return String(s == null ? '' : s).normalize('NFKC').toLowerCase();
    } catch (_) {
        return String(s == null ? '' : s).toLowerCase();
    }
}

/**
 * 請求書1枚分の消費税（マネーフォワード準拠）。
 * 税抜合計に税率を掛け、1円未満を「四捨五入」する（受注1件ごとには丸めない）。
 * 整数の税抜額なら (net * rate) / 100 は誤差なく .5 まで表現できるため、Math.round がそのまま半上げになる。
 * @param {unknown} net 税抜合計
 * @param {number} [ratePercent=10] 税率（%）
 * @returns {number} 消費税額（整数円）
 */
function calcInvoiceTax(net, ratePercent) {
    const rate = (ratePercent === undefined || ratePercent === null) ? 10 : Number(ratePercent);
    const n = toNumber(net);
    return Math.round((n * rate) / 100);
}

/**
 * 受注一覧から「顧客×月」＝請求書単位で消費税・税込合計を集計する（マネーフォワード準拠）。
 * 受注ごとの税込額（amountGross）は使わず、税抜額（amountNet）だけを合計してから税を1回計算する。
 * @param {Array<{customerName?: string, date?: string, amountNet?: unknown}>} orderList
 * @param {number} [ratePercent=10]
 * @returns {{net: number, tax: number, gross: number, groups: Array<{key: string, customerName: string, month: string, count: number, net: number, tax: number, gross: number}>}}
 */
function calcInvoiceTotals(orderList, ratePercent) {
    /** @type {Record<string, {key: string, customerName: string, month: string, count: number, net: number, tax: number, gross: number}>} */
    const map = {};
    (orderList || []).forEach(o => {
        const customerName = (o && o.customerName) ? String(o.customerName) : '(不明顧客)';
        const month = (o && o.date) ? String(o.date).slice(0, 7) : '';
        const key = month + '|' + customerName;
        if (!map[key]) map[key] = { key, customerName, month, count: 0, net: 0, tax: 0, gross: 0 };
        map[key].net += toNumber(o ? o.amountNet : 0);
        map[key].count += 1;
    });
    let net = 0, tax = 0, gross = 0;
    const groups = Object.values(map).map(g => {
        g.tax = calcInvoiceTax(g.net, ratePercent);
        g.gross = g.net + g.tax;
        net += g.net; tax += g.tax; gross += g.gross;
        return g;
    });
    return { net, tax, gross, groups };
}

/**
 * 端末の現地時刻（日本なら JST）で YYYY-MM-DD を返す。
 * `new Date().toISOString()` は UTC なので、日本時間の 0〜9 時は前日になる（2026-10-09 に修正した不具合）。
 * @param {Date} [date] 省略時は現在
 * @returns {string}
 */
function toYmdLocal(date) {
    const d = (date && typeof date.getFullYear === 'function') ? date : new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * YYYY-MM-DD 形式で、かつ実在する日付か
 * @param {unknown} s
 * @returns {boolean}
 */
function isValidYmd(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
    if (!m) return false;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = new Date(y, mo - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

/**
 * CSV などの真偽値表記を解釈する。Supabase のバックアップ CSV は t / f で出力される。
 * @param {unknown} v
 * @returns {boolean}
 */
function parseBoolLoose(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    return s === 'true' || s === 't' || s === '1' || s === 'yes' || s === '○' || s === '済';
}

/**
 * クラウド通信エラーから HTTP ステータスを取り出す（不明なら 0）
 * @param {unknown} e
 * @returns {number}
 */
function cloudErrorStatus(e) {
    const anyErr = /** @type {any} */ (e);
    if (anyErr && typeof anyErr.status === 'number') return anyErr.status;
    const m = /HTTP (\d{3})/.exec(String(anyErr && anyErr.message || ''));
    return m ? Number(m[1]) : 0;
}

/**
 * 何度送り直しても成功しない種類のエラーか（データの形が不正など）。
 * 401/403（接続キーの問題）・402（Supabase の利用制限中）・404（接続先の設定）・408/409/429（一時的・競合）は、
 * 受注の中身の問題ではなく、解消すれば届くので false（退避せずに送信待ちのまま残す）。
 * @param {unknown} e
 * @returns {boolean}
 */
function isPermanentCloudError(e) {
    const s = cloudErrorStatus(e);
    return s >= 400 && s < 500 && [401, 402, 403, 404, 408, 409, 429].indexOf(s) === -1;
}

/**
 * 接続キー（anon / publishable key）が無効・権限なしのエラーか
 * @param {unknown} e
 * @returns {boolean}
 */
function isAuthCloudError(e) {
    const s = cloudErrorStatus(e);
    return s === 401 || s === 403;
}
