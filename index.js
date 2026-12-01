const http = require('http');
const admin = require('firebase-admin');
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  OverwriteType,
  MessageFlags,
  Status,
} = require('discord.js');

// ===================== 設定 =====================
const TOKEN = process.env.DISCORD_TOKEN;
const FIREBASE_SA = process.env.FIREBASE_SERVICE_ACCOUNT; // サービスアカウントJSON全文
// 初期値は有効。/update 時に保存データにないチャンネルとロールを削除する
// 無効にしたい場合のみ環境変数 DELETE_EXTRA に false を設定する
const DELETE_EXTRA = process.env.DELETE_EXTRA !== 'false';

if (!TOKEN || !FIREBASE_SA) {
  console.error('DISCORD_TOKEN と FIREBASE_SERVICE_ACCOUNT を設定してください。');
  process.exit(1);
}

// ===================== Firebase =====================
const sa = JSON.parse(FIREBASE_SA);
if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
db.settings({ ignoreUndefinedProperties: true });
const backupRef = (guildId) => db.collection('guild_backups').doc(guildId);

// ===================== 定数 =====================
const CT = ChannelType;
const SUPPORTED = new Set([
  CT.GuildText, CT.GuildVoice, CT.GuildCategory, CT.GuildAnnouncement,
  CT.GuildStageVoice, CT.GuildForum, CT.GuildMedia,
]);
const TOPIC_TYPES = new Set([CT.GuildText, CT.GuildAnnouncement, CT.GuildForum, CT.GuildMedia]);
const NSFW_TYPES = new Set([CT.GuildText, CT.GuildAnnouncement, CT.GuildForum, CT.GuildMedia]);
const SLOW_TYPES = new Set([CT.GuildText, CT.GuildForum, CT.GuildMedia]);
const BITRATE_TYPES = new Set([CT.GuildVoice, CT.GuildStageVoice]);

// ===================== スナップショット =====================
const serializeOverwrites = (ch) =>
  ch.permissionOverwrites.cache.map((o) => ({
    id: o.id,
    type: o.type,
    allow: o.allow.bitfield.toString(),
    deny: o.deny.bitfield.toString(),
  }));

async function takeSnapshot(guild) {
  await guild.roles.fetch();
  await guild.channels.fetch();

  const roles = guild.roles.cache
    .filter((r) => !r.managed && r.id !== guild.id)
    .map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      hoist: r.hoist,
      mentionable: r.mentionable,
      permissions: r.permissions.bitfield.toString(),
      position: r.position,
    }));

  const channels = guild.channels.cache
    .filter((c) => SUPPORTED.has(c.type))
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      parentId: c.parentId ?? null,
      position: c.rawPosition,
      topic: c.topic ?? null,
      nsfw: c.nsfw ?? false,
      rateLimitPerUser: c.rateLimitPerUser ?? 0,
      bitrate: c.bitrate ?? null,
      userLimit: c.userLimit ?? null,
      overwrites: serializeOverwrites(c),
    }));

  return {
    savedAt: Date.now(),
    guildName: guild.name,
    everyonePermissions: guild.roles.everyone.permissions.bitfield.toString(),
    roles,
    channels,
  };
}

// ===================== 復元 =====================
const normOw = (arr) =>
  arr.map((o) => `${o.id}:${o.type}:${o.allow}:${o.deny}`).sort().join('|');

const toApiOw = (arr) =>
  arr.map((o) => ({ id: o.id, type: o.type, allow: BigInt(o.allow), deny: BigInt(o.deny) }));

// 保存データと現在のものを対応付ける。まずID一致、次に名前一致
function matchItems(saved, current, sameKind) {
  const result = new Map();
  const claimed = new Set();
  for (const s of saved) {
    const c = current.get(s.id);
    if (c && sameKind(s, c)) {
      result.set(s.id, c);
      claimed.add(c.id);
    }
  }
  for (const s of saved) {
    if (result.has(s.id)) continue;
    const c = current.find((x) => !claimed.has(x.id) && sameKind(s, x) && x.name === s.name);
    if (c) {
      result.set(s.id, c);
      claimed.add(c.id);
    }
  }
  return { result, claimed };
}

function needsEdit(ch, s, parentId, ow) {
  if (ch.name !== s.name) return true;
  if (normOw(serializeOverwrites(ch)) !== normOw(ow)) return true;
  if (s.type === CT.GuildCategory) return false;
  if ((ch.parentId ?? null) !== (parentId ?? null)) return true;
  if (TOPIC_TYPES.has(s.type) && (ch.topic || null) !== (s.topic || null)) return true;
  if (NSFW_TYPES.has(s.type) && !!ch.nsfw !== !!s.nsfw) return true;
  if (SLOW_TYPES.has(s.type) && (ch.rateLimitPerUser ?? 0) !== (s.rateLimitPerUser ?? 0)) return true;
  if (BITRATE_TYPES.has(s.type) && s.bitrate && ch.bitrate !== s.bitrate) return true;
  if (s.type === CT.GuildVoice && (ch.userLimit ?? 0) !== (s.userLimit ?? 0)) return true;
  return false;
}

function buildOptions(s, parentId, forCreate) {
  const o = { name: s.name };
  if (s.type === CT.GuildCategory) return o;
  o.parent = parentId;
  if (TOPIC_TYPES.has(s.type) && (s.topic || !forCreate)) o.topic = s.topic || null;
  if (NSFW_TYPES.has(s.type)) o.nsfw = !!s.nsfw;
  if (SLOW_TYPES.has(s.type)) o.rateLimitPerUser = s.rateLimitPerUser ?? 0;
  if (BITRATE_TYPES.has(s.type) && s.bitrate) o.bitrate = s.bitrate;
  if (s.type === CT.GuildVoice) o.userLimit = s.userLimit ?? 0;
  return o;
}

// メンバー権限上書きで失敗した場合はロールのみで再試行
async function withOverwriteFallback(run, ow) {
  try {
    return await run(ow);
  } catch (e) {
    const roleOnly = ow.filter((o) => o.type === OverwriteType.Role);
    if (roleOnly.length === ow.length) throw e;
    return await run(roleOnly);
  }
}

async function applySnapshot(guild, snap) {
  const stats = { roleOk: 0, roleFail: 0, chOk: 0, chFail: 0, deleted: 0 };
  await guild.roles.fetch();
  await guild.channels.fetch();

  // ---------- ロール ----------
  const currentRoles = guild.roles.cache.filter((r) => !r.managed && r.id !== guild.id);
  const rm = matchItems(snap.roles, currentRoles, () => true);
  const roleMap = new Map(); // 保存時ID -> 現在ID

  try {
    const everyone = guild.roles.everyone;
    const want = BigInt(snap.everyonePermissions);
    if (everyone.permissions.bitfield !== want) await everyone.setPermissions(want);
  } catch (e) {
    console.error('everyone', e.message);
  }

  const sortedRoles = [...snap.roles].sort((a, b) => a.position - b.position);
  for (const s of sortedRoles) {
    try {
      let role = rm.result.get(s.id);
      const perms = BigInt(s.permissions);
      if (role) {
        const diff =
          role.name !== s.name ||
          role.color !== s.color ||
          role.hoist !== s.hoist ||
          role.mentionable !== s.mentionable ||
          role.permissions.bitfield !== perms;
        if (diff) {
          await role.edit({
            name: s.name,
            color: s.color,
            hoist: s.hoist,
            mentionable: s.mentionable,
            permissions: perms,
          });
        }
      } else {
        role = await guild.roles.create({
          name: s.name,
          color: s.color,
          hoist: s.hoist,
          mentionable: s.mentionable,
          permissions: perms,
        });
      }
      roleMap.set(s.id, role.id);
      stats.roleOk++;
    } catch (e) {
      console.error('role', s.name, e.message);
      stats.roleFail++;
    }
  }

  // ロール順序
  try {
    await guild.roles.fetch();
    const list = [];
    for (const s of snap.roles) {
      const id = roleMap.get(s.id);
      const role = id && guild.roles.cache.get(id);
      if (role && role.editable && role.position !== s.position) {
        list.push({ role: role.id, position: s.position });
      }
    }
    if (list.length) await guild.roles.setPositions(list);
  } catch (e) {
    console.error('role positions', e.message);
  }

  // ---------- チャンネル ----------
  const resolveOw = (s) =>
    s.overwrites
      .map((o) => {
        if (o.type === OverwriteType.Role) {
          const id = roleMap.get(o.id) ?? (guild.roles.cache.has(o.id) ? o.id : null);
          return id ? { ...o, id } : null;
        }
        return o;
      })
      .filter(Boolean);

  const currentChannels = guild.channels.cache.filter((c) => SUPPORTED.has(c.type));
  const cm = matchItems(snap.channels, currentChannels, (s, c) => s.type === c.type);
  const channelMap = new Map();

  const ordered = [
    ...snap.channels.filter((c) => c.type === CT.GuildCategory).sort((a, b) => a.position - b.position),
    ...snap.channels.filter((c) => c.type !== CT.GuildCategory).sort((a, b) => a.position - b.position),
  ];

  for (const s of ordered) {
    try {
      const parentId = s.parentId ? channelMap.get(s.parentId) ?? null : null;
      const ow = resolveOw(s);
      let ch = cm.result.get(s.id);
      if (ch) {
        if (needsEdit(ch, s, parentId, ow)) {
          await withOverwriteFallback(
            (o) => ch.edit({ ...buildOptions(s, parentId, false), permissionOverwrites: toApiOw(o) }),
            ow
          );
        }
      } else {
        ch = await withOverwriteFallback(
          (o) =>
            guild.channels.create({
              ...buildOptions(s, parentId, true),
              type: s.type,
              permissionOverwrites: toApiOw(o),
            }),
          ow
        );
      }
      channelMap.set(s.id, ch.id);
      stats.chOk++;
    } catch (e) {
      console.error('channel', s.name, e.message);
      stats.chFail++;
    }
  }

  // チャンネル順序
  try {
    await guild.channels.fetch();
    const list = [];
    for (const s of snap.channels) {
      const id = channelMap.get(s.id);
      const ch = id && guild.channels.cache.get(id);
      if (ch && ch.rawPosition !== s.position) list.push({ channel: ch.id, position: s.position });
    }
    if (list.length) await guild.channels.setPositions(list);
  } catch (e) {
    console.error('channel positions', e.message);
  }

  // ---------- 余分なものの削除（任意） ----------
  if (DELETE_EXTRA) {
    const keepCh = new Set(channelMap.values());
    for (const c of guild.channels.cache.filter((c) => SUPPORTED.has(c.type) && !keepCh.has(c.id)).values()) {
      try {
        await c.delete();
        stats.deleted++;
      } catch (e) {
        console.error('delete channel', c.name, e.message);
      }
    }
    const keepRoles = new Set(roleMap.values());
    for (const r of guild.roles.cache.filter((r) => !r.managed && r.id !== guild.id && !keepRoles.has(r.id)).values()) {
      try {
        if (r.editable) {
          await r.delete();
          stats.deleted++;
        }
      } catch (e) {
        console.error('delete role', r.name, e.message);
      }
    }
  }

  // ---------- 作り直したIDを保存データに反映 ----------
  const remapped = {
    ...snap,
    roles: snap.roles.map((r) => ({ ...r, id: roleMap.get(r.id) ?? r.id })),
    channels: snap.channels.map((c) => ({
      ...c,
      id: channelMap.get(c.id) ?? c.id,
      parentId: c.parentId ? channelMap.get(c.parentId) ?? c.parentId : null,
      overwrites: c.overwrites.map((o) =>
        o.type === OverwriteType.Role ? { ...o, id: roleMap.get(o.id) ?? o.id } : o
      ),
    })),
  };
  await backupRef(guild.id).set(remapped);

  return stats;
}

// ===================== Discord クライアント =====================
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  new SlashCommandBuilder()
    .setName('save')
    .setDescription('サーバー状態を保存')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('update')
    .setDescription('保存した状態を適用')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),
].map((c) => c.toJSON());

async function registerCommands(guild) {
  try {
    await guild.commands.set(commands);
  } catch (e) {
    console.error('register', guild.id, e.message);
  }
}

client.once('ready', async () => {
  console.log(`ログイン完了: ${client.user.tag}`);
  for (const guild of client.guilds.cache.values()) await registerCommands(guild);
});
client.on('guildCreate', registerCommands);

const busy = new Set();
const EPH = { flags: MessageFlags.Ephemeral };

client.on('interactionCreate', async (i) => {
  if (!i.isChatInputCommand() || !i.guild) return;
  if (i.commandName !== 'save' && i.commandName !== 'update') return;

  if (i.user.id !== i.guild.ownerId) {
    return i.reply({ content: 'このコマンドはサーバー所有者のみ使用できます。', ...EPH }).catch(() => {});
  }
  if (busy.has(i.guildId)) {
    return i.reply({ content: '処理中です。', ...EPH }).catch(() => {});
  }

  busy.add(i.guildId);
  try {
    await i.deferReply(EPH);
    if (i.commandName === 'save') {
      const snap = await takeSnapshot(i.guild);
      await backupRef(i.guildId).set(snap);
      const cats = snap.channels.filter((c) => c.type === CT.GuildCategory).length;
      await i.editReply(
        `保存しました。ロール ${snap.roles.length} 件、カテゴリー ${cats} 件、チャンネル ${snap.channels.length - cats} 件`
      );
    } else {
      const doc = await backupRef(i.guildId).get();
      if (!doc.exists) {
        await i.editReply('保存データがありません。先に /save を実行してください。');
      } else {
        await i.editReply('適用中です。');
        const stats = await applySnapshot(i.guild, doc.data());
        const fail = stats.roleFail + stats.chFail;
        await i.editReply(
          fail === 0
            ? '適用が完了しました。'
            : `適用が完了しました。失敗 ${fail} 件。BOTの権限とロール順位を確認してください。`
        );
      }
    }
  } catch (e) {
    console.error(e);
    await i.editReply('エラーが発生しました。').catch(() => {});
  } finally {
    busy.delete(i.guildId);
  }
});

// ===================== 自動復活 =====================
// Renderは異常終了したプロセスを自動で再起動する。
// 以下で「落ちたら終了させて再起動させる」状況を作る。
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
process.on('uncaughtException', (e) => {
  console.error('uncaughtException', e);
  process.exit(1);
});
client.on('error', (e) => console.error('client error', e));
client.on('shardError', (e) => console.error('shard error', e));

// Discord接続が3分以上復帰しなければ再起動
let notReadySince = null;
setInterval(() => {
  if (client.ws.status === Status.Ready) {
    notReadySince = null;
    return;
  }
  notReadySince ??= Date.now();
  if (Date.now() - notReadySince > 3 * 60 * 1000) {
    console.error('接続が復帰しないため再起動します。');
    process.exit(1);
  }
}, 30 * 1000);

// Render Web Service用のHTTPサーバー
const PORT = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  })
  .listen(PORT, () => console.log(`HTTP ${PORT}`));

// 無料プランのスリープ対策（RenderがRENDER_EXTERNAL_URLを自動設定する）
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
if (SELF_URL) {
  setInterval(() => fetch(SELF_URL).catch(() => {}), 4 * 60 * 1000);
}

client.login(TOKEN).catch((e) => {
  console.error('ログイン失敗', e);
  process.exit(1);
});
