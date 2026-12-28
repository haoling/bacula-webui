import { useQuery } from "@tanstack/react-query";
import { Card, ErrorAlert } from "./Layout";
import { formatBytes, formatTime } from "./format";

type Preview = {
  job: string; pool: string; jobCount: number; totalBytes: number; availableBytes: number;
  shortageBytes: number; shortageJobs: number; enough: boolean; maxVols: number; volumeCount: number;
  jobs: { jobid: number; name: string; level: string; starttime: string | null; jobfiles: number; jobbytes: number }[];
  volumes: {
    mediaid: number; name: string; status: string; role: "append" | "reuse" | "expired";
    startBytes: number; capacity: number; addBytes: number; jobs: number; inchanger: boolean; slot: number;
  }[];
  skipped: { name: string; status: string; reason: string }[];
};

const ROLE: Record<string, string> = { append: "追記", reuse: "再利用", expired: "期限切れを上書き" };

// コピージョブの実行前プレビュー。選択 SQL の結果 (対象ジョブと合計サイズ) と、
// コピー先 Pool の Volume がどう消費されるか・足りるかを見積もる。実行はここから行う。
export function CopyPreview({ job, canRun, onRun, onClose }: {
  job: string; canRun: boolean; onRun: () => void; onClose: () => void;
}) {
  const q = useQuery({
    queryKey: ["copy-preview", job],
    queryFn: async (): Promise<Preview> => {
      const r = await fetch(`/api/jobs/${encodeURIComponent(job)}/copy-preview`);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((data as { error?: string }).error ?? `${r.status}`);
      return data;
    },
    // 画面を開いている間にコピー元が増えるので、確認のたびに古い結果を使わない
    gcTime: 0,
    staleTime: 0,
  });
  const d = q.data;

  return (
    <Card title={`コピーのプレビュー: ${job}`}>
      {q.isLoading && <span className="loading loading-dots" />}
      {q.isError && <ErrorAlert>{(q.error as Error).message}</ErrorAlert>}
      {d && (
        <>
          {d.jobCount === 0 ? (
            <div role="alert" className="alert alert-soft alert-info"><span>コピー対象のジョブはありません</span></div>
          ) : d.enough ? (
            <div role="alert" className="alert alert-soft alert-success">
              <span>Pool「{d.pool}」の Volume で足りる見込みです（空き {formatBytes(d.availableBytes)} に対して {formatBytes(d.totalBytes)}）</span>
            </div>
          ) : (
            <div role="alert" className="alert alert-soft alert-error">
              <span>
                Volume が足りません。{formatBytes(d.shortageBytes)} 分（{d.shortageJobs} ジョブ）が入りきりません。
                {d.maxVols === 0 || d.volumeCount < d.maxVols ? "テープを追加してラベルを付けるか、使える Volume を増やしてください。" : "Pool の MaxVols に達しています。"}
              </span>
            </div>
          )}

          <div className="stats stats-vertical sm:stats-horizontal">
            <div className="stat py-2"><div className="stat-title">対象ジョブ</div><div className="stat-value text-2xl">{d.jobCount.toLocaleString()}</div></div>
            <div className="stat py-2"><div className="stat-title">合計サイズ</div><div className="stat-value text-2xl">{formatBytes(d.totalBytes)}</div></div>
            <div className="stat py-2"><div className="stat-title">使える空き</div><div className="stat-value text-2xl">{formatBytes(d.availableBytes)}</div></div>
          </div>

          <h3 className="font-bold text-sm">Volume ごとの消費予測（コピー先: {d.pool}）</h3>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead><tr><th>Volume</th><th>用途</th><th>今の使用量</th><th className="w-64">コピー後</th><th className="text-right">書き込み</th><th className="text-right">ジョブ数</th></tr></thead>
              <tbody>
                {d.volumes.map((v) => {
                  const pct = (n: number) => `${Math.min(100, (n / v.capacity) * 100)}%`;
                  return (
                    <tr key={v.mediaid} className={v.addBytes === 0 ? "opacity-50" : ""}>
                      <td>{v.name}{!v.inchanger && <span className="badge badge-sm badge-warning ml-2">チェンジャー外</span>}</td>
                      <td>{ROLE[v.role]} <span className="text-xs">({v.status})</span></td>
                      <td>{formatBytes(v.startBytes)} / {formatBytes(v.capacity)}</td>
                      <td>
                        {/* 既存分 (灰) + 今回の書き込み (青) */}
                        <div className="flex h-3 w-full overflow-hidden rounded bg-base-300">
                          <div className="bg-neutral" style={{ width: pct(v.startBytes) }} />
                          <div className="bg-info" style={{ width: pct(v.addBytes) }} />
                        </div>
                      </td>
                      <td className="text-right">{v.addBytes > 0 ? formatBytes(v.addBytes) : "—"}</td>
                      <td className="text-right">{v.jobs || "—"}</td>
                    </tr>
                  );
                })}
                {d.volumes.length === 0 && <tr><td colSpan={6} className="text-center">書き込める Volume がありません</td></tr>}
              </tbody>
            </table>
          </div>
          {d.skipped.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer">使えない Volume（{d.skipped.length}）</summary>
              <ul className="list-disc pl-6">{d.skipped.map((s) => <li key={s.name}>{s.name} ({s.status}): {s.reason}</li>)}</ul>
            </details>
          )}

          <details className="text-sm">
            <summary className="cursor-pointer">対象ジョブ{d.jobs.length < d.jobCount ? `（先頭 ${d.jobs.length} 件）` : ""}</summary>
            <div className="overflow-x-auto">
              <table className="table table-xs">
                <thead><tr><th>ID</th><th>名前</th><th>開始</th><th className="text-right">ファイル</th><th className="text-right">サイズ</th></tr></thead>
                <tbody>
                  {d.jobs.map((j) => (
                    <tr key={j.jobid}><td>{j.jobid}</td><td>{j.name}</td><td>{formatTime(j.starttime)}</td>
                      <td className="text-right">{j.jobfiles.toLocaleString()}</td><td className="text-right">{formatBytes(j.jobbytes)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>

          <p className="text-xs">
            見積もりは目安です。Volume の選択順は Bacula が決めます。容量は公称（非圧縮）値で、LTO のハードウェア圧縮やブロックの余白で多少前後します。
            確認から実行までに Staging のバックアップが増えると、その分も対象になります。
            自動でラベルされない Pool では、新しいテープは含めていません。
          </p>
        </>
      )}
      <div className="flex justify-end gap-2">
        <button className="btn btn-sm" onClick={onClose}>閉じる</button>
        <button className="btn btn-sm btn-primary" disabled={!canRun || !d || d.jobCount === 0} onClick={onRun}>実行…</button>
      </div>
    </Card>
  );
}
