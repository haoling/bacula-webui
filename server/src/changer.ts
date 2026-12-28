import { Hono } from "hono";
import { bacularisConfig, inventory, transfer } from "./bacularis.js";
import { bconsole, isSafeName } from "./bconsole.js";
import { pool } from "./db.js";

// テープライブラリ (Autochanger) の状態表示と操作。Bacula への変更は bconsole のみで行う。
// 操作はすべて bconsole の標準コマンド (update slots / mount / umount / release)。
// スロット間の移動だけは Bacula 9.6 の Director にコマンドが無いため、Bacularis API を使う (設定があるときのみ)。
export const changer = new Hono();

// 実行中・待機中を表す JobStatus コード (control.ts と同じ)
const ACTIVE = ["R", "C", "F", "S", "m", "M", "s", "j", "c", "d", "t", "p", "a", "L", "B"];

// `show storages` から Autochanger=1 の Storage を拾う。
//   Storage: name=bk1 address=... SDport=9203 MaxJobs=1 NumJobs=0
//         DeviceName=XXX MediaType=LTO5 StorageId=4 Autochanger=1
// device は SD 側の Autochanger 名で、Bacularis 側の装置と同じものかを確かめるのに使う。
type ChangerStorage = { name: string; device: string | null };
async function changerStorages(): Promise<ChangerStorage[]> {
  const out = await bconsole(["show storages"]);
  const list: ChangerStorage[] = [];
  let cur: string | null = null;
  for (const l of out.split(/\r?\n/)) {
    const h = /^Storage: name=(\S+)/.exec(l);
    if (h) { cur = h[1]; continue; }
    if (cur && /\bAutochanger=1\b/.test(l)) {
      if (isSafeName(cur) && !list.some((s) => s.name === cur)) list.push({ name: cur, device: /\bDeviceName=(\S+)/.exec(l)?.[1] ?? null });
      cur = null;
    }
  }
  return list;
}

// この Storage のスロットを Bacularis API で動かせるときだけ、その設定を返す
function moverFor(s: ChangerStorage) {
  const cfg = bacularisConfig();
  return cfg && cfg.changer === s.device ? cfg : null;
}

export type Drive = {
  index: number; device: string;
  // free: Bacula は掴んでいない / mounted: テープをマウント中 / open: デバイスを開いている (マウント無し・ジョブ使用中など)
  state: "free" | "mounted" | "open";
  // ユーザーが unmount した状態。mount するまで、このドライブを使うジョブは待たされ続ける
  unmounted: boolean;
  volume: string | null; slot: number | null; detail: string;
};

// `status storage` のデバイス欄から、Autochanger 配下のドライブの状態を読む。
//   Autochanger "NAME" with devices:
//      "tapedrive-0" (/dev/...)
//   Device Tape: "tapedrive-0" (/dev/...) is not open.
//      Device is BLOCKED. User unmounted.
//      Slot 8 was last loaded in drive 0.   (空なら "Drive 0 is not loaded.")
//   Device Tape is "tapedrive-0" (/dev/...) mounted with:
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
    // SD は unload に成功するとスロットの記録を消すので、"was last loaded" もテープがドライブに残っている状態とみなす
    const slot = /Slot (\d+) (?:is|was last) loaded/.exec(text)?.[1];
    const detail = block.map((b) => b.trim()).filter(Boolean).join(" / ");
    const state: Drive["state"] = /is not open/.test(head) ? "free" : /mounted with:/.test(head) ? "mounted" : "open";
    drives.push({
      index, device, state, unmounted: /BLOCKED\. User unmounted/.test(text),
      volume: state === "mounted" ? vol : null, slot: slot ? Number(slot) : null, detail,
    });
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
    const storages = await changerStorages();
    const active = await activeJobCount();
    const list = await Promise.all(storages.map(async (storage) => {
      const { name } = storage;
      const [st, slots] = await Promise.all([bconsole([`status storage=${name}`]), slotsOf(name)]);
      const { drives, sdJobs } = parseDrives(st);
      // Bacula がドライブを掴んでいる = どれかのドライブが open/mounted、または SD / Director にジョブがある
      const held = drives.some((d) => d.state !== "free") || sdJobs || active > 0;
      return { name, drives, slots, jobsRunning: sdJobs || active > 0, held, canMove: moverFor(storage) !== null };
    }));
    return c.json(list);
  } catch (e) {
    console.error(e);
    return c.json({ error: "Director に接続できません" }, 502);
  }
});

type Op = { op: "scan" } | { op: "umount" } | { op: "return" } | { op: "mount"; slot: number };
const isSlot = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 10000;

// テープの巻き戻し・搬送・ロードを待つため、照会系より長くとる
const OP_TIMEOUT_MS = 10 * 60_000;
// 操作中の Storage。搬送中に次の操作が重ならないようにする
const busy = new Set<string>();

// bconsole の出力から、送ったコマンドより後ろ (結果) だけを取り出す
export function resultOf(out: string, cmd: string): string {
  const lines = out.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === cmd);
  return lines.slice(at + 1).filter((l) => l.trim() !== "quit" && l.trim() !== "You have messages.").join("\n").trim();
}

// 操作の実行。画面側のロック表示に頼らず、サーバーでも必ず現在の状態を確認してから実行する。
//  - umount / return: ジョブが動いていないときだけ (動いているジョブのテープを外すと失敗や中断になる)
//  - scan / mount: Bacula がドライブを掴んでいない (全ドライブ free で、ジョブも無い) ときだけ
//  - 例外: unmount 中のドライブへの mount は、ジョブがあっても許す。そのジョブが mount を待っているため、
//    ここで拒否すると画面から復旧できなくなる
changer.post("/api/changers/:name/op", async (c) => {
  const name = c.req.param("name");
  const body = (await c.req.json().catch(() => ({}))) as Partial<Op> & { slot?: unknown };
  if (!isSafeName(name) || !(await changerStorages()).some((s) => s.name === name)) return c.json({ error: "not found" }, 404);
  if (busy.has(name)) return c.json({ error: "別のテープ操作を実行中です" }, 409);
  busy.add(name);
  try {
    const { drives, sdJobs } = parseDrives(await bconsole([`status storage=${name}`]));
    if (drives.length === 0) return c.json({ error: "ドライブの状態を読み取れません" }, 502);
    const jobs = sdJobs || (await activeJobCount()) > 0;
    const held = drives.some((d) => d.state !== "free");
    const waitingMount = body.op === "mount" && drives.some((d) => d.unmounted);
    if (jobs && !waitingMount) return c.json({ error: "ジョブが動いているので操作できません" }, 409);

    let cmd: string;
    let success: RegExp;
    if (body.op === "umount") {
      if (!held) return c.json({ error: "Bacula はドライブを掴んでいません" }, 409);
      // テープをスロットへ戻したうえでドライブをブロックする。次に mount するまでジョブは待たされる
      cmd = `umount storage=${name} drive=0`;
      success = /^300[12] .*unmounted/m;
    } else if (body.op === "return") {
      if (!drives.some((d) => d.slot !== null)) return c.json({ error: "ドライブにロードされたテープはありません" }, 409);
      // テープをスロットへ戻すが、ドライブはブロックしない。slot は使われないが、省くと Director が
      // スロット番号を聞いてきて、続けて送る quit がその答えとして読まれてしまう
      cmd = `release storage=${name} drive=0 slot=0`;
      success = /^(3022|3921) /m;
    } else if (held && !waitingMount) {
      return c.json({ error: "Bacula がドライブを掴んでいます。先に unmount するか、テープをスロットに戻してください" }, 409);
    } else if (body.op === "scan") {
      // バーコードだけを読む (`scan` は付けない。付けると全テープを実際に読みに行く)
      cmd = `update slots storage=${name} drive=0`;
      success = /^(Catalog record for Volume|No VolName for Slot|Volume ".*" not found in catalog)/m;
    } else if (body.op === "mount" && isSlot(body.slot)) {
      cmd = `mount storage=${name} slot=${body.slot} drive=0`;
      success = /^3001 .*(mounted with Volume|OK mount requested)/m;
    } else {
      return c.json({ error: "bad request" }, 400);
    }

    const output = resultOf(await bconsole([cmd], OP_TIMEOUT_MS), cmd);
    // Director は、Console の CommandACL で許されていないコマンドにも「invalid command」と返す
    if (/is an invalid command/.test(output)) {
      return c.json({ ok: false, output: `${output}\n(Director の CommandACL で許可されていない可能性があります)` });
    }
    const ok = success.test(output);
    // 搬送に失敗しても SD は「released」「unmounted」と返すことがあるので、ドライブが空になったかを状態で確かめる
    if (ok && (body.op === "umount" || body.op === "return")) {
      const after = parseDrives(await bconsole([`status storage=${name}`]));
      if (after.drives.length === 0 || after.drives.some((d) => d.slot !== null)) {
        return c.json({ ok: false, output: `${output}\n(テープがまだドライブに残っているか、状態を確認できません)` });
      }
    }
    return c.json({ ok, output });
  } finally {
    busy.delete(name);
  }
});

// 装置の実際の中身 (空きスロットとメールスロットを含む)。装置に触るので、画面で求められたときだけ読む
changer.get("/api/changers/:name/inventory", async (c) => {
  const name = c.req.param("name");
  const storage = (await changerStorages()).find((s) => s.name === name);
  const cfg = storage && moverFor(storage);
  if (!cfg) return c.json({ error: "not found" }, 404);
  if (busy.has(name)) return c.json({ error: "別のテープ操作を実行中です" }, 409);
  busy.add(name);
  try {
    const { sdJobs } = parseDrives(await bconsole([`status storage=${name}`]));
    if (sdJobs || (await activeJobCount()) > 0) return c.json({ error: "ジョブが動いているので読み込めません" }, 409);
    return c.json(await inventory(cfg));
  } catch (e) {
    console.error(e);
    return c.json({ error: "テープ装置の状態を読み込めませんでした" }, 502);
  } finally {
    busy.delete(name);
  }
});

// スロット間・メールスロットへの移動。SD を通さず装置を直接動かすため、
// ジョブが無く、ドライブが解放済みで、移動元にテープがあり、移動先が空のときだけ実行する。
changer.post("/api/changers/:name/move", async (c) => {
  const name = c.req.param("name");
  const { from, to } = (await c.req.json().catch(() => ({}))) as { from?: unknown; to?: unknown };
  if (!isSlot(from) || !isSlot(to) || from === to) return c.json({ error: "bad request" }, 400);
  const storage = (await changerStorages()).find((s) => s.name === name);
  const cfg = storage && moverFor(storage);
  if (!cfg) return c.json({ error: "not found" }, 404);
  if (busy.has(name)) return c.json({ error: "別のテープ操作を実行中です" }, 409);
  busy.add(name);
  try {
    const before = await inventory(cfg);
    const src = before.slots.find((s) => s.slot === from);
    const dst = before.slots.find((s) => s.slot === to);
    if (!src?.full) return c.json({ error: `スロット ${from} にテープがありません` }, 409);
    if (!dst || dst.full) return c.json({ error: `スロット ${to} は空いていません` }, 409);
    // ドライブ内のテープの戻り先をふさぐと、アンロードできなくなる
    if (before.drives.some((d) => d.full && d.home === to)) return c.json({ error: `スロット ${to} は、ドライブ内のテープの戻り先です` }, 409);

    // 装置の読み込みには時間がかかるので、Bacula 側の状態は動かす直前に確かめる
    const { drives, sdJobs } = parseDrives(await bconsole([`status storage=${name}`]));
    if (drives.length === 0) return c.json({ error: "ドライブの状態を読み取れません" }, 502);
    if (sdJobs || (await activeJobCount()) > 0) return c.json({ error: "ジョブが動いているので操作できません" }, 409);
    if (drives.some((d) => d.state !== "free")) return c.json({ error: "Bacula がドライブを掴んでいます。先に unmount するか、テープをスロットに戻してください" }, 409);

    const moved = await transfer(cfg, from, to);
    const after = await inventory(cfg).catch((e) => { console.error(e); return null; });
    const ok = after?.slots.find((s) => s.slot === from)?.full === false && after.slots.find((s) => s.slot === to)?.full === true;
    if (!ok) {
      const why = moved.finished ? "移動できたことを確認できませんでした" : "時間内に移動の完了を確認できませんでした。装置がまだ動いている可能性があります";
      return c.json({ ok: false, output: `${moved.output}\n(${why})`.trim() });
    }
    // 移動先をカタログに反映する。メールスロットのテープは、装置内に無い扱いになる
    const cmd = `update slots storage=${name} drive=0`;
    const sync = resultOf(await bconsole([cmd], OP_TIMEOUT_MS).catch((e) => { console.error(e); return ""; }), cmd);
    const synced = /^(Catalog record for Volume|No VolName for Slot)/m.test(sync);
    return c.json({
      ok: true,
      output: `${src.volume || "テープ"} をスロット ${from} から ${to} へ移動しました${synced ? "" : "\n(カタログへの反映を確認できませんでした。バーコード再スキャンを実行してください)"}`,
    });
  } catch (e) {
    console.error(e);
    return c.json({ error: "テープ装置を操作できませんでした。装置の状態を確認してください" }, 502);
  } finally {
    busy.delete(name);
  }
});

changer.onError((e, c) => {
  console.error(e);
  return c.json({ error: "Director に接続できません" }, 502);
});
