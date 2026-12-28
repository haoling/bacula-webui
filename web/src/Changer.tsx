import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Card, ConfirmDialog, ErrorAlert } from "./Layout";

type Drive = { index: number; device: string; state: "free" | "mounted" | "open"; volume: string | null; slot: number | null; detail: string };
type Slot = { slot: number; volume: string; status: string; mediaType: string; pool: string | null };
type Library = { name: string; drives: Drive[]; slots: Slot[]; jobsRunning: boolean; held: boolean };
type Op =
  | { op: "scan" } | { op: "umount" } | { op: "return" } | { op: "mount"; slot: number } | { op: "move"; from: number; to: number };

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
    case "umount": return "ドライブのテープを unmount します。";
    case "return": return "ドライブを unmount し、テープを入っていたスロットへ戻します。";
    case "mount": return `スロット ${op.slot} のテープをドライブにロードして mount します。`;
    case "move": return `スロット ${op.from} のテープをスロット ${op.to} へ移動します。`;
  }
}

export function Changer() {
  const qc = useQueryClient();
  const libs = useQuery({ queryKey: ["changers"], queryFn: () => call("/api/changers") as Promise<Library[]>, refetchInterval: 5000 });
  const [pending, setPending] = useState<{ lib: string; op: Op } | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const act = useMutation({
    mutationFn: (p: { lib: string; op: Op }) =>
      call(`/api/changers/${encodeURIComponent(p.lib)}/op`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p.op) }),
    onSuccess: (d: { ok: boolean; output: string }) => { setNotice({ ok: d.ok, text: d.output || "完了しました" }); qc.invalidateQueries({ queryKey: ["changers"] }); },
    onError: (e: Error) => setNotice({ ok: false, text: e.message }),
    onSettled: () => setPending(null),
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
                {d.slot !== null && <span>(スロット {d.slot} から)</span>}
                {lib.jobsRunning && <span className="badge badge-sm badge-info">ジョブ実行中</span>}
                <span className="ml-auto flex gap-2">
                  <button className="btn btn-xs btn-warning" disabled={d.slot === null || lib.jobsRunning}
                          onClick={() => setPending({ lib: lib.name, op: { op: "return" } })}>元のスロットに戻す{d.slot !== null ? ` (${d.slot})` : ""}</button>
                  <button className="btn btn-xs btn-warning" disabled={d.state === "free" || lib.jobsRunning}
                          onClick={() => setPending({ lib: lib.name, op: { op: "umount" } })}>unmount</button>
                </span>
              </div>
            ))}
            {lib.held && <p className="text-xs">Bacula がドライブを掴んでいる間は、スキャン・移動・mount は行えません。先にジョブの終了を待ち、unmount してください。</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn btn-sm" disabled={lib.held} onClick={() => setPending({ lib: lib.name, op: { op: "scan" } })}>バーコード再スキャン</button>
            <span className="ml-4 text-sm">移動 (入れ替え)</span>
            <input className="input input-sm w-20" placeholder="元スロット" inputMode="numeric" value={from} onChange={(e) => setFrom(e.target.value)} />
            <span>→</span>
            <input className="input input-sm w-20" placeholder="先スロット" inputMode="numeric" value={to} onChange={(e) => setTo(e.target.value)} />
            <button className="btn btn-sm" disabled={lib.held || !/^\d+$/.test(from) || !/^\d+$/.test(to)}
                    onClick={() => setPending({ lib: lib.name, op: { op: "move", from: Number(from), to: Number(to) } })}>移動</button>
          </div>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead><tr><th>スロット</th><th>Volume (バーコード)</th><th>状態</th><th>Pool</th><th>種別</th><th /></tr></thead>
              <tbody>
                {lib.slots.map((s) => (
                  <tr key={s.slot}>
                    <td>{s.slot}</td><td>{s.volume}</td><td>{s.status}</td><td>{s.pool ?? "—"}</td><td>{s.mediaType}</td>
                    <td><button className="btn btn-xs" disabled={lib.held}
                                onClick={() => setPending({ lib: lib.name, op: { op: "mount", slot: s.slot } })}>mount</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs">スロット表はカタログの内容です。テープを入れ替えたら「バーコード再スキャン」で反映します。メールスロット (IE スロット) の開閉は bconsole から行えないため、本体の操作が必要です。IE スロットのスロット番号へ「移動」すると、取り出せる位置に出せます。</p>
        </Card>
      ))}
      <ConfirmDialog open={pending !== null} title="テープライブラリを操作しますか?" confirmLabel="実行する" danger busy={act.isPending}
                     onConfirm={() => pending && act.mutate(pending)} onCancel={() => setPending(null)}>
        {pending && <><p>対象: <b>{pending.lib}</b></p><p>{describe(pending.op)}</p></>}
      </ConfirmDialog>
    </>
  );
}
