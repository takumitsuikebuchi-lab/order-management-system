// 2026-10-09 本番稼働1年レビューで直した不具合の再発防止テスト
// Supabase（PostgREST）を真似た「メモリ上の偽サーバー」を使い、ブラウザから実際に飛ぶリクエストで確かめる。
const { test, expect } = require('@playwright/test');

const BASE = 'https://example.supabase.co/rest/v1';

// ---- テスト用データ（すべて架空） ----
function cloudOrder(id, orderNo, date, customerName, extra = {}) {
  return {
    id,
    order_no: orderNo,
    date,
    customer_name: customerName,
    pickup_location: '札幌市場',
    pickup_address: '札幌市中央区（テスト）',
    delivery_location: '旭川市場',
    delivery_address: '旭川市（テスト）',
    delivery_tel: '000-0000-0000',
    cargo: 'トマト',
    quantity: 10,
    unit: 'ケース',
    packaging: 'ダンボール',
    unit_price: 100,
    amount_net: 1000,
    amount_gross: 1100,
    instructions: '',
    driver: 'テスト運転手A',
    vehicle: 'テスト車両1',
    instruction_sheet: false,
    invoice_sent: false,
    payment_received: false,
    order_completed: false,
    created_at: '2026-10-01T00:00:00+00:00',
    updated_at: '2026-10-01T00:00:00+00:00',
    ...extra
  };
}

// ---- PostgREST を真似た偽サーバー ----
// 対応: select / order / limit / Range / Prefer: count=exact / eq / gte / in / PATCH / POST / DELETE
function createFakeSupabase(initial = {}) {
  const db = {
    orders: (initial.orders || []).map(r => ({ ...r })),
    customers: (initial.customers || []).map(r => ({ ...r })),
    simple_masters: (initial.simple_masters || []).map(r => ({ ...r }))
  };
  const requests = [];
  const failures = { orders: null };   // 例: { status: 503 } で注文テーブルへの書き込みを失敗させる
  let clock = Date.parse('2026-10-09T00:00:00Z');
  let nextId = 1000;
  const now = () => new Date(clock += 1000).toISOString().replace('Z', '+00:00');

  function parseValueList(raw) {
    // in.("a","b") / in.(a,b)
    const inner = raw.replace(/^in\.\(/, '').replace(/\)$/, '');
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '"') { quoted = !quoted; continue; }
      if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur !== '' || inner.endsWith(',')) out.push(cur);
    return out;
  }
  function matches(row, filters) {
    return filters.every(([col, expr]) => {
      const v = row[col];
      if (expr.startsWith('eq.')) return String(v) === expr.slice(3);
      if (expr.startsWith('gte.')) return String(v) >= expr.slice(4);
      if (expr.startsWith('in.')) return parseValueList(expr).includes(String(v));
      if (expr.startsWith('like.')) { const pat = decodeURIComponent(expr.slice(5)); return pat.endsWith('*') ? String(v).startsWith(pat.slice(0, -1)) : String(v) === pat; }
      if (expr === 'not.is.null') return v !== null && v !== undefined;
      return true;
    });
  }
  function sortRows(rows, orderParam) {
    if (!orderParam) return rows;
    const keys = orderParam.split(',').map(k => {
      const [col, dir] = k.split('.');
      return { col, desc: dir === 'desc' };
    });
    return rows.slice().sort((a, b) => {
      for (const k of keys) {
        const av = a[k.col], bv = b[k.col];
        if (av === bv) continue;
        const cmp = (typeof av === 'number' && typeof bv === 'number') ? av - bv : String(av) < String(bv) ? -1 : 1;
        return k.desc ? -cmp : cmp;
      }
      return 0;
    });
  }
  const json = (route, status, body, headers = {}) => route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Content-Range', ...headers },
    body: JSON.stringify(body)
  });

  async function handle(route) {
    const req = route.request();
    const url = new URL(req.url());
    const table = url.pathname.split('/').pop();
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    const params = [...url.searchParams.entries()];
    const filters = params.filter(([k]) => !['select', 'order', 'limit', 'on_conflict'].includes(k));
    const headers = req.headers();
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    requests.push({ method, table, url: req.url(), query: url.search, headers, body });
    const rows = db[table];
    if (!rows) return json(route, 404, { message: 'no table' });

    if (method === 'GET') {
      let result = sortRows(rows.filter(r => matches(r, filters)), url.searchParams.get('order'));
      const total = result.length;
      const limit = url.searchParams.get('limit');
      if (limit) result = result.slice(0, Number(limit));
      const range = headers['range'];
      let contentRange = total ? `0-${result.length - 1}/${total}` : `*/${total}`;
      if (range) {
        const [s, e] = range.split('-').map(Number);
        const capped = Math.min(e, s + 999);   // PostgREST の 1 応答 1,000 行上限
        result = result.slice(s, capped + 1);
        contentRange = result.length ? `${s}-${s + result.length - 1}/${total}` : `*/${total}`;
      }
      return json(route, 200, result, { 'content-range': contentRange });
    }
    if (table === 'orders' && failures.orders && method !== 'GET') {
      return json(route, failures.orders.status, { message: 'fake failure' });
    }
    if (method === 'PATCH') {
      if (table === 'orders' && filters.some(([c, e]) => c === 'order_no' && e === 'eq.BAD-1')) {
        return json(route, 400, { message: 'invalid input' });
      }
      const hit = rows.filter(r => matches(r, filters));
      hit.forEach(r => { Object.assign(r, body); if ('updated_at' in r) r.updated_at = now(); });
      return json(route, 200, hit.map(r => ({ ...r })));
    }
    if (method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      // 本物と同じく order_no は重複禁止。上書き指定（resolution=merge-duplicates）があれば既存の行を更新、無ければ 409
      if (table === 'orders') {
        const merge = String(headers['prefer'] || '').includes('merge-duplicates');
        const dupes = list.filter(item => rows.some(r => r.order_no === item.order_no));
        if (dupes.length && !merge) return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint "orders_order_no_key"' });
        if (dupes.length && merge) {
          const out = list.map(item => {
            const hit = rows.find(r => r.order_no === item.order_no);
            if (hit) { Object.assign(hit, item); hit.updated_at = now(); return { ...hit }; }
            const row = { id: nextId++, created_at: now(), ...item, updated_at: now() };
            rows.push(row); return { ...row };
          });
          return json(route, 201, out);
        }
      }
      const created = list.map(item => {
        const row = { id: table === 'orders' ? nextId++ : `${table}-${nextId++}`, created_at: now(), ...item };
        if (table === 'orders') row.updated_at = now();
        rows.push(row);
        return { ...row };
      });
      return json(route, 201, created);
    }
    if (method === 'DELETE') {
      const keep = rows.filter(r => !matches(r, filters));
      const removed = rows.length - keep.length;
      db[table] = keep;
      return json(route, 200, [], { 'x-removed': String(removed) });
    }
    return json(route, 405, { message: 'unsupported' });
  }
  return { db, requests, failures, handle, now };
}

async function useFakeCloud(page, fake, { anonKey = 'eyJtest.fake.anon.key.for.playwright.only.000000000000000000000000' } = {}) {
  await page.route('**/cloud-config.json?*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ url: 'https://example.supabase.co', anonKey, enabled: true })
  }));
  await page.route('https://example.supabase.co/rest/v1/**', route => fake.handle(route));
}

async function useLocalOnly(page, orders, extra = {}) {
  await page.route('**/cloud-config.json?*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ url: 'https://example.supabase.co', anonKey: 'test-anon-key', enabled: false })
  }));
  await page.addInitScript(({ orders, extra }) => {
    localStorage.setItem('orders', JSON.stringify(orders));
    localStorage.setItem('driverMaster', JSON.stringify(extra.drivers || ['テスト運転手A']));
    localStorage.setItem('vehicleMaster', JSON.stringify(['テスト車両1']));
    localStorage.setItem('customerMaster', JSON.stringify(extra.customers || []));
  }, { orders, extra });
}

function localOrder(id, orderNo, date, customerName, extra = {}) {
  return {
    id, orderNo, date, customerName,
    pickupLocation: '札幌市場', pickupAddress: '札幌市（テスト）',
    deliveryLocation: '旭川市場', deliveryAddress: '旭川市（テスト）', deliveryTel: '000-0000-0000',
    cargo: 'トマト', quantity: 10, unit: 'ケース', packaging: 'ダンボール',
    unitPrice: 100, amountNet: 1000, amountGross: 1100,
    instructions: 'テスト備考', driver: 'テスト運転手A', vehicle: 'テスト車両1',
    instructionSheet: false, invoiceSent: false, paymentReceived: false, orderCompleted: false,
    ...extra
  };
}

async function freezeDate(page, iso) {
  await page.addInitScript(({ fixedIso }) => {
    const RealDate = Date;
    const fixed = new RealDate(fixedIso).getTime();
    class MockDate extends RealDate {
      constructor(...args) { if (args.length === 0) { super(fixed); return; } super(...args); }
      static now() { return fixed; }
    }
    window.Date = MockDate;
  }, { fixedIso: iso });
}

async function installPrintCapture(page) {
  await page.addInitScript(() => {
    window.__printWrites = [];
    window.open = () => {
      const capture = { html: '' };
      window.__printWrites.push(capture);
      return {
        document: { open() {}, write(c) { capture.html += String(c || ''); }, close() {} },
        focus() {}, print() {}, close() {}, addEventListener() {}
      };
    };
  });
}

// ======================================================================

test('a checkbox change made while the cloud is down is kept and sent once it recovers', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '請求テスト商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  fake.failures.orders = { status: 503 };
  await page.locator('#tableBody tr').first().locator('input.checkbox-small').first().check();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(1);

  // 以前はここで失敗した更新がキューから消えていた
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(1);
  expect(fake.db.orders[0].invoice_sent).toBe(false);

  fake.failures.orders = null;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(0);
  expect(fake.db.orders[0].invoice_sent).toBe(true);

  // チェック欄の更新は、変更した項目だけを送る（他の端末の修正を古い値で上書きしない）
  const patches = fake.requests.filter(r => r.method === 'PATCH' && r.table === 'orders');
  expect(Object.keys(patches[patches.length - 1].body)).toEqual(['invoice_sent']);
});

test('a change the cloud permanently rejects is set aside without blocking the next ones', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '退避テスト商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await page.evaluate(() => {
    localStorage.setItem('cloudSyncQueue', JSON.stringify([
      { qid: 'q1', op: 'update', payload: { localId: 'x', orderNo: 'BAD-1', patch: { invoiceSent: true } }, createdAt: 1 },
      { qid: 'q2', op: 'update', payload: { localId: 1, orderNo: 'R261009-001', patch: { paymentReceived: true } }, createdAt: 2 }
    ]));
  });
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncFailed') || '[]').length)).toBe(1);
  expect(fake.db.orders[0].payment_received).toBe(true);
  await expect(page.locator('#cloudStatus')).toContainText('未保存:1');
});

test('saving the customer master sends only the difference and keeps customers added on another device', async ({ page }) => {
  const fake = createFakeSupabase({
    orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '顧客A')],
    customers: [
      { id: 'c1', customer_name: '顧客A', pickup_address: '住所A', delivery_address: '配送A', phone_number: '000-1', created_at: '2026-01-01' },
      { id: 'c2', customer_name: '顧客B', pickup_address: '住所B', delivery_address: '', phone_number: '000-2', created_at: '2026-01-02' },
      { id: 'c3', customer_name: '顧客C', pickup_address: '住所C', delivery_address: '', phone_number: '000-3', created_at: '2026-01-03' }
    ]
  });
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await page.locator('.action-bar').getByRole('button', { name: /顧客マスタ/ }).click();
  await expect(page.locator('#customerMasterBody tr')).toHaveCount(3);
  // 画面を開いた後で、別の端末が顧客を追加した
  fake.db.customers.push({ id: 'c4', customer_name: '顧客D（別端末）', pickup_address: '', delivery_address: '', phone_number: '', created_at: '2026-01-04' });

  await page.locator('#customerMasterBody input[data-field="address"]').first().fill('住所A（修正）');
  await page.locator('#customerMasterBody tr').nth(1).getByRole('button', { name: '削除' }).click();
  await page.locator('#customerMasterModal .modal-footer .btn-primary').click();
  await expect(page.locator('#customerMasterModal')).toBeHidden();

  const custReqs = fake.requests.filter(r => r.table === 'customers' && r.method !== 'GET');
  expect(custReqs.some(r => r.method === 'DELETE' && r.query.includes('not.is.null'))).toBe(false);
  expect(custReqs.filter(r => r.method === 'PATCH').map(r => r.query)).toEqual(['?id=eq.c1']);
  expect(custReqs.filter(r => r.method === 'DELETE').length).toBe(1);
  expect(fake.db.customers.map(c => c.id).sort()).toEqual(['c1', 'c3', 'c4']);
  expect(fake.db.customers.find(c => c.id === 'c1').pickup_address).toBe('住所A（修正）');
  expect(fake.db.customers.find(c => c.id === 'c1').delivery_address).toBe('配送A');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('customerMaster')).map(c => c.name));
  expect(saved).toContain('顧客D（別端末）');
});

test('saving a simple master sends only additions, order changes and deletions', async ({ page }) => {
  const fake = createFakeSupabase({
    orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '顧客A')],
    simple_masters: [
      { id: 'm1', master_type: 'driver', name: '運転手1', sort_order: 0 },
      { id: 'm2', master_type: 'driver', name: '運転手2', sort_order: 1 },
      { id: 'm3', master_type: 'driver', name: '運転手3', sort_order: 2 },
      { id: 'v1', master_type: 'vehicle', name: '車両1', sort_order: 0 }
    ]
  });
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await page.locator('.action-bar').getByRole('button', { name: /ドライバーマスタ/ }).click();
  await expect(page.locator('#simpleMasterList .master-item')).toHaveCount(3);
  await page.locator('#simpleMasterList .master-item').nth(1).getByRole('button', { name: '×' }).click();
  await page.locator('#simpleMasterInput').fill('運転手4');
  await page.locator('#simpleMasterModal').getByRole('button', { name: /追加/ }).click();
  await page.locator('#simpleMasterModal .modal-footer .btn-primary').click();
  await expect(page.locator('#simpleMasterModal')).toBeHidden();

  const reqs = fake.requests.filter(r => r.table === 'simple_masters' && r.method !== 'GET');
  expect(reqs.some(r => r.method === 'DELETE' && r.query.includes('master_type'))).toBe(false);
  expect(fake.db.simple_masters.filter(m => m.master_type === 'driver').map(m => m.name).sort()).toEqual(['運転手1', '運転手3', '運転手4']);
  expect(fake.db.simple_masters.filter(m => m.master_type === 'vehicle').length).toBe(1);
});

test('when the cloud suddenly returns zero orders, the list on this device is kept', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '保持テスト商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#tableBody')).toContainText('保持テスト商事');

  fake.db.orders = [];
  await page.evaluate(() => refreshCloudData({ includeMasters: false }).catch(() => {}));
  await expect(page.locator('#cloudStatus')).toContainText('エラー');
  await expect(page.locator('#tableBody')).toContainText('保持テスト商事');
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('orders') || '[]').length);
  expect(kept).toBe(1);
});

test('a new order created before 9am gets today’s date and order number (not yesterday’s)', async ({ page }) => {
  await freezeDate(page, '2026-10-09T07:30:00+09:00');
  await useLocalOnly(page, []);
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /新規受注/ }).click();
  await expect(page.locator('#orderDate')).toHaveValue('2026-10-09');
  await expect(page.locator('#orderNo')).toHaveValue('R261009-001');
  await expect(page.locator('#orderNo')).not.toHaveJSProperty('readOnly', true);
});

test('editing locks the order number and keeps a driver that is no longer in the master', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', '2026-10-09', '退職テスト商事', { driver: '退職した運転手' })]);
  await page.goto('/');
  await page.locator('#tableBody tr').first().getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#orderNo')).toHaveJSProperty('readOnly', true);
  await expect(page.locator('#driver')).toHaveValue('退職した運転手');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  const driver = await page.evaluate(() => JSON.parse(localStorage.getItem('orders'))[0].driver);
  expect(driver).toBe('退職した運転手');
});

test('print output escapes driver and vehicle names and blocks scripts', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', '2026-10-09', '印刷テスト商事', {
    driver: '<img src=x onerror=alert(1)>', vehicle: '<b>車</b>', unit: '<i>箱</i>'
  })]);
  await installPrintCapture(page);
  await page.goto('/');
  await page.locator('#tableBody tr').first().locator('.order-checkbox').check();
  await page.locator('.action-bar').getByRole('button', { name: /引取書/ }).click();
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  const html = await page.evaluate(() => window.__printWrites[0].html);
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toContain('<img src=x');
  expect(html).not.toContain('<b>車</b>');
  expect(html).toContain("script-src 'none'");
  expect((html.match(/《お客様控》/g) || []).length).toBe(2);
  expect(html).toContain('受領確認（お客様ご記入）');
});

test('csv import keeps existing values for blank cells, reads 12,000 and t/f, and skips bad dates', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', '2026-10-09', '取込テスト商事')]);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');

  const csv = [
    '受注番号,日付,顧客名,単価,金額(税別),請求済,備考',
    'R261009-001,2026-10-09,取込テスト商事,,"12,000",t,',
    'R261009-099,2026/13/40,日付不正商事,100,100,f,'
  ].join('\n');
  await page.locator('#csvImport').setInputFiles({ name: 'orders.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
  await expect.poll(() => dialogs.join('\n')).toContain('CSVファイルをインポートしました（1件）');
  expect(dialogs.join('\n')).toMatch(/3行目: 日付「2026\/13\/40」が読めません[\s\S]*取り込まなかった行: 1行/);
  const o = await page.evaluate(() => JSON.parse(localStorage.getItem('orders')).find(x => x.orderNo === 'R261009-001'));
  expect(o.amountNet).toBe(12000);
  expect(o.invoiceSent).toBe(true);
  expect(o.instructions).toBe('テスト備考');   // 空欄は既存の値のまま
  expect(o.unitPrice).toBe(100);
});

test('customer csv import reads the backup format (customer_name, phone_number columns)', async ({ page }) => {
  await useLocalOnly(page, []);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /顧客マスタ/ }).click();
  const csv = [
    'id,customer_name,pickup_address,delivery_address,phone_number,created_at,updated_at',
    'c1,バックアップ商事,札幌市（テスト）,旭川市（テスト）,000-9999,2026-10-08 09:36:41+00,2026-10-08 09:36:41+00'
  ].join('\n');
  await page.locator('#customerMasterModal input[type="file"]').setInputFiles({ name: 'c.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
  await expect.poll(() => dialogs.join('\n')).toContain('追加: 1件');
  const c = await page.evaluate(() => JSON.parse(localStorage.getItem('customerMaster'))[0]);
  expect(c).toMatchObject({ name: 'バックアップ商事', address: '札幌市（テスト）', tel: '000-9999', deliveryAddress: '旭川市（テスト）' });
});

test('editing the same order twice in a row does not raise a false conflict warning', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '連続編集商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  for (const text of ['1回目の修正', '2回目の修正']) {
    await page.locator('#tableBody tr').first().getByRole('button', { name: '編集' }).click();
    await page.locator('#instructions').fill(text);
    await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.locator('#orderModal')).toBeHidden();
    await expect.poll(() => fake.db.orders[0].instructions).toBe(text);
  }
  expect(dialogs.filter(m => m.includes('別の端末'))).toEqual([]);
});

test('invoice csv warns about zero-yen orders before exporting', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [
    localOrder('a1', 'R261009-001', '2026-10-09', '有料商事'),
    localOrder('a2', 'R261009-002', '2026-10-09', '後日精算商事', { amountNet: 0, amountGross: 0, unitPrice: 0, instructions: '料金は後日' })
  ]);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.dismiss(); });
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /請求書CSV/ }).click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain('0円の受注が 1 件');
  expect(dialogs[0]).toContain('R261009-002');
});

test('monthly report pdf lists the month orders under the company name', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', '2026-10-09', '月次テスト商事'), localOrder('a2', 'R260901-001', '2026-09-01', '先月商事')]);
  await installPrintCapture(page);
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /月次レポートPDF/ }).click();
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  const html = await page.evaluate(() => window.__printWrites[0].html);
  expect(html).toContain('きょうしん輸送株式会社');
  expect(html).toContain('月次テスト商事');
  expect(html).not.toContain('先月商事');
});

test('the all-orders button shows every month and switches back to the month view', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', '2026-10-09', '今月商事'), localOrder('a2', 'R260901-001', '2026-09-01', '先月商事')]);
  await page.goto('/');
  await expect(page.locator('#tableBody tr')).toHaveCount(1);
  await page.locator('#allOrdersToggle').click();
  await expect(page.locator('#tableBody tr')).toHaveCount(2);
  await expect(page.locator('#allOrdersToggle')).toContainText('月表示に戻る');
  await page.locator('#allOrdersToggle').click();
  await expect(page.locator('#tableBody tr')).toHaveCount(1);
});

test('opening with ?manualCloudConfig=1 unlocks the cloud settings for maintenance', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '保守商事')] });
  await useFakeCloud(page, fake);
  await page.goto('/?manualCloudConfig=1');
  await page.getByRole('button', { name: /クラウド設定/ }).click();
  await expect(page.locator('#cloudConfigLockNotice')).toBeHidden();
  await expect(page.locator('#cloudProjectUrl')).toBeEnabled();
  await expect(page.locator('#cloudSettingsSaveButton')).toBeEnabled();
});

test('the sort selector switches between date order and registration order', async ({ page }) => {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, [
    localOrder(2, 'R261009-002', '2026-10-01', '先に配送する商事'),
    localOrder(1, 'R261009-001', '2026-10-20', '後で配送する商事')
  ]);
  await page.goto('/');
  await page.selectOption('#sortOrder', 'date-asc');
  await expect(page.locator('#tableBody tr').first()).toContainText('先に配送する商事');
  await page.selectOption('#sortOrder', 'id-asc');
  await expect(page.locator('#tableBody tr').first()).toContainText('後で配送する商事');
});

test('the periodic sync fetches only changed rows, and falls back to a full fetch when a row was deleted', async ({ page }) => {
  // 2件目は登録後に更新されている（＝サーバーが更新のたびに updated_at を進めている）データ
  const fake = createFakeSupabase({ orders: [
    cloudOrder(1, 'R261009-001', '2026-10-09', '差分A商事'),
    cloudOrder(2, 'R261009-002', '2026-10-09', '差分B商事', { updated_at: '2026-10-02T00:00:00+00:00' })
  ] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#tableBody tr')).toHaveCount(2);

  // 別の端末が1件を修正
  Object.assign(fake.db.orders[0], { customer_name: '差分A商事（修正）', updated_at: fake.now() });
  const before = fake.requests.length;
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false, incremental: true }));
  await expect(page.locator('#tableBody')).toContainText('差分A商事（修正）');
  const queries = fake.requests.slice(before).filter(r => r.table === 'orders').map(r => r.query);
  expect(queries.some(q => q.includes('updated_at=gte.'))).toBe(true);
  expect(queries.some(q => q === '?select=*&order=date.asc,order_no.asc')).toBe(false);

  // 別の端末が1件を削除 → 件数が合わないので全件を取り直す
  fake.db.orders = fake.db.orders.filter(o => o.id !== 2);
  const before2 = fake.requests.length;
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false, incremental: true }));
  await expect(page.locator('#tableBody tr')).toHaveCount(1);
  const queries2 = fake.requests.slice(before2).filter(r => r.table === 'orders').map(r => r.query);
  expect(queries2).toContain('?select=*&order=date.asc,order_no.asc');
});

test('a new-format publishable key is sent only in the apikey header', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '新キー商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00'); // 受注日が当月一覧に出る前提のため日付を固定（固定しないと翌月以降に必ず落ちる）
  await useFakeCloud(page, fake, { anonKey: 'sb_publishable_testkey_for_playwright_only' });
  await page.goto('/');
  await expect(page.locator('#tableBody')).toContainText('新キー商事');
  const r = fake.requests.find(x => x.table === 'orders' && x.method === 'GET');
  expect(r.headers['apikey']).toBe('sb_publishable_testkey_for_playwright_only');
  expect(r.headers['authorization']).toBeUndefined();
});

test('an old-format (JWT) key is still sent as both apikey and Authorization', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '旧キー商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00'); // 受注日が当月一覧に出る前提のため日付を固定（固定しないと翌月以降に必ず落ちる）
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#tableBody')).toContainText('旧キー商事');
  const r = fake.requests.find(x => x.table === 'orders' && x.method === 'GET');
  expect(r.headers['authorization']).toMatch(/^Bearer eyJ/);
});

test('when the server does not advance updated_at on edits, the periodic sync keeps fetching everything', async ({ page }) => {
  // 本番DBに updated_at の自動更新が無い状態（2026-10-09 判明）。差分では他の端末の編集を拾えないので全件で同期する
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '全件A商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#tableBody')).toContainText('全件A商事');

  fake.db.orders[0].customer_name = '全件A商事（別端末で修正・updated_at は変わらない）';
  const before = fake.requests.length;
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false, incremental: true }));
  await expect(page.locator('#tableBody')).toContainText('別端末で修正');
  const queries = fake.requests.slice(before).filter(r => r.table === 'orders').map(r => r.query);
  expect(queries).toContain('?select=*&order=date.asc,order_no.asc');
  expect(queries.some(q => q.includes('updated_at=gte.'))).toBe(false);
});

// ---- 2026-11-11: 新規受注を「追加だけ」で送る（2台が同じ番号で登録しても、先の受注を上書きしない） ----
async function fillNewOrder(page, customerName) {
  await page.locator('.action-bar').getByRole('button', { name: /新規受注/ }).click();
  await expect(page.locator('#modalTitle')).toHaveText('新規受注登録');
  await page.locator('#customerName').fill(customerName);
  await page.locator('#pickupLocation').fill('札幌市場');
  await page.locator('#deliveryLocation').fill('旭川市場');
  await page.evaluate(() => {
    const sel = document.getElementById('cargo');
    if (!Array.from(sel.options).some(o => o.value === 'トマト')) { const o = document.createElement('option'); o.value = 'トマト'; o.textContent = 'トマト'; sel.appendChild(o); }
    sel.value = 'トマト';
  });
}

test('when another device already registered the same order number, the new order gets the next number and the other one is kept', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '後の受注商事');
  await expect(page.locator('#orderNo')).toHaveValue('R261009-002');
  // この端末が画面を開いている間に、他の端末が R261009-002 を登録した
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();

  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:後の受注商事'
  ]);
  await expect.poll(() => dialogs.some(m => m.includes('R261009-002 から R261009-003'))).toBe(true);
  const local = await page.evaluate(() => JSON.parse(localStorage.getItem('orders')).map(o => o.orderNo + ':' + o.customerName));
  expect(local).toContain('R261009-003:後の受注商事');
  // 他の端末の受注を上書きする送信（上書き指定・番号での更新）は1度も出ていない
  const writes = fake.requests.filter(r => r.table === 'orders' && r.method !== 'GET');
  expect(writes.some(r => r.method === 'PATCH')).toBe(false);
  expect(writes.some(r => String(r.headers['prefer'] || '').includes('merge-duplicates'))).toBe(false);
});

test('when the insert reached the cloud but the answer was lost, sending again does not register it twice', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '再送テスト商事');
  fake.failures.orders = { status: 503 };
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(1);
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue'))[0].payload);
  expect(queued._insertOnly).toBe(true);

  // 実は届いていた（応答だけ失われた）状態を作る
  fake.failures.orders = null;
  const sent = await page.evaluate(() => serializeOrderForCloud(orders.find(o => o.orderNo === 'R261009-002')));
  delete sent.id;
  fake.db.orders.push({ id: 2, created_at: '2026-10-09T01:00:00+00:00', updated_at: '2026-10-09T01:00:00+00:00', ...sent });

  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(0);
  expect(fake.db.orders.filter(r => r.customer_name === '再送テスト商事').map(r => r.order_no)).toEqual(['R261009-002']);
  expect(fake.db.orders).toHaveLength(2);
});

test('a new order saved while offline is added without overwriting when the line comes back, even after it was edited', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  fake.failures.orders = { status: 503 };
  await fillNewOrder(page, 'オフライン商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(1);

  // 送れないうちに編集した。キューの「追加だけ」の印は残る
  const row = page.locator('#tableBody tr', { hasText: 'オフライン商事' });
  await row.getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('送れないうちに直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => page.evaluate(() => {
    const q = JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]');
    return q.length === 1 && q[0].payload._insertOnly === true && q[0].payload.instructions;
  })).toBe('送れないうちに直した');

  // その間に他の端末が同じ番号を登録していた
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length)).toBe(0);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:オフライン商事'
  ]);
  expect(fake.db.orders.find(r => r.order_no === 'R261009-003').instructions).toBe('送れないうちに直した');
});

// ---- 2026-12-05: 新規登録の直後に、受注の id が仮のものからクラウドの連番へ変わっても、一覧の行がそのまま使える ----
// （以前は行が仮の id を持ったままで、編集・削除・請求済・選択印刷が次の全件同期まで効かなかった）
test('right after a new order is registered, its row still works once the cloud gives it a real id', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '新規直後商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => fake.db.orders.map(r => r.order_no)).toContain('R261009-002');
  const cloudId = String(fake.db.orders.find(r => r.order_no === 'R261009-002').id);
  await expect.poll(() => page.evaluate(() => String(orders.find(o => o.orderNo === 'R261009-002').id))).toBe(cloudId);

  const row = page.locator('#tableBody tr', { hasText: '新規直後商事' });
  await expect(row).toHaveAttribute('data-order-id', cloudId);

  // 請求済のチェックがクラウドに届く
  await row.locator('.checkbox-small').first().check();
  await expect.poll(() => fake.db.orders.find(r => r.order_no === 'R261009-002').invoice_sent).toBe(true);

  // 編集画面が開く
  await row.getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#modalTitle')).toHaveText('受注編集');
  await expect(page.locator('#orderNo')).toHaveValue('R261009-002');
  await page.evaluate(() => closeModal());

  // 選んで運行指示書を開くと、この受注が入っている
  await row.locator('.order-checkbox').check();
  await page.locator('.action-bar').getByRole('button', { name: /運行指示書/ }).click();
  await expect.poll(() => page.evaluate(() => instructionOrders.map(o => o.orderNo))).toEqual(['R261009-002']);
});

test('a row selected and an edit opened while the new order is still being sent keep working after its id changes', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  // 新規の送信（POST）への返事を、合図があるまで止めておく
  let release;
  const gate = new Promise(r => { release = r; });
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST') await gate;
    return fake.handle(route);
  });
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '返事待ち商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  const row = page.locator('#tableBody tr', { hasText: '返事待ち商事' });
  await row.locator('.order-checkbox').check();
  await row.getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#modalTitle')).toHaveText('受注編集');

  // 返事が届き、id がクラウドの連番に変わる
  release();
  await expect.poll(() => fake.db.orders.map(r => r.order_no)).toContain('R261009-002');
  const cloudId = String(fake.db.orders.find(r => r.order_no === 'R261009-002').id);
  await expect.poll(() => page.evaluate(() => String(orders.find(o => o.orderNo === 'R261009-002').id))).toBe(cloudId);
  await expect(row).toHaveAttribute('data-order-id', cloudId);
  await expect(row.locator('.order-checkbox')).toBeChecked();

  // 開いていた編集画面から保存できる
  await page.locator('#instructions').fill('返事の後に直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => fake.db.orders.find(r => r.order_no === 'R261009-002').instructions).toBe('返事の後に直した');
  expect(dialogs.filter(m => m.includes('一覧から消えています'))).toEqual([]);
  expect(fake.db.orders.filter(r => r.customer_name === '返事待ち商事')).toHaveLength(1);

  // 選んだままの行で運行指示書を開くと、この受注が入っている
  await expect(row.locator('.order-checkbox')).toBeChecked();
  await page.locator('.action-bar').getByRole('button', { name: /運行指示書/ }).click();
  await expect.poll(() => page.evaluate(() => instructionOrders.map(o => o.orderNo))).toEqual(['R261009-002']);
});

test('when a full sync replaces a temporary id, the selected row and the open edit follow the new id', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(7, 'R261009-001', '2026-10-09', '全件同期商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  // この端末では仮の id を持っている状態を作る（応答が届かなかった新規などで起こる）
  await page.evaluate(() => { orders.find(o => o.orderNo === 'R261009-001').id = 'local-temp-id'; renderTable(); });
  const row = page.locator('#tableBody tr', { hasText: '全件同期商事' });
  await expect(row).toHaveAttribute('data-order-id', 'local-temp-id');
  await row.locator('.order-checkbox').check();
  await row.getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#modalTitle')).toHaveText('受注編集');

  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  await expect(row).toHaveAttribute('data-order-id', '7');
  await expect(row.locator('.order-checkbox')).toBeChecked();
  expect(await page.evaluate(() => String(editingId))).toBe('7');
});

// ---- 2026-12-05: まだクラウドに届いていない新規受注へのチェック・削除が、同じ番号の他の端末の受注に当たらない ----
const queueLength = page => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').length);
async function saveNewOrderOffline(page, fake, customerName) {
  fake.failures.orders = { status: 503 };
  await fillNewOrder(page, customerName);
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => queueLength(page)).toBe(1);
}
async function bootWithOneCloudOrder(page) {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  return fake;
}

test('an invoice check on a new order saved while offline does not land on another device order with the same number', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await saveNewOrderOffline(page, fake, 'オフライン商事');
  await page.locator('#tableBody tr', { hasText: 'オフライン商事' }).locator('.checkbox-small').first().check();
  // チェックは番号あての更新にせず、追加待ちにまとめる
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue')).map(i => [i.op, i.payload._insertOnly, i.payload.invoiceSent]))).toEqual([['upsert', true, true]]);

  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name + ':' + r.invoice_sent).sort()).toEqual([
    'R261009-001:先の受注商事:false', 'R261009-002:他の端末の受注商事:false', 'R261009-003:オフライン商事:true'
  ]);
  expect(fake.requests.some(r => r.method === 'PATCH' && r.query.includes('R261009-002'))).toBe(false);
});

test('deleting a new order saved while offline does not delete another device order with the same number', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await saveNewOrderOffline(page, fake, 'オフライン商事');
  await page.locator('#tableBody tr', { hasText: 'オフライン商事' }).getByRole('button', { name: '削除' }).click();
  await expect(page.locator('#tableBody tr', { hasText: 'オフライン商事' })).toHaveCount(0);
  await expect.poll(() => queueLength(page)).toBe(0);

  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  await page.evaluate(() => flushCloudQueue());
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  expect(fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual(['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事']);
  expect(fake.requests.some(r => r.method === 'DELETE')).toBe(false);
  await expect(page.locator('#tableBody tr', { hasText: '他の端末の受注商事' })).toHaveCount(1);
});

test('a new order deleted after the line came back but before it was sent does not come back', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await saveNewOrderOffline(page, fake, '一時失敗商事');
  fake.failures.orders = null;   // 通信は戻ったが、まだ再送していない
  await page.locator('#tableBody tr', { hasText: '一時失敗商事' }).getByRole('button', { name: '削除' }).click();
  await expect.poll(() => queueLength(page)).toBe(0);
  await page.evaluate(() => flushCloudQueue());
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  expect(fake.db.orders.map(r => r.customer_name)).toEqual(['先の受注商事']);
  await expect(page.locator('#tableBody tr', { hasText: '一時失敗商事' })).toHaveCount(0);
});

test('printing the instruction sheet for a new order saved while offline marks only that order after it is sent', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await installPrintCapture(page);
  await page.reload();
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  await saveNewOrderOffline(page, fake, 'オフライン商事');
  await page.locator('#tableBody tr', { hasText: 'オフライン商事' }).locator('.order-checkbox').check();
  await page.locator('.action-bar').getByRole('button', { name: /運行指示書/ }).click();
  await page.getByRole('button', { name: '運行指示書を出力' }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue')).map(i => [i.op, i.payload._insertOnly, i.payload.instructionSheet]))).toEqual([['upsert', true, true]]);

  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.instruction_sheet).sort()).toEqual([
    'R261009-001:false', 'R261009-002:false', 'R261009-003:true'
  ]);
});

test('an invoice check and a delete while the new order is still being sent wait for its final number', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  let release;
  let gate = new Promise(r => { release = r; });
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST') await gate;
    return fake.handle(route);
  });
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  // 1件目: 送信中に請求済を付ける。その間に他の端末が同じ番号を登録していた
  await fillNewOrder(page, '送信中チェック商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  await page.locator('#tableBody tr', { hasText: '送信中チェック商事' }).locator('.checkbox-small').first().check();
  await page.waitForTimeout(300);
  expect(fake.requests.some(r => r.method === 'PATCH')).toBe(false);
  release();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name + ':' + r.invoice_sent).sort()).toEqual([
    'R261009-001:先の受注商事:false', 'R261009-002:他の端末の受注商事:false', 'R261009-003:送信中チェック商事:true'
  ]);
  await expect.poll(() => queueLength(page)).toBe(0);

  // 2件目: 送信中に削除する。その間に他の端末が同じ番号を登録していた
  gate = new Promise(r => { release = r; });
  await fillNewOrder(page, '送信中削除商事');
  await expect(page.locator('#orderNo')).toHaveValue('R261009-004');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  fake.db.orders.push(cloudOrder(3, 'R261009-004', '2026-10-09', '他の端末の受注2商事'));
  await page.locator('#tableBody tr', { hasText: '送信中削除商事' }).getByRole('button', { name: '削除' }).click();
  await page.waitForTimeout(300);
  expect(fake.requests.some(r => r.method === 'DELETE')).toBe(false);
  release();
  // 送信は R261009-005 に振り直されて届き、その番号で消される（他の端末の R261009-004 には当たらない）
  await expect.poll(() => fake.requests.filter(r => r.method === 'DELETE').map(r => r.query.replace(/&id=eq\.\d+$/, ''))).toEqual(['?order_no=eq.R261009-005']);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:送信中チェック商事', 'R261009-004:他の端末の受注2商事'
  ]);
  await expect.poll(() => queueLength(page)).toBe(0);
});

// ---- 2026-12-05: 顧客マスタの保存が、他の端末で直した顧客・欄を古い値に戻さない ----
test('saving the customer master sends only the fields changed on this screen and opens with the latest values', async ({ page }) => {
  const fake = createFakeSupabase({
    orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '顧客A')],
    customers: [
      { id: 'c1', customer_name: '顧客A', pickup_address: '住所A', delivery_address: '', phone_number: '000-0000-0001', created_at: '2026-01-01' },
      { id: 'c2', customer_name: '顧客B', pickup_address: '住所B', delivery_address: '', phone_number: '000-0000-0002', created_at: '2026-01-02' }
    ]
  });
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  // 起動後に、他の端末が顧客Bの住所を直した → 開くと新しい値が出る
  Object.assign(fake.db.customers.find(c => c.id === 'c2'), { pickup_address: '住所B（他の端末が修正）' });
  await page.locator('.action-bar').getByRole('button', { name: /顧客マスタ/ }).click();
  await expect(page.locator('#customerMasterBody tr')).toHaveCount(2);
  await expect(page.locator('#customerMasterBody input[data-field="address"]').nth(1)).toHaveValue('住所B（他の端末が修正）');

  // 画面を開いている間に、他の端末が顧客Aの電話と顧客Bの電話を直した
  Object.assign(fake.db.customers.find(c => c.id === 'c1'), { phone_number: '000-0000-0011' });
  Object.assign(fake.db.customers.find(c => c.id === 'c2'), { phone_number: '000-0000-0022' });
  // この端末では顧客Aの住所だけを直して保存する
  await page.locator('#customerMasterBody input[data-field="address"]').first().fill('住所A（この端末が修正）');
  await page.locator('#customerMasterModal .modal-footer .btn-primary').click();
  await expect(page.locator('#customerMasterModal')).toBeHidden();

  expect(fake.db.customers.map(c => [c.id, c.pickup_address, c.phone_number])).toEqual([
    ['c1', '住所A（この端末が修正）', '000-0000-0011'],
    ['c2', '住所B（他の端末が修正）', '000-0000-0022']
  ]);
  const patches = fake.requests.filter(r => r.table === 'customers' && r.method === 'PATCH');
  expect(patches.map(r => [r.query, r.body])).toEqual([['?id=eq.c1', { pickup_address: '住所A（この端末が修正）' }]]);
});

// ---- 2026-12-05: 受注番号の無い行の CSV 取込が、他の端末が今日すでに登録した受注を上書きしない ----
test('importing CSV rows without an order number does not overwrite an order another device registered today', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  // この端末が知らないうちに、他の端末が R261009-002 を登録した
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事', { amount_net: 3000 }));
  const csv = ['日付,顧客名,引取先,配送先,積荷,金額(税別)', '2026-10-09,CSV商事,札幌,旭川,トマト,5000', '2026-10-09,CSV二号商事,札幌,旭川,トマト,6000'].join('\n');
  await page.locator('#csvImport').setInputFiles({ name: 'o.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
  await expect.poll(() => dialogs.join('\n')).toContain('インポートしました');

  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name + ':' + r.amount_net).sort()).toEqual([
    'R261009-001:先の受注商事:1000', 'R261009-002:他の端末の受注商事:3000', 'R261009-003:CSV商事:5000', 'R261009-004:CSV二号商事:6000'
  ]);
  const writes = fake.requests.filter(r => r.table === 'orders' && r.method !== 'GET');
  expect(writes.some(r => r.method === 'PATCH')).toBe(false);
  expect(writes.some(r => String(r.headers['prefer'] || '').includes('merge-duplicates'))).toBe(false);
});

test('editing and then deleting a new order while it is still being sent never deletes another device order', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  let release;
  const gate = new Promise(r => { release = r; });
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST') await gate;
    return fake.handle(route);
  });
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '送信中編集削除商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  const row = page.locator('#tableBody tr', { hasText: '送信中編集削除商事' });
  await row.getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('送信中に直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  // その間に他の端末が同じ番号を登録した（この受注は送信時に番号が振り直される）
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  await row.getByRole('button', { name: '削除' }).click();
  await expect(row).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(fake.requests.some(r => r.method === 'DELETE')).toBe(false);

  release();
  // 送信は R261009-003 に振り直されて届き、その番号で消される（他の端末の R261009-002 には当たらない）
  await expect.poll(() => fake.requests.filter(r => r.method === 'DELETE').map(r => r.query.replace(/&id=eq\.\d+$/, ''))).toEqual(['?order_no=eq.R261009-003']);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事'
  ]);
  await expect.poll(() => queueLength(page)).toBe(0);
  expect(fake.requests.some(r => r.method === 'POST' && r.body && r.body.order_no === 'R261009-003')).toBe(true);
});

// ---- 2026-12-05 レビュー指摘: 仮の id の付け替えが他の端末の受注に向かない／返事が失われた新規が二重にならない／送信中の編集が消えない ----
test('after an offline new order is renumbered, checks, edits and deletes on another device row with its old number stay on that row', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await saveNewOrderOffline(page, fake, 'オフライン商事');
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  // 送信より先に全件同期が来て、そのあと送信で R261009-003 に振り直される
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));

  const rowB = page.locator('#tableBody tr', { hasText: '他の端末の受注商事' });
  await expect(rowB).toHaveAttribute('data-order-id', '2');
  await rowB.locator('.checkbox-small').first().check();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.invoice_sent).sort()).toEqual([
    'R261009-001:false', 'R261009-002:true', 'R261009-003:false'
  ]);
  await rowB.getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#orderNo')).toHaveValue('R261009-002');
  await expect(page.locator('#customerName')).toHaveValue('他の端末の受注商事');
  await page.evaluate(() => closeModal());
  await rowB.getByRole('button', { name: '削除' }).click();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-003:オフライン商事'
  ]);
});

test('the same holds when the app is reopened while the offline new order is still waiting', async ({ page }) => {
  const fake = await bootWithOneCloudOrder(page);
  await saveNewOrderOffline(page, fake, 'オフライン商事');
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  fake.failures.orders = null;
  await page.reload();
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  const rowB = page.locator('#tableBody tr', { hasText: '他の端末の受注商事' });
  await rowB.getByRole('button', { name: '削除' }).click();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-003:オフライン商事'
  ]);
});

test('a full sync that arrives while a new order is still being sent keeps that order, and its open edit is saved to it after renumbering', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  let release;
  const gate = new Promise(r => { release = r; });
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST') await gate;
    return fake.handle(route);
  });
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '送信中同期商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  const row = page.locator('#tableBody tr', { hasText: '送信中同期商事' });
  // 他の端末が同じ番号を登録した。この受注の編集を開いたまま、全件同期が来る
  fake.db.orders.push(cloudOrder(2, 'R261009-002', '2026-10-09', '他の端末の受注商事'));
  await row.getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#modalTitle')).toHaveText('受注編集');
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  await expect(row).toHaveCount(1);

  release();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name).sort()).toEqual([
    'R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:送信中同期商事'
  ]);
  await expect(page.locator('#orderNo')).toHaveValue('R261009-003');
  await page.locator('#instructions').fill('振り直しのあとに直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name + ':' + (r.instructions || '')).sort()).toEqual([
    'R261009-001:先の受注商事:', 'R261009-002:他の端末の受注商事:', 'R261009-003:送信中同期商事:振り直しのあとに直した'
  ]);
});

async function bootWithLostInsertReply(page) {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  const state = { lost: false, posts: 0, dialogs: [] };
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST' && state.lost) {
      state.posts++;
      // 1回目は届いて登録されたが、返事が失われた。そのあとの再試行は通信が切れていて届かない
      if (state.posts === 1) await fake.handle({ request: () => route.request(), fulfill: async () => {} });
      return route.abort();
    }
    return fake.handle(route);
  });
  page.on('dialog', async d => { state.dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  state.lost = true;
  await fillNewOrder(page, '返事なし商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => queueLength(page), { timeout: 15000 }).toBe(1);
  expect(fake.db.orders.map(r => r.order_no)).toEqual(['R261009-001', 'R261009-002']);
  return { fake, state };
}

test('when a new order reached the cloud but the answer was lost, a check made before resending does not register it twice', async ({ page }) => {
  const { fake, state } = await bootWithLostInsertReply(page);
  await page.locator('#tableBody tr', { hasText: '返事なし商事' }).locator('.checkbox-small').first().check();
  state.lost = false;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => fake.db.orders.filter(r => r.customer_name === '返事なし商事').map(r => r.order_no + ':' + r.invoice_sent)).toEqual(['R261009-002:true']);
  expect(state.dialogs.filter(m => m.includes('番号'))).toEqual([]);
  await page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  await expect(page.locator('#tableBody tr', { hasText: '返事なし商事' })).toHaveCount(1);
});

test('when a new order reached the cloud but the answer was lost, an edit made before resending is applied to it without a duplicate', async ({ page }) => {
  const { fake, state } = await bootWithLostInsertReply(page);
  await page.locator('#tableBody tr', { hasText: '返事なし商事' }).getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('返事待ちの間に直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  state.lost = false;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => fake.db.orders.filter(r => r.customer_name === '返事なし商事').map(r => r.order_no + ':' + r.instructions)).toEqual(['R261009-002:返事待ちの間に直した']);
  expect(state.dialogs.filter(m => m.includes('番号'))).toEqual([]);
});

test('an edit saved while the first send of a new order is still running is kept when that send fails', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '先の受注商事')] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  let release;
  const gate = new Promise(r => { release = r; });
  let failing = true;
  await page.route('https://example.supabase.co/rest/v1/orders', async route => {
    if (route.request().method() === 'POST' && failing) {
      await gate;
      return route.fulfill({ status: 503, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' });
    }
    return fake.handle(route);
  });
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');

  await fillNewOrder(page, '送信中編集商事');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();
  await page.locator('#tableBody tr', { hasText: '送信中編集商事' }).getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('送信中に直した');
  await page.locator('#orderModal .modal-footer').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#orderModal')).toBeHidden();

  release();
  // 最初の送信が失敗し終わるのを待つ（送信待ちには直した内容が残っていること）
  await expect.poll(() => page.evaluate(() => cloudInsertsInFlight.size), { timeout: 15000 }).toBe(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').map(i => [i.op, !!i.payload._insertOnly, i.payload.instructions]))).toEqual([['upsert', true, '送信中に直した']]);
  failing = false;
  await page.evaluate(() => flushCloudQueue());
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => fake.db.orders.map(r => r.order_no + ':' + r.customer_name + ':' + (r.instructions || '')).sort()).toEqual([
    'R261009-001:先の受注商事:', 'R261009-002:送信中編集商事:送信中に直した'
  ]);
});

// ======================================================================
// 2027-01-01 全体の見直しで直した不具合（受注が消える・二重になる・別の受注に当たる）
// ======================================================================
const DAY = '2026-10-09';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rowOf = (page, name) => page.locator('#tableBody tr', { hasText: name });
const saveButton = page => page.locator('#orderModal .modal-footer .btn-primary');
const flushQueue = page => page.evaluate(() => flushCloudQueue());
const fullSync = page => page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
const cloudList = (fake, fields = []) => fake.db.orders.map(r => [r.order_no, r.customer_name, ...fields.map(f => r[f])].join(':')).sort();
const screenList = page => page.evaluate(() => orders.map(o => o.orderNo + ':' + o.customerName).sort());
function makeGate() { let open; const wait = new Promise(r => { open = r; }); return { wait, open }; }
// fake.hook で通信の失敗・遅れを差し込む。'abort' = 切断 / { status } = その番号で断る / { lose } = 届くが返事が失われる / null = 普通に返す
async function prepareHookedCloud(context, orders) {
  const fake = createFakeSupabase({ orders });
  fake.hook = null;
  await useFakeCloud(context, fake);
  await context.route('https://example.supabase.co/rest/v1/**', async route => {
    const req = route.request();
    const answer = fake.hook ? await fake.hook({ method: req.method(), url: decodeURIComponent(req.url()), body: req.postData() ? JSON.parse(req.postData()) : null }) : null;
    if (answer === 'abort') return route.abort();
    if (answer && answer.lose) { await fake.handle({ request: () => req, fulfill: async () => {} }); return route.abort(); }
    if (answer) return route.fulfill({ status: answer.status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"message":"fake"}' });
    return fake.handle(route);
  });
  return fake;
}
async function openApp(context, dialogs = [], answer = () => true) {
  const page = await context.newPage();
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  page.on('dialog', async d => { dialogs.push(d.message()); await (answer(d.message()) ? d.accept() : d.dismiss()).catch(() => {}); });
  await page.goto('/');
  await page.waitForFunction(() => cloudReadSucceeded === true);
  return page;
}
async function saveNew(page, name) {
  await fillNewOrder(page, name);
  await saveButton(page).click();
  await expect(page.locator('#orderModal')).toBeHidden();
}
// 更新日時が登録日時より進んだ行が1つあると、アプリは差分同期を使う（全件同期だけのときと動きが違う）
const first = () => cloudOrder(1, 'R261009-001', DAY, '先の受注商事', { updated_at: '2026-10-02T00:00:00+00:00' });

for (const action of ['チェック', '編集', '削除']) {
  test('a new order saved during an incremental sync never takes over another device row with the same number: ' + action, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const page = await openApp(context);
    const gate = makeGate();
    fake.hook = async r => {
      if (r.method === 'GET' && r.url.includes('updated_at=gte')) await gate.wait;
      return r.method === 'POST' ? { status: 503 } : null;
    };
    fake.db.orders.push(cloudOrder(2, 'R261009-002', DAY, '他の端末の受注商事', { updated_at: '2026-10-08T00:00:00+00:00' }));
    const sync = page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false, incremental: true }));
    await sleep(150);
    await saveNew(page, '今入れた商事');
    gate.open();
    await sync;
    await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
    fake.hook = null;
    // 番号が同じでも別の受注なので、両方が一覧に並ぶ。操作は狙った受注にだけ当たる
    const other = rowOf(page, '他の端末の受注商事');
    await expect(other).toHaveCount(1);
    await expect(rowOf(page, '今入れた商事')).toHaveCount(1);
    if (action === 'チェック') await other.locator('.checkbox-small').first().click();
    if (action === '削除') await other.getByRole('button', { name: '削除' }).click();
    if (action === '編集') {
      await other.getByRole('button', { name: '編集' }).click();
      await page.locator('#instructions').fill('直した');
      await saveButton(page).click();
      await expect(page.locator('#orderModal')).toBeHidden();
    }
    await sleep(500);
    await flushQueue(page);
    await fullSync(page);
    // 他の端末の受注を消したときは番号が空くので、新しい受注はその番号のまま入る
    const expected = action === '削除' ? ['R261009-002:今入れた商事'] : ['R261009-002:他の端末の受注商事', 'R261009-003:今入れた商事'];
    await expect.poll(() => cloudList(fake).slice(1)).toEqual(expected);
    expect((await screenList(page)).slice(1)).toEqual(expected);
    const row = name => fake.db.orders.find(r => r.customer_name === name);
    const checked = name => ['instruction_sheet', 'invoice_sent', 'payment_received', 'order_completed'].some(k => row(name)[k]);
    if (action === 'チェック') expect([checked('他の端末の受注商事'), checked('今入れた商事')]).toEqual([true, false]);
    if (action === '編集') expect([row('他の端末の受注商事').instructions, row('今入れた商事').instructions]).toEqual(['直した', '']);
  });
}

test('a new order the cloud refuses stays on the list after syncs and a reload, and is sent once it is corrected', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'POST' && r.body.instructions !== '直した値' ? { status: 400 } : null);
  await saveNew(page, '断られた商事');
  await expect.poll(() => queueLength(page)).toBe(1);
  await flushQueue(page);
  await fullSync(page);
  expect(await screenList(page)).toContain('R261009-002:断られた商事');
  await expect(page.locator('#cloudStatus')).toContainText('未保存:1');
  await page.close();

  const again = await openApp(context);
  await fullSync(again);
  expect(await screenList(again)).toContain('R261009-002:断られた商事');
  await expect(again.locator('#cloudStatus')).toContainText('未保存:1');
  await rowOf(again, '断られた商事').getByRole('button', { name: '編集' }).click();
  await again.locator('#instructions').fill('直した値');
  await saveButton(again).click();
  await expect.poll(() => cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:', 'R261009-002:断られた商事:直した値']);
  await expect.poll(() => queueLength(again)).toBe(0);
});

test('orders saved while the cloud plan is restricted (402) wait in the queue and are all sent afterwards', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async () => ({ status: 402 });
  for (const name of ['制限中A商事', '制限中B商事']) {
    await saveNew(page, name);
    await sleep(200);
    await flushQueue(page);
  }
  expect(await queueLength(page)).toBe(2);
  fake.hook = null;
  await flushQueue(page);
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:制限中A商事', 'R261009-003:制限中B商事']);
});

test('a new order whose sending was cut off by closing the page is sent when the page is opened again', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const dialogs = [];
  const page = await openApp(context, dialogs);
  const gate = makeGate();
  fake.hook = async r => { if (r.method === 'POST') { await gate.wait; return 'abort'; } return null; };
  await saveNew(page, '閉じた商事');
  expect(await page.evaluate(() => hasUnfinishedCloudWrite())).toBe(true);   // 閉じようとすると引き止める
  await page.close();
  gate.open();
  fake.hook = null;
  const again = await openApp(context);
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:閉じた商事']);
  expect(await screenList(again)).toContain('R261009-002:閉じた商事');
  await expect.poll(() => again.evaluate(() => hasUnfinishedCloudWrite())).toBe(false);
});

test('pressing save twice while the edit is being checked against the cloud saves it once', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [cloudOrder(1, 'R261009-001', DAY, '先の受注商事', { invoice_sent: true })]);
  const page = await openApp(context);
  // 確認の返事も保存も届かない（電波の悪い場所）。反応が無いので、もう一度押す
  fake.hook = async r => { if (r.method === 'GET' && r.url.includes('order_no=eq')) await sleep(700); return 'abort'; };
  await rowOf(page, '先の受注商事').getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('直した備考');
  await page.evaluate(() => { saveOrder(); setTimeout(() => saveOrder(), 400); });
  await expect(page.locator('#orderModal')).toBeHidden({ timeout: 10000 });
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  await sleep(2500);
  fake.hook = null;
  await flushQueue(page);
  await fullSync(page);
  await expect.poll(() => cloudList(fake, ['instructions', 'invoice_sent'])).toEqual(['R261009-001:先の受注商事:直した備考:true']);
  expect(await page.evaluate(() => orders.length)).toBe(1);
});

test('closing the form while an edit is being checked and opening another order never mixes the two', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '別の受注商事', { quantity: 5 })]);
  const page = await openApp(context);
  fake.hook = async r => { if (r.method === 'GET' && r.url.includes('order_no=eq')) await sleep(800); return null; };
  await rowOf(page, '先の受注商事').getByRole('button', { name: '編集' }).click();
  await page.locator('#quantity').fill('77');
  await saveButton(page).click();
  await page.locator('#orderModal .modal-footer .btn-secondary').click();
  await rowOf(page, '別の受注商事').getByRole('button', { name: '編集' }).click();
  await sleep(1300);
  // 開いている別の受注はそのまま。待っている間に閉じた編集は、書き込まずに知らせる
  await expect(page.locator('#customerName')).toHaveValue('別の受注商事');
  await expect(page.locator('#toast-container')).toContainText('編集は保存していません');
  await expect(saveButton(page)).toHaveText('保存');
  expect(cloudList(fake, ['quantity'])).toEqual(['R261009-001:先の受注商事:10', 'R261009-002:別の受注商事:5']);
  expect(await page.evaluate(() => orders.map(o => o.orderNo + ':' + o.quantity).sort())).toEqual(['R261009-001:10', 'R261009-002:5']);
});

test('a delete waiting to be sent does not remove a new order that reused the number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '間違い商事')]);
  const page = await openApp(context);
  const gate = makeGate();
  let deletes = 0;
  fake.hook = async r => {
    if (r.method === 'DELETE') { if (deletes++ === 0) await gate.wait; return 'abort'; }
    return r.method === 'POST' ? 'abort' : null;
  };
  await rowOf(page, '間違い商事').getByRole('button', { name: '削除' }).click();
  await saveNew(page, '正しい商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  gate.open();
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(2);
  fake.hook = null;
  await flushQueue(page);
  await flushQueue(page);
  await fullSync(page);
  expect(cloudList(fake).map(x => x.split(':')[1])).toEqual(['先の受注商事', '正しい商事']);
  expect((await screenList(page)).map(x => x.split(':')[1])).toEqual(['先の受注商事', '正しい商事']);
});

test('deleting a row another device already replaced under the same number keeps the replacement', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '間違い商事')]);
  const page = await openApp(context);
  fake.db.orders = fake.db.orders.filter(o => o.id !== 2).concat([cloudOrder(9, 'R261009-002', DAY, '正しい商事')]);
  await rowOf(page, '間違い商事').getByRole('button', { name: '削除' }).click();
  await expect.poll(() => fake.requests.filter(r => r.method === 'DELETE').length).toBe(1);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:正しい商事']);
});

test('the last change wins when earlier changes to the same order are still waiting to be sent', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  const check = rowOf(page, '先の受注商事').locator('.checkbox-small').first();
  fake.hook = async r => (r.method === 'PATCH' ? { status: 503 } : null);
  await check.click();
  await expect.poll(() => queueLength(page)).toBe(1);
  await check.click();                                       // 外した変更も送信待ちになる
  await expect.poll(() => page.evaluate(() => getCloudQueue().some(i => JSON.stringify(i.payload).includes('"invoiceSent":false'))), { timeout: 10000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => cloudQueueFlushing)).toBe(false);
  fake.hook = null;
  await check.click();                                       // 付け直した（最後の操作）
  await flushQueue(page);
  await expect.poll(() => queueLength(page)).toBe(0);
  await expect.poll(() => cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:true']);
});

test('two tabs on one computer do not register an offline order twice or lose one that got the same number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context);
  const b = await openApp(context);
  fake.hook = async () => 'abort';
  await saveNew(a, 'タブA商事');
  await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
  await saveNew(b, 'タブB商事');
  await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(2);
  fake.db.orders.push(cloudOrder(2, 'R261009-002', DAY, '他の端末の受注商事'));
  fake.hook = async () => { await sleep(80); return null; };
  await Promise.all([flushQueue(a), flushQueue(b)]);
  await flushQueue(a);
  await expect.poll(() => queueLength(a)).toBe(0);
  expect(cloudList(fake).map(x => x.split(':')[1]).sort()).toEqual(['タブA商事', 'タブB商事', '他の端末の受注商事', '先の受注商事'].sort());
  expect(new Set(fake.db.orders.map(r => r.order_no)).size).toBe(4);
});

test('a full sync that started before a save does not hide or revert what was just saved', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '直す商事')]);
  const page = await openApp(context);
  const snapshot = JSON.parse(JSON.stringify(fake.db.orders));
  const gate = makeGate();
  let held = false;
  await context.route(u => u.href.includes('/rest/v1/orders?select=*&order=date'), async route => {
    if (held) return route.fallback();
    held = true;
    await gate.wait;
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(snapshot) });
  });
  const sync = page.evaluate(() => refreshCloudData({ includeMasters: false, showStatus: false }));
  await expect.poll(() => held).toBe(true);
  await saveNew(page, '今入れた商事');
  await rowOf(page, '直す商事').locator('.checkbox-small').first().click();
  await expect.poll(() => cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:false', 'R261009-002:直す商事:true', 'R261009-003:今入れた商事:false']);
  await sleep(200);
  gate.open();
  await sync;
  expect(await page.evaluate(() => orders.map(o => o.orderNo + ':' + o.customerName + ':' + o.invoiceSent).sort())).toEqual(cloudList(fake, ['invoice_sent']));
});

test('an order another device deleted disappears on the next full sync even after this device edited it', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '消される商事')]);
  const page = await openApp(context);
  await rowOf(page, '消される商事').locator('.checkbox-small').first().click();
  await expect.poll(() => cloudList(fake, ['invoice_sent'])).toContain('R261009-002:消される商事:true');
  await sleep(200);
  fake.db.orders = fake.db.orders.filter(o => o.id !== 2);
  await fullSync(page);
  expect(await screenList(page)).toEqual(['R261009-001:先の受注商事']);
});

test('a row returned twice while paging through the cloud is shown once', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  const count = await page.evaluate(() => {
    const raw = { id: 1, order_no: 'R261009-001', date: '2026-10-09', customer_name: '先の受注商事' };
    applyFetchedOrders([raw, { ...raw }], ++cloudSyncSeq);
    return orders.length;
  });
  expect(count).toBe(1);
  expect(fake.db.orders.length).toBe(1);
});

test('a new order is not lost when the browser storage is full', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === 'cloudSyncQueue' || k === 'orders') throw new DOMException('quota', 'QuotaExceededError');
      return original.call(this, k, v);
    };
  });
  fake.hook = async () => 'abort';
  await saveNew(page, '容量不足商事');
  await expect.poll(() => page.evaluate(() => getCloudQueueLength()), { timeout: 10000 }).toBe(1);
  expect(await page.evaluate(() => hasUnfinishedCloudWrite())).toBe(true);
  fake.hook = null;
  await flushQueue(page);
  await fullSync(page);
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:容量不足商事']);
  expect(await screenList(page)).toContain('R261009-002:容量不足商事');
});

test('a hand-typed order number without a hyphen is renumbered instead of blocking the queue', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'A12', DAY, '手入力番号商事')]);
  const page = await openApp(context);
  fake.db.orders.push(cloudOrder(3, 'B7', DAY, '他の端末の手入力商事'));
  await fillNewOrder(page, '同じ番号の商事');
  await page.locator('#orderNo').fill('B7');
  await saveButton(page).click();
  await expect.poll(() => cloudList(fake)).toContain('B7-001:同じ番号の商事');
  await expect.poll(() => queueLength(page)).toBe(0);
  expect(cloudList(fake)).toContain('B7:他の端末の手入力商事');
});

test('each queued change leaves the queue as soon as it is sent', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '二件目商事')]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'PATCH' ? { status: 503 } : null);
  await rowOf(page, '先の受注商事').locator('.checkbox-small').first().click();
  await rowOf(page, '二件目商事').locator('.checkbox-small').first().click();
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(2);
  const gate = makeGate();
  let patches = 0;
  fake.hook = async r => { if (r.method === 'PATCH' && ++patches === 2) await gate.wait; return null; };
  const flushing = flushQueue(page);
  await expect.poll(() => patches).toBe(2);
  expect(await queueLength(page)).toBe(1);   // 2件目の返事を待つ間に閉じても、1件目は送り直さない
  gate.open();
  await flushing;
  expect(await queueLength(page)).toBe(0);
});

// ---- 2027-01-01: CSV 取込で、読めない値を 0 円や文字化けのまま取り込まない ----
async function importOrdersCsv(page, content) {
  await page.locator('#csvImport').setInputFiles({ name: 'o.csv', mimeType: 'text/csv', buffer: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8') });
}
const storedOrders = page => page.evaluate(() => JSON.parse(localStorage.getItem('orders')).map(o => [o.orderNo, o.customerName, o.amountNet, o.amountGross].join(':')).sort());
async function bootForCsv(page, answer = () => true) {
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '取込テスト商事')]);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); if (answer(d.message())) await d.accept(); else await d.dismiss(); });
  await page.goto('/');
  return dialogs;
}

test('csv import reports unreadable numbers, negative amounts, repeated numbers and rows without a date instead of importing them', async ({ page }) => {
  const dialogs = await bootForCsv(page);
  await importOrdersCsv(page, [
    '受注番号,日付,顧客名,数量,金額(税別)',
    'R261009-001,2026-10-09,取込テスト商事,10,未定',
    'R261009-011,2026-10-09,全角商事,１０,"１２，０００"',
    'R261009-012,2026-10-09,マイナス商事,1,▲500',
    'R261009-013,2026-10-09,指数商事,1,1e3',
    'R261009-014,2026-10-09,重複商事,1,100',
    'R261009-014,2026-10-09,重複商事,1,200',
    'R261009-015,,日付なし商事,1,100',
    'R261009-016,2026/10/9,円記号商事,1,"￥3,000円"'
  ].join('\n'));
  await expect.poll(() => dialogs.join('\n')).toContain('インポートしました（2件）');
  expect(dialogs[0]).toContain('2行目: 金額(税別)「未定」が数字として読めません');
  expect(dialogs[0]).toContain('4行目: 金額(税別)「▲500」が数字として読めません');
  expect(dialogs[0]).toContain('5行目: 金額(税別)「1e3」が数字として読めません');
  expect(dialogs[0]).toContain('6行目: 受注番号 R261009-014 の行が2つ以上あります');
  expect(dialogs[0]).toContain('7行目: 受注番号 R261009-014 の行が2つ以上あります');
  expect(dialogs[0]).toContain('8行目: 新しい受注ですが、日付が空です');
  expect(await storedOrders(page)).toEqual([
    'R261009-001:取込テスト商事:1000:1100', 'R261009-011:全角商事:12000:13200', 'R261009-016:円記号商事:3000:3300'
  ]);
});

test('cancelling the csv problem list changes nothing', async ({ page }) => {
  const dialogs = await bootForCsv(page, m => !m.includes('取り込めない行が'));
  await importOrdersCsv(page, '受注番号,日付,顧客名,金額(税別)\nR261009-001,2026-10-09,取込テスト商事,未定\nR261009-020,2026-10-09,良い行商事,500\n');
  await expect.poll(() => dialogs.length).toBe(1);
  await sleep(200);
  expect(await storedOrders(page)).toEqual(['R261009-001:取込テスト商事:1000:1100']);
});

test('csv import reads Shift_JIS files and full-width brackets in the header', async ({ page }) => {
  const dialogs = await bootForCsv(page);
  await importOrdersCsv(page, Buffer.from('jvOSjZTUjYYsk/qVdCyM2otxlrwsi+CKeiiQxZXKKQ0KUjI2MTAwOS0wNTAsMjAyNi0xMC0wOSyVto6ag1KBW4Noj6SOliw1MDAwDQo=', 'base64'));
  await expect.poll(() => dialogs.join('\n')).toContain('インポートしました（1件）');
  await importOrdersCsv(page, '受注番号,日付,顧客名,金額（税別）\nR261009-051,2026-10-09,全角かっこ商事,7000\n');
  await expect.poll(() => dialogs.filter(d => d.includes('インポートしました')).length).toBe(2);
  expect(await storedOrders(page)).toEqual([
    'R261009-001:取込テスト商事:1000:1100', 'R261009-050:文字コード商事:5000:5500', 'R261009-051:全角かっこ商事:7000:7700'
  ]);
});

test('a csv that is not an order file is refused', async ({ page }) => {
  const dialogs = await bootForCsv(page);
  await importOrdersCsv(page, '顧客名,住所,電話番号\n別の表商事,札幌市,000-0000-0000\n');
  await expect.poll(() => dialogs.join('\n')).toContain('受注のCSVではないため');
  expect(await storedOrders(page)).toEqual(['R261009-001:取込テスト商事:1000:1100']);
});

test('csv import checks the latest cloud orders first, asks before changing one another device just added, and blocks closing while it sends', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const dialogs = [];
  const page = await openApp(context, dialogs);
  fake.db.orders.push(cloudOrder(80, 'R261009-080', DAY, '他の端末の受注商事', { instructions: '他の端末の備考' }));
  const gate = makeGate();
  fake.hook = async r => { if (r.method === 'PATCH') await gate.wait; return null; };
  await importOrdersCsv(page, '受注番号,日付,顧客名,金額(税別)\nR261009-080,2026-10-09,他の端末の受注商事,9000\n');
  await expect(page.locator('#csvImportProgress')).toContainText('0 / 1件');
  expect(await page.evaluate(() => hasUnfinishedCloudWrite())).toBe(true);
  gate.open();
  await expect.poll(() => dialogs.join('\n')).toContain('クラウドへの保存: 1件');
  expect(dialogs[0]).toContain('1 件は、登録済みの受注');
  await expect(page.locator('#csvImportProgress')).toHaveCount(0);
  expect(cloudList(fake, ['amount_net', 'amount_gross', 'instructions'])).toContain('R261009-080:他の端末の受注商事:9000:9900:他の端末の備考');
});

// ---- 2027-01-01: 画面の操作 ----
test('select-all picks only the rows that are visible and the header box follows the rows', async ({ page }) => {
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '見える商事'), localOrder('a2', 'R261009-002', DAY, '隠れる商事')]);
  await page.goto('/');
  await page.locator('#searchInput').fill('見える');
  await page.locator('#selectAll').check();
  expect(await page.evaluate(() => Array.from(document.querySelectorAll('#tableBody .order-checkbox:checked')).map(c => c.closest('tr').getAttribute('data-order-id')))).toEqual(['a1']);
  await page.locator('#searchInput').fill('');
  await expect(page.locator('#selectAll')).not.toBeChecked();
});

test('Escape closes only the suggestion list first, and asks before throwing away what was typed', async ({ page }) => {
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '候補商事')], { customers: [{ id: 'c1', name: '候補商事', address: '札幌市', tel: '' }] });
  const dialogs = [];
  let accept = false;
  page.on('dialog', async d => { dialogs.push(d.message()); if (accept) await d.accept(); else await d.dismiss(); });
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /新規受注/ }).click();
  await page.locator('#customerName').pressSequentially('候補');
  await expect(page.locator('.autocomplete-list.active, .autocomplete-items.active, #orderModal .active').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#orderModal')).toBeVisible();
  expect(dialogs).toEqual([]);
  await page.keyboard.press('Escape');
  await expect.poll(() => dialogs.length).toBe(1);
  await expect(page.locator('#orderModal')).toBeVisible();
  await expect(page.locator('#customerName')).toHaveValue('候補');
  accept = true;
  await page.keyboard.press('Escape');
  await expect(page.locator('#orderModal')).toBeHidden();
  // 何も入力していなければ、聞かずに閉じる
  await page.locator('.action-bar').getByRole('button', { name: /新規受注/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#orderModal')).toBeHidden();
  expect(dialogs.length).toBe(2);
});

test('choices already made in the order form survive a late master refresh', async ({ page }) => {
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '選択商事')]);
  await page.goto('/');
  await page.locator('#tableBody').getByRole('button', { name: '編集' }).click();
  await expect(page.locator('#driver')).toHaveValue('テスト運転手A');
  await page.evaluate(() => { driverMaster = ['別の運転手']; updateSelectOptions(); });
  await expect(page.locator('#driver')).toHaveValue('テスト運転手A');
  await expect(page.locator('#vehicle')).toHaveValue('テスト車両1');
});

test('the instruction-sheet mark shows on the list right after printing and the order can still be edited', async ({ page }) => {
  await installPrintCapture(page);
  const fake = createFakeSupabase({ orders: [first()] });
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useFakeCloud(page, fake);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  await page.locator('#tableBody .order-checkbox').first().check();
  await page.locator('.action-bar').getByRole('button', { name: /運行指示書/ }).click();
  await page.locator('#instructionSettingsModal .modal-footer .btn-primary').click();
  await expect.poll(() => fake.db.orders[0].instruction_sheet).toBe(true);
  await expect.poll(() => page.evaluate(() => orders[0].instructionSheet)).toBe(true);
  const html = await page.evaluate(() => window.__printWrites.map(w => w.html).join(''));
  expect(html).toMatch(/break-inside:\s*avoid/);
  await rowOf(page, '先の受注商事').getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill('印刷のあとに直した');
  await saveButton(page).click();
  await expect.poll(() => cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:印刷のあとに直した']);
  expect(dialogs.filter(d => d.includes('他の端末'))).toEqual([]);
});

test('adding a customer keeps the edits being typed in the customer list', async ({ page }) => {
  await useLocalOnly(page, [], { customers: [{ id: 'c1', name: '編集中商事', address: '元の住所', tel: '' }] });
  await page.goto('/');
  await page.locator('.action-bar').getByRole('button', { name: /顧客マスタ/ }).click();
  await page.locator('#customerMasterBody input[data-field="address"]').first().fill('直した住所');
  await page.evaluate(() => openAddCustomerModal());
  await page.locator('#newCustomerName').fill('追加商事');
  await page.locator('#customerAddModal .modal-footer .btn-primary').click();
  await expect(page.locator('#customerMasterBody tr')).toHaveCount(2);
  await expect(page.locator('#customerMasterBody input[data-field="address"]').first()).toHaveValue('直した住所');
  // まだ「保存」を押していない編集は、端末の控えには書かない
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('customerMaster')).map(c => c.name + ':' + c.address))).toEqual(['編集中商事:元の住所', '追加商事:']);
});

test('double-clicking save in a simple master registers a new item once', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [first()] });
  await useFakeCloud(page, fake);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  await page.evaluate(() => openDriverMaster());
  await page.locator('#simpleMasterInput').fill('二度押し運転手');
  await page.locator('#simpleMasterInput').press('Enter');
  await page.evaluate(() => { saveSimpleMaster(); saveSimpleMaster(); });
  await expect.poll(() => fake.db.simple_masters.filter(r => r.name === '二度押し運転手').length).toBe(1);
  await sleep(300);
  expect(fake.db.simple_masters.filter(r => r.name === '二度押し運転手').length).toBe(1);
});

// ---- 2027-01-01: 公開前の点検で見つかった点 ----
for (const how of ['Escape', '閉じる']) {
  test('closing the customer master without saving also drops the edits from the order form suggestions: ' + how, async ({ page }) => {
    await useLocalOnly(page, [], { customers: [{ id: 'c1', name: '候補商事', address: '元の住所 1\n2', tel: '000-0000-0001' }] });
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await page.goto('/');
    const open = () => page.locator('.action-bar').getByRole('button', { name: /顧客マスタ/ }).click();
    await open();
    await page.keyboard.press('Escape');
    await expect(page.locator('#customerMasterModal')).toBeHidden();
    expect(dialogs).toEqual([]);   // 何も変えていなければ、改行や空白のある住所でも確認は出ない
    await open();
    await page.locator('#customerMasterBody input[data-field="address"]').first().fill('捨てる住所');
    if (how === 'Escape') {
      await page.keyboard.press('Escape');
    } else {
      await page.evaluate(() => openAddCustomerModal());
      await page.locator('#newCustomerName').fill('追加商事');
      await page.locator('#customerAddModal .modal-footer .btn-primary').click();
      await expect(page.locator('#customerMasterBody tr')).toHaveCount(2);
      await page.evaluate(() => closeCustomerMaster());
    }
    await expect(page.locator('#customerMasterModal')).toBeHidden();
    expect(await page.evaluate(() => customerMaster[0].address)).toBe('元の住所 1\n2');
  });
}

test('closing a simple master without saving drops the added items', async ({ page }) => {
  await useLocalOnly(page, []);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await page.evaluate(() => openDriverMaster());
  await page.locator('#simpleMasterInput').fill('捨てる運転手');
  await page.locator('#simpleMasterInput').press('Enter');
  await page.keyboard.press('Escape');
  await expect(page.locator('#simpleMasterModal')).toBeHidden();
  expect(await page.evaluate(() => { updateSelectOptions(); return Array.from(document.getElementById('driver').options).map(o => o.value).includes('捨てる運転手'); })).toBe(false);
});

test('customer csv with unreadable address or phone headers asks before registering empty fields', async ({ page }) => {
  await useLocalOnly(page, [], { customers: [] });
  const dialogs = [];
  let accept = false;
  page.on('dialog', async d => { dialogs.push(d.message()); if (accept || d.type() === 'alert') await d.accept(); else await d.dismiss(); });
  await page.goto('/');
  const load = text => page.locator('#customerCsvImport').setInputFiles({ name: 'c.csv', mimeType: 'text/csv', buffer: Buffer.from(text) });
  await load('顧客名,所在地,TEL\n見出し違い商事,架空市1,000-0000-0000\n');
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain('所在地');
  expect(dialogs[0]).toContain('住所・電話番号は空のまま登録されます');
  await sleep(200);
  expect(await page.evaluate(() => customerMaster.length)).toBe(0);
  accept = true;
  await load('顧客名,電話番号\n電話だけ商事,000-0000-0009\n');
  await expect.poll(() => dialogs.join('\n')).toContain('追加: 1件');
  expect(await page.evaluate(() => customerMaster.map(c => [c.name, c.address, c.tel].join(':')))).toEqual(['電話だけ商事::000-0000-0009']);
});

test('a csv with one broken byte is not re-read as Shift_JIS, and only the broken row is refused', async ({ page }) => {
  const dialogs = await bootForCsv(page);
  const body = Buffer.from('order_no,date,customer_name,cargo,amount_net\nR261009-030,2026-10-09,無事な商事,玉ねぎ,1000\nR261009-031,2026-10-09,壊れた商事,玉ねぎ,2000\n,,,,\n');
  const at = body.indexOf(Buffer.from('壊')) + 1;
  await importOrdersCsv(page, Buffer.concat([body.subarray(0, at), body.subarray(at + 1)]));
  await expect.poll(() => dialogs.join('\n')).toContain('インポートしました（1件）');
  expect(dialogs[0]).toContain('取り込めない行が 1行あります');   // カンマだけの行は数えない
  expect(dialogs[0]).toContain('3行目: 文字が壊れていて読めない所があります');
  expect(await storedOrders(page)).toEqual(['R261009-001:取込テスト商事:1000:1100', 'R261009-030:無事な商事:1000:1100']);
});

test('csv import recalculates the gross only when the net amount changes', async ({ page }) => {
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await useLocalOnly(page, [
    localOrder('a1', 'R261009-001', DAY, '税込が古い商事', { amountNet: 12000, amountGross: 13200 }),
    localOrder('a2', 'R261009-002', DAY, '変えない商事', { amountNet: 5000, amountGross: 0 }),
    localOrder('a3', 'R261009-003', DAY, '両方直す商事', { amountNet: 1000, amountGross: 1100 })
  ]);
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  await page.goto('/');
  await importOrdersCsv(page, '受注番号,日付,顧客名,金額(税別),金額(税込)\n' +
    'R261009-001,2026-10-09,税込が古い商事,20000,13200\nR261009-002,2026-10-09,変えない商事,5000,\nR261009-003,2026-10-09,両方直す商事,3000,3299\n');
  await expect.poll(() => dialogs.join('\n')).toContain('インポートしました（3件）');
  expect(dialogs[0]).toContain('税別の金額が変わる 1 件は、税込も計算し直します');
  expect(await storedOrders(page)).toEqual(['R261009-001:税込が古い商事:20000:22000', 'R261009-002:変えない商事:5000:0', 'R261009-003:両方直す商事:3000:3299']);
});

test('saving with Ctrl+S right after typing the net amount also updates the gross', async ({ page }) => {
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '打ちかけ商事')]);
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await rowOf(page, '打ちかけ商事').getByRole('button', { name: '編集' }).click();
  await page.locator('#amountNet').fill('');
  await page.locator('#amountNet').pressSequentially('20000');
  await page.keyboard.press('Control+s');
  await expect(page.locator('#orderModal')).toBeHidden();
  expect(await storedOrders(page)).toEqual(['R261009-001:打ちかけ商事:20000:22000']);
});

test('clearing the header checkbox also clears rows hidden by a filter', async ({ page }) => {
  await useLocalOnly(page, [localOrder('a1', 'R261009-001', DAY, '隠れる商事'), localOrder('a2', 'R261009-002', DAY, '見える商事')]);
  await freezeDate(page, DAY + 'T10:00:00+09:00');
  await page.goto('/');
  await rowOf(page, '隠れる商事').locator('.order-checkbox').check();
  await page.locator('#searchInput').fill('見える');
  await expect(rowOf(page, '隠れる商事')).toBeHidden();
  await page.locator('#selectAll').check();
  await page.locator('#selectAll').uncheck();
  expect(await page.evaluate(() => document.querySelectorAll('.order-checkbox:checked').length)).toBe(0);
});

// ---- 受注は番号でなく id で見分ける（番号は、他の端末の同時登録・別のタブ・削除後の使い回しで重なる） ----
const clickCheck = (page, name) => rowOf(page, name).locator('.checkbox-small').first().click();   // 請求済
const clickDelete = (page, name) => rowOf(page, name).getByRole('button', { name: '削除' }).click();
const wrongOne = () => cloudOrder(2, 'R261009-002', DAY, '間違い商事');
const otherDevice = (id, no, name, extra = {}) => cloudOrder(id, no, DAY, name, { updated_at: '2026-10-08T00:00:00+00:00', ...extra });
async function settle(page) { await flushQueue(page); await sleep(400); await flushQueue(page); await fullSync(page); }
async function editNote(page, name, note) {
  await rowOf(page, name).getByRole('button', { name: '編集' }).click();
  await page.locator('#instructions').fill(note);
  await saveButton(page).click();
  await expect(page.locator('#orderModal')).toBeHidden({ timeout: 10000 });
}

test('a refused new order never hides, replaces or deletes another device order with the same number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'POST' ? { status: 400 } : null);
  await saveNew(page, '断られた商事');
  await expect.poll(() => queueLength(page)).toBe(1);
  await flushQueue(page);
  fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
  await fullSync(page);
  const both = ['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-002:断られた商事'];
  expect(await screenList(page)).toEqual(both);
  await clickCheck(page, '他の端末の受注商事');
  await expect.poll(() => cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:false', 'R261009-002:他の端末の受注商事:true']);
  await fullSync(page);
  expect(await screenList(page)).toEqual(both);
  await clickDelete(page, '断られた商事');
  await settle(page);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事']);
  expect(await screenList(page)).toEqual(['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事']);
});

test('a check made while a new order is being renumbered is not sent twice by another tab', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context), b = await openApp(context);
  fake.db.orders.push(otherDevice(2, 'R261009-002', '他の端末の受注商事'));
  fake.hook = async () => { await sleep(400); return null; };
  await saveNew(a, '今入れた商事');
  await sleep(250);
  await clickCheck(a, '今入れた商事');
  await sleep(100);
  await flushQueue(b);
  await sleep(2500);
  fake.hook = null;
  await settle(a);
  expect(cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:false', 'R261009-002:他の端末の受注商事:false', 'R261009-003:今入れた商事:true']);
});

test('opening a second tab while a new order is being renumbered does not register it twice', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context);
  fake.db.orders.push(otherDevice(2, 'R261009-002', '他の端末の受注商事'));
  const gateA = makeGate(), gateB = makeGate();
  let lists = 0;
  fake.hook = async r => {
    if (r.method === 'GET' && r.url.includes('like.')) { lists++; await (lists === 1 ? gateA : gateB).wait; }
    return null;
  };
  await saveNew(a, '今入れた商事');
  await expect.poll(() => lists).toBe(1);
  const b = await openApp(context);
  const sending = flushQueue(b);
  await sleep(400);
  gateA.open();
  await sleep(600);
  gateB.open();
  await sending;
  await settle(a);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:今入れた商事']);
});

for (const kind of ['番号変更の知らせ', '削除の確認']) {
  test('closing a dialog left open in a background tab keeps what the front tab has queued: ' + kind, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first(), cloudOrder(3, 'R261009-003', DAY, '既存商事')]);
    const a = await openApp(context);
    const b = await context.newPage();
    await freezeDate(b, DAY + 'T10:00:00+09:00');
    let held = null;
    b.on('dialog', d => { held = d; });
    await b.goto('/');
    await b.waitForFunction(() => cloudReadSucceeded === true);
    if (kind === '削除の確認') {
      await b.evaluate(() => { setTimeout(() => deleteOrder(orders.find(o => o.customerName === '既存商事').id), 0); });
    } else {
      fake.db.orders.push(otherDevice(40, 'R261009-004', '他の端末の受注商事'));
      await fillNewOrder(b, '裏で入れた商事');
      await b.evaluate(() => { setTimeout(() => saveOrder(), 0); });
    }
    await expect.poll(() => !!held, { timeout: 10000 }).toBe(true);
    fake.hook = async r => (r.method === 'GET' ? null : 'abort');
    await saveNew(a, '表で入れた商事');
    await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
    await clickCheck(a, '先の受注商事');
    await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(2);
    await held.accept();
    await sleep(1000);
    fake.hook = null;
    // 裏のタブが先に送り始めていることがあるので、送信待ちが空になるまで待つ
    await expect.poll(async () => { await flushQueue(a); return queueLength(a); }, { timeout: 15000 }).toBe(0);
    await fullSync(a);
    const list = cloudList(fake, ['invoice_sent']);
    expect(list).toContain('R261009-001:先の受注商事:true');
    expect(list.filter(x => x.includes('表で入れた商事'))).toHaveLength(1);
    if (kind !== '削除の確認') expect(list.filter(x => x.includes('裏で入れた商事'))).toHaveLength(1);
  });
}

for (const action of ['チェック', '削除']) {
  test('an insert the previous version queued with another device id never touches that order: ' + action, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first(), otherDevice(2, 'R261009-002', '他の端末の受注商事')]);
    // 前の版が端末に残した形: 追加待ちと一覧の控えの両方に、同じ番号の他の端末の受注の id（2）が付いている
    await context.addInitScript(({ mine }) => {
      if (localStorage.getItem('__seeded')) return;
      localStorage.setItem('__seeded', '1');
      localStorage.setItem('orders', JSON.stringify([mine]));
      localStorage.setItem('cloudSyncQueue', JSON.stringify([{ op: 'upsert', payload: { ...mine, _insertOnly: true }, qid: 'old-1', ts: 1 }]));
    }, { mine: localOrder(2, 'R261009-002', DAY, '前の版の新規商事') });
    const page = await openApp(context);
    await expect.poll(() => cloudList(fake).length).toBe(3);
    if (action === 'チェック') await clickCheck(page, '前の版の新規商事'); else await clickDelete(page, '前の版の新規商事');
    await sleep(400);
    await settle(page);
    const other = 'R261009-002:他の端末の受注商事:false';
    expect(cloudList(fake, ['invoice_sent']).slice(1)).toEqual(action === 'チェック' ? [other, 'R261009-003:前の版の新規商事:true'] : [other]);
  });
}

for (const queued of [false, true]) {
  test('a delayed edit never overwrites an order re-entered under the same number' + (queued ? ' (from the queue)' : ''), async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first(), wrongOne()]);
    const page = await openApp(context);
    const gate = makeGate();
    let patches = 0, sending = null;
    const holdFirst = async r => { if (r.method === 'PATCH' && patches++ === 0) await gate.wait; return null; };
    if (queued) fake.hook = async r => (r.method === 'PATCH' ? { status: 503 } : null); else fake.hook = holdFirst;
    await editNote(page, '間違い商事', '直した');
    if (queued) {
      await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
      fake.hook = holdFirst;
      sending = flushQueue(page);
      await sleep(150);
    }
    await clickDelete(page, '間違い商事');
    await sleep(200);
    await saveNew(page, '正しい商事');
    await sleep(300);
    gate.open();
    if (sending) await sending;
    await sleep(600);
    await settle(page);
    expect(cloudList(fake, ['instructions']).map(x => x.replace(/^R261009-\d+:/, ''))).toEqual(['先の受注商事:', '正しい商事:']);
    expect((await screenList(page)).map(x => x.split(':')[1])).toEqual(['先の受注商事', '正しい商事']);
  });
}

test('an order deleted while its edit is being retried does not come back', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), wrongOne()]);
  const page = await openApp(context);
  let patches = 0;
  fake.hook = async r => (r.method === 'PATCH' && patches++ === 0 ? { status: 503 } : null);
  await editNote(page, '間違い商事', '直した');
  await clickDelete(page, '間違い商事');
  await sleep(1500);
  await settle(page);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事']);
  expect(await screenList(page)).toEqual(['R261009-001:先の受注商事']);
});

test('a check or an offline edit on a stale row never lands on the order another device re-entered under its number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), wrongOne()]);
  const page = await openApp(context);
  const reenter = () => { fake.db.orders = fake.db.orders.filter(o => o.customer_name !== '間違い商事').concat(otherDevice(9, 'R261009-002', '入れ直した商事', { instructions: '大事な受注' })); };
  reenter();
  await clickCheck(page, '間違い商事');
  await sleep(400);
  expect(cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:false', 'R261009-002:入れ直した商事:false']);
  fake.hook = async () => 'abort';
  await editNote(page, '間違い商事', '直した');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  fake.hook = null;
  await settle(page);
  // 編集した内容は失わず、新しい番号の受注として残す
  expect(cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:', 'R261009-002:入れ直した商事:大事な受注', 'R261009-003:間違い商事:直した']);
});

test('a new order whose reply was lost is not registered twice even if another device has already ticked it', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  let posts = 0;
  fake.hook = async r => (r.method === 'GET' ? null : r.method === 'POST' && posts++ === 0 ? { lose: true } : 'abort');
  await saveNew(page, '返事なし商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  Object.assign(fake.db.orders.find(r => r.customer_name === '返事なし商事'), { invoice_sent: true, updated_at: fake.now() });
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:false', 'R261009-002:返事なし商事:true']);
  expect(await page.evaluate(() => orders.map(o => o.invoiceSent))).toEqual([false, true]);
});

test('a new order deleted after its reply was lost does not come back', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  let posts = 0;
  fake.hook = async r => (r.method === 'GET' ? null : r.method === 'POST' && posts++ === 0 ? { lose: true } : r.method === 'DELETE' ? null : 'abort');
  await saveNew(page, '返事なし商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  await clickDelete(page, '返事なし商事');
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事']);
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事']);
  expect(await screenList(page)).toEqual(['R261009-001:先の受注商事']);
});

test('a tab that ran out of storage does not wipe what another tab has queued', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context), b = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await a.evaluate(() => {
    const original = Storage.prototype.setItem;
    window.__full = true;
    Storage.prototype.setItem = function(k, v) { if (window.__full && k === 'cloudSyncQueue') throw new DOMException('quota', 'QuotaExceededError'); return original.call(this, k, v); };
  });
  await clickCheck(a, '先の受注商事');
  await sleep(2000);
  await a.evaluate(() => { window.__full = false; });
  await saveNew(b, 'タブBの商事');
  await expect.poll(() => queueLength(b), { timeout: 10000 }).toBe(1);
  fake.hook = async r => (r.method === 'POST' ? 'abort' : null);
  await flushQueue(a);
  await sleep(300);
  fake.hook = null;
  await settle(b);
  expect(cloudList(fake, ['invoice_sent'])).toEqual(['R261009-001:先の受注商事:true', 'R261009-002:タブBの商事:false']);
});

// ---- 前の送信が届いていたかもしれない受注・確かめられなかった削除・別のタブの編集（公開前の最終点検で見つかった分） ----
// 新規を保存したが、届いたあとに返事だけが失われて送信待ちになった状態
async function saveNewButLoseReply(page, fake, name) {
  let posts = 0;
  fake.hook = async r => (r.method === 'GET' ? null : r.method === 'POST' && posts++ === 0 ? { lose: true } : 'abort');
  await saveNew(page, name);
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
}
const queueOps = page => page.evaluate(() => JSON.parse(localStorage.getItem('cloudSyncQueue') || '[]').map(i => i.op + (i.held ? ':' + i.heldStatus : '')));

for (const choice of ['同じ受注', '別の受注', 'あとで決める']) {
  test('a new order that may have landed and then been edited elsewhere is held until the user decides: ' + choice, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const dialogs = [];
    const answer = m => (/別の受注なら「OK」/.test(m) ? choice === '別の受注' : /この端末の分を一覧から外しますか/.test(m) ? choice === '同じ受注' : true);
    const page = await openApp(context, dialogs, answer);
    await saveNewButLoseReply(page, fake, '返事なし商事');
    Object.assign(fake.db.orders.find(r => r.customer_name === '返事なし商事'), { amount_net: 50000, amount_gross: 55000, updated_at: fake.now() });
    fake.hook = null;
    await settle(page);
    const landed = ['R261009-001:先の受注商事:1000', 'R261009-002:返事なし商事:50000'];
    expect(cloudList(fake, ['amount_net'])).toEqual(landed);   // 自動では2件目を作らない・上書きもしない
    expect(await queueOps(page)).toEqual(['upsert:maybeLanded']);
    expect(dialogs.filter(m => /同じ番号・同じ顧客の受注/.test(m))).toHaveLength(1);
    expect(await screenList(page)).toEqual(['R261009-001:先の受注商事', 'R261009-002:返事なし商事', 'R261009-002:返事なし商事']);
    await page.locator('#cloudStatus').click();
    await sleep(600);
    await settle(page);
    if (choice === '同じ受注') {
      expect(cloudList(fake, ['amount_net'])).toEqual(landed);
      expect(await queueOps(page)).toEqual([]);
      expect(await screenList(page)).toEqual(['R261009-001:先の受注商事', 'R261009-002:返事なし商事']);
    } else if (choice === '別の受注') {
      expect(cloudList(fake, ['amount_net'])).toEqual([...landed, 'R261009-003:返事なし商事:0']);
      expect(await queueOps(page)).toEqual([]);
    } else {
      expect(cloudList(fake, ['amount_net'])).toEqual(landed);
      expect(await queueOps(page)).toEqual(['upsert:maybeLanded']);
    }
  });
}

test('an order resent after the page was cut off is announced, because it may have been deleted elsewhere', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  const gate = makeGate();
  fake.hook = async r => { if (r.method === 'POST') { await gate.wait; return 'abort'; } return null; };
  await saveNew(page, '閉じた商事');
  await page.close();
  gate.open();
  fake.hook = null;
  const dialogs = [];
  await openApp(context, dialogs);
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:閉じた商事']);
  await expect.poll(() => dialogs.filter(m => /送信の途中で画面が閉じられた受注を登録しました/.test(m) && /閉じた商事/.test(m)).length).toBe(1);
});

for (const how of ['圏外で削除', '確かめる通信だけ失敗']) {
  test('deleting a new order that may have landed tells the user once the cloud can be checked: ' + how, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const dialogs = [];
    const page = await openApp(context, dialogs);
    await saveNewButLoseReply(page, fake, '返事なし商事');
    if (how === '圏外で削除') await context.setOffline(true); else fake.hook = async () => 'abort';
    await clickDelete(page, '返事なし商事');
    await expect.poll(() => queueOps(page), { timeout: 10000 }).toEqual(['deleteIfLanded']);
    fake.hook = null;
    await context.setOffline(false);
    await settle(page);
    // 同じ内容で入れ直した受注かもしれないので、自動では消さずに知らせる
    expect(dialogs.filter(m => /前に消した受注と同じ内容の受注が、クラウドにあります/.test(m) && /R261009-002/.test(m))).toHaveLength(1);
    expect(await screenList(page)).toEqual(['R261009-001:先の受注商事', 'R261009-002:返事なし商事']);
    expect(await queueOps(page)).toEqual([]);
    await clickDelete(page, '返事なし商事');
    await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事']);
    await settle(page);
    expect(await screenList(page)).toEqual(['R261009-001:先の受注商事']);
  });
}

for (const where of ['同じ端末', '別の端末']) {
  test('an order entered again after an unsent one was deleted is never removed: ' + where, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const page = await openApp(context);
    let body = null;
    fake.hook = async r => { if (r.method === 'POST') body = r.body; return 'abort'; };
    await saveNew(page, '入れ直す商事');
    await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
    await clickDelete(page, '入れ直す商事');
    await expect.poll(() => queueOps(page), { timeout: 10000 }).toEqual(['deleteIfLanded']);
    fake.hook = null;
    // つながってから、同じ内容の受注が同じ番号で登録された
    if (where === '同じ端末') await saveNew(page, '入れ直す商事');
    else fake.db.orders.push({ ...cloudOrder(50, 'R261009-002', DAY, '入れ直す商事', { updated_at: '2026-10-08T00:00:00+00:00' }), ...body });
    await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:入れ直す商事']);
    await settle(page);
    await settle(page);
    expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:入れ直す商事']);
    expect(await screenList(page)).toEqual(['R261009-001:先の受注商事', 'R261009-002:入れ直す商事']);
  });
}

test('the check after deleting a new order never removes another device order with the same number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await saveNew(page, '消す商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  fake.hook = async () => 'abort';
  await clickDelete(page, '消す商事');
  await expect.poll(() => queueOps(page), { timeout: 10000 }).toEqual(['deleteIfLanded']);
  fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事']);
  expect(await queueOps(page)).toEqual([]);
});

test('a check on an unsent order in one tab keeps the amount another tab has just entered', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : { status: 503 });
  await saveNew(a, '未送信商事');
  await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
  const b = await openApp(context);
  await rowOf(b, '未送信商事').getByRole('button', { name: '編集' }).click();
  await b.locator('#amountNet').fill('50000');
  await b.locator('#instructions').fill('タブBの備考');
  await saveButton(b).click();
  await expect(b.locator('#orderModal')).toBeHidden();
  await fullSync(a);
  expect(await a.evaluate(() => orders.find(o => o.customerName === '未送信商事').amountNet)).toBe(50000);
  await clickCheck(a, '未送信商事');
  await sleep(300);
  fake.hook = null;
  await expect.poll(async () => { await flushQueue(a); return queueLength(a); }, { timeout: 15000 }).toBe(0);
  expect(cloudList(fake, ['amount_net', 'instructions', 'invoice_sent'])).toEqual(['R261009-001:先の受注商事:1000::false', 'R261009-002:未送信商事:50000:タブBの備考:true']);
});

for (const how of ['請求済', '編集']) {
  test('another tab working on an order that is being renumbered does not register it twice: ' + how, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const a = await openApp(context);
    const gate = makeGate();
    const posted = [];
    fake.hook = async r => (r.method === 'GET' ? null : 'abort');
    await saveNew(a, '振り直し商事');
    await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
    const b = await openApp(context);
    await expect(rowOf(b, '振り直し商事')).toHaveCount(1);
    // タブBが開いた直後の送信を終えるまで待つ（Bが自分で番号を振り直すと、番号の食い違いが起きない）
    await expect.poll(() => b.evaluate(async () => (await navigator.locks.query()).held.length), { timeout: 10000 }).toBe(0);
    fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
    fake.hook = async r => { if (r.method === 'POST') { posted.push(r.body.order_no); if (posted.length === 2) await gate.wait; } return null; };
    await expect.poll(async () => { a.evaluate(() => { flushCloudQueue(); }).catch(() => {}); return posted.length; }, { timeout: 15000 }).toBe(2);
    if (how === '請求済') await clickCheck(b, '振り直し商事'); else await editNote(b, '振り直し商事', '直した');
    await sleep(300);
    gate.open();
    await sleep(600);
    await settle(b);
    await settle(a);
    expect(cloudList(fake, ['invoice_sent', 'instructions'])).toEqual([
      'R261009-001:先の受注商事:false:', 'R261009-002:他の端末の受注商事:false:',
      'R261009-003:振り直し商事:' + (how === '請求済') + ':' + (how === '編集' ? '直した' : '')
    ]);
  });
}

test('a new order deleted in another tab disappears here and its reused number is never touched', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : { status: 503 });
  await saveNew(a, '間違い商事');
  await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
  const b = await openApp(context);
  await expect(rowOf(b, '間違い商事')).toHaveCount(1);
  const goneId = await b.evaluate(() => orders.find(o => o.customerName === '間違い商事').id);
  fake.hook = null;
  await clickDelete(a, '間違い商事');
  await expect(rowOf(b, '間違い商事')).toHaveCount(0);
  await saveNew(a, '正しい商事');
  await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:正しい商事']);
  // 一覧から外れる前に押した場合も、番号あてに送らない
  await b.evaluate(async id => {
    const stale = { id, orderNo: 'R261009-002', customerName: '間違い商事' };
    orders.push(stale);
    await cloudUpdateOrder(id, { invoiceSent: true });
    await cloudBatchUpdate([id], { instructionSheet: true });
    await deleteOrderFromCloud(stale);
  }, goneId);
  await settle(b);
  expect(cloudList(fake, ['invoice_sent', 'instruction_sheet'])).toEqual(['R261009-001:先の受注商事:false:false', 'R261009-002:正しい商事:false:false']);
});

test('merging fetched orders does not re-read the stored queue for every order', async ({ context }) => {
  const fake = await prepareHookedCloud(context, Array.from({ length: 300 }, (_, i) => cloudOrder(i + 1, 'R260901-' + String(i + 1).padStart(3, '0'), '2026-09-01', '商事' + i, i === 0 ? { updated_at: '2026-10-02T00:00:00+00:00' } : {})));
  const page = await openApp(context);
  const reads = await page.evaluate(() => {
    const queue = [];
    for (let i = 0; i < 100; i++) {
      const o = { ...orders[0], id: generateLocalId(), orderNo: 'R261009-' + String(i + 1).padStart(3, '0'), customerName: '取込' + i, updatedAt: null };
      orders.push(o);
      queue.push({ op: 'upsert', payload: o, qid: 'q' + i, createdAt: 1 });
    }
    localStorage.setItem('cloudSyncQueue', JSON.stringify(queue));
    const rows = orders.slice(0, 300).map(o => ({ ...serializeOrderForCloud(o), updated_at: o.updatedAt }));
    const original = Storage.prototype.getItem;
    let count = 0;
    Storage.prototype.getItem = function(k) { count++; return original.call(this, k); };
    applyFetchedOrders(rows, 0);
    Storage.prototype.getItem = original;
    localStorage.removeItem('cloudSyncQueue');
    return { count, shown: orders.length };
  });
  expect(reads.shown).toBe(400);
  expect(reads.count).toBeLessThan(200);   // 以前は1件ごとに読み直していた（3万回以上。受注1,800件では画面が1分以上固まる）
});

test('a reply whose body never arrives does not block later changes to the same order', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  await context.addInitScript(() => {
    const realTimeout = window.setTimeout;
    window.setTimeout = (f, t, ...a) => realTimeout(f, (t || 0) * 0.05, ...a);
    const realFetch = window.fetch.bind(window);
    window.__stall = false;
    window.fetch = async (u, o = {}) => {
      const res = await realFetch(u, o);
      if (!window.__stall || o.method !== 'PATCH') return res;
      window.__stall = false;
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('[{'));
        if (o.signal) o.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      } }), { status: 200 });
    };
  });
  const page = await openApp(context);
  await page.evaluate(() => { window.__stall = true; });
  await clickCheck(page, '先の受注商事');
  await rowOf(page, '先の受注商事').locator('.checkbox-small').nth(1).click();   // 入金済
  await expect.poll(() => cloudList(fake, ['invoice_sent', 'payment_received']), { timeout: 10000 }).toEqual(['R261009-001:先の受注商事:true:true']);
});

test('an unreadable reply to an edit, or a changed order number, never registers the order a second time', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '直す商事')]);
  const page = await openApp(context);
  await page.evaluate(() => {
    const realFetch = window.fetch.bind(window);
    window.__broken = 1;
    window.fetch = async (u, o = {}) => { const res = await realFetch(u, o); return o.method === 'PATCH' && window.__broken-- > 0 ? new Response('<html>', { status: 200 }) : res; };
  });
  await editNote(page, '直す商事', '直した');
  await settle(page);
  expect(cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:', 'R261009-002:直す商事:直した']);
  // 番号だけが変わった行への編集は、入れ直さずに「未保存」として残す
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await editNote(page, '直す商事', 'もう一度直した');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  fake.db.orders.find(r => r.id === 2).order_no = 'R261009-009';
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-009:直す商事']);
  expect(await page.evaluate(() => getCloudSyncFailures().length)).toBe(1);
});

test('when the connection drops during a csv import, the remaining rows wait in the queue instead of being lost', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  let posts = 0;
  fake.hook = async r => (r.method !== 'GET' && ++posts > 3 ? 'abort' : null);
  await importOrdersCsv(page, '受注番号,日付,顧客名\n' + Array.from({ length: 12 }, (_, i) => `,2026-10-09,取込商事${String(i + 1).padStart(2, '0')}`).join('\n'));
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(9);
  await expect(page.locator('#csvImportProgress')).toHaveCount(0);
  await page.close();
  fake.hook = null;
  const again = await openApp(context);
  await expect.poll(async () => { await flushQueue(again); return queueLength(again); }, { timeout: 15000 }).toBe(0);
  expect(cloudList(fake).filter(x => x.includes('取込商事')).map(x => x.split(':')[1])).toEqual(Array.from({ length: 12 }, (_, i) => `取込商事${String(i + 1).padStart(2, '0')}`));
});

// ---- 編集の保存は、変えた欄だけを送る ----
async function editFields(page, name, fields) {
  await rowOf(page, name).getByRole('button', { name: '編集' }).click();
  for (const [id, value] of Object.entries(fields)) await page.locator('#' + id).fill(value);
  await saveButton(page).click();
  await expect(page.locator('#orderModal')).toBeHidden({ timeout: 10000 });
}
const keptFields = ['amount_net', 'amount_gross', 'instructions', 'invoice_sent'];

for (const when of ['電波待ちの間', '送り直しの間']) {
  test('a note edited here does not undo the amount and invoice check another device enters meanwhile: ' + when, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const page = await openApp(context);
    let patches = 0;
    fake.hook = async r => (r.method !== 'PATCH' ? null : ++patches === 1 || when === '電波待ちの間' ? 'abort' : null);
    await editFields(page, '先の受注商事', { instructions: '備考だけ直した' });
    await expect.poll(() => patches).toBeGreaterThan(0);
    Object.assign(fake.db.orders[0], { amount_net: 50000, amount_gross: 55000, invoice_sent: true, updated_at: fake.now() });
    if (when === '電波待ちの間') {
      await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
      await fullSync(page);
      expect(await page.evaluate(() => [orders[0].amountNet, orders[0].instructions, orders[0].invoiceSent])).toEqual([50000, '備考だけ直した', true]);
      fake.hook = null;
    } else {
      await expect.poll(() => fake.db.orders[0].instructions, { timeout: 10000 }).toBe('備考だけ直した');
    }
    await settle(page);
    expect(cloudList(fake, keptFields)).toEqual(['R261009-001:先の受注商事:50000:55000:備考だけ直した:true']);
  });
}

test('offline edits and checks made in two tabs on the same order are all kept', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context), b = await openApp(context);
  fake.hook = async () => 'abort';
  await clickCheck(a, '先の受注商事');
  await expect.poll(() => queueLength(a), { timeout: 10000 }).toBe(1);
  await editFields(a, '先の受注商事', { amountNet: '50000' });
  await sleep(300);
  await editFields(b, '先の受注商事', { instructions: 'タブBの備考' });
  await sleep(3500);
  fake.hook = null;
  await expect.poll(async () => { await flushQueue(a); await flushQueue(b); return queueLength(a); }, { timeout: 15000 }).toBe(0);
  await settle(b);
  expect(cloudList(fake, keptFields)).toEqual(['R261009-001:先の受注商事:50000:55000:タブBの備考:true']);
});

test('quantity, unit price and amounts are always sent together, and a save without changes sends nothing', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  const bodies = [];
  fake.hook = async r => { if (r.method !== 'GET') bodies.push(r.body); return null; };
  await editFields(page, '先の受注商事', { amountNet: '50000' });
  await expect.poll(() => bodies.length).toBe(1);
  expect(Object.keys(bodies[0]).sort()).toEqual(['amount_gross', 'amount_net', 'order_no', 'quantity', 'unit', 'unit_price']);
  await editFields(page, '先の受注商事', {});
  await sleep(500);
  expect(bodies).toHaveLength(1);
  expect(cloudList(fake, keptFields)).toEqual(['R261009-001:先の受注商事:50000:55000::false']);
});

test('a csv that does not mention the invoice check keeps a check another device makes during the import', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '取込商事')]);
  const page = await openApp(context);
  fake.hook = async r => {
    if (r.method === 'PATCH' && r.url.includes('R261009-001')) Object.assign(fake.db.orders[1], { invoice_sent: true, updated_at: fake.now() });
    return null;
  };
  await importOrdersCsv(page, '受注番号,備考\nR261009-001,取込1\nR261009-002,取込2');
  await expect.poll(() => cloudList(fake, ['instructions', 'invoice_sent'])).toEqual(['R261009-001:先の受注商事:取込1:false', 'R261009-002:取込商事:取込2:true']);
});

for (const action of ['チェック', '編集', '印刷']) {
  test('deleting a new order while it is being sent keeps the waiting change on another device order with the same number: ' + action, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const page = await openApp(context);
    const gate = makeGate();
    let posts = 0;
    fake.hook = async r => {
      if (r.method === 'POST') { posts++; await gate.wait; }
      return r.method === 'GET' ? null : 'abort';
    };
    await saveNew(page, '消す商事');
    await expect.poll(() => posts).toBe(1);
    fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
    await fullSync(page);
    await expect(rowOf(page, '他の端末の受注商事')).toHaveCount(1);
    if (action === 'チェック') await clickCheck(page, '他の端末の受注商事');
    if (action === '編集') await editNote(page, '他の端末の受注商事', '直した');
    if (action === '印刷') {
      await page.evaluate(() => {
        const o = orders.find(x => x.customerName === '他の端末の受注商事');
        o.instructionSheet = true;
        enqueueCloudOp('batchUpdate', { orderNos: [o.orderNo], localIds: [o.id], patch: { instructionSheet: true } });
      });
    }
    await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
    await clickDelete(page, '消す商事');
    await expect(rowOf(page, '消す商事')).toHaveCount(0);
    gate.open();
    await expect.poll(() => page.evaluate(() => cloudInsertsInFlight.size), { timeout: 15000 }).toBe(0);
    await sleep(500);
    fake.hook = null;
    await settle(page);
    expect(cloudList(fake, ['instructions', 'invoice_sent', 'instruction_sheet'])).toEqual([
      'R261009-001:先の受注商事::false:false',
      'R261009-002:他の端末の受注商事:' + (action === '編集' ? '直した' : '') + ':' + (action === 'チェック') + ':' + (action === '印刷')
    ]);
    expect(await queueOps(page)).toEqual([]);
  });
}

test('two tabs recording sent orders at the same moment do not erase each other record', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context), b = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await saveNew(b, 'タブBの商事');
  await expect.poll(() => queueLength(b), { timeout: 10000 }).toBe(1);
  // タブBには、このあとのタブAの書き込みがまだ見えていない（ブラウザは別のタブの書き込みを少し遅れて伝える）
  await b.evaluate(() => {
    const snapshot = Object.assign({}, localStorage), real = Storage.prototype.getItem;
    Storage.prototype.getItem = function (k) { return k.indexOf('cloudSentInsert') === 0 ? (k in snapshot ? snapshot[k] : null) : real.call(this, k); };
    window.__catchUp = () => { Storage.prototype.getItem = real; };
  });
  fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
  fake.hook = null;
  const expected = ['R261009-001:先の受注商事', 'R261009-002:他の端末の受注商事', 'R261009-003:タブBの商事'];
  await flushQueue(a);   // タブAが番号を振り直して届ける
  await expect.poll(() => cloudList(fake)).toEqual(expected);
  await b.evaluate(() => { saveInsertMark('tmp-別の受注', { sigs: [] }); window.__catchUp(); });
  await b.evaluate(() => requeueUnfinishedInserts());
  await settle(b);
  expect(cloudList(fake)).toEqual(expected);
  expect(await screenList(b)).toEqual(expected);
});

for (const action of ['請求済', '削除']) {
  test('a change made while an already landed order still waits as a new order is not overwritten by it: ' + action, async ({ context }) => {
    const fake = await prepareHookedCloud(context, [first()]);
    const page = await openApp(context);
    await saveNew(page, '届いた商事');
    await expect.poll(() => cloudList(fake)).toEqual(['R261009-001:先の受注商事', 'R261009-002:届いた商事']);
    await expect.poll(() => page.evaluate(() => /^\d+$/.test(String(orders.find(o => o.customerName === '届いた商事').id)))).toBe(true);
    await page.evaluate(() => {
      const tempId = Object.keys(getSentInsertSignatures()).pop();
      const order = orders.find(o => o.customerName === '届いた商事');
      enqueueCloudOp('upsert', { ...order, id: tempId, instructions: '送信中に書いた備考', _insertOnly: true });
    });
    if (action === '請求済') await clickCheck(page, '届いた商事'); else await clickDelete(page, '届いた商事');
    await sleep(500);
    await settle(page);
    expect(cloudList(fake, ['instructions', 'invoice_sent']).slice(1)).toEqual(action === '削除' ? [] : ['R261009-002:届いた商事:送信中に書いた備考:true']);
    expect(await queueLength(page)).toBe(0);
  });
}

test('a csv import that loses the connection never sends an unsent new order to another device row with the same number', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await saveNew(page, '未送信の商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  await importOrdersCsv(page, '受注番号,備考\nR261009-001,取込1\nR261009-002,取込2');
  await expect.poll(() => page.evaluate(() => csvImportRunning), { timeout: 15000 }).toBe(false);
  fake.db.orders.push(otherDevice(50, 'R261009-002', '他の端末の受注商事'));
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:取込1', 'R261009-002:他の端末の受注商事:', 'R261009-003:未送信の商事:取込2']);
  expect(await queueLength(page)).toBe(0);
});

test('a csv with only the net amount never mixes amounts with the ones another device enters during the import', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => {
    if (r.method === 'PATCH') Object.assign(fake.db.orders[0], { unit_price: 5000, amount_net: 50000, amount_gross: 55000, updated_at: fake.now() });
    return null;
  };
  await importOrdersCsv(page, '受注番号,金額(税別),備考\nR261009-001,1000,取込');
  await expect.poll(() => cloudList(fake, ['instructions'])).toEqual(['R261009-001:先の受注商事:取込']);
  expect(cloudList(fake, ['amount_net', 'amount_gross'])).toEqual(['R261009-001:先の受注商事:1000:1100']);
});

test('a csv row without values sends nothing when the import loses the connection', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first(), cloudOrder(2, 'R261009-002', DAY, '空欄の商事')]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await importOrdersCsv(page, '受注番号,備考\nR261009-001,取込1\nR261009-002,');
  await expect.poll(() => page.evaluate(() => csvImportRunning), { timeout: 15000 }).toBe(false);
  await expect.poll(() => queueLength(page)).toBeGreaterThan(0);
  Object.assign(fake.db.orders[1], { amount_net: 50000, amount_gross: 55000, invoice_sent: true, updated_at: fake.now() });
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake, keptFields)).toEqual(['R261009-001:先の受注商事:1000:1100:取込1:false', 'R261009-002:空欄の商事:50000:55000::true']);
});

test('a change made while an unsent order from a cut-off csv import is being sent is kept', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const page = await openApp(context);
  fake.hook = async r => (r.method === 'GET' ? null : 'abort');
  await saveNew(page, '未送信の商事');
  await expect.poll(() => queueLength(page), { timeout: 10000 }).toBe(1);
  await importOrdersCsv(page, '受注番号,備考\nR261009-001,取込1\nR261009-002,取込2');
  await expect.poll(() => page.evaluate(() => csvImportRunning), { timeout: 15000 }).toBe(false);
  const gate = makeGate();
  let posts = 0;
  fake.hook = async r => { if (r.method === 'POST') { posts++; await gate.wait; } return null; };
  const sending = flushQueue(page);
  await expect.poll(() => posts, { timeout: 10000 }).toBe(1);
  await clickCheck(page, '未送信の商事');
  await sleep(300);
  gate.open();
  await sending;
  await settle(page);
  expect(cloudList(fake, ['instructions', 'invoice_sent'])).toEqual(['R261009-001:先の受注商事:取込1:false', 'R261009-002:未送信の商事:取込2:true']);
});

test('after choosing a separate order, a second lost reply asks again instead of registering it twice', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const answer = m => (/別の受注なら「OK」/.test(m) ? true : !/この端末の分を一覧から外しますか/.test(m));
  const page = await openApp(context, [], answer);
  const byNo = no => fake.db.orders.find(r => r.order_no === no);
  await saveNewButLoseReply(page, fake, '返事なし商事');
  Object.assign(byNo('R261009-002'), { amount_net: 50000, updated_at: fake.now() });
  fake.hook = null;
  await settle(page);
  expect(await queueOps(page)).toEqual(['upsert:maybeLanded']);
  let lost = 0;
  fake.hook = async r => (r.method === 'GET' ? null : r.method === 'POST' && r.body.order_no === 'R261009-003' ? (lost++ === 0 ? { lose: true } : 'abort') : null);
  await page.locator('#cloudStatus').click();
  await expect.poll(() => lost, { timeout: 10000 }).toBeGreaterThan(2);
  await sleep(300);
  Object.assign(byNo('R261009-003'), { amount_net: 70000, updated_at: fake.now() });
  fake.hook = null;
  await settle(page);
  expect(cloudList(fake, ['amount_net'])).toEqual(['R261009-001:先の受注商事:1000', 'R261009-002:返事なし商事:50000', 'R261009-003:返事なし商事:70000']);
  expect(await queueOps(page)).toEqual(['upsert:maybeLanded']);
});

test('an edit made in another tab while a new order is being sent survives a failed send', async ({ context }) => {
  const fake = await prepareHookedCloud(context, [first()]);
  const a = await openApp(context);
  const gate = makeGate();
  let posts = 0;
  fake.hook = async r => { if (r.method === 'POST') { posts++; await gate.wait; } return r.method === 'GET' ? null : 'abort'; };
  await saveNew(a, '送信中の商事');
  await expect.poll(() => posts).toBe(1);
  const b = await openApp(context);
  await expect(rowOf(b, '送信中の商事')).toHaveCount(1);
  await editFields(b, '送信中の商事', { amountNet: '50000', instructions: 'タブBの備考' });
  await expect.poll(() => queueLength(b), { timeout: 10000 }).toBe(1);
  gate.open();
  await expect.poll(() => a.evaluate(() => cloudInsertsInFlight.size), { timeout: 15000 }).toBe(0);
  await sleep(300);
  fake.hook = null;
  await expect.poll(async () => { await flushQueue(a); await flushQueue(b); return queueLength(a); }, { timeout: 15000 }).toBe(0);
  await settle(a);
  expect(cloudList(fake, ['amount_net', 'instructions'])).toEqual(['R261009-001:先の受注商事:1000:', 'R261009-002:送信中の商事:50000:タブBの備考']);
});

// ======================================================================
// 運送書面（運送申込書・運送引受書・運送依頼書・実運送体制管理簿）
// どれも読み取りだけで、受注データを書き換えず、クラウドにも何も送らないことを確かめる。
// ======================================================================

async function openTransportDocs(page) {
  await page.locator('.action-bar').getByRole('button', { name: /申込書・引受書/ }).click();
  await expect(page.locator('#transportDocsModal')).toBeVisible();
}
const printTransportDocs = page => page.locator('#transportDocsModal').getByRole('button', { name: '印刷画面を開く' }).click();
const chooseHandling = async (page, load, unload) => {
  await page.locator(`input[name="transportDocLoad"][value="${load}"]`).check();
  await page.locator(`input[name="transportDocUnload"][value="${unload}"]`).check();
};
const printedHtml = (page, i = 0) => page.evaluate(n => window.__printWrites[n].html, i);
const docsOf = html => html.split('<div class="doc">').slice(1);
const subOrder = (id, no, date, customer, memo, extra = {}) => localOrder(id, no, date, customer, { driver: '利用運送', vehicle: '利用運送', instructions: memo, ...extra });
async function bootDocs(page, orders, customers, answer = () => true) {
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useLocalOnly(page, orders, { customers });
  await installPrintCapture(page);
  const dialogs = [];
  page.on('dialog', async d => { dialogs.push(d.message()); if (answer(d.message())) await d.accept(); else await d.dismiss(); });
  await page.goto('/');
  return dialogs;
}

test('application and acceptance letters follow the national form, and no order is changed', async ({ page }) => {
  const dialogs = await bootDocs(page, [
    localOrder('a1', 'R261009-001', '2026-10-15', '引受テスト商事'),
    localOrder('a2', 'R261009-002', '2026-10-16', '引受テスト商事', { cargo: '高速代', quantity: 1, unit: '式', packaging: '', unitPrice: 1200, amountNet: 1200, amountGross: 1320 }),
    localOrder('a3', 'R261008-003', '2026-10-17', '別荷主<b>商事</b>', { unitPrice: 200, amountNet: 2000, amountGross: 2200 }),
    localOrder('a4', 'R261009-004', '2026-10-18', '別荷主<b>商事</b>', { unitPrice: 300, amountNet: 3000, amountGross: 3300 })
  ], [{ name: '株式会社 引受テスト商事', address: '岩見沢市（テスト）', tel: '000-1111' }, { name: '別荷主<b>商事</b>', address: '三笠市（テスト）', tel: '' }]);
  await page.locator('#selectAll').check();
  const before = await page.evaluate(() => localStorage.getItem('orders'));

  await openTransportDocs(page);
  await expect(page.locator('#transportDocIssueDate')).toHaveValue('');
  for (const n of ['transportDocLoad', 'transportDocUnload']) await expect(page.locator(`input[name="${n}"][value="無"]`)).toBeChecked();   // 最初から「無」
  await expect(page.locator('#transportDocPayment')).toHaveValue('月末締め・請求書記載の期日までに銀行振込');
  await page.locator('#transportDocStaff').fill('テスト担当');
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  await expect(page.locator('#transportDocsModal')).toBeHidden();
  const html = await printedHtml(page);
  const docs = docsOf(html);
  expect(docs.map(d => (d.match(/<h1>(.*?)<\/h1>/) || [])[1])).toEqual(['運送申込書', '運送引受書', '運送申込書', '運送引受書']);
  expect(html).toMatch(/<title>運送申込書・引受書_[^<]*ほか1件_20261009<\/title>/);
  expect(html).toContain("script-src 'none'");
  // 申込書: 日付は受注を登録した日。担当者は荷主が書く。車両は入れない
  expect(docs[0]).toContain('貨物自動車運送事業法第12条第1項に基づく書面');
  expect(docs[0]).toContain('申込日：令和8年10月9日');
  expect(docs[0]).toContain('上記のとおり運送を申し込みます');
  expect(docs[0]).toContain('ご担当者：');
  expect(docs[0]).not.toContain('車両番号');
  // 引受書: 当社から荷主へ
  expect(docs[1]).toContain('引受日：令和8年10月9日');
  expect(docs[1]).toContain('令和8年10月9日　運送引受者');
  expect(docs[1]).toContain('上記のとおり運送を引き受けます');
  expect(docs[1]).toContain('テスト車両1');
  expect(docs[1]).toContain('テスト担当');
  // 法律で記載が必要な項目（網かけの欄）が、どの紙にも全部ある
  for (const d of docs) {
    const required = [...d.matchAll(/<th[^>]*class="[^"]*\breq\b[^"]*"[^>]*>(.*?)<\/th>/g)].map(m => m[1].replace(/<br>/g, ''));
    for (const t of ['申込者', '運送を引き受ける者', '社名又は氏名', '住所', '集貨先／発送地', '配達先／到着地', '積込み作業の委託', '取卸し作業の委託', '附帯業務の内容', '運賃', '燃料サーチャージ', '有料道路利用料', '積込料', '取卸料', '附帯業務料', '運賃及び料金の支払方法']) expect(required).toContain(t);
    expect(d).toMatch(/(申込日|引受日)：(令和8年10月9日|Ⅱの登録日のとおり)</);
    expect(d).toContain('日は受注を登録した日です。</div>');
    expect(d).not.toContain('作成日');
    expect(d).not.toContain('交付日');
    expect(d).toContain('有　・　<span class="on">無</span>');
  }
  // 1件なら様式どおりの欄（運賃1,000＋有料道路1,200＝2,200、消費税220、合計2,420）
  for (const d of docs.slice(0, 2)) {
    for (const t of ['株式会社 引受テスト商事', '岩見沢市（テスト）', '000-1111', '受注番号：R261009-001', '令和8年10月15日', '札幌市（テスト）', '旭川市（テスト）', 'トマト', '10ケース ／ ダンボール', '有料道路利用料</th><td class="num">1,200円', '2,200円', '220円', '2,420円', '月末締め・請求書記載の期日までに銀行振込']) expect(d).toContain(t);
  }
  // 2件以上なら明細の表
  for (const d of docs.slice(2)) for (const t of ['2026/10/17', '2026/10/18', '2,000円', '3,000円', '5,000円', '5,500円', '有料道路利用料</th><td class="num">無し', 'Ⅱの配達先のとおり', 'Ⅱの登録日のとおり', 'R261008-003（登録 10/08）', 'R261009-004（登録 10/09）']) expect(d).toContain(t);
  expect(html).toContain('別荷主&lt;b&gt;商事&lt;/b&gt;');
  expect(html).not.toContain('<b>商事</b>');
  expect(dialogs).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('orders'))).toBe(before);

  // 担当者名と、同じ相手の積込み・取卸しの有無は次回も入っている。片方だけでも出せる
  await openTransportDocs(page);
  await expect(page.locator('#transportDocStaff')).toHaveValue('テスト担当');
  await expect(page.locator('input[name="transportDocLoad"][value="無"]')).toBeChecked();
  await page.locator('#transportDocApplication').uncheck();
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(2);
  expect(await printedHtml(page, 1)).not.toContain('運送申込書');
  // 「有」を選んだ相手は次も「有」。相手が変われば「無」に戻る。日付を入れれば、その日になる
  await page.locator('#selectAll').uncheck();
  await page.locator('#tableBody tr[data-order-id="a1"] .order-checkbox').check();
  await openTransportDocs(page);
  await chooseHandling(page, '有', '無');
  await page.locator('#transportDocLoadFee').fill('500');
  await page.locator('#transportDocIssueDate').fill('2026-10-12');
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(3);
  const dated = await printedHtml(page, 2);
  for (const t of ['申込日：令和8年10月12日', '引受日：令和8年10月12日']) expect(dated).toContain(t);
  expect(dated).not.toContain('受注を登録した日です');
  await openTransportDocs(page);
  await expect(page.locator('input[name="transportDocLoad"][value="有"]')).toBeChecked();
  await page.locator('#transportDocsModal').getByRole('button', { name: 'キャンセル' }).click();
  await page.locator('#tableBody tr[data-order-id="a1"] .order-checkbox').uncheck();
  await page.locator('#tableBody tr[data-order-id="a3"] .order-checkbox').check();
  await openTransportDocs(page);
  await expect(page.locator('input[name="transportDocLoad"][value="無"]')).toBeChecked();
  await expect(page.locator('#transportDocIssueDate')).toHaveValue('');
});

test('transport documents are not printed until every legally required item is filled, and gaps in the orders are announced', async ({ page }) => {
  const dialogs = await bootDocs(page, [
    localOrder('b1', 'R261009-011', '2026-10-15', '住所あり商事'),
    localOrder('b2', 'R261009-012', '2026-10-06', '住所なし商事', { unitPrice: 0, amountNet: 0, amountGross: 0 }),
    localOrder('b3', 'R261009-013', '2026-10-15', 'テスト運輸')
  ], [{ name: '住所あり商事', address: '岩見沢市（テスト）', tel: '' }, { name: 'テスト運輸', address: '江別市（テスト）', tel: '' }], m => !/空いたまま/.test(m));
  const printed = () => page.evaluate(() => window.__printWrites.length);
  const last = () => dialogs[dialogs.length - 1] || '';
  await openTransportDocs(page);
  await expect(page.locator('#transportDocsNote')).toContainText('受注が選ばれていません');
  await expect(page.locator('#transportDocsNote')).toHaveClass(/is-warn/);   // 黄色で知らせ、使えない入力欄は隠す
  await expect(page.locator('#transportDocPayment')).toBeHidden();
  await printTransportDocs(page);
  await expect.poll(last).toContain('印刷する受注を選んでください');
  await page.keyboard.press('Escape');
  await expect(page.locator('#transportDocsModal')).toBeHidden();

  await page.locator('#selectAll').check();
  await openTransportDocs(page);
  await expect(page.locator('#transportDocsNote')).not.toHaveClass(/is-warn/);
  await expect(page.locator('#transportDocsNote')).toContainText('選んだ受注 3件（住所あり商事、住所なし商事 ほか1社）');
  // 支払方法が空、料金が無い・文だけ のときは出さない
  await page.locator('#transportDocPayment').fill('');
  await printTransportDocs(page);
  await expect.poll(last).toContain('支払方法');
  await page.locator('#transportDocPayment').fill('銀行振込');
  await expect(page.locator('#transportDocLoadFee')).toBeHidden();
  await chooseHandling(page, '有', '無');
  await page.locator('#transportDocLoadFee').fill('運賃に含む');
  await page.locator('#transportDocExtras summary').click();
  await page.locator('#transportDocWork').fill('検品');
  await printTransportDocs(page);
  await expect.poll(last).toContain('積込みの料金');
  expect(last()).toContain('附帯業務の料金');
  expect(last()).not.toContain('取卸し');
  // 手で入れた金額は全部の紙に載るので、2社以上のときは止める
  await page.locator('#transportDocLoadFee').fill('1,500円');
  await page.locator('#transportDocWork').fill('');
  await printTransportDocs(page);
  await expect.poll(last).toContain('1社ずつ選んで出してください');
  await chooseHandling(page, '無', '無');
  await page.locator('#transportDocToll').fill('3,000円');
  await printTransportDocs(page);
  await expect.poll(last).toContain('有料道路利用料は全部の紙に');
  // 受注の側の空き・運送会社からの仕事は、確かめてから
  await page.locator('#transportDocToll').fill('実費を委託者が負担');
  await printTransportDocs(page);
  await expect.poll(last).toContain('空いたまま');
  for (const t of ['住所が顧客マスタに無い相手：住所なし商事', '金額が0円の受注：R261009-012', '運送会社から受けた仕事が入っています：テスト運輸']) expect(last()).toContain(t);
  expect(last()).not.toContain('住所あり商事');
  expect(await printed()).toBe(0);   // キャンセルしたので出ない
  // 金額が未入力の受注は「0円」と印字しない（手で書けるように空ける）。運送会社の分に法12条とは書かない
  const page1 = name => page.evaluate(n => buildTransportDocPage('acceptance', n, orders.filter(o => o.customerName === n), { load: '無', unload: '無' }), name);
  expect(await page1('住所なし商事')).not.toContain('0円');
  expect(await page1('テスト運輸')).not.toContain('第12条');

  await page.locator('#transportDocsModal').getByRole('button', { name: 'キャンセル' }).click();
  await page.locator('#tableBody tr[data-order-id="b2"] .order-checkbox').uncheck();
  await page.locator('#tableBody tr[data-order-id="b3"] .order-checkbox').uncheck();
  await openTransportDocs(page);
  await expect(page.locator('#transportDocToll')).toHaveValue('');   // 前の相手の金額を引き継がない
  const asked = dialogs.length;
  await chooseHandling(page, '有', '有');
  await page.locator('#transportDocLoadFee').fill('1,500円');
  await page.locator('#transportDocUnloadFee').fill('2000');
  await page.locator('#transportDocExtras summary').click();
  await page.locator('#transportDocToll').fill('3,000円');
  await page.locator('#transportDocFuel').fill('500');
  await page.locator('#transportDocWork').fill('検品');
  await page.locator('#transportDocWorkFee').fill('700');
  await printTransportDocs(page);
  await expect.poll(printed).toBe(1);
  expect(dialogs.length).toBe(asked);
  // 1,000＋1,500＋2,000＋3,000＋500＋700＝8,700、消費税870、合計9,570
  for (const d of docsOf(await printedHtml(page))) for (const t of ['<span class="on">有</span>　・　無', '積込料</th><td class="num">1,500円', '取卸料</th><td class="num">2,000円', '附帯業務の内容</th><td colspan="3">検品', '附帯業務料</th><td class="num">700円', '3,000円', '500円', '8,700円', '870円', '9,570円']) expect(d).toContain(t);
});

test('the request letter reads the carrier and the fee from the memo and never guesses', async ({ page }) => {
  const customers = [{ name: '㈱委託テスト運送', address: '江別市（テスト）', tel: '000-2222' }, { name: '依頼テスト商事', address: '', tel: '' }];
  const dialogs = await bootDocs(page, [
    subOrder('c1', 'R261009-021', '2026-10-05', '依頼テスト商事', '委託テスト運送 35,200円 ローカル 車番1234 15トン', { amountNet: 48000 }),
    subOrder('c2', 'R261009-022', '2026-10-06', '依頼テスト商事', '委託テスト運送 長沼~白老5往復 2車 1本単価2000円', { amountNet: 48000 }),
    subOrder('c3', 'R261009-023', '2026-10-07', '依頼テスト商事', '車番1234 9トン\nローカルに出す金額７０００円', { amountNet: 48000 }),
    localOrder('c4', 'R261009-024', '2026-10-08', '依頼テスト商事', { instructions: '委託テスト運送 9999円' })
  ], customers);
  await page.locator('#selectAll').check();
  const before = await page.evaluate(() => localStorage.getItem('orders'));
  await openTransportDocs(page);
  await page.locator('input[name="transportDocType"][value="request"]').check();
  await expect(page.locator('#transportDocsNote')).toContainText('「利用運送」の 3件');
  await expect(page.locator('#transportDocPayment')).toHaveValue('');
  await page.locator('#transportDocNextPaymentBtn').click();
  await chooseHandling(page, '有', '無');
  await page.locator('#transportDocLoadFee').fill('1000');
  await printTransportDocs(page);
  await expect.poll(() => dialogs.join()).toContain('委託先の会社名を読み取れない受注があります');
  expect(dialogs.join()).toContain('R261009-023');
  expect(dialogs.join()).not.toContain('R261009-021');
  await page.locator('#transportDocSubcontractor').fill('株式会社委託テスト運送');
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  expect(dialogs.pop()).toContain('金額を特記事項から読み取れない受注：R261009-022');
  const docs = docsOf(await printedHtml(page));
  expect(docs).toHaveLength(1);   // 会社名の書き方が違っても、同じ委託先は1枚にまとまる
  for (const t of ['<h1>運送依頼書</h1>', '貨物自動車運送事業法第24条第2項に基づく書面', '㈱委託テスト運送', '江別市（テスト）', '真荷主：依頼テスト商事', '貴社の請負階層：1次', 'ローカルネットNEXTによる集中精算の結果に基づき精算する。', '35,200円', '7,000円', '（金額が空欄の 1件を除く）', '42,200円', '積込料</th><td class="num">1,000円', '43,200円', '47,520円']) expect(docs[0]).toContain(t);
  for (const t of ['48,000円', '2,000円', '9,999円', 'R261009-024']) expect(docs[0]).not.toContain(t);   // 荷主への請求額・単価・自社の受注は載せない
  expect(await page.evaluate(() => localStorage.getItem('orders'))).toBe(before);
});

test('the carrier ledger lists only subcontracted orders in the period and flags a missing carrier', async ({ page }) => {
  const dialogs = await bootDocs(page, [
    subOrder('d1', 'R261009-031', '2026-10-03', '管理簿テスト商事', '委託テスト運送 900円 車番1234'),
    subOrder('d2', 'R261009-032', '2026-10-04', '管理簿テスト商事', 'どこかに依頼'),
    localOrder('d3', 'R261009-033', '2026-10-05', '自社運送商事'),
    subOrder('d4', 'R261009-034', '2026-10-06', '管理簿テスト商事', '委託テスト運送', { cargo: '高速代' }),
    subOrder('d5', 'R260920-001', '2026-09-20', '先月委託商事', '委託テスト運送 900円')
  ], [{ name: '委託テスト運送', address: '', tel: '' }]);
  const before = await page.evaluate(() => localStorage.getItem('orders'));
  await openTransportDocs(page);
  await page.locator('input[name="transportDocType"][value="ledger"]').check();
  await expect(page.locator('#transportLedgerFrom')).toHaveValue('2026-10-01');
  await expect(page.locator('#transportLedgerTo')).toHaveValue('2026-10-31');
  await page.locator('#transportLedgerFrom').fill('2026-11-30');
  await printTransportDocs(page);
  await expect.poll(() => dialogs.join()).toContain('期間を正しく入れてください');
  await page.locator('#transportLedgerFrom').fill('2026-10-01');
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  expect(dialogs[dialogs.length - 1]).toContain('実運送事業者（法律で必要な項目）が分からない受注が 1件');
  const html = await printedHtml(page);
  for (const t of ['<h1>実運送体制管理簿</h1>', 'A4 landscape', '件数：2件', 'R261009-031', 'R261009-032', '委託テスト運送', '900円', '1次', '<span class="missing">未入力</span>', '特記事項：どこかに依頼', '1年間、営業所に保存']) expect(html).toContain(t);
  for (const t of ['R261009-033', 'R261009-034', 'R260920-001']) expect(html).not.toContain(t);
  expect(await page.evaluate(() => localStorage.getItem('orders'))).toBe(before);
});

test('printing transport documents sends nothing to the cloud, and a just registered order can be printed', async ({ page }) => {
  const fake = createFakeSupabase({ orders: [cloudOrder(1, 'R261009-001', '2026-10-09', '書面項目商事', { created_at: '2026-10-07T23:30:00+00:00' })] });
  await freezeDate(page, '2026-10-09T10:00:00+09:00');
  await useFakeCloud(page, fake);
  await installPrintCapture(page);
  page.on('dialog', d => d.accept());
  await page.goto('/');
  await expect(page.locator('#cloudStatus')).toContainText('同期完了');
  const row = page.locator('#tableBody tr[data-order-id]').filter({ hasText: '書面項目商事' });
  // 選んだあとに id が付け替わっても（登録した直後の受注）、その受注が印刷される
  await row.locator('.order-checkbox').check();
  await page.evaluate(() => { const cb = document.querySelector('#tableBody .order-checkbox:checked'); const tmp = generateLocalId(); orderIdAliases.set(tmp, String(orders[0].id)); cb.setAttribute('data-id', tmp); });
  const writes = () => fake.requests.filter(r => r.method !== 'GET').length;
  const before = writes();
  const rows = JSON.stringify(fake.db.orders);
  await openTransportDocs(page);
  await printTransportDocs(page);
  await expect.poll(() => page.evaluate(() => window.__printWrites.length)).toBe(1);
  expect(await printedHtml(page)).toContain('R261009-001');
  expect(await printedHtml(page)).toContain('申込日：令和8年10月8日');   // 受注番号の日付でなく、クラウドの登録日時（日本時間）
  expect(await page.evaluate(() => JSON.stringify(orders) + localStorage.getItem('orders'))).not.toMatch(/created_?at/i);   // 受注データには入れない
  await page.waitForTimeout(400);
  expect(writes()).toBe(before);
  expect(JSON.stringify(fake.db.orders)).toBe(rows);
  expect(await page.evaluate(() => getCloudQueueLength())).toBe(0);
});
