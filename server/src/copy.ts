import { Hono } from "hono";
import { bconsole, isSafeName } from "./bconsole.js";
import { pool } from "./db.js";

// コピージョブの実行前プレビュー。コピー元は完了済みのジョブなので、選択 SQL を先に流せば
// 対象ジョブと合計サイズが事前にほぼ正確にわかる。コピー先 Pool の Volume を順に埋めていく
// 想定で「どの Volume がどう消費されるか」「足りるか」を見積もる (実際の Volume 選択は Bacula が行うので目安)。
export const copy = new Hono();

// テープの MaxVolBytes が 0 (無制限) のときの公称容量 (非圧縮)。volumes.ts / pools.ts と同じ値。
const NOMINAL: Record<string, number> = { LTO3: 400e9, LTO4: 800e9, LTO5: 1.5e12, LTO6: 2.5e12, LTO7: 6e12, LTO8: 12e12 };

export type CopyDef = { type: string; pattern: string | null; nextPool: string | null };

// `show job=NAME` の出力から、コピージョブの種別・選択 SQL・コピー先 Pool (Job 側の NextPool) を読む。
//   Job: name=X JobType=99 ...
//     --> NextPool: name=LTO-Rotate PoolType=Backup
//     --> SelectionPattern=SELECT ...
export function parseCopyDef(out: string): CopyDef | null {
  const h = /^Job: name=\S+ JobType=(\d+)/m.exec(out);
  if (!h) return null;
  return {
    type: String.fromCharCode(Number(h[1])),
    pattern: /^\s+--> SelectionPattern=(.*)$/m.exec(out)?.[1].trim() ?? null,
    nextPool: /^\s+--> NextPool: name=(\S+)/m.exec(out)?.[1] ?? null,
  };
}

export type Vol = {
  mediaid: number; name: string; status: string; role: "append" | "reuse" | "expired";
  startBytes: number; capacity: number; inchanger: boolean; slot: number;
};
export type Allocation = Vol & { addBytes: number; jobs: number };

// ジョブ (バイト数, 選択順) を Volume の並びに順に書き込んだ場合の配分。入りきらない分は shortage。
export function allocate(jobBytes: number[], vols: Vol[]): { allocations: Allocation[]; shortageBytes: number; shortageJobs: number } {
  const allocations: Allocation[] = vols.map((v) => ({ ...v, addBytes: 0, jobs: 0 }));
  let i = 0;
  let shortageBytes = 0, shortageJobs = 0;
  for (const bytes of jobBytes) {
    let remaining = bytes;
    while (remaining > 0 && i < allocations.length) {
      const a = allocations[i];
      const free = a.capacity - a.startBytes - a.addBytes;
      if (free <= 0) { i++; continue; }
      const put = Math.min(free, remaining);
      a.jobs++;
      a.addBytes += put;
      remaining -= put;
      if (remaining > 0) i++;
    }
    if (remaining > 0) { shortageBytes += remaining; shortageJobs++; }
  }
  return { allocations, shortageBytes, shortageJobs };
}

// 選択 SQL は Director の設定に書かれたもの (画面からは入力できない)。それでも念のため
// SELECT 1 文だけを許し、読み取り専用トランザクション・タイムアウト付きで実行する。
async function selectJobIds(sql: string): Promise<number[]> {
  if (!/^select\s/i.test(sql) || sql.includes(";")) throw new Error("unsupported selection sql");
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = 15000");
    const res = await client.query({ text: sql, rowMode: "array" });
    return res.rows.map((r) => Number(r[0])).filter((n) => Number.isInteger(n));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

copy.get("/api/jobs/:name/copy-preview", async (c) => {
  const name = c.req.param("name");
  if (!isSafeName(name)) return c.json({ error: "bad request" }, 400);
  let def: CopyDef | null;
  try {
    def = parseCopyDef(await bconsole([`show job=${name}`]));
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
  if (!def || def.type !== "c") return c.json({ error: "コピージョブではありません" }, 404);
  if (!def.pattern) return c.json({ error: "このコピージョブは SQL 選択ではないため、プレビューできません" }, 422);
  if (!def.nextPool) return c.json({ error: "コピー先 Pool を特定できません" }, 422);

  let ids: number[];
  try {
    ids = await selectJobIds(def.pattern);
  } catch (e) {
    console.error(e);
    return c.json({ error: "選択 SQL を実行できませんでした" }, 422);
  }
  const jobRows = ids.length === 0 ? [] : (await pool.query(
    `SELECT jobid, name, level, starttime, jobfiles::float8 AS jobfiles, jobbytes::float8 AS jobbytes
       FROM job WHERE jobid = ANY($1::int[])`, [ids])).rows;
  // 選択 SQL の並び (開始時刻順) を保つ
  const byId = new Map(jobRows.map((r) => [Number(r.jobid), r]));
  const jobs = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)] : []));
  const totalBytes = jobs.reduce((s, j) => s + j.jobbytes, 0);

  const p = (await pool.query(`SELECT poolid, maxvols, maxvolbytes::float8 AS maxvolbytes FROM pool WHERE name = $1`, [def.nextPool])).rows[0];
  if (!p) return c.json({ error: "コピー先 Pool がカタログにありません" }, 422);
  const media = (await pool.query(
    `SELECT mediaid, volumename, volstatus, enabled, volbytes::float8 AS volbytes, maxvolbytes::float8 AS maxvolbytes,
            mediatype, recycle, volretention::float8 AS volretention, voluseduration::float8 AS voluseduration,
            inchanger, slot,
            EXTRACT(EPOCH FROM lastwritten)::float8 AS lastwritten, EXTRACT(EPOCH FROM firstwritten)::float8 AS firstwritten
       FROM media WHERE poolid = $1 ORDER BY mediaid`, [p.poolid])).rows;

  // 使える Volume を、使われそうな順 (追記中 → 再利用可 → 保持期間切れ) に並べる。
  // 使えない Volume は理由つきで返す。
  const now = Date.now() / 1000;
  const usable: Vol[] = [];
  const skipped: { name: string; status: string; reason: string }[] = [];
  for (const m of media) {
    const cap = m.maxvolbytes > 0 ? m.maxvolbytes : p.maxvolbytes > 0 ? p.maxvolbytes : (NOMINAL[m.mediatype] ?? 0);
    const base = { mediaid: Number(m.mediaid), name: m.volumename as string, status: m.volstatus as string, capacity: cap, inchanger: !!m.inchanger, slot: Number(m.slot) };
    const skip = (reason: string) => skipped.push({ name: base.name, status: base.status, reason });
    if (!m.enabled) { skip("無効化されています"); continue; }
    if (cap <= 0) { skip("容量が不明です"); continue; }
    if (m.volstatus === "Append") {
      if (m.voluseduration > 0 && m.firstwritten && m.firstwritten + m.voluseduration < now) { skip("使用期間 (VolUse) を過ぎており、追記されません"); continue; }
      usable.push({ ...base, role: "append", startBytes: m.volbytes });
    } else if (m.volstatus === "Purged" || m.volstatus === "Recycle") {
      usable.push({ ...base, role: "reuse", startBytes: 0 });
    } else if ((m.volstatus === "Full" || m.volstatus === "Used") && m.recycle && m.lastwritten && m.lastwritten + m.volretention < now) {
      usable.push({ ...base, role: "expired", startBytes: 0 });
    } else {
      skip(m.volstatus === "Full" || m.volstatus === "Used" ? "保持期間内のため上書きできません" : "このステータスでは書き込めません");
    }
  }
  const order = { append: 0, reuse: 1, expired: 2 };
  usable.sort((a, b) => order[a.role] - order[b.role]);

  const { allocations, shortageBytes, shortageJobs } = allocate(jobs.map((j) => j.jobbytes), usable);
  const availableBytes = usable.reduce((s, v) => s + (v.capacity - v.startBytes), 0);
  // 空きテープを新しく作れるか。LabelFormat が無い Pool は自動ラベルされない (手動ラベルが必要)。
  const maxvols = Number(p.maxvols);
  return c.json({
    job: name, pool: def.nextPool,
    jobCount: jobs.length, totalBytes, availableBytes, shortageBytes, shortageJobs,
    enough: shortageBytes === 0,
    maxVols: maxvols, volumeCount: media.length,
    jobs: jobs.slice(0, 200).map((j) => ({ jobid: Number(j.jobid), name: j.name, level: j.level, starttime: j.starttime, jobfiles: j.jobfiles, jobbytes: j.jobbytes })),
    volumes: allocations, skipped,
  });
});
