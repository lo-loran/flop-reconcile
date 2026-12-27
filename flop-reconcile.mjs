#!/usr/bin/env node
// Read-only reconciliation of a FLOP Testnet agent's compute channels and Agent vouchers.
// Needs only a public address. Never reads a key, never signs, never submits.
//
//   node flop-reconcile.mjs --agent <SS58>                 live, from FLOPScan
//   node flop-reconcile.mjs --input channels.json          offline, from a saved snapshot
//   ... --rpc wss://testnet.flop.network                   add fees and voucher events from chain
//   ... --json                                             machine-readable output
//
// --rpc needs: npm install
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const EXPLORER = "https://testnet.flopscan.io/api";
const UNIT = 10n ** 18n;
// flop-labs/network, networks/testnet.md
export const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
// docs.flop.network/docs/testnet-vouchers: 0.00000002 FLOP per verified G_n since runtime 1.14.57.
export const TARIFF_PER_GN = 20_000_000_000n;
// Upgrade window reported in flop-labs/network#3888; the exact block is not published there.
export const TARIFF_AFTER = 1_496_639;
export const TARIFF_BY = 1_497_588;
// Voucher events this close to the G_n tariff count as a match: the docs add 10^-18 FLOP per
// turn, and the number of turns is not in the explorer record.
const MAX_TURNS = 1000n;

export function flop(value) {
  if (value === null || value === undefined) return "-";
  const v = BigInt(value);
  const abs = v < 0n ? -v : v;
  const frac = (abs % UNIT).toString().padStart(18, "0").replace(/0+$/, "");
  return `${v < 0n ? "-" : ""}${abs / UNIT}${frac ? "." + frac : ""}`;
}

// The spot price is fixed when the channel opens, so the opening block decides the rule.
export function regime(openedBlock) {
  if (openedBlock <= TARIFF_AFTER) return "spend";
  if (openedBlock >= TARIFF_BY) return "tariff";
  return "unknown";
}

export function reconcile(channel) {
  const escrow = BigInt(channel.escrow);
  const settled = channel.status === "settled" && channel.paymentStatus === "PAID";
  const row = {
    channelId: channel.channelId, miner: channel.miner, status: channel.status,
    openedBlock: channel.openedBlock, rule: regime(channel.openedBlock),
    escrow, minerPaid: settled ? BigInt(channel.minerPaid) : null,
    gn: settled ? BigInt(channel.aggregateGn) : null,
    expected: null, locked: channel.paymentStatus === "LOCKED" ? escrow : 0n, notes: [],
  };
  if (settled) {
    if (channel.observationHead && channel.observationHead !== "finalized") row.notes.push("not finalized");
    const byTariff = row.gn * TARIFF_PER_GN;
    if (row.rule === "spend") row.expected = escrow;
    if (row.rule === "tariff") row.expected = byTariff < escrow ? byTariff : escrow;
    if (row.rule === "unknown") row.notes.push("opened inside the upgrade window: rule unknown");
    // Miner keeps 85% on spot channels; anything else deserves a look.
    if (row.minerPaid * 100n !== escrow * 85n) row.notes.push("miner share is not 85% of escrow");
  } else if (row.locked) row.notes.push("escrow still locked");
  else row.expected = 0n;
  return row;
}

export function matches(row, observed) {
  if (row.expected === null || observed === null) return null;
  const gap = observed - row.expected;
  return row.rule === "tariff" ? gap >= 0n && gap <= MAX_TURNS : gap === 0n;
}

export function totals(rows) {
  const sum = (f) => rows.reduce((a, r) => a + (f(r) ?? 0n), 0n);
  return {
    channels: rows.length,
    settled: rows.filter((r) => r.minerPaid !== null).length,
    settledSpend: sum((r) => (r.minerPaid !== null ? r.escrow : 0n)),
    minerPaid: sum((r) => r.minerPaid),
    expectedVouchers: sum((r) => r.expected),
    lockedEscrow: sum((r) => r.locked),
    lockedChannels: rows.filter((r) => r.locked > 0n).length,
  };
}

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (res.ok) return res.json();
    if (attempt === 4 || (res.status !== 429 && res.status < 500)) throw new Error(`HTTP ${res.status}: ${url}`);
    await new Promise((r) => setTimeout(r, attempt * 5_000));
  }
}

async function fetchChannels(agent) {
  const all = [];
  for (let offset = 0; ; offset += 20) {
    const page = await getJson(`${EXPLORER}/compute-channels?limit=20&offset=${offset}&agent=${agent}`);
    const known = new Set(all.map((c) => c.channelId));
    const fresh = page.data.filter((c) => !known.has(c.channelId));
    all.push(...fresh);
    if (!(page.hasMore ?? page.pagination?.hasMore)) return all;
    if (!fresh.length) throw new Error("explorer pagination did not advance; list would be incomplete");
  }
}

// Events of one extrinsic, found by its hash inside its block.
async function extrinsicEvents(api, blockHash, extrinsicHash) {
  const [{ block }, view] = await Promise.all([api.rpc.chain.getBlock(blockHash), api.at(blockHash)]);
  const index = block.extrinsics.findIndex((x) => x.hash.toHex() === extrinsicHash);
  if (index < 0) throw new Error("extrinsic not in block");
  const events = await view.query.system.events();
  return events.filter(({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.toNumber() === index)
    .map(({ event }) => event);
}

function amountOf(event) {
  const field = event.data.amount ?? event.data.value;
  return field ? BigInt(field.toString()) : null;
}

async function connect(url) {
  const { ApiPromise, WsProvider } = await import("@polkadot/api");
  return ApiPromise.create({ provider: new WsProvider(url), noInitWarn: true });
}

export async function fromChain(api, agent, channels, rows, transactions) {
  const out = { fees: [], multiplier: null };
  try {
    const genesis = api.genesisHash.toHex();
    if (genesis !== GENESIS) throw new Error(`not FLOP Testnet: genesis ${genesis}`);
    const head = await api.at(await api.rpc.chain.getFinalizedHead());
    out.multiplier = Number((await head.query.transactionPayment.nextFeeMultiplier()).toBigInt()) / 1e18;
    for (const row of rows) {
      const s = channels.find((c) => c.channelId === row.channelId).settlement;
      if (row.minerPaid === null || !s) continue;
      try {
        // A settle extrinsic can be batched: keep only this channel's agent, and refuse to guess
        // when several issues to the agent share one extrinsic.
        const issued = (await extrinsicEvents(api, s.blockHash, s.extrinsicHash))
          .filter((e) => e.section === "assets" && e.method === "Issued" && JSON.stringify(e.data.toJSON()).includes(agent));
        if (issued.length === 1) row.observed = amountOf(issued[0]);
        else row.notes.push(`${issued.length} voucher events for the agent: not attributed`);
      } catch (error) { row.notes.push(`voucher unreadable: ${error.message}`); }
    }
    for (const tx of transactions) {
      if (tx.sender !== agent) continue;
      const item = { hash: tx.hash, call: `${tx.section}.${tx.method}`, success: tx.success, fee: null };
      try {
        const events = await extrinsicEvents(api, tx.blockHash, tx.hash);
        const paid = events.find((e) => e.section === "transactionPayment" && e.method === "TransactionFeePaid");
        if (paid) item.fee = paid.data.actualFee.toBigInt();
        const failed = events.find((e) => e.section === "system" && e.method === "ExtrinsicFailed");
        const error = failed?.data.dispatchError;
        if (error?.isModule) {
          const { section, name } = api.registry.findMetaError(error.asModule);
          item.error = `${section}.${name}`;
        } else if (error) item.error = error.toString();
      } catch (error) { item.error = `unreadable: ${error.message}`; }
      out.fees.push(item);
    }
  } finally { await api.disconnect(); }
  return out;
}

function print(rows, chain) {
  const short = (h) => `${h.slice(0, 10)}…`;
  console.log("| channel | opened | status | rule | escrow | G_n | expected voucher | observed | check | notes |");
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const ok = matches(r, r.observed ?? null);
    console.log(`| ${[short(r.channelId), r.openedBlock, r.status, r.rule, flop(r.escrow), r.gn ?? "-", flop(r.expected),
      flop(r.observed), ok === null ? "-" : ok ? "OK" : "MISMATCH", r.notes.join("; ")].join(" | ")} |`);
  }
  const t = totals(rows);
  console.log(`\n${t.settled}/${t.channels} settled, spend ${flop(t.settledSpend)} FLOP, miners received ${flop(t.minerPaid)} FLOP`);
  console.log(`expected Agent vouchers: ${flop(t.expectedVouchers)} (excludes 10^-18 per turn)`);
  console.log(`locked: ${flop(t.lockedEscrow)} FLOP in ${t.lockedChannels} channel(s)`);
  if (!chain) return;
  console.log(`\nfee multiplier now: ${chain.multiplier.toFixed(2)}x`);
  for (const f of chain.fees) console.log(`${short(f.hash)} ${f.call} ${f.success ? "ok" : "FAILED"} fee ${flop(f.fee)} FLOP${f.error ? ` (${f.error})` : ""}`);
  const missing = chain.fees.filter((f) => f.fee === null).length;
  console.log(`fees paid: ${flop(chain.fees.reduce((a, f) => a + (f.fee ?? 0n), 0n))} FLOP${missing ? `, INCOMPLETE: ${missing} unreadable` : ""}`);
}

async function main(argv) {
  const value = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
  const input = value("--input");
  const rpc = value("--rpc");
  let agent = value("--agent");
  if (!input && !agent) throw new Error("give --agent <address> or --input <file>");
  let channels = input ? JSON.parse(await readFile(input, "utf8")).data : await fetchChannels(agent);
  agent ??= channels[0]?.agent;
  if (channels.some((c) => c.agent && c.agent !== agent)) throw new Error("snapshot mixes several agents");
  let chain = null;
  if (rpc) { // the list may omit settlement hashes; the detail record has them
    channels = await Promise.all(channels.map((c) => c.settlement || c.status !== "settled" ? c : getJson(`${EXPLORER}/compute-channels/${c.channelId}`)));
  }
  const rows = channels.map(reconcile).sort((a, b) => a.openedBlock - b.openedBlock);
  if (rpc) chain = await fromChain(await connect(rpc), agent, channels, rows, await getJson(`${EXPLORER}/accounts/${agent}/transactions`));
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ agent, rows, totals: totals(rows), chain }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  } else print(rows, chain);
  if (rows.some((r) => matches(r, r.observed ?? null) === false)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(`error: ${error.message}`); process.exitCode = 2; });
}
