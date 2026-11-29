import { strict as assert } from 'node:assert';
import test from 'node:test';
import { ChannelType, OverwriteType, PermissionFlagsBits as P } from 'discord.js';
import { Store } from '../anticrash/store.mjs';
import { applyConnectPlan, planLock, planUnlock, roomPanel, VoiceRooms } from '../anticrash/voice-rooms.mjs';

const guild = '100';
const lobby = '101';
const owner = '102';
const bot = '103';
const roomId = '104';
const staff = '105';
const guest = '106';
const role = OverwriteType.Role;
const memberType = OverwriteType.Member;
const overwrite = (id, type, allow = 0n, deny = 0n) => ({ id, type, allow, deny });
const byId = list => new Map(list.map(item => [item.id, item]));

test('закрытие убирает право входа из переопределений ролей и оставляет вход владельцу, открытие восстанавливает права', () => {
  const original = [
    overwrite(guild, role, P.Connect | P.ViewChannel),
    overwrite(staff, role, P.Connect | P.Stream),
    overwrite(guest, memberType, P.Connect),
  ];
  const plan = planLock(original, guild, owner, bot);
  const locked = applyConnectPlan(original, plan).overwrites;
  const lookup = byId(locked);
  assert.equal(lookup.get(guild).deny, P.Connect);
  assert.equal(lookup.get(staff).allow, P.Stream);
  assert.equal(lookup.get(guest).allow, 0n);
  assert.equal(lookup.get(owner).allow, P.Connect);
  assert.equal(lookup.get(bot).allow, P.Connect);
  assert.deepEqual(applyConnectPlan(locked, plan).changed, false);
  const restored = applyConnectPlan(locked, planUnlock(locked, plan)).overwrites;
  assert.deepEqual(restored, original);

  // An administrator's override removal must not recreate it on unlock.
  const external = locked.filter(item => item.id !== staff);
  const after = applyConnectPlan(external, planUnlock(external, plan)).overwrites;
  assert.equal(after.some(item => item.id === staff), false);
});

function fakeRoom(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const voiceStates = { cache: new Map() };
  const messages = [];
  const operations = [];
  const channels = new Map();
  const makeChannel = (id, entries = []) => {
    const channel = {
      id, type: ChannelType.GuildVoice, parentId: '111',
      permissionsFor: () => ({ has: () => true }),
      permissionOverwrites: {
        cache: new Map(),
        set: async values => {
          channel.permissionOverwrites.cache = byId(values.map(item => ({
            ...item, allow: { bitfield: item.allow }, deny: { bitfield: item.deny },
          })));
        },
      },
      delete: async () => { operations.push('delete'); channels.delete(id); },
    };
    void channel.permissionOverwrites.set(entries);
    channels.set(id, channel);
    return channel;
  };
  const server = {
    id: guild, available: true, voiceStates,
    channels: {
      fetch: async id => channels.get(id),
      create: async options => {
        operations.push('create');
        assert.equal(options.parent, '111');
        return makeChannel(roomId, options.permissionOverwrites);
      },
    },
    members: {
      fetchMe: async () => ({ id: bot }),
      fetch: async () => ({ id: guest, pending: false, user: {}, guild }),
    },
  };
  makeChannel(lobby, [overwrite(guild, role, P.Connect | P.ViewChannel)]);
  const client = { user: { id: bot }, guilds: { cache: new Map([[guild, server]]) } };
  const state = new VoiceRooms(client, store, guild, lobby);
  const user = {
    id: owner, displayName: 'Тест', user: { bot: false },
    voice: { setChannel: async channel => {
      operations.push('move');
      voiceStates.cache.set(owner, { channelId: channel.id });
    } },
    send: async message => { messages.push(message); return { id: '210', channelId: '211' }; },
  };
  return { store, server, state, user, messages, operations, channels };
}

test('вход создаёт одну комнату, переносит владельца и отправляет одну панель управления', async t => {
  const { state, server, user, operations, messages } = fakeRoom(t);
  const arrival = { guild: server, id: owner, channelId: lobby, member: user };
  server.voiceStates.cache.set(owner, { channelId: lobby });
  await Promise.all([state.voiceChanged({ channelId: null }, arrival), state.voiceChanged({ channelId: null }, arrival)]);
  assert.deepEqual(operations, ['create', 'move']);
  assert.equal(messages.length, 1);
  const [close, open, invite] = messages[0].components[0].toJSON().components;
  assert.equal(close.disabled, false);
  assert.equal(open.disabled, true);
  assert.equal(invite.disabled, true);
  assert.equal(state.byOwner(guild, owner).expires, null);
});

test('панель разрешает закрытие только владельцу и приглашение только в закрытую комнату', async t => {
  const { state, server, user, channels } = fakeRoom(t);
  server.voiceStates.cache.set(owner, { channelId: lobby });
  await state.voiceChanged({ channelId: null }, { guild: server, id: owner, channelId: lobby, member: user });
  const room = state.byOwner(guild, owner);
  const channel = channels.get(roomId);
  const replies = [];
  const stranger = {
    user: { id: guest }, isButton: () => true, isModalSubmit: () => false, inGuild: () => false,
    customId: `voice-room:close:${roomId}`, reply: async response => replies.push(response),
  };
  await state.interaction(stranger);
  assert.match(replies[0].content, /недоступна/);
  assert.equal(state.byChannel(roomId).state.lock, null);
  await assert.rejects(state.change(server, room, channel, 'add', guest), /Сначала закрой/);
  await state.change(server, room, channel, 'close');
  assert.equal(roomPanel(room).components[0].toJSON().components[2].disabled, false);
  await state.change(server, room, channel, 'add', guest);
  assert.equal(channel.permissionOverwrites.cache.get(guest).allow.bitfield, P.Connect);
  await state.change(server, room, channel, 'open');
  assert.equal(channel.permissionOverwrites.cache.has(guest), false);
});

test('уход владельца ставит таймер, возвращение отменяет, истёкший срок удаляет только его комнату', async t => {
  const { state, server, user, operations, channels } = fakeRoom(t);
  server.voiceStates.cache.set(owner, { channelId: lobby });
  await state.voiceChanged({ channelId: null }, { guild: server, id: owner, channelId: lobby, member: user });

  const before = Date.now();
  server.voiceStates.cache.delete(owner);
  await state.voiceChanged({ channelId: roomId }, { guild: server, id: owner, channelId: null, member: user });
  const scheduled = state.byChannel(roomId).expires;
  assert.ok(scheduled >= before + 10 * 60_000 && scheduled <= Date.now() + 10 * 60_000);
  await state.work(server);
  assert.equal(operations.includes('delete'), false);

  server.voiceStates.cache.set(owner, { channelId: roomId });
  await state.voiceChanged({ channelId: null }, { guild: server, id: owner, channelId: roomId, member: user });
  assert.equal(state.byChannel(roomId).expires, null);
  server.voiceStates.cache.delete(owner);
  state.expiry(state.byChannel(roomId), Date.now() - 1);
  await new VoiceRooms(state.client, state.store, guild, lobby).work(server);
  assert.deepEqual(operations, ['create', 'move', 'delete']);
  assert.equal(state.byChannel(roomId), undefined);
  assert.ok(channels.has(lobby));
});
