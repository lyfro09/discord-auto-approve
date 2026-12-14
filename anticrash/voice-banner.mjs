import { fileURLToPath } from 'node:url';
import { GuildFeature, PermissionFlagsBits } from 'discord.js';

const artwork = fileURLToPath(new URL('./voice-banner.png', import.meta.url));
const interval = 60_000;
const width = 960;
const height = 540;
// This rectangle surrounds the logo on the original 600 × 240 artwork.
const logoBounds = { left: 153, top: 72, width: 294, height: 92 };
const logoBackground = '#08120f';
const logoSteps = 12;
let artworkLayers;

async function prepareArtwork(sharp) {
  const { left, top, width: logoWidth, height: logoHeight } = logoBounds;
  const patch = await sharp({ create: { width: logoWidth, height: logoHeight, channels: 3, background: logoBackground } })
    .png().toBuffer();
  const [clean, logo] = await Promise.all([
    sharp(artwork).composite([{ input: patch, left, top }]).png().toBuffer(),
    sharp(artwork).extract(logoBounds).png().toBuffer(),
  ]);
  const background = await sharp(clean).resize(width, height, { fit: 'fill' }).png().toBuffer();
  return { background, logoData: logo.toString('base64') };
}

function frame(sharp, background, overlay) {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${overlay}</svg>`);
  return sharp(background).composite([{ input: svg }]).png({ compressionLevel: 1 }).toBuffer();
}

function counterOverlay(count, opacity) {
  const digits = String(count);
  const size = Math.min(156, Math.floor(560 / digits.length));
  // Keep the text below the server name when Discord crops the banner vertically.
  return `<g font-family="DejaVu Sans, sans-serif" font-weight="700" text-anchor="middle" opacity="${opacity}">
    <text x="480" y="348" fill="#f3fcf7" font-size="${size}">${digits}</text>
    <text x="480" y="396" fill="#c5ded2" font-size="35">в войсе</text>
  </g>`;
}

function logoOverlay(data, step) {
  const progress = step / logoSteps;
  const ease = progress * progress * (3 - 2 * progress);
  const scale = 1.6 * (0.32 + 0.68 * ease);
  const logoWidth = logoBounds.width * scale;
  const logoHeight = logoBounds.height * scale;
  return `<image href="data:image/png;base64,${data}" x="${(width - logoWidth) / 2}"
    y="${(height - logoHeight) / 2}" width="${logoWidth}" height="${logoHeight}" opacity="${ease}"/>`;
}

export async function renderVoiceBanner(count, animated = true) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Число участников должно быть целым и неотрицательным.');
  const { default: sharp } = await import('sharp');
  artworkLayers ??= prepareArtwork(sharp).catch(error => {
    artworkLayers = undefined;
    throw error;
  });
  const { background, logoData } = await artworkLayers;
  const counter = await frame(sharp, background, counterOverlay(count, 1));
  if (!animated) return counter;

  const counterFade = [];
  for (const opacity of [0.72, 0.4]) {
    counterFade.push(await frame(sharp, background, counterOverlay(count, opacity)));
  }
  const logoFrames = [];
  for (let step = 1; step <= logoSteps; step++) {
    logoFrames.push(await frame(sharp, background, logoOverlay(logoData, step)));
  }
  const frames = [counter, ...counterFade, ...logoFrames,
    ...logoFrames.slice(0, -1).reverse(), ...counterFade.toReversed(), counter];
  const delay = frames.map(() => 60);
  delay[0] = 200;
  delay[counterFade.length + logoSteps] = 540;
  delay[delay.length - 1] = 2380;
  return sharp(frames, { join: { animated: true } })
    .gif({ delay, loop: 0, effort: 3, keepDuplicateFrames: true }).toBuffer();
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
