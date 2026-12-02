import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { webcrypto } from "node:crypto";
import worker, { wallet, assets, decodeMemo, donationsFrom, parseClaim, sync, priceDonations, snapshot } from "./donations.mjs";
import { bitcoinDonations, ethereumDonations, chainWallets, syncChain } from "./donation-chains.mjs";

globalThis.crypto ??= webcrypto;
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let result = "";
  while (number > 0n) { result = alphabet[Number(number % 58n)] + result; number /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; result = "1" + result; }
  return result;
}
const sender = "4".repeat(44);
const otherSender = "5".repeat(44);
const marketResponse = (prices = {}, time = new Date()) => Response.json({
  data: { currency: "EUR", rates: Object.fromEntries(Object.entries({ BTC: 100, SOL: 100, USDC: 100, EURC: 10000, ...prices })
    .map(([symbol, price]) => [symbol, price === 0 ? "0" : String(1 / price)])) }
}, { headers: { Date: time.toUTCString() } });
const memo = name => ({ programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  data: base58(Buffer.from(`Ken donation: ${name}`)) });
const transaction = index => ({
  signature: "3".repeat(75) + base58(Buffer.from([index + 1])),
  timestamp: 1794400000 + index, type: "TRANSFER", transactionError: null,
  instructions: [memo("Supporter")], tokenTransfers: [],
  nativeTransfers: [{ fromUserAccount: sender, toUserAccount: wallet, amount: 1e9 }]
});
assert.equal(decodeMemo(memo("Supporter")), "Supporter");
const claimer = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
assert.deepEqual(parseClaim({ address: ` ${claimer} `, name: " Ada " }), { chain: "solana", address: claimer, name: "Ada" });
assert.equal(parseClaim({ address: "z".repeat(44), name: "Ada" }), null, "Addresses must decode to 32 bytes.");
assert.equal(parseClaim({ address: wallet, name: "Ada" }), null);
assert.equal(parseClaim({ address: claimer, name: "" }), null);
assert.equal(parseClaim({ address: claimer, name: "x".repeat(41) }), null);
assert.equal(parseClaim({ address: claimer, name: "a\u202eb" }), null);
const btcSender = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const btcOther = "1BitcoinEaterAddressDontSendf59kuE";
const ethSender = "0x1234567890123456789012345678901234567890";
assert.deepEqual(parseClaim({ chain: "bitcoin", address: btcSender, name: "Ada" }), { chain: "bitcoin", address: btcSender, name: "Ada" });
assert.deepEqual(parseClaim({ chain: "ethereum", address: ethSender.toUpperCase().replace("0X", "0x"), name: "Ada" }),
  { chain: "ethereum", address: ethSender, name: "Ada" });
assert.equal(parseClaim({ chain: "monero", address: btcSender, name: "Ada" }), null);
assert.equal(decodeMemo(memo("a\nb")), null);
assert.equal(decodeMemo({ ...memo("Fake"), programId: sender }), null);
assert.equal(donationsFrom(transaction(0))[0].amount, 1);
assert.equal(donationsFrom({ ...transaction(0), transactionError: { error: "failed" } }).length, 0);
assert.equal(donationsFrom({ ...transaction(0), type: "SWAP" }).length, 0);
assert.equal(donationsFrom({ ...transaction(0), nativeTransfers: [
  { fromUserAccount: wallet, toUserAccount: wallet, amount: 1e9 }
] }).length, 0);
const tokenTx = { ...transaction(0), nativeTransfers: [], tokenTransfers: [
  { fromUserAccount: sender, toUserAccount: wallet, tokenAmount: 2, mint: assets.USDC.mint },
  { fromUserAccount: sender, toUserAccount: wallet, tokenAmount: 3, mint: assets.EURC.mint },
  { fromUserAccount: sender, toUserAccount: wallet, tokenAmount: 999, mint: "fake" }
] };
assert.deepEqual(donationsFrom(tokenTx).map(d => d.symbol), ["USDC", "EURC"]);
assert.equal(donationsFrom({ ...transaction(0), instructions: [] })[0].name, null);
assert.equal(donationsFrom({ ...transaction(0), nativeTransfers: [
  ...transaction(0).nativeTransfers, { fromUserAccount: otherSender, toUserAccount: wallet, amount: 2e9 }
] })[0].name, null);

// Use real SQLite for D1's SQL semantics, atomic batches and uniqueness constraints.
const directory = await mkdtemp(join(tmpdir(), "ken-donation-test-"));
const database = join(directory, "test.sqlite");
const python = `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.row_factory = sqlite3.Row
payload = json.load(sys.stdin)
result = []
with db:
 for query in payload:
  if query.get("script"):
   db.executescript(query["script"])
   result.append({})
  else:
   cursor = db.execute(query["sql"], query["params"])
   result.append({"results": [dict(row) for row in cursor.fetchall()], "meta": {"changes": max(cursor.rowcount, 0)}})
print(json.dumps(result))
`;
const execute = queries => {
  const result = spawnSync("python3", ["-c", python, database], { input: JSON.stringify(queries), encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
};
const db = {
  prepare(sql) {
    return {
      sql, params: [],
      bind(...params) { this.params = params; return this; },
      async run() { return execute([this])[0]; },
      async all() { return execute([this])[0]; },
      async first() { return execute([this])[0].results[0] ?? null; }
    };
  },
  async batch(statements) { return execute(statements); }
};
const originalFetch = globalThis.fetch;
try {
  execute([{ script: await readFile(new URL("./donations.sql", import.meta.url), "utf8") }]);
  await db.prepare("UPDATE sync_state SET cursor = ?, caught_up = 1 WHERE id = 1").bind("old-wallet-cursor").run();
  await db.prepare("INSERT INTO claims (sender, name, created_at) VALUES (?, ?, ?)").bind("existing", "Existing", 1).run();
  execute([{ script: await readFile(new URL("./donations-multichain.sql", import.meta.url), "utf8") }]);
  execute([{ script: await readFile(new URL("./donations-current-prices.sql", import.meta.url), "utf8") }]);
  assert.equal((await db.prepare("SELECT cursor FROM sync_state WHERE id = 1").first()).cursor, null, "Old wallet cursors must not be reused.");
  assert.equal((await db.prepare("SELECT name FROM claims WHERE sender = 'existing'").first()).name, "Existing");
  await db.prepare("UPDATE sync_state SET cursor = 'new-wallet-cursor' WHERE id = 1").run();
  execute([{ script: await readFile(new URL("./donations-multichain.sql", import.meta.url), "utf8") }]);
  assert.equal((await db.prepare("SELECT cursor FROM sync_state WHERE id = 1").first()).cursor, "new-wallet-cursor");
  await db.prepare("UPDATE sync_state SET cursor = NULL WHERE id = 1").run();
  if (process.env.LIVE_DONATION_PROVIDERS === "1") {
    await syncChain(db, "bitcoin");
    await syncChain(db, "ethereum");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM donation_chain_state WHERE caught_up = 1").first()).n, 2);
    await db.prepare("DELETE FROM chain_donations").run();
    const timestamp = Math.floor(Date.now() / 3600000) * 3600 - 3600;
    const hour = new Date(timestamp * 1000).toISOString().slice(0, 13);
    for (const [chain, symbol] of [["bitcoin", "BTC"], ["ethereum", "USDC"], ["ethereum", "EURC"]]) {
      await db.prepare(`INSERT INTO chain_donations
        (chain, signature, transfer_index, sender, symbol, amount, timestamp, rate_hour, generation)
        VALUES (?, ?, '0', 'sender', ?, 1, ?, ?, 'test')`).bind(chain, symbol, symbol, timestamp, hour).run();
    }
    await db.prepare(`INSERT INTO donations (signature, transfer_index, sender, symbol, amount, timestamp, rate_hour)
      VALUES ('test', '0', 'sender', 'SOL', 1, ?, ?)`).bind(timestamp, hour).run();
    await priceDonations({ DB: db });
    await priceDonations({ DB: db });
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM current_rates WHERE eur > 0").first()).n, 4,
      "Live market data prices all supported assets.");
    await db.prepare("DELETE FROM chain_donations").run();
    await db.prepare("DELETE FROM donations").run();
    await db.prepare("DELETE FROM rates").run();
    await db.prepare("DELETE FROM current_rates").run();
  }
  await db.prepare("UPDATE donation_chain_state SET caught_up = 1, updated_at = 1794400000").run();
  const firstPage = Array.from({ length: 100 }, (_, index) => transaction(index));
  const finalPage = [transaction(100)];
  let historyRequests = 0;
  let priceRequests = 0;
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.hostname === "api.helius.xyz") {
      assert.equal(parsed.searchParams.get("token-accounts"), "balanceChanged");
      assert.equal(parsed.searchParams.get("commitment"), "finalized");
      assert.equal(parsed.searchParams.get("sort-order"), "asc");
      const after = parsed.searchParams.get("after-signature");
      historyRequests++;
      return Response.json(after === firstPage.at(-1).signature ? finalPage :
        after === finalPage.at(-1).signature ? [] : firstPage);
    }
    priceRequests++;
    assert.match(options.headers["User-Agent"], /^Ken-Donations\//);
    return marketResponse();
  };
  await sync({ DB: db, HELIUS_API_KEY: "test-only" });
  await priceDonations({ DB: db });
  assert.equal(historyRequests, 2, "All history pages are ingested.");
  assert.equal(priceRequests, 1);
  let result = await snapshot(db);
  assert.equal(result.complete, true);
  assert.equal(result.recent.length, 10);
  assert.equal(result.top.length, 1);
  assert.equal(result.top[0].eur_micros, 101 * 100 * 1e6);
  await sync({ DB: db, HELIUS_API_KEY: "test-only" });
  result = await snapshot(db);
  assert.equal(result.top[0].eur_micros, 101 * 100 * 1e6, "Retries cannot double count.");
  for (let index = 0; index < 4; index++) {
    const tx = transaction(101 + index);
    tx.nativeTransfers[0].fromUserAccount = String(index + 6).repeat(44);
    tx.nativeTransfers[0].amount = (index + 2) * 1e9;
    const donation = donationsFrom(tx)[0];
    await db.prepare(
      "INSERT INTO donations (signature, transfer_index, sender, name, symbol, amount, timestamp, rate_hour, eur_micros) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(donation.signature, donation.index, donation.sender, donation.name, donation.symbol,
      donation.amount, donation.timestamp, donation.rateHour, donation.amount * 100 * 1e6).run();
  }
  result = await snapshot(db);
  assert.equal(result.recent.length, 10);
  assert.equal(result.top.length, 3);
  assert.deepEqual(result.top.map(donor => donor.eur_micros), [10100e6, 500e6, 400e6]);
  await db.prepare("DELETE FROM current_rates WHERE symbol = 'SOL'").run();
  result = await snapshot(db);
  assert.equal(result.complete, false);
  assert.equal(result.top.length, 0, "Never label a partial priced history as all-time.");
  const response = await worker.fetch(new Request("https://donations.example/", {
    headers: { Origin: "https://kenmessaging.app" }
  }), { DB: db });
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://kenmessaging.app");
  assert.equal((await response.json()).recent.length, 10);
  assert.equal((await worker.fetch(new Request("https://donations.example/", { method: "PUT" }), { DB: db })).status, 405);
  assert.equal((await worker.fetch(new Request("https://donations.example/private"), { DB: db })).status, 404);
  const post = body => worker.fetch(new Request("https://donations.example/", { method: "POST",
    headers: { Origin: "https://kenmessaging.app", "Content-Type": "application/json" }, body }), { DB: db });
  const preflight = await worker.fetch(new Request("https://donations.example/", { method: "OPTIONS",
    headers: { Origin: "https://kenmessaging.app" } }), { DB: db });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("Access-Control-Allow-Methods"), /POST/);
  assert.equal((await post("not json")).status, 400);
  assert.equal((await post(JSON.stringify({ address: claimer, name: "x".repeat(2000) }))).status, 400);
  const saved = await post(JSON.stringify({ address: claimer, name: "Ada" }));
  assert.equal(saved.status, 201);
  assert.equal(saved.headers.get("Cache-Control"), "no-store");
  assert.equal((await post(JSON.stringify({ address: claimer, name: "Mallory" }))).status, 409, "First claim is final.");
  await db.prepare(
    "INSERT INTO donations (signature, transfer_index, sender, name, symbol, amount, timestamp, rate_hour, eur_micros) VALUES (?, ?, ?, NULL, 'SOL', 1000, 1794500000, '2026-11-12T00', 100000e6)"
  ).bind("9".repeat(88), "sol-0", claimer).run();
  await priceDonations({ DB: db });
  result = await snapshot(db);
  assert.equal(result.recent[0].name, "Ada", "Claimed names label later donations.");
  assert.equal(result.top[0].name, "Ada");
  await post(JSON.stringify({ address: "So11111111111111111111111111111111111111112", name: "Claim" }));
  await db.prepare("UPDATE donations SET sender = 'So11111111111111111111111111111111111111112' WHERE sender = ?").bind(sender).run();
  result = await snapshot(db);
  assert.equal(result.recent.find(d => d.sender.startsWith("So1")).name, "Supporter", "Memo names take priority.");
  globalThis.fetch = async () => new Response("provider unavailable", { status: 429 });
  await assert.rejects(sync({ DB: db, HELIUS_API_KEY: "test-only" }), /HTTP 429/);
  assert.ok((await snapshot(db)).error);
  assert.equal((await db.prepare("SELECT lease_until FROM sync_state").first()).lease_until, 0);
  await db.prepare("DELETE FROM donations").run();
  await db.prepare("UPDATE sync_state SET error = NULL, caught_up = 1").run();
  const bitcoinTx = (index, inputs = [btcSender]) => ({
    txid: (index + 1).toString(16).padStart(64, "0"),
    status: { confirmed: true, block_height: 900, block_time: 1794400000 + index },
    vin: inputs.map(address => ({ is_coinbase: false, prevout: { scriptpubkey_address: address } })),
    vout: [{ scriptpubkey_address: chainWallets.bitcoin, value: 100000000 }]
  });
  const ethTx = (index, contract = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48") => ({
    blockNumber: "0x384", address: contract,
    topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      `0x${"0".repeat(24)}${ethSender.slice(2)}`, `0x${"0".repeat(24)}${chainWallets.ethereum.slice(2)}`],
    transactionHash: `0x${(index + 1).toString(16).padStart(64, "0")}`,
    logIndex: `0x${index.toString(16)}`, timeStamp: "0x6af46d00", data: "0x4c4b40"
  });
  assert.equal(bitcoinDonations(bitcoinTx(1, [btcSender, btcOther]), 1000)[0].sender, null);
  assert.equal(bitcoinDonations(bitcoinTx(1, [chainWallets.bitcoin]), 1000).length, 0);
  assert.equal(bitcoinDonations(bitcoinTx(1), 899).length, 0);
  assert.equal(ethereumDonations(ethTx(1, "0x0000000000000000000000000000000000000001"), 1000).length, 0);
  assert.equal(ethereumDonations(ethTx(1), 899).length, 0);
  assert.equal(ethereumDonations(ethTx(1, "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c"), 1000)[0].symbol, "EURC");
  const bitcoinHistory = Array.from({ length: 76 }, (_, index) => bitcoinTx(index, index === 1 ? [btcSender, btcOther] : [btcSender]));
  let availableBitcoin = bitcoinHistory;
  globalThis.fetch = async url => {
    const parsed = new URL(url);
    if (parsed.hostname === "blockstream.info") {
      if (parsed.pathname.endsWith("/height")) return new Response("1000");
      const last = parsed.pathname.split("/").at(-1);
      const start = availableBitcoin.findIndex(tx => tx.txid === last) + 1;
      return Response.json(availableBitcoin.slice(start, start + 25));
    }
    if (parsed.hostname === "api.routescan.io") {
      if (parsed.searchParams.get("module") === "proxy") return Response.json({
        result: { number: "0x3e8", timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` } });
      assert.equal(parsed.searchParams.get("toBlock"), "937");
      if (parsed.searchParams.get("address") === "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c") {
        return Response.json({ status: "1", result: [ethTx(2, "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c")] });
      }
      if (parsed.searchParams.get("page") === "2") return Response.json({ status: "1", result: [] });
      return Response.json({ status: "1", result: [ethTx(1), ...Array.from({ length: 99 }, (_, i) =>
        ethTx(3 + i, "0x0000000000000000000000000000000000000001"))] });
    }
    return marketResponse();
  };
  await syncChain(db, "bitcoin");
  assert.equal((await db.prepare("SELECT caught_up FROM donation_chain_state WHERE chain = 'bitcoin'").first()).caught_up, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'bitcoin'").first()).n, 75);
  const providerFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("orphaned cursor", { status: 404 });
  await assert.rejects(syncChain(db, "bitcoin"), /HTTP 404/);
  assert.equal((await db.prepare("SELECT generation FROM donation_chain_state WHERE chain = 'bitcoin'").first()).generation, null);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'bitcoin'").first()).n, 75,
    "A failed scan must not delete existing records.");
  globalThis.fetch = providerFetch;
  await syncChain(db, "bitcoin");
  await syncChain(db, "bitcoin");
  await syncChain(db, "ethereum");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'bitcoin'").first()).n, 76);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'ethereum'").first()).n, 2);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'bitcoin' AND sender IS NULL").first()).n, 1);
  assert.equal((await post(JSON.stringify({ chain: "ethereum", address: ethSender, name: "Eve" }))).status, 201);
  assert.equal((await post(JSON.stringify({ chain: "bitcoin", address: btcSender, name: "Bob" }))).status, 201);
  await priceDonations({ DB: db });
  await priceDonations({ DB: db });
  result = await snapshot(db);
  assert.ok(result.recent.some(entry => entry.chain === "bitcoin"));
  assert.ok(result.top.some(entry => entry.chain === "bitcoin" && entry.name === "Bob"));
  assert.ok(result.top.some(entry => entry.chain === "ethereum" && entry.name === "Eve"));
  const eurcRate = await db.prepare("SELECT eur FROM current_rates WHERE symbol = 'EURC'").first();
  assert.equal(eurcRate.eur, 10000, "EURC uses the current EUR exchange rate.");
  const oldRates = (await db.prepare("SELECT * FROM current_rates ORDER BY symbol").all()).results;
  globalThis.fetch = async () => marketResponse({ BTC: 0 });
  await assert.rejects(priceDonations({ DB: db }), /Current market pricing is unavailable/);
  assert.deepEqual((await db.prepare("SELECT * FROM current_rates ORDER BY symbol").all()).results, oldRates,
    "Invalid quotes cannot replace a valid price set.");
  assert.equal((await snapshot(db)).complete, false, "Missing market prices suppress the ranking.");
  globalThis.fetch = providerFetch;
  await priceDonations({ DB: db });
  assert.equal((await snapshot(db)).complete, true, "Pricing recovers after market data is available.");
  await db.prepare("UPDATE current_rates SET quoted_at = unixepoch() - 901 WHERE symbol = 'BTC'").run();
  result = await snapshot(db);
  assert.equal(result.complete, false, "Stale prices cannot produce a current leaderboard.");
  assert.equal(result.recent.find(entry => entry.chain === "bitcoin").eur_micros, null);
  globalThis.fetch = async () => marketResponse({}, new Date(Date.now() - 901000));
  await assert.rejects(priceDonations({ DB: db }), /stale/);
  globalThis.fetch = providerFetch;
  await priceDonations({ DB: db });
  await db.prepare("UPDATE chain_donations SET amount = 0.1 WHERE chain = 'bitcoin'").run();
  result = await snapshot(db);
  assert.equal(result.top[0].chain, "ethereum");
  const btcBefore = result.recent.find(entry => entry.chain === "bitcoin").eur_micros;
  globalThis.fetch = async () => marketResponse({ BTC: 10000 });
  await priceDonations({ DB: db });
  result = await snapshot(db);
  assert.equal(result.top[0].chain, "bitcoin", "A 100x increase moves earlier small BTC donations above other donors.");
  assert.equal(result.recent.find(entry => entry.chain === "bitcoin").eur_micros, btcBefore * 100);
  globalThis.fetch = providerFetch;
  availableBitcoin = bitcoinHistory.slice(1);
  await syncChain(db, "bitcoin");
  await syncChain(db, "bitcoin");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'bitcoin'").first()).n, 75,
    "A full rescan removes reorganized or disappeared transactions.");
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });
  await assert.rejects(syncChain(db, "ethereum"), /HTTP 503/);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM chain_donations WHERE chain = 'ethereum'").first()).n, 2);
  assert.equal((await snapshot(db)).complete, false, "Provider failures suppress incomplete rankings.");
  console.log("Donation parsing, name claims, full-history paging, persistence, EUR totals and failure checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  await rm(directory, { recursive: true, force: true });
}
