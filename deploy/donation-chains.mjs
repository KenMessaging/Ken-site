export const chainWallets = {
  bitcoin: "bc1qnlxrpsm4hrfhs2yjdrslq5y77upgjxggjljvau",
  ethereum: "0x4309a1d51d717cb8914e6c8bf6de33608dd6015c"
};
export const ethereumTokens = {
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
  "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c": "EURC"
};

const hash = /^[0-9a-f]{64}$/;
const ethAddress = /^0x[0-9a-f]{40}$/;
export function validBitcoinAddress(address) {
  return /^(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[ac-hj-np-z02-9]{11,71})$/.test(address);
}

function donation(signature, index, sender, symbol, units, decimals, timestamp) {
  if (!Number.isSafeInteger(units) || units <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error("Invalid donation amount or timestamp.");
  }
  return { signature, index, sender, symbol, amount: units / 10 ** decimals, timestamp,
    rateHour: new Date(timestamp * 1000).toISOString().slice(0, 13) };
}

export function bitcoinDonations(transaction, maxHeight) {
  const { txid, status, vin, vout } = transaction ?? {};
  if (!hash.test(txid) || !status || status.confirmed !== true ||
      !Number.isSafeInteger(status.block_height) || !Number.isSafeInteger(status.block_time) ||
      !Array.isArray(vin) || !vin.length || !Array.isArray(vout)) {
    throw new Error("Invalid Bitcoin transaction.");
  }
  if (status.block_height > maxHeight || vin.some(input => input.is_coinbase)) return [];
  const inputs = vin.map(input => input.prevout?.scriptpubkey_address);
  if (inputs.includes(chainWallets.bitcoin)) return [];
  const unique = new Set(inputs);
  const sender = unique.size === 1 && validBitcoinAddress(inputs[0] ?? "") ? inputs[0] : null;
  return vout.flatMap((output, index) => {
    if (output.scriptpubkey_address !== chainWallets.bitcoin || output.value === 0) return [];
    return [donation(txid, String(index), sender, "BTC", output.value, 8, status.block_time)];
  });
}

export function ethereumDonations(transfer, maxHeight) {
  if (!transfer || !Number.isSafeInteger(transfer.block_number) || transfer.block_number <= 0) {
    throw new Error("Invalid Ethereum transfer.");
  }
  const contract = transfer.token?.address_hash?.toLowerCase();
  if (!ethAddress.test(contract ?? "")) throw new Error("Invalid Ethereum token.");
  const symbol = ethereumTokens[contract];
  if (!symbol || transfer.block_number > maxHeight) return [];
  const recipient = transfer.to?.hash?.toLowerCase();
  if (!ethAddress.test(recipient ?? "")) throw new Error("Invalid Ethereum recipient.");
  if (recipient !== chainWallets.ethereum) return [];
  const sender = transfer.from?.hash?.toLowerCase();
  const signature = transfer.transaction_hash?.toLowerCase();
  const timestamp = Date.parse(transfer.timestamp) / 1000;
  if (!ethAddress.test(sender ?? "") || !/^0x[0-9a-f]{64}$/.test(signature ?? "") ||
      !Number.isSafeInteger(transfer.log_index) || transfer.log_index < 0 ||
      transfer.total?.decimals !== "6" || !/^[0-9]+$/.test(transfer.total?.value ?? "")) {
    throw new Error("Invalid Ethereum transfer.");
  }
  if (sender === chainWallets.ethereum || sender === "0x0000000000000000000000000000000000000000") return [];
  const units = Number(transfer.total.value);
  if (units === 0) return [];
  return [donation(signature, String(transfer.log_index), sender, symbol, units, 6, timestamp)];
}

async function get(url, asText = false) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    const error = new Error(`Donation provider returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return asText ? response.text() : response.json();
}

function ethereumCursor(cursor) {
  if (cursor === null) return null;
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) ||
      !Number.isSafeInteger(cursor.block_number) || !Number.isSafeInteger(cursor.index) ||
      Object.keys(cursor).some(key =>
        !["block_number", "index", "items_count"].includes(key) ||
        !Number.isSafeInteger(cursor[key]) || cursor[key] < 0)) {
    throw new Error("Invalid Ethereum history cursor.");
  }
  return JSON.stringify(cursor);
}

async function startScan(chain) {
  if (chain === "bitcoin") {
    const tip = Number(await get("https://blockstream.info/api/blocks/tip/height", true));
    if (!Number.isSafeInteger(tip) || tip < 6) throw new Error("Invalid Bitcoin chain height.");
    return tip - 5;
  }
  const blocks = await get("https://eth.blockscout.com/api/v2/blocks?type=block");
  const tip = blocks?.items?.[0];
  const timestamp = Date.parse(tip?.timestamp) / 1000;
  if (!Number.isSafeInteger(tip?.height) || tip.height < 64 || !Number.isSafeInteger(timestamp) ||
      Math.abs(Date.now() / 1000 - timestamp) > 900 || tip.is_pending_update !== false) {
    throw new Error("Ethereum chain height is unavailable or stale.");
  }
  return tip.height - 63;
}

async function historyPage(chain, cursor) {
  if (chain === "bitcoin") {
    if (cursor !== null && !hash.test(cursor)) throw new Error("Invalid Bitcoin history cursor.");
    const transactions = await get(`https://blockstream.info/api/address/${chainWallets.bitcoin}/txs/chain${cursor ? `/${cursor}` : ""}`);
    if (!Array.isArray(transactions) || transactions.length > 25) throw new Error("Invalid Bitcoin history.");
    const next = transactions.length === 25 ? transactions.at(-1)?.txid : null;
    if (next !== null && !hash.test(next)) throw new Error("Invalid Bitcoin history cursor.");
    return { items: transactions, next };
  }
  const url = new URL(`https://eth.blockscout.com/api/v2/addresses/${chainWallets.ethereum}/token-transfers`);
  url.searchParams.set("type", "ERC-20");
  if (cursor) {
    const params = JSON.parse(cursor);
    if (ethereumCursor(params) !== cursor) throw new Error("Invalid Ethereum history cursor.");
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  }
  const page = await get(url);
  if (!page || !Array.isArray(page.items) || page.items.length > 50) throw new Error("Invalid Ethereum history.");
  const next = ethereumCursor(page.next_page_params);
  if (next !== null && page.items.length === 0) throw new Error("Invalid Ethereum history.");
  return { items: page.items, next };
}

export async function syncChain(db, chain) {
  if (!Object.hasOwn(chainWallets, chain)) throw new Error("Unsupported donation chain.");
  const configured = await db.prepare("SELECT wallet FROM donation_chain_state WHERE chain = ?").bind(chain).first();
  if (!configured || configured.wallet !== chainWallets[chain]) {
    await db.prepare("UPDATE donation_chain_state SET caught_up = 0, error = ? WHERE chain = ?")
      .bind("Donation wallet configuration does not match the indexed history.", chain).run();
    throw new Error("Donation wallet configuration does not match the indexed history.");
  }
  const now = Math.floor(Date.now() / 1000);
  const lease = crypto.randomUUID();
  const acquired = await db.prepare(
    "UPDATE donation_chain_state SET lease = ?, lease_until = ? WHERE chain = ? AND lease_until < ? AND wallet = ?"
  ).bind(lease, now + 240, chain, now, chainWallets[chain]).run();
  if (acquired.meta.changes !== 1) return;
  try {
    let state = await db.prepare("SELECT * FROM donation_chain_state WHERE chain = ?").bind(chain).first();
    if (!state.generation) {
      const height = await startScan(chain);
      state = { ...state, cursor: null, generation: crypto.randomUUID(), max_height: height, scan_started_at: now };
      await db.prepare(
        "UPDATE donation_chain_state SET cursor = NULL, generation = ?, max_height = ?, scan_started_at = ?, caught_up = 0 WHERE chain = ? AND lease = ?"
      ).bind(state.generation, height, now, chain, lease).run();
    }
    for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
      const page = await historyPage(chain, state.cursor);
      if (page.next !== null && page.next === state.cursor) throw new Error("Blockchain history cursor did not advance.");
      const statements = [];
      for (const item of page.items) {
        const found = chain === "bitcoin" ? bitcoinDonations(item, state.max_height) : ethereumDonations(item, state.max_height);
        for (const entry of found) {
          statements.push(db.prepare(
            `INSERT INTO chain_donations (chain, signature, transfer_index, sender, symbol, amount, timestamp, rate_hour, generation)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (chain, signature, transfer_index) DO UPDATE SET sender = excluded.sender,
               symbol = excluded.symbol, amount = excluded.amount, timestamp = excluded.timestamp,
               eur_micros = CASE WHEN chain_donations.amount = excluded.amount AND chain_donations.rate_hour = excluded.rate_hour
                 AND chain_donations.symbol = excluded.symbol THEN chain_donations.eur_micros ELSE NULL END,
               rate_hour = excluded.rate_hour, generation = excluded.generation`
          ).bind(chain, entry.signature, entry.index, entry.sender, entry.symbol, entry.amount,
            entry.timestamp, entry.rateHour, state.generation));
        }
      }
      if (page.next === null) {
        statements.push(db.prepare("DELETE FROM chain_donations WHERE chain = ? AND generation != ?").bind(chain, state.generation));
        statements.push(db.prepare(
          "UPDATE donation_chain_state SET cursor = NULL, generation = NULL, caught_up = 1, updated_at = ?, error = NULL WHERE chain = ? AND lease = ?"
        ).bind(state.scan_started_at, chain, lease));
      } else {
        statements.push(db.prepare(
          "UPDATE donation_chain_state SET cursor = ?, error = NULL WHERE chain = ? AND lease = ?"
        ).bind(page.next, chain, lease));
      }
      await db.batch(statements);
      state.cursor = page.next;
      if (page.next === null) break;
    }
  } catch (error) {
    await db.prepare(
      `UPDATE donation_chain_state SET caught_up = 0, error = ?,
       cursor = CASE WHEN ? = 404 THEN NULL ELSE cursor END,
       generation = CASE WHEN ? = 404 THEN NULL ELSE generation END
       WHERE chain = ? AND lease = ?`
    ).bind("Donation indexing is delayed. Please try again later.", error?.status ?? null, error?.status ?? null, chain, lease).run();
    throw error;
  } finally {
    await db.prepare("UPDATE donation_chain_state SET lease_until = 0 WHERE chain = ? AND lease = ?").bind(chain, lease).run();
  }
}
