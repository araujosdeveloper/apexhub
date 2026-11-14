'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, createHmac, randomUUID } = require('node:crypto');
const { serve } = require('../test-support/http');
const { createApp } = require('../src/app');
const { processInitialReplies } = require('../src/whatsapp-reply');
const { withConversationLock } = require('../src/whatsapp-lock');

async function verifyWhatsAppPilot(db, { company, other, product, neighborhood }) {
  const sender = '5586999991234';
  const phoneId = '400';
  const wabaId = '300';
  const secret = 'synthetic-pilot-webhook';
  const key = Buffer.alloc(32, 1);
  const nonce = Buffer.alloc(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify([String(company.id), wabaId, phoneId])));
  const ciphertext = Buffer.concat([cipher.update('test-token'), cipher.final()]);
  const encrypted = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  await db.execute("UPDATE subscriptions SET plan_code = 'pro', status = 'active' WHERE company_id = ?", [company.id]);
  await db.execute(`INSERT INTO company_whatsapp_connections
    (company_id, waba_id, phone_number_id, display_phone, encrypted_token, connected_by, automation_enabled, enabled_at)
    VALUES (?, ?, ?, 'Número fictício', ?, 1, 1, CURRENT_TIMESTAMP - INTERVAL 1 MINUTE)`,
  [company.id, wabaId, phoneId, encrypted]);

  const request = await serve(null, db, { whatsappConnection: { env: {
    WHATSAPP_META_APP_SECRET: secret, WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'synthetic-verify'
  } } });
  const app = createApp(db);
  const replies = [];
  async function post(body) {
    const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    const response = await request('/api/webhooks/whatsapp', { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature } });
    assert.equal(response.status, 200);
  }
  async function receive(text, duplicate = false) {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{
      field: 'messages', value: { metadata: { phone_number_id: phoneId },
        messages: [{ id: 'wamid.' + randomUUID(), from: sender, type: 'text', text: { body: text } }] }
    }] }] });
    await post(body);
    if (duplicate) await post(body);
    await withConversationLock(db, company.id, sender, conn => processInitialReplies(conn, {
      companyId: company.id, sender, key, version: 'v25.0', activeOnly: true,
      placeOrder: app.locals.placeWhatsAppOrder,
      async fetchGraph(url, options) {
        replies.push({ url, payload: JSON.parse(options.body), auth: options.headers.Authorization });
        return { ok: true, async json() { return { messages: [{ id: 'wamid.reply-' + replies.length }] }; } };
      }
    }));
    return replies.at(-1)?.payload.text.body;
  }

  const [[before]] = await db.execute('SELECT COUNT(*) AS total FROM orders WHERE company_id = ?', [company.id]);
  assert.match(await receive('ADICIONAR ' + product.id + ' 1 | ketchup:1 | sem cebola', true), /Item adicionado/);
  assert.match(await receive('ADICIONAR ' + product.id + ' 1 | mayo:1,bacon:1 | bem passado'), /Item adicionado/);
  const summary = await receive('ENTREGA Cliente Teste | Rua A | 10 | ' + neighborhood + ' | Dinheiro 50,00');
  assert.match(summary, /R\$\s*33,70/);
  assert.match(summary, /Levar R\$\s*16,30/);
  const code = summary.match(/CONFIRMAR ([a-f0-9]{8})/)[1];
  const confirmed = await receive('CONFIRMAR ' + code);
  assert.match(confirmed, /Pedido #\d+ recebido/);
  assert.equal(await receive('CONFIRMAR ' + code), confirmed);

  const [[order]] = await db.execute('SELECT id, total_amount, notes FROM orders WHERE company_id = ? ORDER BY id DESC LIMIT 1', [company.id]);
  assert.equal(Number(order.total_amount), 33.7);
  assert.match(order.notes, /Levar R\$\s*16,30/);
  const [items] = await db.execute('SELECT item_notes FROM order_items WHERE order_id = ? ORDER BY item_notes', [order.id]);
  assert.deepEqual(items.map(item => item.item_notes), ['bem passado', 'sem cebola']);

  assert.match(await receive('Quero falar com um atendente'), /Solicitei atendimento/);
  const sent = replies.length;
  await receive('CONFIRMAR ' + code);
  assert.equal(replies.length, sent);
  assert.ok(replies.every(reply => reply.url.endsWith('/400/messages') && reply.auth === 'Bearer test-token'));
  const [[handoff]] = await db.execute('SELECT state FROM whatsapp_handoffs WHERE company_id = ? AND sender = ?', [company.id, sender]);
  assert.equal(handoff.state, 'waiting');
  const [[foreign]] = await db.execute('SELECT COUNT(*) AS total FROM company_whatsapp_inbox WHERE company_id = ? AND sender = ?', [other.id, sender]);
  assert.equal(Number(foreign.total), 0);
  const [[after]] = await db.execute('SELECT COUNT(*) AS total FROM orders WHERE company_id = ?', [company.id]);
  assert.equal(Number(after.total), Number(before.total) + 1);
}
module.exports = { verifyWhatsAppPilot };
