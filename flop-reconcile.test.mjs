import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { reconcile, totals, matches, regime, flop, fromChain, GENESIS } from "./flop-reconcile.mjs";

const { data } = JSON.parse(await readFile(new URL("./example-channels.json", import.meta.url)));
const rows = data.map(reconcile);
const row = (p) => rows.find((r) => r.channelId.startsWith(p));
const tariffed = data.find((c) => c.channelId.startsWith("0xd1"));
const FLOP = 10n ** 18n;

test("before the tariff, the voucher equals the settled escrow", () => {
  assert.equal(flop(totals(rows.filter((r) => r.rule === "spend")).expectedVouchers), "1.5");
});
test("after it, the voucher follows G_n", () => {
  assert.equal(flop(row("0xd1").expected), "0.00005");
  assert.equal(flop(row("0xd2").expected), "0.00008");
});
test("open channels have no expected voucher and count as locked", () => {
  assert.equal(row("0xc1").expected, null);
  assert.equal(flop(totals(rows).lockedEscrow), "0.25");
});
test("a refund earns nothing and is not locked", () => {
  assert.equal(row("0xb1").expected, 0n);
  assert.equal(row("0xb1").locked, 0n);
});
test("tariff is capped at the settled spend", () => {
  const c = { ...tariffed, escrow: "100", minerPaid: "85" };
  assert.equal(reconcile(c).expected, 100n);
});
test("per-turn units are accepted under the tariff only; shortfalls never", () => {
  const t = row("0xd1"), s = row("0xa1");
  assert.equal(matches(t, t.expected + 1n), true);
  assert.equal(matches(t, t.expected - 1n), false);
  assert.equal(matches(t, t.escrow), false);
  assert.equal(matches(s, s.expected + 1n), false);
  assert.equal(matches(t, null), null);
});
test("a channel opened inside the upgrade window is not guessed", () => {
  assert.equal(regime(1_497_000), "unknown");
  assert.equal(reconcile({ ...tariffed, openedBlock: 1_497_000 }).expected, null);
});
test("an unusual miner share is flagged", () => {
  assert.match(reconcile({ ...tariffed, minerPaid: "1" }).notes.join(), /85%/);
});
test("amounts keep every digit", () => assert.equal(flop(12n * FLOP + 1n), "12.000000000000000001"));

// Minimal stand-in for the parts of ApiPromise the tool uses.
const num = (n) => ({ toBigInt: () => BigInt(n), toString: () => String(n) });
const ev = (index, section, method, data) => ({
  phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => index } },
  event: { section, method, data: { ...data, toJSON: () => Object.values(data).map(String) } },
});
function fakeApi(events, genesis = GENESIS) {
  return {
    genesisHash: { toHex: () => genesis }, disconnected: false,
    async disconnect() { this.disconnected = true; },
    rpc: { chain: {
      getFinalizedHead: async () => "head",
      getBlock: async () => ({ block: { extrinsics: ["0xa", "0xb"].map((h) => ({ hash: { toHex: () => h } })) } }),
    } },
    at: async () => ({ query: {
      transactionPayment: { nextFeeMultiplier: async () => num(100n * FLOP) },
      system: { events: async () => events },
    } }),
  };
}
const agent = tariffed.agent;
const settled = { ...tariffed, settlement: { blockHash: "0x1", extrinsicHash: "0xb" } };
const issued = (index, owner, amount) => ev(index, "assets", "Issued", { assetId: 1, owner, amount: num(amount) });

test("the agent's voucher is read from its own extrinsic only", async () => {
  const rows = [reconcile(settled)];
  const api = fakeApi([issued(0, agent, 5n), issued(1, "miner", 42500000000001n), issued(1, agent, 50000000000001n)]);
  const out = await fromChain(api, agent, [settled], rows, []);
  assert.equal(rows[0].observed, 50000000000001n);
  assert.equal(matches(rows[0], rows[0].observed), true);
  assert.equal(out.multiplier, 100);
  assert.equal(api.disconnected, true);
});
test("several voucher events in one extrinsic are reported, not guessed", async () => {
  const rows = [reconcile(settled)];
  await fromChain(fakeApi([issued(1, agent, 1n), issued(1, agent, 2n)]), agent, [settled], rows, []);
  assert.equal(rows[0].observed, undefined);
  assert.match(rows[0].notes.join(), /2 voucher events/);
});
test("fees count only for transactions the agent sent, failures included", async () => {
  const api = fakeApi([ev(1, "transactionPayment", "TransactionFeePaid", { actualFee: num(7n) })]);
  const tx = { hash: "0xb", blockHash: "0x1", section: "computeChannel", method: "open", success: false };
  const out = await fromChain(api, agent, [], [], [{ ...tx, sender: agent }, { ...tx, sender: "faucet" }]);
  assert.deepEqual(out.fees.map((f) => [f.fee, f.success]), [[7n, false]]);
});
test("another chain is refused and the connection closed", async () => {
  const api = fakeApi([], "0xdead");
  await assert.rejects(fromChain(api, agent, [], [], []), /not FLOP Testnet/);
  assert.equal(api.disconnected, true);
});
