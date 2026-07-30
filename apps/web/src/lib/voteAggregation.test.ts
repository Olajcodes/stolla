import { describe, it, expect, vi, beforeEach } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { fetchVoteTotals } from "./voteAggregation";

// vi.mock is hoisted – use vi.hoisted() so factory closures can reference them
const { mockScValToNative, mockGetEvents } = vi.hoisted(() => ({
  mockScValToNative: vi.fn(),
  mockGetEvents: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    scValToNative: mockScValToNative,
    rpc: {
      ...actual.rpc,
      Server: vi.fn(function (this: Record<string, unknown>) {
        this.getEvents = mockGetEvents;
      }),
    },
  };
});

vi.mock("./stellar", () => ({
  config: { rpcUrl: "https://soroban-testnet.stellar.org" },
  contractIds: {
    governor: "CDJZ4QTYXZ5YKHRXRBCOXQDZI5TUE5QLODC5IJFYDXQMQJFP5PFRMPHY",
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a minimal mock event matching the shape the code expects. */
function makeEvent(id: string): Record<string, unknown> {
  return {
    id,
    type: "contract",
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: "CDJZ4QTYXZ5YKHRXRBCOXQDZI5TUE5QLODC5IJFYDXQMQJFP5PFRMPHY",
    topic: [],
    value: xdr.ScVal.scvVoid(),
    inSuccessfulContractCall: true,
  };
}

/** Set up a page of getEvents returning the given events with their native values. */
function setupPage(
  events: Array<{ id: string; native: [number, bigint, string] }>,
  cursor?: string,
) {
  for (const e of events) {
    mockScValToNative.mockReturnValueOnce(e.native);
  }
  mockGetEvents.mockResolvedValueOnce({
    events: events.map((e) => makeEvent(e.id)),
    latestLedger: 200,
    cursor,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("fetchVoteTotals", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe("mixed weighted votes", () => {
    it("aggregates For, Against, and Abstain weights correctly", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

      setupPage([
        { id: "1-0", native: [1, 100n, "I support this"] },
        { id: "1-1", native: [0, 50n, "Disagree"] },
        { id: "1-2", native: [2, 25n, "Neutral"] },
        { id: "1-3", native: [1, 200n, "Strongly support"] },
      ]);

      const result = await fetchVoteTotals(proposalHex);

      expect(result.totals).toEqual({
        for: 300n,
        against: 50n,
        abstain: 25n,
        total: 375n,
      });
      expect(result.incomplete).toBe(false);
      expect(result.error).toBeUndefined();
    });

    it("uses bigint without precision loss for large weights", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const hugeWeight = 340282366920938463463374607431768211455n;

      setupPage([{ id: "1-0", native: [1, hugeWeight, ""] }]);

      const result = await fetchVoteTotals(proposalHex);

      expect(result.totals.for).toBe(hugeWeight);
      expect(typeof result.totals.for).toBe("bigint");
    });
  });

  describe("no votes", () => {
    it("returns zero totals when there are no events", async () => {
      mockGetEvents.mockResolvedValueOnce({
        events: [],
        latestLedger: 200,
      });

      const result = await fetchVoteTotals(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      expect(result.totals).toEqual({
        for: 0n,
        against: 0n,
        abstain: 0n,
        total: 0n,
      });
      expect(result.incomplete).toBe(false);
    });
  });

  describe("unrelated events", () => {
    it("correctly aggregates only the events the RPC returns for the filtered proposal", async () => {
      setupPage([
        { id: "1-0", native: [1, 10n, ""] },
        { id: "1-1", native: [1, 20n, ""] },
      ]);

      const result = await fetchVoteTotals(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      expect(result.totals.for).toBe(30n);
    });
  });

  describe("malformed events", () => {
    it("handles events where scValToNative throws by marking incomplete", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

      mockScValToNative.mockImplementationOnce(() => {
        throw new Error("XDR decode failed");
      });
      mockScValToNative.mockReturnValueOnce([1, 200n, ""]);

      mockGetEvents.mockResolvedValueOnce({
        events: [makeEvent("1-0"), makeEvent("1-1")],
        latestLedger: 200,
      });

      const result = await fetchVoteTotals(proposalHex);

      expect(result.totals.for).toBe(200n);
      expect(result.incomplete).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it("handles unexpected vote types gracefully", async () => {
      setupPage([
        { id: "1-0", native: [1, 100n, ""] },
        { id: "1-1", native: [3, 50n, ""] },
        { id: "1-2", native: [99, 25n, ""] },
      ]);

      const result = await fetchVoteTotals(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      expect(result.totals.for).toBe(100n);
      expect(result.totals.against).toBe(0n);
      expect(result.totals.abstain).toBe(0n);
      expect(result.totals.total).toBe(100n);
    });
  });

  describe("deduplication", () => {
    it("deduplicates events by event ID", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

      // Events: "1-0" appears twice (only first counted), "1-1" is new
      mockScValToNative.mockReturnValueOnce([1, 100n, ""]);
      mockScValToNative.mockReturnValueOnce([0, 50n, ""]);

      mockGetEvents.mockResolvedValueOnce({
        events: [
          makeEvent("1-0"),
          makeEvent("1-0"), // deduplicated — scValToNative NOT called
          makeEvent("1-1"),
        ],
        latestLedger: 200,
      });

      const result = await fetchVoteTotals(proposalHex);

      expect(mockScValToNative).toHaveBeenCalledTimes(2);
      expect(result.totals.for).toBe(100n);
      expect(result.totals.against).toBe(50n);
      expect(result.totals.total).toBe(150n);
    });
  });

  describe("RPC errors", () => {
    it("returns incomplete with error message when getEvents throws", async () => {
      mockGetEvents.mockRejectedValueOnce(new Error("Network timeout"));

      const result = await fetchVoteTotals(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      expect(result.totals).toEqual({
        for: 0n,
        against: 0n,
        abstain: 0n,
        total: 0n,
      });
      expect(result.incomplete).toBe(true);
      expect(result.error).toBe("Network timeout");
    });

    it("handles non-Error thrown objects", async () => {
      mockGetEvents.mockRejectedValueOnce("string error");

      const result = await fetchVoteTotals(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      expect(result.incomplete).toBe(true);
      expect(result.error).toBe("Failed to fetch vote events");
    });
  });

  describe("pagination", () => {
    it("aggregates votes across multiple pages", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

      // Page 1: 100 For votes
      for (let i = 0; i < 100; i++) {
        mockScValToNative.mockReturnValueOnce([1, 1n, ""]);
      }
      const page1Events = Array.from({ length: 100 }, (_, i) =>
        makeEvent(`1-${i}`),
      );
      mockGetEvents.mockResolvedValueOnce({
        events: page1Events,
        latestLedger: 200,
        cursor: "cursor-2",
      });

      // Page 2: 50 Against votes
      for (let i = 0; i < 50; i++) {
        mockScValToNative.mockReturnValueOnce([0, 1n, ""]);
      }
      const page2Events = Array.from({ length: 50 }, (_, i) =>
        makeEvent(`2-${i}`),
      );
      mockGetEvents.mockResolvedValueOnce({
        events: page2Events,
        latestLedger: 200,
      });

      const result = await fetchVoteTotals(proposalHex);

      expect(result.totals.for).toBe(100n);
      expect(result.totals.against).toBe(50n);
      expect(result.totals.total).toBe(150n);
      expect(result.incomplete).toBe(false);
    });

    it("stops pagination when fewer than limit events returned", async () => {
      const proposalHex =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

      // 30 Abstain votes, weight 2 each
      for (let i = 0; i < 30; i++) {
        mockScValToNative.mockReturnValueOnce([2, 2n, ""]);
      }
      const page1Events = Array.from({ length: 30 }, (_, i) =>
        makeEvent(`1-${i}`),
      );
      mockGetEvents.mockResolvedValueOnce({
        events: page1Events,
        latestLedger: 200,
      });

      const result = await fetchVoteTotals(proposalHex);

      expect(result.totals.abstain).toBe(60n);
      expect(mockGetEvents).toHaveBeenCalledTimes(1);
    });
  });
});
