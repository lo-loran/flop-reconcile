# flop-reconcile

Read-only check of a FLOP Testnet agent's compute channels: what was escrowed, what was settled,
which Agent vouchers were expected, which were issued on-chain, and what the fees cost.

It needs a public address. It never reads a key, signs or submits a transaction.
Unofficial: not a FLOP Labs project.

## Use

Node.js 22 or later.

```bash
npm install
node flop-reconcile.mjs --agent <SS58 address> --rpc wss://testnet.flop.network
```

| Option | Effect |
|---|---|
| `--agent <address>` | Read the agent's channels from FLOPScan |
| `--input <file>` | Read channels from a saved snapshot instead |
| `--rpc <url>` | Add fees, failure reasons and issued vouchers from chain events |
| `--json` | Print JSON; amounts are strings of atomic units (18 decimals) |

Exit code: `0` no mismatch, `1` an issued voucher differs from the expected one, `2` the run failed.
Without `--rpc`, nothing is compared: only expected amounts are shown.

## Rules applied

| Channel opened | Expected Agent voucher |
|---|---|
| Up to block 1,496,639 | The settled escrow |
| From block 1,497,588 | The lower of the settled escrow and `G_n × 0.00000002` FLOP |
| In between | Not computed: the exact upgrade block is not known |

The tariff comes from the [voucher docs](https://docs.flop.network/docs/testnet-vouchers), which apply
it from runtime 1.14.57 and say a spot channel keeps the price registered when it opened. The block
window is a user report in [flop-labs/network#3888](https://github.com/flop-labs/network/issues/3888).

The docs also count 10^-18 FLOP per turn on spot channels. The explorer record has no turn count, so
under the tariff a surplus of up to 1,000 atomic units is accepted. A shortfall never is.

## Example

```bash
node flop-reconcile.mjs --input example-channels.json
```

The snapshot is invented: made-up channels, with well-known development addresses. The tests use it too.

## Limits

- It checks payment and issuance, not the quality of the model's answer or the hardware used.
- The channel list comes from FLOPScan. A channel missing there is missing here.
- Fees cover the transactions FLOPScan lists for the account. Unreadable ones are counted as such.
- Several voucher events for the agent in one extrinsic are reported, not attributed.
- FLOP Testnet only: any other genesis hash is refused.

## Test

```bash
npm test
```
