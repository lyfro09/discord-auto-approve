import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { field, literal, userRef } from './presentation.mjs';

export const releasePrefix = 'quarantine-release';
const phases = {
  active: 'Доступ к каналам ограничен.',
  partial: 'Часть ограничений не удалось применить.',
  absent: 'Участник сейчас вне сервера.',
  'release-partial': 'Часть ограничений ещё действует.',
};

export const canPreviewRelease = row => row != null && Object.hasOwn(phases, row.phase);

export function releaseButton(action, id, label, style) {
  return new ButtonBuilder().setCustomId(`${releasePrefix}:${action}:${id}`).setLabel(label).setStyle(style);
}

export function quarantineNotice(store, guild, channel) {
  // Keep failed deliveries in the outbox and post at most one card per case and channel.
  store.transaction(() => {
    const cases = store.all(`SELECT q.id,q.member,q.phase,q.reason,q.at FROM quarantine q
      WHERE q.guild=? AND (q.phase IN ('active','partial','release-partial')
        OR (q.phase='absent' AND json_type(q.data,'$.snapshot')='object'))
      AND NOT EXISTS (SELECT 1 FROM log l WHERE l.guild=q.guild
        AND l.status IN ('queued','sent')
        AND json_extract(l.presentation,'$.quarantineId')=q.id
        AND json_extract(l.presentation,'$.quarantineChannel')=?)
      ORDER BY q.id LIMIT 8`, guild, channel);
    for (const row of cases) {
      store.log(guild, {
        title: 'Карантин участника',
        tone: row.phase === 'active' ? 'quarantine' : 'alert',
        description: phases[row.phase],
        fields: [field('Причина', literal(row.reason), false)],
        footer: `Карантин №${row.id}`,
        at: row.at,
        quarantineId: row.id,
        quarantineChannel: channel,
        quarantineMember: row.member,
      });
    }
  });
}

export function quarantineMessage(card, payload) {
  return {
    ...payload,
    content: [userRef(card.quarantineMember), payload.content].filter(Boolean).join('\n').slice(0, 2000),
    allowedMentions: { parse: [], users: [card.quarantineMember] },
    components: [new ActionRowBuilder().addComponents(
      releaseButton('start', card.quarantineId, 'Снять карантин', ButtonStyle.Primary),
    )],
  };
}
