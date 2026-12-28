require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
} = require('discord.js');
const { Shoukaku, Connectors } = require('shoukaku');

const {
  DISCORD_TOKEN,
  CLIENT_ID,
  LAVALINK_HOST = 'lavalink.railway.internal',
  LAVALINK_PORT = '2333',
  LAVALINK_PASSWORD = 'p4pass',
  LAVALINK_SECURE = 'false',
} = process.env;

if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('[Config] Missing DISCORD_TOKEN or CLIENT_ID in environment variables.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const nodes = [
  {
    name: 'p4-lavalink',
    url: `${LAVALINK_HOST}:${LAVALINK_PORT}`,
    auth: LAVALINK_PASSWORD,
    secure: LAVALINK_SECURE === 'true',
  },
];

const shoukaku = new Shoukaku(new Connectors.DiscordJS(client), nodes, {
  moveOnDisconnect: false,
  resume: true,
  resumeTimeout: 30,
  reconnectTries: 10,
  reconnectInterval: 5,
  restTimeout: 15,
});

shoukaku.on('ready', (name) => {
  console.log(`[Lavalink] Node "${name}" is ready.`);
});

shoukaku.on('error', (name, error) => {
  console.error(`[Lavalink] Node "${name}" error:`, error);
});

shoukaku.on('close', (name, code, reason) => {
  console.warn(`[Lavalink] Node "${name}" closed (${code}): ${reason}`);
});

// Queue per guild: { player, voiceChannelId, textChannelId, current, tracks: [] }
const queues = new Map();

function getNode() {
  return shoukaku.getIdealNode();
}

async function resolveTracks(query, node) {
  const isUrl = /^https?:\/\//i.test(query);
  const candidates = isUrl
    ? [query]
    : [`ytsearch:${query}`, `scsearch:${query}`, `spsearch:${query}`];

  for (const identifier of candidates) {
    try {
      const result = await node.rest.resolve(identifier);
      if (!result) continue;

      if (result.loadType === 'error' || result.loadType === 'empty') {
        console.warn(`[Resolve] ${identifier} -> ${result.loadType}`, result.data || '');
        continue;
      }

      if (result.loadType === 'track' && result.data) {
        return [result.data];
      }
      if (result.loadType === 'search' && Array.isArray(result.data) && result.data.length) {
        return result.data.slice(0, 1);
      }
      if (result.loadType === 'playlist' && result.data?.tracks?.length) {
        return result.data.tracks;
      }
    } catch (err) {
      console.error(`[Resolve] Failed for ${identifier}:`, err?.message || err);
    }
  }

  return [];
}

async function playNext(guildId) {
  const queue = queues.get(guildId);
  if (!queue) return;

  const nextTrack = queue.tracks.shift();
  if (!nextTrack) {
    queue.current = null;
    return;
  }

  queue.current = nextTrack;

  try {
    await queue.player.playTrack({ track: { encoded: nextTrack.encoded } });
  } catch (err) {
    console.error('[Player] Failed to play track:', err);
    await playNext(guildId);
  }
}

async function registerCommands() {
  const commands = [
    new SlashCommandBuilder()
      .setName('play')
      .setDescription('Play a song or playlist from URL/search')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('Song name or link')
          .setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName('skip')
      .setDescription('Skip the current song'),
    new SlashCommandBuilder()
      .setName('stop')
      .setDescription('Stop playback and clear the queue'),
    new SlashCommandBuilder()
      .setName('leave')
      .setDescription('Disconnect the bot from voice channel'),
  ].map((cmd) => cmd.toJSON());

  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log('[Discord] Slash commands registered.');
}

async function onClientReady() {
  console.log(`[Discord] Logged in as ${client.user.tag}`);
  try {
    await registerCommands();
  } catch (err) {
    console.error('[Discord] Command registration error:', err);
  }
}

client.once('clientReady', onClientReady);
client.once('ready', onClientReady);

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName, guild, member, channel } = interaction;
  if (!guild) return;

  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply({
      content: 'یەکەم جار بچۆ ناو Voice Channelێک.',
      ephemeral: true,
    });
  }

  if (commandName === 'play') {
    await interaction.deferReply();
    const query = interaction.options.getString('query', true);

    const node = getNode();
    if (!node) {
      return interaction.editReply('سێرڤەری Lavalink هێشتا ئامادە نییە.');
    }

    const tracks = await resolveTracks(query, node);
    if (!tracks.length) {
      return interaction.editReply('هیچ گۆرانییەک نەدۆزرایەوە.');
    }

    let queue = queues.get(guild.id);
    if (!queue) {
      const player = await shoukaku.joinVoiceChannel({
        guildId: guild.id,
        channelId: voiceChannel.id,
        shardId: guild.shardId ?? 0,
        deaf: true,
      });

      queue = {
        player,
        voiceChannelId: voiceChannel.id,
        textChannelId: channel?.id,
        current: null,
        tracks: [],
      };

      player.on('end', () => {
        playNext(guild.id).catch(console.error);
      });

      player.on('closed', () => {
        queues.delete(guild.id);
      });

      queues.set(guild.id, queue);
    }

    queue.tracks.push(...tracks);

    if (!queue.current) {
      await playNext(guild.id);
      return interaction.editReply(
        `پەخش دەکرێت: **${queue.current?.info?.title || 'Track'}**`
      );
    }

    return interaction.editReply(
      `زیاد کرا بۆ لیست: **${tracks[0].info?.title || 'Track'}** (${tracks.length} تراک)`
    );
  }

  const queue = queues.get(guild.id);
  if (!queue) {
    return interaction.reply({
      content: 'هیچ گۆرانییەک لە پەخشدا نییە.',
      ephemeral: true,
    });
  }

  if (commandName === 'skip') {
    await interaction.deferReply();
    await playNext(guild.id);
    return interaction.editReply(
      queue.current
        ? `تێپەڕێنرا بۆ: **${queue.current.info?.title || 'Track'}**`
        : 'لیست تەواو بوو.'
    );
  }

  if (commandName === 'stop') {
    queue.tracks = [];
    queue.current = null;
    await queue.player.stopTrack();
    return interaction.reply('پەخش ڕاگیرا و لیست پاک کرایەوە.');
  }

  if (commandName === 'leave') {
    queues.delete(guild.id);
    await shoukaku.leaveVoiceChannel(guild.id);
    return interaction.reply('لە Voice Channel چوومە دەرەوە.');
  }
});

process.on('unhandledRejection', (err) => {
  console.error('[Process] Unhandled rejection:', err);
});

client.login(DISCORD_TOKEN).catch((err) => {
  console.error('[Discord] Login failed:', err);
  process.exit(1);
});
