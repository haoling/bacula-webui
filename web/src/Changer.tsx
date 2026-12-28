import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Card, ConfirmDialog, ErrorAlert } from "./Layout";

type Drive = { index: number; device: string; state: "free" | "mounted" | "open"; unmounted: boolean; volume: string | null; slot: number | null; detail: string };
type Slot = { slot: number; volume: string; status: string; mediaType: string; pool: string | null };
type Library = { name: string; drives: Drive[]; slots: Slot[]; jobsRunning: boolean; held: boolean; canMove: boolean };
type Inventory = {
  drives: { index: number; full: boolean; volume: string; home: number | null }[];
  slots: { slot: number; mail: boolean; full: boolean; volume: string }[];
};
type Op =
  | { op: "scan" } | { op: "umount" } | { op: "return" } | { op: "mount"; slot: number }
  | { op: "move"; from: number; to: number };

const STATE_LABEL: Record<Drive["state"], string> = { free: "掴んでいない", mounted: "マウント中", open: "使用中 (デバイスを開いている)" };

const call = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `${r.status}`);
  return data;
};

function describe(op: Op): string {
  switch (op.op) {
    case "scan": return "バーコードを再スキャンします (テープ自体は読みに行きません)。";
    case "umount": return "テープをスロットへ戻し、ドライブを Bacula から切り離します。次に mount するまで、このドライブを使うジョブは待たされます。";
    case "return": return "テープを入っていたスロットへ戻します。ドライブは切り離さないので、次のジョブは通常どおり動きます。";
    case "move": return `スロット ${op.from} のテープをスロット ${op.to} へ移動します。`;
    case "mount": return `スロット ${op.slot} のテープをドライブにロードして mount します。`;
  }
}

export function Changer() {
  const qc = useQueryClient();
  const libs = useQuery({ queryKey: ["changers"], queryFn: () => call("/api/changers") as Promise<Library[]>, refetchInterval: 5000 });
  const [pending, setPending] = useState<{ lib: string; op: Op } | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const act = useMutation({
    mutationFn: (p: { lib: string; op: Op }) =>
      call(`/api/changers/${encodeURIComponent(p.lib)}/${p.op.op === "move" ? "move" : "op"}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p.op) }),
    onSuccess: (d: { ok: boolean; output: string }) => { setNotice({ ok: d.ok, text: `${d.ok ? "完了しました" : "失敗したか、結果を確認できませんでした"}\n${d.output}` }); qc.invalidateQueries({ queryKey: ["changers"] }); },
    onError: (e: Error) => setNotice({ ok: false, text: e.message }),
    onSettled: (_d, _e, p) => {
      setPending(null);
      // 操作で中身が変わるので、読み込み済みの一覧は捨てる
      qc.resetQueries({ queryKey: ["inventory", p.lib] });
    },
  });

  return (
    <>
      {notice && (
        <div role="alert" className={`alert alert-soft ${notice.ok ? "alert-success" : "alert-error"}`}>
          <pre className="whitespace-pre-wrap text-xs">{notice.text}</pre>
          <button className="btn btn-xs btn-ghost" onClick={() => setNotice(null)}>閉じる</button>
        </div>
      )}
      {libs.isError && <ErrorAlert>テープライブラリの状態を取得できませんでした</ErrorAlert>}
      {libs.data?.length === 0 && <Card><p className="text-sm">Autochanger の Storage が見つかりません</p></Card>}
      {libs.data?.map((lib) => (
        <Card key={lib.name} title={`${lib.name}`}>
          <div className="space-y-2">
            {lib.drives.map((d) => (
              <div key={d.index} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-bold">ドライブ {d.index}</span>
                <span className={`badge badge-sm ${d.state === "free" ? "badge-success" : "badge-warning"}`}>Bacula: {STATE_LABEL[d.state]}</span>
                {d.volume && <span>Volume {d.volume}</span>}
                {d.slot !== null && <span>スロット {d.slot} のテープがドライブ内</span>}
                {d.unmounted && <span className="badge badge-sm badge-error">unmount 中 (ジョブは mount 待ち)</span>}
                {lib.jobsRunning && <span className="badge badge-sm badge-info">ジョブ実行中</span>}
                <span className="ml-auto flex gap-2">
                  <button className="btn btn-xs btn-warning" disabled={d.slot === null || lib.jobsRunning}
                          onClick={() => setPending({ lib: lib.name, op: { op: "return" } })}>元のスロットに戻す{d.slot !== null ? ` (${d.slot})` : ""}</button>
                  <button className="btn btn-xs btn-warning" disabled={d.state === "free" || lib.jobsRunning}
                          onClick={() => setPending({ lib: lib.name, op: { op: "umount" } })}>unmount</button>
                </span>
              </div>
            ))}
            {lib.drives.some((d) => d.unmounted) && <p className="text-error text-xs">unmount したままだと、このドライブを使うバックアップやコピーが止まります。作業が終わったら、下の表から mount してください。</p>}
            {lib.held && <p className="text-xs">Bacula がドライブを掴んでいる間は、再スキャンと mount は行えません。ジョブの終了を待ってから、unmount するか、テープをスロットに戻してください。</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn btn-sm" disabled={lib.held} onClick={() => setPending({ lib: lib.name, op: { op: "scan" } })}>バーコード再スキャン</button>
          </div>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead><tr><th>スロット</th><th>Volume (バーコード)</th><th>状態</th><th>Pool</th><th>種別</th><th /></tr></thead>
              <tbody>
                {lib.slots.map((s) => (
                  <tr key={s.slot}>
                    <td>{s.slot}</td><td>{s.volume}</td><td>{s.status}</td><td>{s.pool ?? "—"}</td><td>{s.mediaType}</td>
                    <td><button className="btn btn-xs" disabled={lib.held && !lib.drives.some((d) => d.unmounted)}
                                onClick={() => setPending({ lib: lib.name, op: { op: "mount", slot: s.slot } })}>mount</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs">スロット表はカタログの内容です。テープを入れ替えたら「バーコード再スキャン」で反映します。</p>
          {lib.canMove
            ? <Move lib={lib} onMove={(from, to) => setPending({ lib: lib.name, op: { op: "move", from, to } })} />
            : <p className="text-xs">スロット間の移動とメールスロットへの移動は、Bacularis API の設定が無いため使えません。</p>}
        </Card>
      ))}
      <ConfirmDialog open={pending !== null} title="テープライブラリを操作しますか?" confirmLabel="実行する" danger busy={act.isPending}
                     onConfirm={() => pending && act.mutate(pending)} onCancel={() => setPending(null)}>
        {pending && <><p>対象: <b>{pending.lib}</b></p><p>{describe(pending.op)}</p><p className="text-xs">テープの搬送には数分かかることがあります。</p></>}
      </ConfirmDialog>
    </>
  );
}

// スロット間・メールスロットへの移動。装置の実際の中身を読むのは重いので、ボタンを押したときだけ読み込む。
function Move({ lib, onMove }: { lib: Library; onMove: (from: number, to: number) => void }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const inv = useQuery({
    queryKey: ["inventory", lib.name],
    queryFn: () => call(`/api/changers/${encodeURIComponent(lib.name)}/inventory`) as Promise<Inventory>,
    enabled: false, retry: false, gcTime: Infinity,
  });
  const slots = inv.data?.slots ?? [];
  const label = (s: Inventory["slots"][number]) => `${s.mail ? "メールスロット" : "スロット"} ${s.slot}${s.full ? `: ${s.volume || "バーコードなし"}` : ""}`;
  const full = slots.filter((s) => s.full);
  // ドライブ内のテープの戻り先は、空いていても移動先にしない
  const empty = slots.filter((s) => !s.full && !inv.data?.drives.some((d) => d.full && d.home === s.slot));
  const ready = full.some((s) => String(s.slot) === from) && empty.some((s) => String(s.slot) === to);
  return (
    <div className="space-y-2">
      <h3 className="font-bold">テープの移動</h3>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-sm" disabled={lib.jobsRunning || inv.isFetching} onClick={() => inv.refetch()}>
          {inv.isFetching && <span className="loading loading-spinner loading-xs" />}装置の中身を読み込む
        </button>
        {inv.data && (<>
          <select className="select select-sm w-auto" aria-label="移動元" value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">移動元</option>
            {full.map((s) => <option key={s.slot} value={s.slot}>{label(s)}</option>)}
          </select>
          <span>→</span>
          <select className="select select-sm w-auto" aria-label="移動先" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">移動先 (空き)</option>
            {empty.map((s) => <option key={s.slot} value={s.slot}>{label(s)}</option>)}
          </select>
          <button className="btn btn-sm" disabled={lib.held || !ready} onClick={() => onMove(Number(from), Number(to))}>移動</button>
        </>)}
      </div>
      {inv.isError && !inv.isFetching && <ErrorAlert>{inv.error.message}</ErrorAlert>}
      <p className="text-xs">取り出すテープはメールスロットへ移動してください。扉を開ける操作は装置本体で行います。</p>
    </div>
  );
}
