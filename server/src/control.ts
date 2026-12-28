import { Hono } from "hono";
import { bconsole, isSafeName } from "./bconsole.js";
import { pool } from "./db.js";

// ジョブの実行・進捗・スケジュール・有効/無効。Bacula への変更は bconsole のみで行う。
export const control = new Hono();

// 実行中・待機中を表す JobStatus コード (ここに該当するジョブは「動いている」とみなす)
const ACTIVE = ["R", "C", "F", "S", "m", "M", "s", "j", "c", "d", "t", "p", "a", "L", "B"];
const LEVELS = ["Full", "Incremental", "Differential"] as const;

type DefinedJob = {
  name: string; type: string; enabled: boolean;
  schedule: string | null; scheduleEnabled: boolean | null;
};

// `show jobs` の出力を読む。Director に定義されたジョブとその有効状態・スケジュールが取れる。
//   Job: name=X JobType=66 level=Full Priority=10 Enabled=1
//     --> Schedule: Name=DailyCycle Enabled=1
// 有効/無効は Director のメモリ上の状態で、設定の再読み込みや再起動で定義の値に戻る。
async function definedJobs(): Promise<DefinedJob[]> {
  const out = await bconsole(["show jobs"]);
  const list: DefinedJob[] = [];
  for (const line of out.split("\n")) {
    const h = /^Job: name=(\S+) JobType=(\d+) .*Enabled=(\d)/.exec(line);
    if (h) {
      list.push({ name: h[1], type: String.fromCharCode(Number(h[2])), enabled: h[3] === "1", schedule: null, scheduleEnabled: null });
      continue;
    }
    const s = /^\s+--> Schedule: Name=(\S+) Enabled=(\d)/.exec(line);
    if (s && list.length > 0) {
      list[list.length - 1].schedule = s[1];
      list[list.length - 1].scheduleEnabled = s[2] === "1";
    }
  }
  return list;
}

// 動いているジョブ名の集合 (カタログ DB から)
async function activeJobNames(): Promise<Set<string>> {
  const { rows } = await pool.query(`SELECT DISTINCT name FROM job WHERE jobstatus = ANY($1::char[])`, [ACTIVE]);
  return new Set(rows.map((r) => r.name as string));
}

control.get("/api/director/jobs", async (c) => {
  try {
    const [defs, active] = await Promise.all([definedJobs(), activeJobNames()]);
    return c.json(defs.map((d) => ({ ...d, running: active.has(d.name) })));
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
});

// 今後の実行予定 (`status scheduled`)。日時は Director の表記のまま返す。
//   Incremental    Backup    10  Fri 13-Nov 20:00   JobName SchedName
control.get("/api/schedule", async (c) => {
  try {
    const out = await bconsole(["status scheduled"]);
    const rows = [];
    for (const line of out.split("\n")) {
      const m = /^(\S+)\s+(\S+)\s+(\d+)\s+(\w{3} \d{2}-\w{3} \d{2}:\d{2})\s+(\S+)\s+(\S+)\s*$/.exec(line);
      if (m) rows.push({ level: m[1], type: m[2], priority: Number(m[3]), when: m[4], job: m[5], schedule: m[6] });
    }
    return c.json(rows);
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
});

// "1.2 G" / "5.568 M" / "1,234" → バイト数 (Bacula の接尾辞は 1024 進)
function parseBytes(s: string): number {
  const m = /^([\d.,]+)\s*([KMGTP]?)$/.exec(s.trim());
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ""));
  return n * 1024 ** ("KMGTP".indexOf(m[2]) + 1);
}

// 進捗: `status director` の Running Jobs からバイト数を読み、同じジョブ・同じレベルで
// 直近に成功した回のサイズを分母にした「推定」の割合を付ける (Bacula は総量を事前に知らない)。
//    JobId  Type Level     Files     Bytes  Name              Status
//      12  Back Full        123    1.2 G  JobName.2026-11-13_12.00.00_05 is running
// Running Jobs 節の行を返す。見出し直下の "=====" の罫線 (末尾が "====\n") でも切れないよう、
// 節の終わりは "====" だけの行で判定する。
export function runningSection(out: string): string[] {
  const lines = out.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("Running Jobs:"));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.trim() === "====");
  return lines.slice(start + 1, end < 0 ? undefined : end);
}
// Storage Daemon の `status storage` から、書き込み・読み込み中ジョブの実進捗を読む。
// コピージョブでは Director の Running Jobs の Files/Bytes が 0 のままで、実際の量は SD にしか出ない。
//   Writing: Full Backup job JobName JobId=290 Volume="FEBK20"
//       Files=16,386 Bytes=24,961,289,112 AveBytes/sec=...
export function parseStorageProgress(out: string): Map<number, { files: number; bytes: number }> {
  const res = new Map<number, { files: number; bytes: number }>();
  let jobid: number | null = null;
  for (const line of out.split(/\r?\n/)) {
    const h = /^(?:Writing|Reading): .*\bJobId=(\d+)/.exec(line);
    if (h) { jobid = Number(h[1]); continue; }
    const d = /^\s+Files=([\d,]+) Bytes=([\d,]+)/.exec(line);
    if (d && jobid !== null) {
      res.set(jobid, { files: Number(d[1].replace(/,/g, "")), bytes: Number(d[2].replace(/,/g, "")) });
      jobid = null;
    }
  }
  return res;
}

// コピーの書き込み側ジョブ (Type B) ごとの、コピー元ジョブの JobBytes (一括で引く)。
// 制御ジョブ (Type c) のログ "Copying using JobId=N" がコピー元で、書き込み側は制御ジョブの次の JobId。
// 最初の制御ジョブ (他の制御ジョブを起こす親) だけは書き込み側が最後に作られるため、
// 対応が取れずに残った制御ジョブと書き込み側が 1 組だけなら、それを組にする。
// PriorJobId はコピー完了時にしか入らない可能性があるが、入っていれば先に使う。
async function copySourceBytes(meta: Map<number, { type: string }>): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  const controls = [...meta].filter(([, v]) => v.type === "c").map(([id]) => id);
  const writers = [...meta].filter(([, v]) => v.type === "B").map(([id]) => id);
  if (controls.length === 0 && writers.length === 0) return result;
  const pairs = new Map<number, number>(); // writer → control
  for (const c of controls) if (meta.get(c + 1)?.type === "B") pairs.set(c + 1, c);
  const lonelyControls = controls.filter((c) => meta.get(c + 1)?.type !== "B");
  const lonelyWriters = writers.filter((w) => !pairs.has(w));
  if (lonelyControls.length === 1 && lonelyWriters.length === 1) pairs.set(lonelyWriters[0], lonelyControls[0]);

  const prior = await pool.query(
    `SELECT j.jobid, p.jobbytes FROM job j JOIN job p ON p.jobid = j.priorjobid WHERE j.jobid = ANY($1::int[]) AND p.jobbytes > 0`, [writers]);
  for (const r of prior.rows) result.set(Number(r.jobid), Number(r.jobbytes));

  const ctrlIds = [...new Set(pairs.values())];
  if (ctrlIds.length === 0) return result;
  const logs = await pool.query(
    `SELECT jobid, logtext FROM log WHERE jobid = ANY($1::int[]) AND logtext LIKE '%Copying using JobId=%'`, [ctrlIds]);
  const srcOf = new Map<number, number>(); // control → source jobid
  for (const r of logs.rows) {
    const m = /Copying using JobId=(\d+)/.exec(r.logtext as string);
    if (m) srcOf.set(Number(r.jobid), Number(m[1]));
  }
  const src = await pool.query(
    `SELECT jobid, jobbytes FROM job WHERE jobid = ANY($1::int[]) AND jobbytes > 0`, [[...new Set(srcOf.values())]]);
  const bytesOf = new Map<number, number>(src.rows.map((r) => [Number(r.jobid), Number(r.jobbytes)]));
  for (const [w, c] of pairs) {
    const b = bytesOf.get(srcOf.get(c) ?? -1);
    if (b !== undefined && !result.has(w)) result.set(w, b);
  }
  return result;
}

// 全 Storage の実進捗。Storage に繋がらなくても他は返す (Director の値で表示を続ける)。
async function storageProgress(): Promise<Map<number, { files: number; bytes: number }>> {
  const all = new Map<number, { files: number; bytes: number }>();
  try {
    // `show storages` の "Storage: name=bk1 address=... SDport=9203 ..." から、同じ SD は 1 回だけ問い合わせる
    const seen = new Set<string>();
    const names: string[] = [];
    for (const l of (await bconsole(["show storages"])).split(/\r?\n/)) {
      const m = /^Storage: name=(\S+) address=(\S+) SDport=(\d+)/.exec(l);
      if (!m || !isSafeName(m[1]) || seen.has(`${m[2]}:${m[3]}`)) continue;
      seen.add(`${m[2]}:${m[3]}`);
      names.push(m[1]);
    }
    const outs = await Promise.all(names.map((n) => bconsole([`status storage=${n}`]).catch(() => "")));
    for (const o of outs) for (const [k, v] of parseStorageProgress(o)) all.set(k, v);
  } catch (e) {
    console.error(e);
  }
  return all;
}

const LINE = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+([\d,]+)\s+([\d.,]+(?:\s?[KMGTP])?)\s+(\S+)\s+(.*)$/;
const LEVEL_NAME: Record<string, string> = { F: "Full", I: "Incr", D: "Diff", B: "Base" };
const LEVEL_CODE: Record<string, string> = { Full: "F", Incr: "I", Diff: "D", Base: "B" };
control.get("/api/progress", async (c) => {
  try {
    const [out, sd] = await Promise.all([bconsole(["status director"]), storageProgress()]);
    const running = [];
    // `status director` の Level 欄は、待機中のジョブでは実際のレベルと違うことがある (差分が Full と出る)。
    // コピーの制御ジョブ (Type c) にはレベルの概念が無い。どちらもカタログの値を使う。
    const rows = runningSection(out).map((l) => LINE.exec(l));
    const ids = rows.filter((r): r is RegExpExecArray => !!r).map((r) => Number(r[1]));
    const meta = new Map<number, { type: string; level: string }>();
    if (ids.length > 0) {
      const { rows: jr } = await pool.query(`SELECT jobid, type, level FROM job WHERE jobid = ANY($1::int[])`, [ids]);
      for (const r of jr) meta.set(Number(r.jobid), { type: r.type as string, level: r.level as string });
    }
    const copySrc = await copySourceBytes(meta);
    // 同名・同レベルのジョブが大量に並ぶことがあるので、直近サイズの問い合わせは組ごとに 1 回だけ
    const prevCache = new Map<string, Promise<number | null>>();
    for (const m of rows) {
      if (!m) continue;
      const name = m[6].replace(/\.\d{4}-\d{2}-\d{2}_.*$/, "");
      const jobid = Number(m[1]);
      const live = sd.get(jobid);
      const bytes = live ? live.bytes : parseBytes(m[5]);
      const files = live ? live.files : Number(m[4].replace(/,/g, ""));
      const cat = meta.get(Number(m[1]));
      const levelCode = cat?.level ?? LEVEL_CODE[m[3]] ?? m[3];
      const level = cat?.type === "c" ? "" : (LEVEL_NAME[levelCode] ?? m[3]);
      const key = `${name}\0${levelCode}`;
      if (!prevCache.has(key)) {
        prevCache.set(key, pool.query(
          `SELECT jobbytes FROM job WHERE name = $1 AND level = $2 AND jobstatus IN ('T','W') AND jobbytes > 0
            ORDER BY jobid DESC LIMIT 1`,
          [name, levelCode],
        ).then((r) => (r.rows[0] ? Number(r.rows[0].jobbytes) : null)));
      }
      // コピーの書き込み側ジョブはコピー元ジョブの JobBytes を分母にする。それ以外は前回成功分からの推定
      const expected = copySrc.get(jobid) ?? (await prevCache.get(key)!);
      running.push({
        jobid, name, level, files, bytes,
        status: m[7].trim(), expectedBytes: expected,
        percent: expected ? Math.min(99, Math.round((bytes / expected) * 100)) : null,
      });
    }
    return c.json(running);
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
});

// ジョブ実行。ジョブ名は Director に定義されたものと完全一致するときだけ受け付け、
// 同名のジョブが動いている間は実行しない (二重実行で Volume やロックを取り合うため)。
control.post("/api/jobs/run", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { job, level } = body as { job?: unknown; level?: unknown };
  if (!isSafeName(job)) return c.json({ error: "bad request" }, 400);
  const target = (await definedJobs()).find((d) => d.name === job);
  // バックアップ (B) はレベル必須。コピー (c) にレベルの概念は無いので指定せずに実行する。
  const isCopy = target?.type === "c";
  if (!isCopy && !LEVELS.includes(level as (typeof LEVELS)[number])) return c.json({ error: "bad request" }, 400);
  if (!target || (target.type !== "B" && !isCopy)) return c.json({ error: "実行できるジョブではありません" }, 404);
  if ((await activeJobNames()).has(job)) return c.json({ error: "同名のジョブが実行中です" }, 409);
  const out = await bconsole([isCopy ? `run job=${job} yes` : `run job=${job} level=${level} yes`]);
  return c.json({ ok: /Job queued|JobId=/.test(out), output: out });
});

// ジョブの有効/無効。無効にするとスケジュールからも手動実行からも外れる。
control.post("/api/director/jobs/:name/enabled", async (c) => {
  const name = c.req.param("name");
  const { enabled } = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
  if (!isSafeName(name) || typeof enabled !== "boolean") return c.json({ error: "bad request" }, 400);
  if (!(await definedJobs()).some((d) => d.name === name)) return c.json({ error: "not found" }, 404);
  const out = await bconsole([`${enabled ? "enable" : "disable"} job=${name}`]);
  return c.json({ ok: /OK|enabled|disabled/i.test(out), output: out });
});

// bconsole が失敗したとき (設定なし・Director 不達など) は、画面にエラーとして出せるよう JSON で返す
control.onError((e, c) => {
  console.error(e);
  return c.json({ error: "Director に接続できません" }, 502);
});
