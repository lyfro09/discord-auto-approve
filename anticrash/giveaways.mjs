import { randomInt } from 'node:crypto';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder,
  PermissionFlagsBits, Routes, SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';

const createId = 'giveaway:create';
const joinId = 'giveaway:join';
const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };

export const giveawayCommand = new SlashCommandBuilder()
  .setName('giveaway').setDescription('Открыть форму создания розыгрыша')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator).toJSON();

export function giveawayDuration(input) {
  const parts = /^(?:(\d+)\s*ч\s*)?(?:(\d+)\s*м)?$/iu.exec(input.trim());
  const minutes = parts ? Number(parts[1] ?? 0) * 60 + Number(parts[2] ?? 0) : 0;
  const duration = minutes * 60_000;
  if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isFinite(new Date(Date.now() + duration).getTime())) {
    throw new Error('Укажи время в формате 1ч, 10м, 1ч 10м или 1ч10м.');
  }
  return duration;
}

function form() {
  const input = (id, label, style, max, placeholder) => {
    const text = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(true).setMaxLength(max);
    if (placeholder) text.setPlaceholder(placeholder);
    return new LabelBuilder().setLabel(label).setTextInputComponent(text);
  };
  return new ModalBuilder().setCustomId(createId).setTitle('Новый розыгрыш').addLabelComponents(
    input('prize', 'Приз', TextInputStyle.Paragraph, 1024, 'Что разыгрываем?'),
    input('duration', 'Длительность', TextInputStyle.Short, 32, '1ч, 10м или 1ч10м'),
    input('winners', 'Количество победителей', TextInputStyle.Short, 16, '1'),
  );
}

function card(row) {
  const winners = row.winners === null ? null : JSON.parse(row.winners);
  const finished = winners !== null;
  const opening = row.phase === 'opening';
  const result = winners?.length ? winners.slice(0, 100).map(id => `<@${id}>`).join(', ') : 'Никто не участвовал.';
  const extra = winners?.length > 100;
  const embed = {
    title: finished ? 'Розыгрыш завершён' : '🎉 Розыгрыш',
    color: finished ? 0x35aa88 : 0x5865f2,
    fields: [
      { name: 'Приз', value: row.prize },
      ...(finished
        ? [{ name: 'Участников', value: String(row.entrant_count), inline: true }]
        : [
        { name: 'Завершение', value: `<t:${Math.floor(row.ends / 1000)}:R>`, inline: true },
        { name: 'Победителей', value: String(row.winner_limit), inline: true },
        ]),
    ],
  };
  if (finished) embed.description = `**Победители**\n${result}${extra ? '\nПолный список во вложении.' : ''}`;
  const button = new ButtonBuilder().setCustomId(joinId).setStyle(ButtonStyle.Success)
    .setLabel(opening ? 'Открывается…' : 'Участвовать').setDisabled(opening);
  return {
    embeds: [embed],
    components: finished ? [] : [new ActionRowBuilder().addComponents(button).toJSON()],
    ...(extra && { files: [{ name: 'winners.txt', data: Buffer.from(winners.join('\n')) }] }),
  };
}

export class Giveaways {
  constructor(client, store, guild, clock = Date.now) {
    this.client = client;
    this.store = store;
    this.guild = guild;
    this.clock = clock;
    this.working = false;
  }

  handles(interaction) {
    return interaction.guildId === this.guild && (
      (interaction.isChatInputCommand() && interaction.commandName === giveawayCommand.name)
      || (interaction.isModalSubmit() && interaction.customId === createId)
      || (interaction.isButton() && interaction.customId === joinId)
    );
  }

  async interaction(event) {
    if (event.isButton()) {
      const content = event.user.bot ? 'Розыгрыш доступен участникам сервера.' : this.join(event);
      await event.reply({ ...privateReply, content });
      return;
    }
    if (!event.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      await event.reply({ ...privateReply, content: 'Создавать розыгрыши могут администраторы сервера.' });
      return;
    }
    if (event.isChatInputCommand()) {
      await event.showModal(form());
      return;
    }

    await event.deferReply({ flags: MessageFlags.Ephemeral });
    const prize = event.fields.getTextInputValue('prize').trim();
    const rawCount = event.fields.getTextInputValue('winners').trim();
    const limit = Number(rawCount);
    let ends;
    try {
      if (!prize) throw new Error('Впиши название или описание приза.');
      if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error('Количество победителей должно быть целым числом от 1.');
      }
      ends = this.clock() + giveawayDuration(event.fields.getTextInputValue('duration'));
    } catch (error) {
      await event.editReply({ content: error.message, allowedMentions: { parse: [] } });
      return;
    }
    const row = { prize, winner_limit: limit, ends, phase: 'opening', winners: null };
    const channel = event.channel;
    if (!channel?.isSendable()) {
      await event.editReply('Открой форму в канале, где бот может отправлять сообщения.');
      return;
    }
    let message;
    try {
      message = await channel.send({ ...card(row), allowedMentions: { parse: [] }, nonce: event.id, enforceNonce: true });
      this.store.run(`INSERT INTO giveaway (message,guild,channel,prize,ends,winner_limit)
        VALUES (?,?,?,?,?,?) ON CONFLICT(message) DO NOTHING`,
        message.id, this.guild, event.channelId, prize, ends, limit);
    } catch (error) {
      if (message) await message.delete().catch(() => {});
      console.error(`Розыгрыши · создание · ${error.message}`);
      await event.editReply('Не удалось создать розыгрыш. Проверь права бота на отправку сообщений и встраивание ссылок.');
      return;
    }
    await event.editReply({ content: `[Розыгрыш создан](${message.url})`, allowedMentions: { parse: [] } });
  }

  join(event) {
    const now = this.clock();
    return this.store.transaction(() => {
      const row = this.store.get('SELECT * FROM giveaway WHERE message=? AND guild=? AND channel=?',
        event.message.id, this.guild, event.channelId);
      if (!row || row.ends <= now || !['opening', 'open'].includes(row.phase)) return 'Приём заявок завершён.';
      const { changes } = this.store.run('INSERT OR IGNORE INTO giveaway_entry VALUES (?,?)', row.message, event.user.id);
      return changes ? 'Ты участвуешь в розыгрыше!' : 'Ты уже участвуешь в этом розыгрыше.';
    });
  }

  draw(message) {
    return this.store.transaction(() => {
      const row = this.store.get('SELECT * FROM giveaway WHERE message=?', message);
      if (row.winners !== null) return row;
      const members = this.store.all('SELECT member FROM giveaway_entry WHERE message=?', message).map(entry => entry.member);
      const count = Math.min(row.winner_limit, members.length);
      for (let index = 0; index < count; index++) {
        const selected = randomInt(index, members.length);
        [members[index], members[selected]] = [members[selected], members[index]];
      }
      const winners = JSON.stringify(members.slice(0, count));
      this.store.run("UPDATE giveaway SET phase='drawn',winners=?,entrant_count=? WHERE message=?", winners, members.length, message);
      return { ...row, phase: 'drawn', winners, entrant_count: members.length };
    });
  }

  async work(guild) {
    if (guild !== this.guild || this.working) return;
    this.working = true;
    try {
      const now = this.clock();
      const rows = this.store.all(`SELECT * FROM giveaway WHERE guild=? AND due<=?
        AND (phase IN ('opening','drawn') OR (phase='open' AND ends<=?))
        ORDER BY ends LIMIT 12`, guild, now, now);
      for (const row of rows) {
        const current = row.phase === 'drawn' ? row
          : row.ends <= this.clock() ? this.draw(row.message) : { ...row, phase: 'open' };
        const { files, ...body } = card(current);
        try {
          await this.client.rest.patch(Routes.channelMessage(row.channel, row.message), {
            body: { ...body, allowed_mentions: { parse: [] },
              ...(files && { attachments: [{ id: 0, filename: files[0].name }] }) },
            files,
          });
          this.store.run('UPDATE giveaway SET phase=?,due=0 WHERE message=?',
            current.phase === 'drawn' ? 'finished' : 'open', row.message);
        } catch (error) {
          if (error.code === 10003 || error.code === 10008) {
            this.store.run("UPDATE giveaway SET phase='missing' WHERE message=?", row.message);
          } else {
            this.store.run('UPDATE giveaway SET due=? WHERE message=?', this.clock() + 30_000, row.message);
            console.error(`Розыгрыши · сообщение ${row.message} · ${error.message}`);
          }
        }
      }
    } finally {
      this.working = false;
    }
  }
}
