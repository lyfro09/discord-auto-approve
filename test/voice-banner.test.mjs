import assert from 'node:assert/strict';
import test from 'node:test';
import { GuildFeature, PermissionsBitField } from 'discord.js';
import sharp from 'sharp';
import { renderVoiceBanner, VoiceBanner, voiceOccupancy } from '../anticrash/voice-banner.mjs';

test('баннер 16:9 поддерживает ноль и перерисовывает счётчик', async () => {
  const empty = await renderVoiceBanner(0);
  const active = await renderVoiceBanner(23);
  const { width, height, format } = await sharp(active).metadata();
  assert.deepEqual({ width, height, format }, { width: 960, height: 540, format: 'png' });
  assert.notDeepEqual(empty, active);
});

test('баннер считает людей в голосе и обновляется при изменении с минутной паузой', async () => {
  let time = 0;
  const images = [];
  const cache = new Map([
    ['10', { channelId: '4', member: { user: { bot: false } } }],
    ['20', { channelId: '4', member: { user: { bot: true } } }],
    ['30', { id: '30', channelId: '5' }],
    ['40', { channelId: null, member: { user: { bot: false } } }],
  ]);
  const guild = {
    id: '1', banner: null, features: [], voiceStates: { cache },
    members: { me: { permissions: new PermissionsBitField() } },
    client: { users: { cache: new Map([['30', { bot: false }]]) } },
    async setBanner(image) {
      images.push(Number(image.toString()));
      this.banner = image.toString();
      return this;
    },
  };
  const banner = new VoiceBanner(guild.id, true, async count => Buffer.from(String(count)), () => time);
  assert.equal(voiceOccupancy(guild), 2);
  await banner.update(guild);
  guild.features = [GuildFeature.Banner];
  await banner.update(guild);
  assert.deepEqual(images, []);
  guild.members.me.permissions.add('ManageGuild');
  await banner.update(guild);
  assert.deepEqual(images, [2]);

  time += 60_000;
  await banner.update(guild);
  assert.deepEqual(images, [2]);
  cache.get('10').channelId = null;
  await banner.update(guild);
  cache.get('30').channelId = null;
  await banner.update(guild);
  assert.deepEqual(images, [2, 1]);
  time += 60_000;
  await banner.update(guild);
  assert.deepEqual(images, [2, 1, 0]);
});
