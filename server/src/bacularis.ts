// Bacularis API (テープ装置のあるホストで動く) の呼び出し。
// スロット間の移動は Bacula の Director に無いため、mtx-changer を動かせる Bacularis の devices API に任せる。
// SD を通さず装置を直接動かすので、ジョブやドライブの状態の確認は必ず呼び出し側 (changer.ts) で済ませること。

export type BacularisConfig = { url: string; user: string; password: string; changer: string };

// 4 つそろっているときだけ有効。欠けていれば移動の機能を出さない
export function bacularisConfig(): BacularisConfig | null {
  const { BACULARIS_API_URL: url, BACULARIS_API_USER: user, BACULARIS_API_PASSWORD: password, BACULARIS_CHANGER: changer } = process.env;
  if (!url || !user || !password || !changer) return null;
  return { url: url.replace(/\/+$/, ""), user, password, changer };
}

export type Inventory = {
  // home は、ドライブに入っているテープの元スロット (空や不明なら null)
  drives: { index: number; full: boolean; volume: string; home: number | null }[];
  // mail はメールスロット (Import/Export)
  slots: { slot: number; mail: boolean; full: boolean; volume: string }[];
};

const POLL_MS = 2_000;
const MOVE_TIMEOUT_MS = 5 * 60_000;

// 応答は { output, error }。error が 0 以外なら失敗で、output に理由が文字列か配列で入る
async function call(cfg: BacularisConfig, method: "GET" | "PUT", path: string, query: Record<string, string> = {}, timeoutMs = 30_000): Promise<unknown> {
  const qs = new URLSearchParams(query).toString();
  const r = await fetch(`${cfg.url}/api/v3/devices/${encodeURIComponent(cfg.changer)}/${path}${qs ? `?${qs}` : ""}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${cfg.user}:${cfg.password}`).toString("base64")}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await r.json().catch(() => null)) as { output?: unknown; error?: unknown } | null;
  if (!r.ok || !body || body.error !== 0) {
    const detail = Array.isArray(body?.output) ? body.output.join("") : typeof body?.output === "string" ? body.output : "";
    throw new Error(`Bacularis API ${method} ${path}: HTTP ${r.status} ${detail.trim().slice(0, 300)}`);
  }
  return body.output;
}

type RawElement = { index?: unknown; state?: unknown; volume?: unknown; slot_ach?: unknown };
const elements = (v: unknown): RawElement[] => {
  if (!Array.isArray(v)) throw new Error("Bacularis API の応答を読み取れません");
  return v as RawElement[];
};
const volumeOf = (e: RawElement) => (typeof e.volume === "string" ? e.volume : "");

// 装置の今の中身。設定によっては毎回バーコードの読み直しが走るため、定期的には呼ばない
export async function inventory(cfg: BacularisConfig): Promise<Inventory> {
  const out = (await call(cfg, "GET", "listall", {}, 120_000)) as Record<string, unknown> | null;
  const slot = (mail: boolean) => (e: RawElement) => ({ slot: Number(e.slot_ach), mail, full: e.state === "F", volume: volumeOf(e) });
  return {
    drives: elements(out?.drives).map((e) => ({
      index: Number(e.index), full: e.state === "F", volume: volumeOf(e), home: Number(e.slot_ach) || null,
    })),
    slots: [...elements(out?.slots).map(slot(false)), ...elements(out?.ie_slots).map(slot(true))].sort((a, b) => a.slot - b.slot),
  };
}

// スロット間の移動。装置の出力を返すが、終了コードは取れないので、成否は呼び出し側が inventory で確かめる。
// finished が false なら、時間内に終了を確認できていない (まだ動いている可能性がある)
export async function transfer(cfg: BacularisConfig, from: number, to: number): Promise<{ finished: boolean; output: string }> {
  const started = (await call(cfg, "PUT", "transfer", { slotsrc: String(from), slotdest: String(to) })) as { out_id?: unknown } | null;
  if (typeof started?.out_id !== "string") throw new Error("Bacularis API の応答を読み取れません");
  const deadline = Date.now() + MOVE_TIMEOUT_MS;
  let lines: string[] = [];
  let empty = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    // 移動はもう始まっているので、途中の読み取り失敗では中断せず読み直す
    const got = await call(cfg, "GET", "transfer", { out_id: started.out_id }).catch((e) => { console.error(e); return null; });
    if (!Array.isArray(got)) continue;
    if (got.length > 0) lines = got.map((l) => String(l).trimEnd());
    if (lines.at(-1) === "quit") return { finished: true, output: lines.slice(0, -1).join("\n").trim() };
    // 最後の "quit" を返した時点で出力は消える。その応答を取りこぼすと空が続くので、待ち続けない
    empty = got.length === 0 ? empty + 1 : 0;
    if (empty >= 15) break;
  }
  return { finished: false, output: lines.join("\n").trim() };
}
