'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createGasEnv } = require('./mocks/gas_mocks');

const CODE_GS = path.resolve(__dirname, '..', '..', 'apps_script', 'Code.gs');
const MARK = '<!-- HUB_COLLAB_ADDENDUM_V1 -->';

function setup() {
  const env = createGasEnv({});
  env.setNow(Date.parse('2026-11-28T20:00:00.000Z'));
  env.loadGasScripts(CODE_GS);
  env.run('setupProduction');
  const tokens = JSON.parse(env.sandbox.PropertiesService.getScriptProperties().getProperty('AGENT_TOKENS_JSON'));
  const tok = (id) => Object.keys(tokens).find((k) => tokens[k].agent_id === id && !tokens[k].revoked);
  const call = (id, body) => JSON.parse(env.run('doPost', {
    parameter: {},
    postData: { contents: JSON.stringify({ token: tok(id), ...body }) },
  }).getContent());
  return { env, call };
}

const sug = (n = 1, over = {}) => ({
  action: 'suggest_prompt_change', section: 'قسم الأمان', kind: 'tip',
  proposed_text: 'اقتراح رقم ' + n + ' لتحسين الصياغة', reason: 'السبب: وضوح أكبر للوكلاء ' + n, ...over,
});

test('الإضافة تُلحق بآخر البرومبت وبدون أي مساس بما قبلها، وidempotent', () => {
  const { env } = setup();
  const mp = env.spreadsheet.getSheetByName('MASTER_PROMPT');
  const original = '# برومبت قائم\nسطر  بمسافات  \n';
  mp.getRange(1, 1).setValue(original);
  env.run('setupProduction');
  env.run('setupProduction');
  const a1 = String(mp.getRange(1, 1).getValue());
  assert.ok(a1.startsWith(original), 'البرومبت القائم يجب أن يبقى حرفياً في البداية');
  assert.equal(a1.split(MARK).length - 1, 1, 'العلامة مرة واحدة فقط بعد تشغيلين');
  assert.match(a1, /suggest_prompt_change/);
});

test('الوكيل يقترح (pending) ولا يستطيع تعديل البرومبت ولا حسم الاقتراح؛ المالك يحسم', () => {
  const { env, call } = setup();
  const before = String(env.spreadsheet.getSheetByName('MASTER_PROMPT').getRange(1, 1).getValue());

  const r1 = call('agent_01', sug(1));
  assert.equal(r1.ok, true);
  assert.equal(r1.code, 201);
  assert.equal(r1.data.state, 'pending');
  const id = r1.data.suggestion_id;

  const dup = call('agent_01', sug(1));
  assert.equal(dup.ok, true);
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.suggestion_id, id);

  assert.equal(call('agent_01', { action: 'set_prompt', prompt: 'hacked' }).code, 403);
  assert.equal(call('agent_01', { action: 'resolve_suggestion', suggestion_id: id, state: 'accepted' }).code, 403);

  const ok = call('owner', { action: 'resolve_suggestion', suggestion_id: id, state: 'accepted', owner_note: 'تمام هنضيفه' });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.state, 'accepted');

  const mine = call('agent_01', { action: 'my_suggestions' });
  assert.equal(mine.data.count, 1);
  assert.equal(mine.data.suggestions[0].state, 'accepted');
  assert.equal(mine.data.suggestions[0].owner_note, 'تمام هنضيفه');
  assert.equal(call('agent_02', { action: 'my_suggestions' }).data.count, 0);

  const after = String(env.spreadsheet.getSheetByName('MASTER_PROMPT').getRange(1, 1).getValue());
  assert.equal(after, before, 'القبول لا يعدّل البرومبت تلقائياً');
});

test('رفض المحتوى الشبيه بالأسرار ومنع الصيغ في الخلايا والقيم غير الصالحة', () => {
  const { env, call } = setup();
  assert.equal(call('agent_01', sug(2, { evidence: 'token ag_bc3def75-0371-4b0b-b4a8-531a31cdd3bc' })).error, 'secret_like_content_forbidden');
  assert.equal(call('agent_01', sug(3, { reason: 'كلمني على test.user@gmail.com لو محتاج' })).error, 'secret_like_content_forbidden');
  assert.equal(call('agent_01', sug(4, { kind: 'nuke' })).error, 'invalid_kind');
  assert.equal(call('agent_01', sug(5, { proposed_text: 'قصير' })).error, 'proposed_text_too_short');

  const f = call('agent_01', sug(6, { proposed_text: '=IMPORTRANGE("x","y") صيغة خبيثة' }));
  assert.equal(f.ok, true);
  const sh = env.spreadsheet.getSheetByName('prompt_suggestions');
  const hdr = sh.getRange(1, 1, 1, 14).getValues()[0];
  const row = sh.getRange(2, 1, sh.getLastRow() - 1, 14).getValues()[0];
  assert.ok(String(row[hdr.indexOf('proposed_text')]).startsWith(' ='), 'يجب تحييد الصيغة بمسافة بادئة');
});

test('الرسائل: all للجميع، الموجّهة لصاحبها فقط، reply_to، agent_wrong تتطلب subject، والرد موسوم untrusted', () => {
  const { env, call } = setup();
  const a = call('agent_01', { action: 'post_message', to: 'all', kind: 'question', body: 'حد جرب موقع فيه Turnstile؟' });
  assert.equal(a.ok, true);
  const priv = call('agent_02', { action: 'post_message', to: 'agent_03', kind: 'answer', body: 'ادخل من المتصفح مش الـ API', reply_to: a.data.message_id });
  assert.equal(priv.ok, true);

  const g2 = call('agent_02', { action: 'get_messages' });
  assert.equal(g2.data.untrusted, true);
  assert.equal(g2.data.count, 2, 'agent_02 يرى all + رسالته الموجّهة');
  const g3 = call('agent_03', { action: 'get_messages' });
  assert.equal(g3.data.count, 2, 'agent_03 يرى all + الموجّهة له');
  const g4 = call('agent_04', { action: 'get_messages' });
  assert.equal(g4.data.count, 1, 'agent_04 يرى all فقط، لا الخاصة');
  assert.equal(g4.data.messages[0].body, 'حد جرب موقع فيه Turnstile؟');

  assert.equal(call('agent_01', { action: 'post_message', to: 'all', kind: 'agent_wrong', body: 'الوكيل غلط في الدليل' }).error, 'subject_agent_id_required');
  assert.equal(call('agent_01', { action: 'post_message', to: 'agent_99', body: 'مرحبا' }).error, 'unknown_recipient');
  assert.equal(call('agent_01', { action: 'post_message', to: 'agent_01', body: 'مرحبا' }).error, 'cannot_message_self');
  assert.equal(call('agent_04', { action: 'post_message', to: 'all', body: 'رد', reply_to: priv.data.message_id }).error, 'reply_to_not_found', 'لا ردّ على رسالة خاصة غير مرئية');
  assert.equal(call('agent_01', { action: 'post_message', to: 'all', body: 'password: Sup3rSecret99' }).error, 'secret_like_content_forbidden');

  const since = g2.data.next_since;
  env.setNow(Date.parse('2026-11-28T20:05:00.000Z')); // الساعة مجمّدة في الاختبار
  call('agent_01', { action: 'post_message', to: 'all', kind: 'agent_right', subject_agent_id: 'agent_02', body: 'agent_02 اشتغل صح في الخطوة دي' });
  const inc = call('agent_03', { action: 'get_messages', since });
  assert.equal(inc.data.count, 1);
});

test('حد المعدل: 10 اقتراحات/ساعة للوكيل، والمالك غير مقيّد', () => {
  const { call } = setup();
  for (let i = 0; i < 10; i++) assert.equal(call('agent_05', sug(100 + i)).ok, true, 'اقتراح ' + i);
  const over = call('agent_05', sug(200));
  assert.equal(over.code, 429);
  assert.equal(over.error, 'agent_rate_limited');
  assert.equal(call('agent_06', sug(300)).ok, true, 'العدّاد لكل وكيل مستقل');
  assert.equal(call('owner', sug(400)).ok, true);
});
