import { Hono } from "hono";
import { bconsole, isSafeName } from "./bconsole.js";
import { pool } from "./db.js";

// テープライブラリ (Autochanger) の状態表示と操作。Bacula への変更は bconsole のみで行う。
// 操作はすべて bconsole の標準コマンド (update slots / transfer / mount / umount)。
export const changer = new Hono();

// 実行中・待機中を表す JobStatus コード (control.ts と同じ)
const ACTIVE = ["R", "C", "F", "S", "m", "M", "s", "j", "c", "d", "t", "p", "a", "L", "B"];

// `show storages` から Autochanger=1 の Storage を拾う。
//   Storage: name=bk1 address=... SDport=9203 MaxJobs=1 NumJobs=0
//         DeviceName=XXX MediaType=LTO5 StorageId=4 Autochanger=1
async function changerStorages(): Promise<string[]> {
  const out = await bconsole(["show storages"]);
  const names: string[] = [];
  let cur: string | null = null;
  for (const l of out.split(/\r?\n/)) {
    const h = /^Storage: name=(\S+)/.exec(l);
    if (h) { cur = h[1]; continue; }
    if (cur && /\bAutochanger=1\b/.test(l)) {
      if (isSafeName(cur) && !names.includes(cur)) names.push(cur);
      cur = null;
    }
  }
  return names;
}

export type Drive = {
  index: number; device: string;
  // free: Bacula は掴んでいない / mounted: テープをマウント中 / open: デバイスを開いている (マウント無し・ジョブ使用中など)
  state: "free" | "mounted" | "open";
  volume: string | null; slot: number | null; detail: string;
};

// `status storage` のデバイス欄から、Autochanger 配下のドライブの状態を読む。
//   Autochanger "NAME" with devices:
//      "tapedrive-0" (/dev/...)
//   Device Tape: "tapedrive-0" (/dev/...) is not open.
//      Slot 8 was last loaded in drive 0.
//   Device Tape: "tapedrive-0" (/dev/...) is mounted with:
//      Volume:      FEBK20
//      Slot 8 is loaded in drive 0.
export function parseDrives(out: string): { drives: Drive[]; sdJobs: boolean } {
  const lines = out.split(/\r?\n/);
  const drives: Drive[] = [];
  const names: string[] = [];
  let inChanger = false;
  for (const l of lines) {
    if (/^Autochanger "/.test(l)) { inChanger = true; continue; }
    const m = /^\s+"([^"]+)"\s+\(/.exec(l);
    if (inChanger && m) { names.push(m[1]); continue; }
    if (inChanger && !m) inChanger = false;
  }
  const start = lines.findIndex((l) => l.startsWith("Running Jobs:"));
  const sdJobs = start >= 0 && !/^No Jobs running\./.test((lines[start + 1] ?? "").trim());
  names.forEach((device, index) => {
    const at = lines.findIndex((l) => l.startsWith("Device ") && l.includes(`"${device}"`));
    if (at < 0) return;
    const block: string[] = [];
    for (let i = at + 1; i < lines.length && !lines[i].startsWith("==") && !lines[i].startsWith("Device "); i++) block.push(lines[i]);
    const head = lines[at];
    const text = [head, ...block].join("\n");
    const vol = /Volume:\s+(\S+)/.exec(text)?.[1] ?? null;
    const slot = /Slot (\d+) (?:is|was last) loaded/.exec(text)?.[1];
    const detail = block.map((b) => b.trim()).filter(Boolean).join(" / ");
    const state: Drive["state"] = /is not open/.test(head) ? "free" : /is mounted with:/.test(head) ? "mounted" : "open";
    // "was last loaded" は過去の履歴で、いま入っているとは限らない
    const loaded = /Slot (\d+) is loaded/.exec(text)?.[1];
    drives.push({ index, device, state, volume: state === "mounted" ? vol : null, slot: loaded ? Number(loaded) : slot && state !== "free" ? Number(slot) : null, detail });
  });
  return { drives, sdJobs };
}

// 動いているジョブの数 (Director のカタログから)
async function activeJobCount(): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM job WHERE jobstatus = ANY($1::char[])`, [ACTIVE]);
  return rows[0].n as number;
}

// スロットの中身。バーコードの読み取り結果は `update slots` でカタログの Media に反映されるので、
// 表示はカタログ (読み取り専用) から作る。
async function slotsOf(storage: string) {
  const { rows } = await pool.query(
    `SELECT m.slot, m.volumename, m.volstatus, m.mediatype, p.name AS pool
       FROM media m JOIN storage s USING (storageid) LEFT JOIN pool p USING (poolid)
      WHERE s.name = $1 AND m.inchanger = 1 AND m.slot > 0
      ORDER BY m.slot`, [storage]);
  return rows.map((r) => ({
    slot: Number(r.slot), volume: r.volumename as string, status: r.volstatus as string,
    mediaType: r.mediatype as string, pool: (r.pool as string | null) ?? null,
  }));
}

changer.get("/api/changers", async (c) => {
  try {
    const names = await changerStorages();
    const active = await activeJobCount();
    const list = await Promise.all(names.map(async (name) => {
      const [st, slots] = await Promise.all([bconsole([`status storage=${name}`]), slotsOf(name)]);
      const { drives, sdJobs } = parseDrives(st);
      // Bacula がドライブを掴んでいる = どれかのドライブが open/mounted、または SD / Director にジョブがある
      const held = drives.some((d) => d.state !== "free") || sdJobs || active > 0;
      return { name, drives, slots, jobsRunning: sdJobs || active > 0, held };
    }));
    return c.json(list);
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
});

type Op =
  | { op: "scan" }
  | { op: "move"; from: number; to: number }
  | { op: "umount" }
  | { op: "return" }
  | { op: "mount"; slot: number };
const isSlot = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 10000;

// 操作の実行。画面側のロック表示に頼らず、サーバーでも必ず現在の状態を確認してから実行する。
//  - umount: ジョブが動いていないときだけ (動いているジョブのテープを外すと失敗や中断になる)
//  - scan / move / mount: Bacula がドライブを掴んでいない (全ドライブ free で、ジョブも無い) ときだけ
changer.post("/api/changers/:name/op", async (c) => {
  const name = c.req.param("name");
  const body = (await c.req.json().catch(() => ({}))) as Partial<Op> & { op?: string };
  if (!isSafeName(name) || !(await changerStorages()).includes(name)) return c.json({ error: "not found" }, 404);
  const { drives, sdJobs } = parseDrives(await bconsole([`status storage=${name}`]));
  if (drives.length === 0) return c.json({ error: "ドライブの状態を読み取れません" }, 502);
  const jobs = sdJobs || (await activeJobCount()) > 0;
  const held = drives.some((d) => d.state !== "free");

  let cmd: string;
  if (body.op === "umount") {
    if (jobs) return c.json({ error: "ジョブが動いているので unmount できません" }, 409);
    if (!held) return c.json({ error: "Bacula はドライブを掴んでいません" }, 409);
    cmd = `umount storage=${name} drive=0`;
  } else if (body.op === "return") {
    // ドライブのテープを、入っていたスロットへ戻す。ドライブにテープがロードされていて、ジョブが無いときだけ。
    // bconsole に `release` は無い (invalid command)。`umount` はオートチェンジャーでは、ドライブを手放した上で
    // テープをスロットへ戻す動きのはず (実機で確認中)。戻らなければ手順を見直す。
    if (jobs) return c.json({ error: "ジョブが動いているので操作できません" }, 409);
    if (!drives.some((d) => d.slot !== null)) return c.json({ error: "ドライブにロードされたテープはありません" }, 409);
    cmd = `umount storage=${name} drive=0`;
  } else {
    if (jobs) return c.json({ error: "ジョブが動いているので操作できません" }, 409);
    if (held) return c.json({ error: "Bacula がドライブを掴んでいます。先に unmount してください" }, 409);
    if (body.op === "scan") {
      // バーコードだけを読む (`scan` は付けない。付けると全テープを実際に読みに行く)
      cmd = `update slots storage=${name} drive=0`;
    } else if (body.op === "move") {
      const { from, to } = body as { from?: unknown; to?: unknown };
      if (!isSlot(from) || !isSlot(to) || from === to) return c.json({ error: "bad request" }, 400);
      cmd = `transfer storage=${name} srcslots=${from} dstslots=${to}`;
    } else if (body.op === "mount") {
      const { slot } = body as { slot?: unknown };
      if (!isSlot(slot)) return c.json({ error: "bad request" }, 400);
      cmd = `mount storage=${name} slot=${slot} drive=0`;
    } else {
      return c.json({ error: "bad request" }, 400);
    }
  }
  const out = await bconsole([cmd]);
  return c.json({ ok: !/(ERR|Failed|failed|error)/.test(out.split("\n").slice(4).join("\n")), output: out.split("\n").slice(3).join("\n").trim() });
});

changer.onError((e, c) => {
  console.error(e);
  return c.json({ error: "Director に接続できません" }, 502);
});
