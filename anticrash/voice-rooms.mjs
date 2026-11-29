import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder, AuditLogEvent as A, ButtonBuilder, ButtonStyle, ChannelType,
  LabelBuilder, ModalBuilder, OverwriteType, PermissionFlagsBits as P, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { isId } from './policy.mjs';

const tenMinutes = 10 * 60_000;
const panelPrefix = 'voice-room';
const voiceChannel = channel => channel?.type === ChannelType.GuildVoice;
const lockedChannelPermissions = [P.ViewChannel, P.Connect, P.ManageChannels, P.ManageRoles, P.MoveMembers];
const overwriteEntries = channel => [...channel.permissionOverwrites.cache.values()].map(item => ({
  id: item.id, type: item.type, allow: item.allow.bitfield, deny: item.deny.bitfield,
}));
const connectOf = item => ((item?.allow ?? 0n) & P.Connect) ? 1 : ((item?.deny ?? 0n) & P.Connect) ? -1 : 0;
const read = row => row && { ...row, state: JSON.parse(row.state) };
const unknownChannel = error => error.code === 10003 || error.status === 404;

export function planLock(overwrites, guild, owner, bot) {
  const plan = new Map();
  const add = (id, type, after) => {
    const item = overwrites.find(overwrite => overwrite.id === id);
    const before = connectOf(item);
    if (before === after) plan.delete(id);
    else plan.set(id, { id, type, before, after, existed: !!item });
  };
  for (const item of overwrites) {
    if (item.id !== guild && item.id !== owner && item.id !== bot && connectOf(item) === 1) add(item.id, item.type, 0);
  }
  add(guild, OverwriteType.Role, -1);
  add(owner, OverwriteType.Member, 1);
  add(bot, OverwriteType.Member, 1);
  return [...plan.values()];
}

export function applyConnectPlan(overwrites, plan) {
  const current = new Map(overwrites.map(item => [item.id, { ...item }]));
  let changed = false;
  for (const patch of plan) {
    const now = current.get(patch.id);
    const before = connectOf(now);
    if (before === patch.after) continue;
    if (before !== patch.before || (now && now.type !== patch.type)) {
      throw new Error('Права комнаты недавно изменились. Повтори действие.');
    }
    const allow = ((now?.allow ?? 0n) & ~P.Connect) | (patch.after === 1 ? P.Connect : 0n);
    const deny = ((now?.deny ?? 0n) & ~P.Connect) | (patch.after === -1 ? P.Connect : 0n);
    if (patch.removeEmpty && allow === 0n && deny === 0n) current.delete(patch.id);
    else current.set(patch.id, { id: patch.id, type: patch.type, allow, deny });
    changed = true;
  }
  return { changed, overwrites: [...current.values()] };
}

export function planUnlock(overwrites, lock) {
  return lock.filter(patch => {
    const current = overwrites.find(item => item.id === patch.id);
    return current?.type === patch.type && connectOf(current) === patch.after;
  }).map(patch => ({ ...patch, before: patch.after, after: patch.before, removeEmpty: !patch.existed }));
}

const button = (room, action, label, style, disabled) =>
  new ButtonBuilder().setCustomId(`${panelPrefix}:${action}:${room.channel}`)
    .setLabel(label).setStyle(style).setDisabled(disabled);

export function roomPanel(room, notice) {
  const closed = !!room.state.lock;
  return {
    embeds: [{
      title: 'Твоя голосовая комната',
      color: closed ? 0x5865f2 : 0x35aa88,
      description: [`<#${room.channel}>`, 'Комната удалится через 10 минут после твоего выхода. Возвращение сбросит таймер.', notice].filter(Boolean).join('\n'),
      fields: [{ name: 'Доступ', value: closed ? 'Закрыта · вход по приглашению' : 'Открыта', inline: true }],
    }],
    components: [new ActionRowBuilder().addComponents(
      button(room, 'close', 'Закрыть', ButtonStyle.Secondary, closed),
      button(room, 'open', 'Открыть', ButtonStyle.Success, !closed),
      button(room, 'invite', 'Добавить человека', ButtonStyle.Primary, !closed),
    )],
    allowedMentions: { parse: [] },
  };
}

function inviteModal(channel) {
  return new ModalBuilder().setCustomId(`${panelPrefix}:add:${channel}`).setTitle('Открыть доступ в комнату')
    .addLabelComponents(new LabelBuilder().setLabel('Имя пользователя Discord или ID')
      .setTextInputComponent(new TextInputBuilder().setCustomId('member')
        .setStyle(TextInputStyle.Short).setPlaceholder('Например, username').setRequired(true).setMaxLength(64)));
}

export class VoiceRooms {
  constructor(client, store, guild, lobby) {
    this.client = client;
    this.store = store;
    this.guild = guild;
    this.lobby = lobby;
    this.enabled = isId(guild) && isId(lobby);
    this.inProgress = new Map();
    this.lobbyReady = false;
    this.checkLobbyAt = 0;
  }

  byOwner(guild, owner) {
    return read(this.store.get('SELECT * FROM voice_room WHERE guild=? AND owner=?', guild, owner));
  }

  byChannel(channel) {
    return read(this.store.get('SELECT * FROM voice_room WHERE channel=?', channel));
  }

  save(room) {
    this.store.run('UPDATE voice_room SET state=? WHERE channel=?', JSON.stringify(room.state), room.channel);
  }

  expiry(room, at) {
    this.store.run('UPDATE voice_room SET expires=? WHERE channel=?', at, room.channel);
  }

  forget(channel) {
    this.store.run('DELETE FROM voice_room WHERE channel=?', channel);
  }

  serial(owner, action) {
    const task = (this.inProgress.get(owner) ?? Promise.resolve()).catch(() => {}).then(action);
    this.inProgress.set(owner, task);
    return task.finally(() => {
      if (this.inProgress.get(owner) === task) this.inProgress.delete(owner);
    });
  }

  audit(guild, action, target, kind) {
    const reason = `voice-room:${randomUUID()}`;
    this.store.run('INSERT INTO expected VALUES (?,?,?,?,?,?,?)', guild, reason, action, target, kind, null, Date.now());
    return reason;
  }

  ownerHere(guild, room) {
    return guild.voiceStates.cache.get(room.owner)?.channelId === room.channel;
  }

  async getChannel(guild, id) {
    try { return await guild.channels.fetch(id, { force: true }); }
    catch (error) { if (unknownChannel(error)) return null; throw error; }
  }

  async creationChannel(guild) {
    const lobby = await this.getChannel(guild, this.lobby);
    const bot = await guild.members.fetchMe();
    if (!voiceChannel(lobby) || !lobby.permissionsFor(bot)?.has(lockedChannelPermissions)) {
      throw new Error('В канале создания боту нужны View Channel, Connect, Manage Channels, Manage Roles и Move Members.');
    }
    return lobby;
  }

  async voiceChanged(before, after) {
    const { guild } = after;
    if (!this.enabled || guild.id !== this.guild || before.channelId === after.channelId) return;
    const owner = after.id;
    const room = this.byOwner(guild.id, owner);
    if (room && after.channelId === room.channel) this.expiry(room, null);
    else if (room && before.channelId === room.channel && room.expires == null) this.expiry(room, Date.now() + tenMinutes);
    if (after.channelId !== this.lobby || !after.member || after.member.user.bot) return;
    await this.serial(owner, () => this.enterLobby(guild, after.member));
  }

  async enterLobby(guild, member) {
    const inLobby = () => guild.voiceStates.cache.get(member.id)?.channelId === this.lobby;
    if (!inLobby() || member.pending || this.store.getQuarantine(guild.id, member.id)) return;
    let room = this.byOwner(guild.id, member.id);
    let channel = room && await this.getChannel(guild, room.channel);
    if (room && !voiceChannel(channel)) {
      this.forget(room.channel);
      room = null;
    }

    if (!room) {
      const lobby = await this.creationChannel(guild);
      if (!inLobby()) return;
      const reason = this.audit(guild.id, A.ChannelCreate, guild.id, 'voice-room-create');
      const name = Array.from(member.displayName.replace(/[\u0000-\u001f]/g, ' ')).slice(0, 70).join('');
      channel = await guild.channels.create({
        name: `🎧・${name}`,
        type: ChannelType.GuildVoice,
        parent: lobby.parentId ?? undefined,
        permissionOverwrites: overwriteEntries(lobby),
        reason,
      });
      this.store.run('UPDATE expected SET target=? WHERE guild=? AND reason=?', channel.id, guild.id, reason);
      try {
        this.store.run('INSERT INTO voice_room VALUES (?,?,?,?,?)',
          guild.id, member.id, channel.id, Date.now() + tenMinutes, JSON.stringify({ lock: null, pending: null, panel: null }));
      } catch (error) {
        await this.deleteChannel(guild, channel).catch(() => {});
        throw error;
      }
      room = this.byOwner(guild.id, member.id);
    }

    if (!inLobby() || this.store.getQuarantine(guild.id, member.id)) return;
    await member.voice.setChannel(channel, 'Перенос владельца в личную комнату');
    if (this.ownerHere(guild, room)) this.expiry(room, null);
    if (room.state.panel) return;
    try {
      const message = await member.send(roomPanel(room));
      room.state.panel = { channel: message.channelId, message: message.id };
      this.save(room);
    } catch (error) {
      if (error.code !== 50007) console.error(`Голосовые комнаты: не удалось отправить панель. ${error.message}`);
    }
  }

  async deleteChannel(guild, channel) {
    const reason = this.audit(guild.id, A.ChannelDelete, channel.id, 'voice-room-delete');
    await channel.delete(reason);
  }

  async work(guild) {
    if (!this.enabled || guild.id !== this.guild || !guild.available) return;
    if (!this.lobbyReady && this.checkLobbyAt <= Date.now()) {
      try {
        await this.creationChannel(guild);
        this.lobbyReady = true;
        console.log('Голосовые комнаты: канал создания доступен.');
      } catch (error) {
        this.checkLobbyAt = Date.now() + 60_000;
        console.error(`Голосовые комнаты: ${error.message}`);
      }
    }
    const rows = this.store.all('SELECT * FROM voice_room WHERE guild=?', guild.id).map(read);
    for (const room of rows) {
      const here = this.ownerHere(guild, room);
      if (here && room.expires != null) this.expiry(room, null);
      if (!here && room.expires == null) this.expiry(room, Date.now() + tenMinutes);
      const pending = room.state.pending && (room.state.pending.retryAt ?? 0) <= Date.now();
      if (!pending && (here || room.expires == null || room.expires > Date.now())) continue;
      if (this.inProgress.has(room.owner)) continue;
      await this.serial(room.owner, async () => {
        const current = this.byChannel(room.channel);
        if (!current) return;
        try {
          const channel = await this.getChannel(guild, current.channel);
          const fresh = this.byChannel(current.channel);
          if (!fresh) return;
          if (!voiceChannel(channel)) {
            this.forget(current.channel);
          } else if (!this.ownerHere(guild, fresh) && fresh.expires != null && fresh.expires <= Date.now()) {
            await this.deleteChannel(guild, channel);
            this.forget(current.channel);
          } else if (fresh.state.pending && (fresh.state.pending.retryAt ?? 0) <= Date.now()) {
            await this.flush(fresh, channel);
          }
        } catch (error) {
          if (unknownChannel(error)) this.forget(current.channel);
          else {
            if (current.expires != null && current.expires <= Date.now()) this.expiry(current, Date.now() + 60_000);
            console.error(`Голосовые комнаты: ${error.message}`);
          }
        }
      });
    }
  }

  async flush(room, channel) {
    const pending = room.state.pending;
    const { changes, lock } = pending;
    let next;
    try {
      next = applyConnectPlan(overwriteEntries(channel), changes);
    } catch (error) {
      room.state.pending = null;
      this.save(room);
      throw error;
    }
    if (next.changed) {
      const reason = this.audit(room.guild, -1, room.channel, 'voice-room-access');
      try {
        await channel.permissionOverwrites.set(next.overwrites, reason);
      } catch (error) {
        if ([400, 403, 404].includes(error.status)) room.state.pending = null;
        else pending.retryAt = Date.now() + 30_000;
        this.save(room);
        throw error;
      }
    }
    room.state.lock = lock;
    room.state.pending = null;
    this.save(room);
  }

  async resolveMember(guild, input) {
    const query = input.trim().replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '');
    if (isId(query)) {
      try { return await guild.members.fetch({ user: query, force: true }); }
      catch (error) { if (error.code !== 10007) throw error; }
    } else if (query) {
      const matches = (await guild.members.search({ query, limit: 50 })).filter(member =>
        [member.user.username, member.displayName].some(name => name.toLowerCase() === query.toLowerCase()));
      if (matches.size === 1) return matches.first();
      if (matches.size > 1) throw new Error('Нашлось несколько участников. Введи точное имя пользователя или ID.');
    }
    throw new Error('Участник не найден на сервере.');
  }

  async change(guild, room, channel, action, input) {
    if (room.state.pending) {
      await this.flush(room, channel);
      channel = await this.getChannel(guild, room.channel);
      if (!voiceChannel(channel)) throw new Error('Комната уже удалена.');
    }
    const old = overwriteEntries(channel);
    let changes, lock;
    if (action === 'close' || action === 'open') {
      const toClose = action === 'close';
      if (!!room.state.lock === toClose) return;
      changes = toClose ? planLock(old, guild.id, room.owner, this.client.user.id) : planUnlock(old, room.state.lock);
      lock = toClose ? changes : null;
    } else {
      if (!room.state.lock) throw new Error('Сначала закрой комнату.');
      const target = await this.resolveMember(guild, input);
      if (target.pending || this.store.getQuarantine(guild.id, target.id)) throw new Error('Участнику пока нельзя открыть доступ.');
      if (!channel.permissionsFor(target)?.has(P.ViewChannel)) throw new Error('Участник не видит эту комнату по правилам сервера.');
      const item = old.find(overwrite => overwrite.id === target.id);
      const before = connectOf(item);
      if (before === 1) return;
      const patch = { id: target.id, type: OverwriteType.Member, before, after: 1, existed: !!item };
      const original = room.state.lock.find(entry => entry.id === target.id);
      changes = [patch];
      lock = room.state.lock.filter(entry => entry.id !== target.id);
      lock.push(original ? { ...original, after: 1 } : patch);
    }
    room.state.pending = { changes, lock };
    this.save(room);
    await this.flush(room, channel);
  }

  async interaction(event) {
    if (!this.enabled || !(event.isButton() || event.isModalSubmit()) || !event.customId?.startsWith(`${panelPrefix}:`)) return false;
    const [, action, id] = event.customId.split(':');
    if (event.inGuild() || !isId(id)) return false;
    const room = this.byChannel(id);
    if (!room || room.guild !== this.guild || room.owner !== event.user.id) {
      await event.reply({ content: 'Эта комната уже удалена или недоступна.' });
      return true;
    }
    if (event.isButton() && action === 'invite') {
      if (!room.state.lock) await event.reply({ content: 'Сначала закрой комнату.' });
      else await event.showModal(inviteModal(room.channel));
      return true;
    }
    if (!(event.isButton() && ['close', 'open'].includes(action)) && !(event.isModalSubmit() && action === 'add')) return false;

    const updatePanel = event.isButton() || event.isFromMessage();
    if (updatePanel) await event.deferUpdate();
    else await event.deferReply();
    try {
      const guild = this.client.guilds.cache.get(room.guild);
      if (!guild?.available) throw new Error('Discord-сервер временно недоступен.');
      await this.serial(room.owner, async () => {
        const fresh = this.byChannel(room.channel);
        const channel = fresh && await this.getChannel(guild, fresh.channel);
        if (!fresh || !voiceChannel(channel)) throw new Error('Комната уже удалена.');
        await this.change(guild, fresh, channel, action, action === 'add' ? event.fields.getTextInputValue('member') : null);
        const notice = action === 'add' ? 'Доступ открыт.' : null;
        await event.editReply(updatePanel ? roomPanel(fresh, notice) : { content: notice });
      });
    } catch (error) {
      const notice = error.status ? 'Не удалось изменить права комнаты. Проверь доступ бота.' : error.message;
      await event.editReply(updatePanel ? roomPanel(this.byChannel(room.channel) ?? room, notice) : { content: notice })
        .catch(() => {});
    }
    return true;
  }
}
