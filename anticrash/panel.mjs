import { dangerous, isId } from './policy.mjs';

export class ApplicationPanel {
  constructor(store, defaults, originalGuild, settings) {
    this.store = store;
    this.base = defaults;
    this.originalGuild = originalGuild;
    this.settings = settings;
    this.key = process.env.PANEL_AGENT_KEY;
    const url = process.env.SVOI_PANEL_URL?.replace(/\/$/, '');
    if (url && this.key) {
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.href !== target.origin + '/') {
        throw new Error('SVOI_PANEL_URL должен быть HTTPS-адресом панели без пути.');
      }
      this.endpoint = target.origin + '/agent/applications';
    }
    store.run('CREATE TABLE IF NOT EXISTS panel_settings (guild TEXT PRIMARY KEY, version INTEGER, overrides TEXT)');
    for (const row of store.all('SELECT guild,version,overrides FROM panel_settings')) {
      this.settings.set(row.guild, { revision: row.version, overrides: JSON.parse(row.overrides) });
    }
  }

  defaults(guild) {
    return guild === this.originalGuild ? this.base : {
      ...this.base, approve: false, join_role: '', tag_role: '', voice_lobby: '', voice_banner: false,
    };
  }

  async sync(client) {
    if (!this.endpoint || !client.isReady() || this.syncing) return;
    this.syncing = true;
    try {
      const inventory = [...client.guilds.cache.values()].filter(guild => guild.available).map(guild => ({
        id: guild.id,
        defaults: this.defaults(guild.id),
        revision: this.settings.get(guild.id)?.revision ?? 0,
        roles: [...guild.roles.cache.values()]
          .filter(role => role.id !== guild.id && role.editable && !dangerous(role.permissions.bitfield))
          .map(role => ({ id: role.id, name: role.name })),
        channels: [...guild.channels.cache.values()].filter(channel => channel.type === 2)
          .map(channel => ({ id: channel.id, name: channel.name })),
      }));
      const response = await fetch(this.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(inventory),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const next = await response.json();
      const changed = [];
      this.store.transaction(() => {
        for (const [guild, update] of Object.entries(next)) {
          if (!isId(guild) || !client.guilds.cache.has(guild) || !Number.isInteger(update?.revision)
              || update.revision <= (this.settings.get(guild)?.revision ?? 0)) continue;
          this.store.run(`INSERT INTO panel_settings VALUES (?,?,?)
            ON CONFLICT(guild) DO UPDATE SET version=excluded.version,overrides=excluded.overrides`,
          guild, update.revision, JSON.stringify(update.overrides));
          changed.push([guild, update]);
        }
      });
      for (const [guild, update] of changed) this.settings.set(guild, update);
      if (!this.connected || changed.length) console.log('Панель СВОИ: настройки получены.');
      this.connected = true;
    } catch (error) {
      if (this.connected !== false) console.warn(`Панель СВОИ: ${error.message}`);
      this.connected = false;
    } finally {
      this.syncing = false;
    }
  }
}
