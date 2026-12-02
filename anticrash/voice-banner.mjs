import { fileURLToPath } from 'node:url';
import { GuildFeature, PermissionFlagsBits } from 'discord.js';

const portrait = fileURLToPath(new URL('./voice-banner.jpeg', import.meta.url));
const interval = 60_000;
let background;

export async function renderVoiceBanner(count) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Число участников должно быть целым и неотрицательным.');
  const { default: sharp } = await import('sharp');
  background ??= sharp(portrait).resize(540, 540).png().toBuffer().catch(error => {
    background = undefined;
    throw error;
  });
  const width = 960;
  const height = 540;
  const digits = String(count);
  const size = Math.min(128, Math.floor(480 / digits.length));
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs>
      <linearGradient id="fade">
        <stop offset="0" stop-color="#000"/>
        <stop offset="1" stop-color="#000" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <rect x="420" y="0" width="115" height="540" fill="url(#fade)"/>
    <g font-family="DejaVu Sans, sans-serif" font-weight="700">
      <circle cx="92" cy="170" r="7" fill="#6ee7a1"/>
      <text x="115" y="183" fill="#dedede" font-size="37" letter-spacing="3">В ГОЛОСЕ</text>
      <text x="80" y="328" fill="#fff" font-size="${size}">${digits}</text>
    </g>
  </svg>`);
  return sharp({ create: { width, height, channels: 3, background: '#000' } })
    .composite([{ input: await background, left: 420, top: 0 }, { input: overlay }]).png().toBuffer();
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
    if (count === this.lastCount && guild.banner === this.lastBanner) return;

    this.updating = true;
    this.nextUpdate = now + interval;
    try {
      const image = await this.render(count);
      const updated = await guild.setBanner(image, 'Счётчик участников в голосовых каналах');
      this.lastCount = count;
      this.lastBanner = updated.banner;
    } finally {
      // Start the cooldown from completion when Discord has delayed the request.
      this.nextUpdate = this.clock() + interval;
      this.updating = false;
    }
  }
}
