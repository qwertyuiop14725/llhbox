/* 公共接口：读取留言 / 发布留言 / 自由回复 / 返回公告与统计 */
const RATE_LIMIT_MS = 60 * 1000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const DEFAULT_WORDS = ["傻逼", "操你妈", "去死", "赌博", "色情", "毒品", "炸弹", "反动", "垃圾广告"];
/* 与 /api/admin 保持一致，用于识别管理员发布的内容；密钥以 MD5 摘要存储 */
const ADMIN_KEY_MD5 = "37af3f10e5252121157b767f8d5ba95a";

/* ============ MD5（Workers 的 crypto.subtle 不支持 MD5，这里用纯 JS 实现） ============ */
const MD5_S = [
  7,12,17,22, 7,12,17,22, 7,12,17,22, 7,12,17,22,
  5,9,14,20, 5,9,14,20, 5,9,14,20, 5,9,14,20,
  4,11,16,23, 4,11,16,23, 4,11,16,23, 4,11,16,23,
  6,10,15,21, 6,10,15,21, 6,10,15,21, 6,10,15,21
];
const MD5_K = [];
for (let i = 0; i < 64; i++) {
  MD5_K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
}
function md5(input) {
  const bytes = new TextEncoder().encode(String(input));
  const bitLen = bytes.length * 8;
  const blocks = Math.ceil((bytes.length + 9) / 64);
  const buf = new Uint8Array(blocks * 64);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(blocks * 64 - 8, bitLen >>> 0, true);
  dv.setUint32(blocks * 64 - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const X = new Uint32Array(16);
  for (let b = 0; b < blocks; b++) {
    const off = b * 64;
    for (let i = 0; i < 16; i++) X[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C; C = B;
      const sum = (A + (F >>> 0) + MD5_K[i] + X[g]) >>> 0;
      B = (B + (((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))) >>> 0)) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
  return [...out].map((x) => x.toString(16).padStart(2, "0")).join("");
}

let schemaReady = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/* 旧库缺列时自动补齐，保证平滑升级 */
async function addColumn(db, table, name, ddl, afterSql) {
  try {
    const info = await db.prepare("PRAGMA table_info(" + table + ")").all();
    const names = (info.results || []).map((r) => r.name);
    if (names.indexOf(name) !== -1) return;
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE " + table + " ADD COLUMN " + ddl).run();
    /* 历史上只有管理员能回复，旧数据补上管理员标记 */
    if (afterSql) await db.prepare(afterSql).run();
  } catch (e) {}
}

async function ensureSchema(db) {
  if (!db) throw new Error("未找到 D1 绑定 DB，请检查 Pages 项目的 D1 绑定设置");
  if (schemaReady) return;

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nickname TEXT NOT NULL,
      content TEXT NOT NULL,
      avatar TEXT,
      website TEXT,
      ip_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      ip_hash TEXT
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS blocked_words (
      word TEXT PRIMARY KEY
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS blocked_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_ip ON messages(ip_hash)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_replies_msg ON replies(message_id)"),
  ]);

  await addColumn(db, "messages", "is_admin", "is_admin INTEGER NOT NULL DEFAULT 0");
  await addColumn(db, "replies", "is_admin", "is_admin INTEGER NOT NULL DEFAULT 0", "UPDATE replies SET is_admin = 1");
  await addColumn(db, "replies", "ip_hash", "ip_hash TEXT");

  const count = await db.prepare("SELECT COUNT(*) AS c FROM blocked_words").first();
  if (!count || count.c === 0) {
    await db.batch(
      DEFAULT_WORDS.map((w) =>
        db.prepare("INSERT OR IGNORE INTO blocked_words (word) VALUES (?)").bind(w)
      )
    );
  }

  schemaReady = true;
}

async function hashIP(ip, salt) {
  if (!ip) return "unknown";
  const data = new TextEncoder().encode(`${ip}|${salt}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getWords(db) {
  const { results } = await db.prepare("SELECT word FROM blocked_words").all();
  return (results || []).map((r) => r.word).filter(Boolean);
}

function findBlockedWord(words, text) {
  const lower = text.toLowerCase();
  for (const w of words) {
    if (w && lower.includes(w.toLowerCase())) return w;
  }
  return null;
}

function isAdminRequest(request) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.indexOf("Bearer ") === 0 ? auth.slice(7) : "";
  if (!token) return false;
  /* 兼容明文密钥与直接携带 MD5 摘要两种方式 */
  return md5(token) === ADMIN_KEY_MD5 || token === ADMIN_KEY_MD5;
}

async function logBlocked(db, word) {
  try {
    await db.prepare("INSERT INTO blocked_logs (word, created_at) VALUES (?, ?)")
      .bind(word, new Date().toISOString()).run();
  } catch (e) {}
}

/* GET /api/guestbook?page=1&pageSize=20 */
export async function onRequestGet({ request, env }) {
  try {
    await ensureSchema(env.DB);

    const url = new URL(request.url);
    const page = Math.max(1, parseInt(url.searchParams.get("page"), 10) || 1);
    const pageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(url.searchParams.get("pageSize"), 10) || DEFAULT_PAGE_SIZE)
    );
    const offset = (page - 1) * pageSize;

    const { results } = await env.DB.prepare(
      "SELECT * FROM messages ORDER BY id DESC LIMIT ? OFFSET ?"
    ).bind(pageSize, offset).all();

    const ids = (results || []).map((r) => r.id);
    let replies = [];

    if (ids.length) {
      const marks = ids.map(() => "?").join(",");
      const rr = await env.DB.prepare(
        `SELECT * FROM replies WHERE message_id IN (${marks}) ORDER BY id ASC`
      ).bind(...ids).all();
      replies = rr.results || [];
    }

    const grouped = {};
    replies.forEach((r) => {
      (grouped[r.message_id] || (grouped[r.message_id] = [])).push({
        id: r.id,
        content: r.content,
        created_at: r.created_at,
        is_admin: r.is_admin ? 1 : 0,
      });
    });

    const list = (results || []).map((r) => ({
      id: r.id,
      nickname: r.nickname,
      content: r.content,
      website: r.website || "",
      avatar: r.avatar || "",
      created_at: r.created_at,
      is_admin: r.is_admin ? 1 : 0,
      replies: grouped[r.id] || [],
    }));

    const totalRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM messages").first();
    const replyRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM replies").first();
    const announcement = await env.DB.prepare(
      "SELECT id, content, created_at FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 1"
    ).first();

    return json({
      list,
      page,
      pageSize,
      total: totalRow ? totalRow.total : 0,
      replyCount: replyRow ? replyRow.total : 0,
      announcement: announcement || null,
    });
  } catch (err) {
    console.error("[guestbook] 读取失败：", err);
    return json({ error: "读取留言失败：" + (err.message || "未知错误") }, 500);
  }
}

/* 任何人都可以自由回复某条留言；管理员携带密钥时带管理员标签 */
async function publicReply(request, env, payload) {
  if (!env.GUESTBOOK_SALT) {
    return json({ error: "服务器未配置 GUESTBOOK_SALT" }, 500);
  }

  const messageId = parseInt(payload.messageId, 10);
  const content = String(payload.content ?? "").trim();
  const isAdmin = isAdminRequest(request) ? 1 : 0;

  if (!messageId) return json({ error: "缺少留言 id" }, 400);
  if (!content) return json({ error: "回复内容不能为空" }, 400);
  if (content.length > 500) return json({ error: "回复最多 500 个字符" }, 400);

  const msg = await env.DB.prepare("SELECT id FROM messages WHERE id = ?")
    .bind(messageId).first();
  if (!msg) return json({ error: "留言不存在" }, 404);

  let ipHash = null;
  if (!isAdmin) {
    const words = await getWords(env.DB);
    const hit = findBlockedWord(words, content);
    if (hit) {
      await logBlocked(env.DB, hit);
      return json({ error: "内容包含违规词，请修改后再发布" }, 400);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "";
    ipHash = await hashIP(ip, env.GUESTBOOK_SALT);
    const recent = await env.DB.prepare(
      "SELECT created_at FROM replies WHERE ip_hash = ? ORDER BY id DESC LIMIT 1"
    ).bind(ipHash).first();

    if (recent?.created_at) {
      const elapsed = Date.now() - new Date(recent.created_at).getTime();
      if (elapsed < RATE_LIMIT_MS) {
        return json(
          { error: `回复太频繁，请 ${Math.ceil((RATE_LIMIT_MS - elapsed) / 1000)} 秒后再试` },
          429
        );
      }
    }
  }

  const createdAt = new Date().toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO replies (message_id, content, is_admin, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(messageId, content, isAdmin, ipHash, createdAt).run();

  return json({
    reply: {
      id: result.meta.last_row_id,
      message_id: messageId,
      content,
      is_admin: isAdmin,
      created_at: createdAt,
    },
  }, 201);
}

/* POST /api/guestbook  普通留言 或 {type:'reply'} 自由回复 */
export async function onRequestPost({ request, env }) {
  try {
    await ensureSchema(env.DB);

    if (!env.GUESTBOOK_SALT) {
      return json({ error: "服务器未配置 GUESTBOOK_SALT" }, 500);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ error: "请求体格式错误" }, 400);
    }

    if (payload.hp_website) return json({ error: "请求无效" }, 400);

    if (payload.type === "reply") return await publicReply(request, env, payload);

    const nickname = String(payload.nickname ?? "").trim();
    const content = String(payload.content ?? "").trim();
    const website = String(payload.website ?? "").trim();
    const avatar = String(payload.avatar ?? "").trim();
    const isAdmin = isAdminRequest(request) ? 1 : 0;

    if (!nickname) return json({ error: "请填写昵称" }, 400);
    if (nickname.length > 32) return json({ error: "昵称最多 32 个字符" }, 400);
    if (!content) return json({ error: "请填写留言内容" }, 400);
    if (content.length > 1000) return json({ error: "留言内容最多 1000 个字符" }, 400);
    if (website && !/^https?:\/\/\S+$/i.test(website)) {
      return json({ error: "网站地址需以 http:// 或 https:// 开头" }, 400);
    }
    if (website.length > 200) return json({ error: "网站地址过长" }, 400);
    if (avatar && !/^https?:\/\//i.test(avatar)) {
      return json({ error: "头像地址无效" }, 400);
    }

    let ipHash = null;
    if (!isAdmin) {
      const words = await getWords(env.DB);
      const hit = findBlockedWord(words, [nickname, content, website, avatar].join("\n"));
      if (hit) {
        await logBlocked(env.DB, hit);
        return json({ error: "内容包含违规词，请修改后再发布" }, 400);
      }
      ipHash = await hashIP(request.headers.get("CF-Connecting-IP") || "", env.GUESTBOOK_SALT);
    } else {
      ipHash = "admin";
    }

    if (!isAdmin) {
      const recent = await env.DB.prepare(
        "SELECT created_at FROM messages WHERE ip_hash = ? ORDER BY id DESC LIMIT 1"
      ).bind(ipHash).first();

      if (recent?.created_at) {
        const elapsed = Date.now() - new Date(recent.created_at).getTime();
        if (elapsed < RATE_LIMIT_MS) {
          return json(
            { error: `留言太频繁，请 ${Math.ceil((RATE_LIMIT_MS - elapsed) / 1000)} 秒后再试` },
            429
          );
        }
      }
    }

    const createdAt = new Date().toISOString();
    const result = await env.DB.prepare(
      `INSERT INTO messages (nickname, content, avatar, website, ip_hash, created_at, is_admin)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(nickname, content, avatar || null, website || null, ipHash, createdAt, isAdmin).run();

    const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?")
      .bind(result.meta.last_row_id).first();

    if (!row) return json({ error: "发布失败，请稍后重试" }, 500);

    return json({
      message: {
        id: row.id,
        nickname: row.nickname,
        content: row.content,
        website: row.website || "",
        created_at: row.created_at,
        is_admin: isAdmin,
        replies: [],
      },
    }, 201);
  } catch (err) {
    console.error("[guestbook] 发布失败：", err);
    return json({ error: "发布留言失败，请稍后重试" }, 500);
  }
}
