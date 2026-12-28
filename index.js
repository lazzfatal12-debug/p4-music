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
  StreamType,
} from "@discordjs/voice";
import ytdl from "@distube/ytdl-core";
import YouTubeSR from "youtube-sr";

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;

process.on("unhandledRejection", (err) => {
  console.error("Unhandled Rejection:", err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const queues = new Map();

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play a YouTube URL or search by song name")
    .addStringOption((o) =>
      o
        .setName("query")
        .setDescription("YouTube link or song name")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Skip the current track"),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop playback and leave voice"),
].map((c) => c.toJSON());

function shortError(err) {
  const msg = err?.message || String(err || "Unknown error");
  return msg.replace(/\s+/g, " ").slice(0, 180);
}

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

  try {
    const stream = ytdl(next.url, {
      filter: "audioonly",
      quality: "highestaudio",
      highWaterMark: 1 << 25,
    });

    stream.on("error", (err) => {
      console.error("ytdl stream error:", err);
      textChannel
        ?.send(`YouTube stream failed: **${next.title}** (${shortError(err)})`)
        .catch(() => {});
      q.player.stop();
    });

    const resource = createAudioResource(stream, {
      inputType: StreamType.Arbitrary,
    });

    q.player.play(resource);
    textChannel?.send(`Now playing: **${next.title}**`).catch(() => {});
  } catch (err) {
    console.error("Resource error:", err);
    textChannel
      ?.send(`Failed to start: **${next.title}** (${shortError(err)})`)
      .catch(() => {});
    playNext(guildId, textChannel);
  }
}

client.once("clientReady", async () => {
  try {
    if (!TOKEN || !CLIENT_ID) {
      console.error("Missing DISCORD_TOKEN or CLIENT_ID in environment variables.");
      return;
    }
    const rest = new REST({ version: "10" }).setToken(TOKEN);
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log(`Music bot online: ${client.user.tag}`);
  } catch (err) {
    console.error("Command registration error:", err);
  }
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

    const query = i.options.getString("query", true).trim();
    await i.deferReply();

    try {
      let url = query;
      let title = query;

      if (ytdl.validateURL(query)) {
        try {
          const info = await ytdl.getInfo(query);
          title = info.videoDetails.title || query;
        } catch (infoErr) {
          console.error("ytdl.getInfo failed:", infoErr);
        }
      } else {
        const video = await YouTubeSR.searchOne(query);
        if (!video?.url) {
          return i.editReply("No YouTube results found for that song name.");
        }
        url = video.url;
        title = video.title || query;
      }

      let q = queues.get(i.guildId);
      if (!q) {
        const connection = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId: i.guildId,
          adapterCreator: i.guild.voiceAdapterCreator,
        });

        try {
          await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
        } catch (connErr) {
          console.error("Voice connection failed:", connErr);
          connection.destroy();
          return i.editReply(
            `Could not connect to the voice channel (${shortError(connErr)}).`
          );
        }

        const player = createAudioPlayer();
        connection.subscribe(player);

        q = { connection, player, tracks: [], current: null };
        queues.set(i.guildId, q);

        player.on(AudioPlayerStatus.Idle, () => playNext(i.guildId, i.channel));
        player.on("error", (err) => {
          console.error("Audio error:", err);
          i.channel
            ?.send(`Playback error: ${shortError(err)}`)
            .catch(() => {});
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

      q.tracks.push({ url, title, requestedBy: i.user.id });

      if (!q.current) {
        playNext(i.guildId, i.channel);
        await i.editReply(`Queued & started: **${title}**`);
      } else {
        await i.editReply(`Added to queue (#${q.tracks.length}): **${title}**`);
      }
    } catch (err) {
      console.error("YouTube play error:", err);
      await i
        .editReply(`Failed to load: ${shortError(err)}`)
        .catch(() => {});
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
