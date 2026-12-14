import { fileURLToPath } from 'node:url';
import { GuildFeature, PermissionFlagsBits } from 'discord.js';

const background = fileURLToPath(new URL('./voice-banner.gif', import.meta.url));
const interval = 60_000;

export async function renderVoiceBanner(count, animated = true) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Число участников должно быть целым и неотрицательным.');
  const { default: sharp } = await import('sharp');
  const digits = String(count);
  const size = Math.min(128, Math.floor(480 / digits.length));
  // Discord crops the banner vertically and places the server name over its top edge.
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540">
    <g font-family="DejaVu Sans, sans-serif" font-weight="700">
      <circle cx="89" cy="238" r="7" fill="#80ff53"/>
      <text x="109" y="250" fill="#e1eddc" font-size="33" letter-spacing="3">В ГОЛОСЕ</text>
      <text x="78" y="402" fill="#fff" font-size="${size}">${digits}</text>
    </g>
  </svg>`);
  const image = sharp(background, { animated })
    .composite([{ input: overlay, tile: animated, gravity: 'northwest' }]);
  return animated
    ? image.gif({ keepDuplicateFrames: true, effort: 3 }).toBuffer()
    : image.png().toBuffer();
}

export function voiceOccupancy(guild) {
  let count = 0;
  for (const state of guild.voiceStates.cache.values()) {
    if (!state.channelId) continue;
    const user = state.member?.user ?? guild.client.users.cache.get(state.id);
    if (user?.bot === false) count++;
  }
  return count;
}

export class VoiceBanner {
  constructor(guildId, enabled, render = renderVoiceBanner, clock = Date.now) {
    this.guildId = enabled ? guildId : null;
    this.render = render;
    this.clock = clock;
    this.nextUpdate = 0;
  }

  async update(guild) {
    const now = this.clock();
    if (guild.id !== this.guildId || this.updating || now < this.nextUpdate
      || !guild.features.includes(GuildFeature.Banner)) return;
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) return;
    const count = voiceOccupancy(guild);
    const animated = guild.features.includes(GuildFeature.AnimatedBanner);
    if (count === this.lastCount && guild.banner === this.lastBanner && animated === this.lastAnimated) return;

    this.updating = true;
    this.nextUpdate = now + interval;
    try {
      const image = await this.render(count, animated);
      const updated = await guild.setBanner(image, 'Счётчик участников в голосовых каналах');
      this.lastCount = count;
      this.lastBanner = updated.banner;
      this.lastAnimated = animated;
    } finally {
      // Start the cooldown from completion when Discord has delayed the request.
      this.nextUpdate = this.clock() + interval;
      this.updating = false;
    }
  }
}
