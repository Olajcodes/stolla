"use client";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Buffer } from "buffer";
import { useWallet } from "@/context/WalletProvider";
import { createGovernorClient } from "@/lib/contracts";
import { ProposalState } from "@/lib/bindings/community-governor/src";
import { contractIds } from "@/lib/stellar";
import { Skeleton } from "@/components/ui/Skeleton";
import { fetchVoteTotals, type VoteTotals } from "@/lib/voteAggregation";

const stateLabels: Record<ProposalState, string> = {
  [ProposalState.Pending]: "Pending",
  [ProposalState.Active]: "Active",
  [ProposalState.Defeated]: "Defeated",
  [ProposalState.Canceled]: "Canceled",
  [ProposalState.Succeeded]: "Succeeded",
  [ProposalState.Queued]: "Queued",
  [ProposalState.Expired]: "Expired",
  [ProposalState.Executed]: "Executed",
};

/** Format a bigint as a locale string for display */
function fmt(n: bigint): string {
  return n.toLocaleString();
}

/** Percentage as an integer 0–100, clamping safely */
function pct(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0;
  const raw = Number((part * 100n) / whole);
  return Math.min(100, Math.max(0, raw));
}

export default function ProposalDetailPage() {
  const params = useParams<{ id: string }>();
  const proposalIdHex = params.id;
  const { address, signTransaction } = useWallet();
  const [state, setState] = useState<string>("—");
  const [hasVoted, setHasVoted] = useState<boolean | null>(null);
  const [reason, setReason] = useState("Support");
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);

  // Vote totals & quorum
  const [totals, setTotals] = useState<VoteTotals | null>(null);
  const [quorum, setQuorum] = useState<bigint | null>(null);
  const [totalsError, setTotalsError] = useState<string | null>(null);
  const [totalsIncomplete, setTotalsIncomplete] = useState(false);

  const refresh = useCallback(async () => {
    if (!contractIds.governor || !proposalIdHex) {
      setInitialLoading(false);
      return;
    }

    try {
      const client = createGovernorClient({
        publicKey: address ?? "",
        signTransaction,
      });
      const proposalId = Buffer.from(proposalIdHex, "hex");

      // Fetch proposal info, vote status, vote totals, and quorum in parallel
      const [stateTx, votedTx, snapshotTx, voteResult] = await Promise.all([
        client.proposal_state({ proposal_id: proposalId }),
        address
          ? client.has_voted({ proposal_id: proposalId, account: address })
          : Promise.resolve(null),
        client.proposal_snapshot({ proposal_id: proposalId }),
        fetchVoteTotals(proposalIdHex),
      ]);

      setState(stateLabels[stateTx.result ?? ProposalState.Pending]);
      if (votedTx) {
        setHasVoted(Boolean(votedTx.result));
      }

      // Vote totals
      setTotals(voteResult.totals);
      setTotalsIncomplete(voteResult.incomplete);
      setTotalsError(voteResult.error ?? null);

      // Quorum at snapshot
      try {
        const snapshotLedger = snapshotTx.result;
        if (snapshotLedger !== undefined) {
          const qTx = await client.quorum({ ledger: snapshotLedger });
          setQuorum(qTx.result ?? null);
        }
      } catch {
        setQuorum(null);
      }
    } finally {
      setInitialLoading(false);
    }
  }, [address, proposalIdHex, signTransaction]);

  useEffect(() => {
    refresh().catch((error: unknown) => {
      setStatus(error instanceof Error ? error.message : "Failed to load proposal");
    });
  }, [refresh]);

  async function handleVote(voteType: number) {
    if (!address) {
      setStatus("Connect your wallet first.");
      return;
    }

    setLoading(true);
    setStatus(null);
    try {
      const client = createGovernorClient({ publicKey: address, signTransaction });
      const tx = await client.cast_vote({
        proposal_id: Buffer.from(proposalIdHex, "hex"),
        vote_type: voteType,
        reason,
        voter: address,
      });
      await tx.signAndSend();
      setStatus("Vote submitted.");
      await refresh();
    } catch (error: unknown) {
      setStatus(error instanceof Error ? error.message : "Vote failed");
    } finally {
      setLoading(false);
    }
  }

  const quorumPct =
    quorum !== null && totals
      ? pct(totals.total, quorum)
      : null;

  return (
    <div className="mx-auto max-w-3xl px-4 py-10">
      <h1 className="text-2xl font-bold text-slate-100">Proposal</h1>
      <p className="mt-2 break-all font-mono text-sm text-slate-400">
        {proposalIdHex}
      </p>

      {/* Proposal info */}
      {initialLoading ? (
        <div className="mt-6 grid gap-3 rounded-xl border border-slate-800 bg-[#151b2b] p-5 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-500">State</dt>
            <dd><Skeleton className="mt-0.5 h-5 w-24" /></dd>
          </div>
          <div>
            <dt className="text-slate-500">You voted</dt>
            <dd><Skeleton className="mt-0.5 h-5 w-16" /></dd>
          </div>
        </div>
      ) : (
        <dl className="mt-6 grid gap-3 rounded-xl border border-slate-800 bg-[#151b2b] p-5 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-500">State</dt>
            <dd className="font-medium text-slate-100">{state}</dd>
          </div>
          <div>
            <dt className="text-slate-500">You voted</dt>
            <dd className="text-slate-200">
              {hasVoted === null ? "—" : hasVoted ? "Yes" : "No"}
            </dd>
          </div>
        </dl>
      )}

      {/* Vote totals */}
      <section className="mt-6 rounded-xl border border-slate-800 bg-[#151b2b] p-5">
        <h2 className="font-semibold text-slate-100">Votes</h2>

        {initialLoading ? (
          <div className="mt-3 space-y-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : totals ? (
          <div className="mt-3 space-y-3">
            {/* Bar chart */}
            <div className="flex h-6 w-full overflow-hidden rounded-lg bg-slate-800">
              {totals.total > 0n ? (
                <>
                  <div
                    className="flex items-center justify-center bg-emerald-600 text-xs font-medium text-white transition-all duration-500"
                    style={{ width: `${pct(totals.for, totals.total)}%` }}
                  >
                    {pct(totals.for, totals.total) > 8 && `For ${pct(totals.for, totals.total)}%`}
                  </div>
                  <div
                    className="flex items-center justify-center bg-rose-600 text-xs font-medium text-white transition-all duration-500"
                    style={{ width: `${pct(totals.against, totals.total)}%` }}
                  >
                    {pct(totals.against, totals.total) > 8 &&
                      `Against ${pct(totals.against, totals.total)}%`}
                  </div>
                  <div
                    className="flex items-center justify-center bg-slate-600 text-xs font-medium text-white transition-all duration-500"
                    style={{ width: `${pct(totals.abstain, totals.total)}%` }}
                  >
                    {pct(totals.abstain, totals.total) > 8 &&
                      `Abstain ${pct(totals.abstain, totals.total)}%`}
                  </div>
                </>
              ) : (
                <div className="flex w-full items-center justify-center text-xs text-slate-500">
                  No votes yet
                </div>
              )}
            </div>

            {/* Numbers */}
            <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              <div className="rounded-lg bg-[#0b0f19] p-2">
                <dt className="text-slate-500">For</dt>
                <dd className="font-mono font-semibold text-emerald-400">
                  {fmt(totals.for)}
                </dd>
              </div>
              <div className="rounded-lg bg-[#0b0f19] p-2">
                <dt className="text-slate-500">Against</dt>
                <dd className="font-mono font-semibold text-rose-400">
                  {fmt(totals.against)}
                </dd>
              </div>
              <div className="rounded-lg bg-[#0b0f19] p-2">
                <dt className="text-slate-500">Abstain</dt>
                <dd className="font-mono font-semibold text-slate-400">
                  {fmt(totals.abstain)}
                </dd>
              </div>
              <div className="rounded-lg bg-[#0b0f19] p-2">
                <dt className="text-slate-500">Total</dt>
                <dd className="font-mono font-semibold text-slate-100">
                  {fmt(totals.total)}
                </dd>
              </div>
            </dl>

            {totalsIncomplete && (
              <p className="text-xs text-amber-500">
                ⚠ Event history may be incomplete — totals shown are a lower
                bound.
              </p>
            )}
          </div>
        ) : totalsError ? (
          <p className="mt-3 text-sm text-slate-400">
            Vote totals unavailable{totalsError ? `: ${totalsError}` : ""}
          </p>
        ) : null}
      </section>

      {/* Quorum progress */}
      {quorum !== null && (
        <section className="mt-4 rounded-xl border border-slate-800 bg-[#151b2b] p-5">
          <h2 className="font-semibold text-slate-100">Quorum</h2>
          <div className="mt-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-400">
                {totals ? fmt(totals.total) : "0"} / {fmt(quorum)}
              </span>
              <span
                className={`font-medium ${quorumPct !== null && quorumPct >= 100 ? "text-emerald-400" : "text-slate-300"}`}
              >
                {quorumPct !== null ? `${quorumPct}%` : "—"}
              </span>
            </div>
            <div className="mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full rounded-full transition-all duration-700 ${quorumPct !== null && quorumPct >= 100 ? "bg-emerald-500" : "bg-blue-500"}`}
                style={{ width: `${quorumPct ?? 0}%` }}
              />
            </div>
            {quorumPct !== null && quorumPct >= 100 && (
              <p className="mt-1 text-xs text-emerald-400">✓ Quorum reached</p>
            )}
          </div>
        </section>
      )}

      {/* Cast vote */}
      <section className="mt-6 rounded-xl border border-slate-800 bg-[#151b2b] p-5">
        <h2 className="font-semibold text-slate-100">Cast vote</h2>
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-3 w-full rounded-lg border border-slate-700 bg-[#0b0f19] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600"
          placeholder="Reason (optional)"
        />
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => handleVote(1)}
            disabled={!address || loading}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            For
          </button>
          <button
            type="button"
            onClick={() => handleVote(0)}
            disabled={!address || loading}
            className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-500 disabled:opacity-50"
          >
            Against
          </button>
          <button
            type="button"
            onClick={() => handleVote(2)}
            disabled={!address || loading}
            className="rounded-lg bg-slate-600 px-4 py-2 text-sm font-medium text-white hover:bg-slate-500 disabled:opacity-50"
          >
            Abstain
          </button>
        </div>
      </section>

      {status && (
        <p className="mt-4 rounded-lg border border-slate-800 bg-[#151b2b] p-3 text-sm text-slate-200">
          {status}
        </p>
      )}
    </div>
  );
}
