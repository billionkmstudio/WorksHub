// WorksHub 收藏（痛點／靈感頁 ☆ 收藏）跨裝置同步。存喺同一個 D1，用同一條 LIB_TOKEN。
// GET    /api/favs            → { items: [{id, kind, day, savedAt, item}] }
// POST   /api/favs            → body {items:[...]}（一條或多條；相同 id 會略過）
// DELETE /api/favs            → body {id} 或 {ids:[...]}

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const KINDS = new Set(["pain", "spark"]);

async function ensure(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS favorites (id TEXT PRIMARY KEY, kind TEXT NOT NULL, day TEXT NOT NULL DEFAULT '', saved_at TEXT NOT NULL, item TEXT NOT NULL)"
  ).run();
}

function clean(x) {
  if (!x || typeof x !== "object") return null;
  const id = String(x.id || "").slice(0, 2000);
  const kind = String(x.kind || "");
  if (!id || !KINDS.has(kind) || !x.item || typeof x.item !== "object") return null;
  const item = JSON.stringify(x.item);
  if (item.length > 20000) return null;
  const savedAt = /^\d{4}-\d\d-\d\dT/.test(String(x.savedAt || "")) ? String(x.savedAt).slice(0, 40) : new Date().toISOString();
  return { id, kind, day: String(x.day || "").slice(0, 10), savedAt, item };
}

export async function handleFavs(req, env) {
  await ensure(env);

  if (req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM favorites ORDER BY saved_at DESC LIMIT 5000").all();
    return json({
      items: results.map((r) => {
        let item = {};
        try { item = JSON.parse(r.item); } catch {}
        return { id: r.id, kind: r.kind, day: r.day, savedAt: r.saved_at, item };
      }),
    });
  }

  const b = await req.json().catch(() => ({}));

  if (req.method === "POST") {
    const list = (Array.isArray(b.items) ? b.items : [b]).slice(0, 1000).map(clean).filter(Boolean);
    if (!list.length) return json({ error: "no valid items" }, 400);
    const st = env.DB.prepare("INSERT OR IGNORE INTO favorites (id,kind,day,saved_at,item) VALUES (?,?,?,?,?)");
    await env.DB.batch(list.map((x) => st.bind(x.id, x.kind, x.day, x.savedAt, x.item)));
    return json({ ok: true, count: list.length });
  }

  if (req.method === "DELETE") {
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map((x) => String(x || "")).filter(Boolean).slice(0, 1000);
    if (!ids.length) return json({ error: "need id" }, 400);
    const st = env.DB.prepare("DELETE FROM favorites WHERE id=?");
    await env.DB.batch(ids.map((id) => st.bind(id)));
    return json({ ok: true });
  }

  return json({ error: "method not allowed" }, 405);
}
