import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GuildFeature, PermissionsBitField } from 'discord.js';
import sharp from 'sharp';
import { renderVoiceBanner, VoiceBanner, voiceOccupancy } from '../anticrash/voice-banner.mjs';

test('статический баннер 16:9 поддерживает ноль и перерисовывает счётчик', async () => {
  const empty = await renderVoiceBanner(0, false);
  const active = await renderVoiceBanner(23, false);
  const { width, height, format } = await sharp(active).metadata();
  assert.deepEqual({ width, height, format }, { width: 960, height: 540, format: 'png' });
  assert.notDeepEqual(empty, active);
});

test('счётчик виден на первом и последнем кадрах GIF с сохранёнными задержками', async () => {
  const asset = fileURLToPath(new URL('../anticrash/voice-banner.gif', import.meta.url));
  const source = await sharp(asset, { animated: true }).metadata();
  const image = await renderVoiceBanner(23);
  const { width, pageHeight, format, pages, loop, delay } = await sharp(image, { animated: true }).metadata();
  assert.deepEqual({ width, pageHeight, format }, { width: 960, pageHeight: 540, format: 'gif' });
  assert.ok(pages > 1);
  assert.deepEqual({ pages, loop, delay }, { pages: source.pages, loop: source.loop, delay: source.delay });
  for (const page of [0, pages - 1]) {
    const digits = await sharp(image, { page }).extract({ left: 80, top: 320, width: 140, height: 85 })
      .removeAlpha().raw().toBuffer();
    assert.ok(digits.some(value => value > 230), `Счётчик отсутствует на кадре ${page}`);
  }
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
