import assert from 'node:assert/strict';
import test from 'node:test';
import { PermissionFlagsBits } from 'discord.js';
import { Giveaways, giveawayCommand, giveawayDuration } from '../anticrash/giveaways.mjs';
import { Store } from '../anticrash/store.mjs';

const guildId = '101';
const channelId = '102';
const messageId = '103';
const modalFields = { prize: 'Роль на месяц', duration: '1ч10м', winners: '2' };

function interaction(type, { admin = false, user = '104', fields = modalFields, channel } = {}) {
  return {
    id: '105', guildId, channelId, commandName: 'giveaway', customId: type === 'button' ? 'giveaway:join' : 'giveaway:create',
    isChatInputCommand: () => type === 'command', isButton: () => type === 'button', isModalSubmit: () => type === 'modal',
    user: { id: user, bot: false }, memberPermissions: { has: permission => admin && permission === PermissionFlagsBits.Administrator },
    fields: { getTextInputValue: key => fields[key] }, message: { id: messageId }, channel,
    deferReply() {}, reply(payload) { this.replyPayload = payload; },
    editReply(payload) { this.replyPayload = payload; }, showModal(modal) { this.modal = modal.toJSON(); },
  };
}

test('длительность понимает часы, минуты и составной формат', () => {
  for (const [input, minutes] of [['1ч', 60], ['10м', 10], ['1ч 10м', 70], ['1ч10м', 70]]) {
    assert.equal(giveawayDuration(input), minutes * 60_000);
  }
  for (const invalid of ['', '0м', '-1ч', '10', '1ч10м лишнее', '99999999999999999ч']) {
    assert.throws(() => giveawayDuration(invalid), /Укажи время/);
  }
});

test('администратор открывает форму и публикует карточку, права проверяются повторно при отправке', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const feature = new Giveaways({}, store, guildId, () => 1_000_000);
  assert.equal(giveawayCommand.default_member_permissions, String(PermissionFlagsBits.Administrator));
  const command = interaction('command', { admin: true });
  assert.equal(feature.handles(command), true);
  await feature.interaction(command);
  assert.deepEqual(command.modal.components.map(label => label.component.custom_id), ['prize', 'duration', 'winners']);

  const refused = interaction('modal');
  await feature.interaction(refused);
  assert.match(refused.replyPayload.content, /администраторы/);
  const invalid = interaction('modal', { admin: true, fields: { ...modalFields, winners: '1.5' } });
  await feature.interaction(invalid);
  assert.match(invalid.replyPayload.content, /целым числом/);

  const sent = [];
  const channel = {
    isSendable: () => true,
    async send(payload) {
      sent.push(payload);
      return { id: messageId, url: 'https://discord.com/channels/101/102/103' };
    },
  };
  const modal = interaction('modal', { admin: true, channel });
  await feature.interaction(modal);
  assert.equal(sent[0].embeds[0].fields[0].value, modalFields.prize);
  assert.deepEqual(sent[0].allowedMentions, { parse: [] });
  const row = store.get('SELECT * FROM giveaway WHERE message=?', messageId);
  assert.equal(row.ends, 1_000_000 + 70 * 60_000);
  assert.equal(row.winner_limit, 2);
  assert.match(modal.replyPayload.content, /Розыгрыш создан/);
});

test('заявки принимаются один раз и победители сохраняются при повторе публикации', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = 1_000_000;
  const patched = [];
  let fail = false;
  const client = { rest: { async patch(route, { body }) {
    assert.equal(route, `/channels/${channelId}/messages/${messageId}`);
    patched.push(body);
    if (fail) throw new Error('Временный сбой');
  } } };
  let feature = new Giveaways(client, store, guildId, () => now);
  store.run('INSERT INTO giveaway (message,guild,channel,prize,ends,winner_limit) VALUES (?,?,?,?,?,?)',
    messageId, guildId, channelId, 'Приз', now + 60_000, 2);
  await feature.work(guildId);
  assert.equal(patched[0].components[0].components[0].disabled, false);

  for (const id of ['111', '112', '113']) {
    const join = interaction('button', { user: id });
    await feature.interaction(join);
    assert.match(join.replyPayload.content, /Ты участвуешь/);
  }
  const repeated = interaction('button', { user: '111' });
  await feature.interaction(repeated);
  assert.match(repeated.replyPayload.content, /уже участвуешь/);
  now += 60_000;
  const late = interaction('button', { user: '114' });
  await feature.interaction(late);
  assert.match(late.replyPayload.content, /завершён/);

  fail = true;
  await feature.work(guildId);
  const drawn = store.get('SELECT * FROM giveaway WHERE message=?', messageId);
  const winners = JSON.parse(drawn.winners);
  assert.equal(drawn.phase, 'drawn');
  assert.equal(drawn.entrant_count, 3);
  assert.equal(new Set(winners).size, 2);
  assert.ok(winners.every(id => ['111', '112', '113'].includes(id)));

  now += 30_000;
  fail = false;
  feature = new Giveaways(client, store, guildId, () => now);
  await feature.work(guildId);
  const finished = store.get('SELECT * FROM giveaway WHERE message=?', messageId);
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.winners, drawn.winners);
  assert.deepEqual(patched.at(-1), patched.at(-2));
  assert.deepEqual(patched.at(-1).components, []);
});
