import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
} from "@discordjs/voice";

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const queues = new Map();

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play an audio URL/stream in your voice channel")
    .addStringOption((o) =>
      o.setName("url").setDescription("Direct audio/stream URL").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Skip the current track"),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop playback and leave voice"),
].map((c) => c.toJSON());

function playNext(guildId, textChannel) {
  const q = queues.get(guildId);
  if (!q) return;

  const next = q.tracks.shift();
  if (!next) {
    q.current = null;
    q.connection.destroy();
    queues.delete(guildId);
    textChannel?.send("Queue finished.").catch(() => {});
    return;
  }

  q.current = next;
  const resource = createAudioResource(next.url);
  q.player.play(resource);
  textChannel?.send(`Now playing: **${next.url}**`).catch(() => {});
}

client.once("clientReady", async () => {
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log(`Music bot online: ${client.user.tag}`);
});

client.on("interactionCreate", async (i) => {
  if (!i.isChatInputCommand()) return;

  const voiceChannel = i.member?.voice?.channel;
  if (i.commandName === "play") {
    if (!voiceChannel) {
      return i.reply({
        content: "Join a voice channel first.",
        ephemeral: true,
      });
    }

    const url = i.options.getString("url", true).trim();
    await i.deferReply();

    let q = queues.get(i.guildId);
    if (!q) {
      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: i.guildId,
        adapterCreator: i.guild.voiceAdapterCreator,
      });

      const player = createAudioPlayer();
      connection.subscribe(player);

      q = { connection, player, tracks: [], current: null };
      queues.set(i.guildId, q);

      player.on(AudioPlayerStatus.Idle, () => playNext(i.guildId, i.channel));
      player.on("error", (err) => {
        console.error("Audio error:", err);
        playNext(i.guildId, i.channel);
      });

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          connection.destroy();
          queues.delete(i.guildId);
        }
      });
    }

    q.tracks.push({ url, requestedBy: i.user.id });

    if (!q.current) {
      playNext(i.guildId, i.channel);
      await i.editReply(`Queued & started: **${url}**`);
    } else {
      await i.editReply(`Added to queue (#${q.tracks.length}): **${url}**`);
    }
  }

  if (i.commandName === "skip") {
    const q = queues.get(i.guildId);
    if (!q?.current) {
      return i.reply({ content: "Nothing is playing.", ephemeral: true });
    }
    q.player.stop();
    await i.reply("Skipped.");
  }

  if (i.commandName === "stop") {
    const q = queues.get(i.guildId);
    if (!q) {
      return i.reply({ content: "Not in a voice channel.", ephemeral: true });
    }
    q.tracks = [];
    q.connection.destroy();
    queues.delete(i.guildId);
    await i.reply("Stopped and disconnected.");
  }
});

client.login(TOKEN);
