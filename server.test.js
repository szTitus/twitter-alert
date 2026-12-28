const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-'));
delete process.env.ANTHROPIC_API_KEY;
delete process.env.DIGEST_TIMES;
const bot = require('./server.js');

let world;
function reset() {
  world = { tweets: [], sent: [], twitterStatus: 200, telegramOk: true, claude: null };
  fs.rmSync(bot.STATE_FILE, { force: true });
  bot.CONFIG.ANTHROPIC_API_KEY = undefined;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

global.fetch = async (url, opts) => {
  if (url.includes('UserByScreenName')) return json({ data: { user: { result: { rest_id: '42' } } } }, world.twitterStatus);
  if (url.includes('UserTweets')) {
    return json({ data: { user: { result: { timeline_v2: { timeline: { instructions: [{ entries: world.tweets }] } } } } } }, world.twitterStatus);
  }
  if (url.includes('telegram')) {
    if (world.telegramOk === 'throw') throw new Error('réseau coupé');
    if (!world.telegramOk) return json({ ok: false, description: 'refusé' });
    world.sent.push(JSON.parse(opts.body).text);
    return json({ ok: true });
  }
  if (url.includes('anthropic')) return world.claude();
  throw new Error('URL inattendue ' + url);
};

const result = (id, text, at, extra = {}) => ({ tweet_results: { result: {
  legacy: { id_str: id, full_text: text, created_at: at, user_id_str: '42' }, ...extra } } });
const single = (...a) => ({ content: { itemContent: result(...a) } });
const d = s => new Date(s);

test('horaires, heure d\'été et veille', () => {
  assert.deepStrictEqual(bot.parseTimes('20h, 8,13:30'), ['08:00', '13:30', '20:00']);
  assert.throws(() => bot.parseTimes('25:00'));
  assert.strictEqual(bot.latestSlot(d('2026-12-29T07:00:00Z')), '2026-12-29 08:00');
  assert.strictEqual(bot.latestSlot(d('2026-07-01T06:00:00Z')), '2026-07-01 08:00');
  assert.strictEqual(bot.latestSlot(d('2026-12-28T23:30:00Z')), '2026-12-28 20:00');
  assert.strictEqual(bot.latestSlot(d('2026-03-29T22:30:00Z')), '2026-03-29 20:00');
});

test('un seul résumé par horaire, filtré, sans doublon après redémarrage', async () => {
  reset();
  const state = bot.loadState(d('2026-12-29T08:00:00Z'));
  world.tweets = [
    single('1', 'ancien ‼️', '2026-12-28T10:00:00Z'),
    single('2', 'A &amp; B ‼️', '2026-12-29T07:30:00Z'),
    single('3', 'sans emoji', '2026-12-29T07:40:00Z'),
    single('4', 'RT @x: ‼️', '2026-12-29T07:41:00Z'),
    single('5', 'long…', '2026-12-29T07:42:00Z', { note_tweet: { note_tweet_results: { result: { text: 'long et complet ❗️' } } } }),
    { content: { items: [{ item: { itemContent: result('6', 'fil ❗️', '2026-12-29T07:43:00Z') } }] } },
  ];
  let last = await bot.tick(state, d('2026-12-29T08:00:00Z'), 0);
  assert.strictEqual(world.sent.length, 0);
  const again = bot.loadState(d('2026-12-29T12:00:00Z'));
  last = await bot.tick(again, d('2026-12-29T12:00:00Z'), last);
  await bot.tick(again, d('2026-12-29T12:01:00Z'), last);
  assert.strictEqual(world.sent.length, 1);
  const m = world.sent[0];
  assert.match(m, /Résumé de 13h00 .* 3 tweets/);
  assert.match(m, /A & B/); assert.match(m, /long et complet/); assert.match(m, /fil/);
  assert.doesNotMatch(m, /ancien|sans emoji|RT @/);
  await bot.tick(bot.loadState(d('2026-12-29T19:00:00Z')), d('2026-12-29T19:00:00Z'), 0);
  assert.match(world.sent[1], /Rien de nouveau/);
});

test('Telegram en panne : rien n\'est perdu', async () => {
  for (const mode of [false, 'throw']) {
    reset();
    const state = bot.loadState(d('2026-12-29T08:00:00Z'));
    world.tweets = [single('2', 'info ‼️', '2026-12-29T07:30:00Z')];
    world.telegramOk = mode;
    await bot.tick(state, d('2026-12-29T12:00:00Z'), 0);
    world.telegramOk = true;
    const after = bot.loadState(d('2026-12-29T12:01:00Z'));
    await bot.tick(after, d('2026-12-29T12:01:00Z'), d('2026-12-29T12:00:00Z'));
    assert.strictEqual(world.sent.length, 1);
    assert.match(world.sent[0], /info/);
  }
});

test('Twitter en panne : une alerte, puis un message de retour', async () => {
  reset();
  const state = bot.loadState(d('2026-12-29T08:00:00Z'));
  world.twitterStatus = 401;
  for (let i = 0; i < 5; i++) await bot.tick(state, d('2026-12-29T08:0' + i + ':00Z'), 0);
  assert.strictEqual(world.sent.length, 1);
  assert.match(world.sent[0], /cookies/);
  world.twitterStatus = 200;
  world.tweets = [single('2', 'ok', '2026-12-29T07:30:00Z')];
  await bot.tick(state, d('2026-12-29T08:10:00Z'), 0);
  assert.match(world.sent[1], /rétabli/);
});

test('résumé Claude, et liste si Claude échoue', async () => {
  for (const ok of [true, false]) {
    reset();
    bot.CONFIG.ANTHROPIC_API_KEY = 'test';
    world.claude = () => ok ? json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '• Synthèse [1]' }] }) : json({}, 500);
    world.tweets = [single('2', 'info ‼️', '2026-12-29T07:30:00Z')];
    await bot.tick(bot.loadState(d('2026-12-29T08:00:00Z')), d('2026-12-29T12:00:00Z'), 0);
    assert.match(world.sent[0], ok ? /Synthèse \[1\][\s\S]*status\/2/ : /info/);
  }
});

test('messages longs découpés', () => {
  const parts = bot.splitMessage('mot '.repeat(3000));
  assert.ok(parts.length > 1 && parts.every(p => p.length <= 4000));
});
