import { describe, expect, test } from "bun:test";
import type { Account, AuditEntry, HoldingsSummary, Page, InvestmentTxn, Security, Transaction, ValuePoint } from "@fd/shared";
import { createSession } from "../src/auth/sessions";
import { investmentTxns, users } from "../src/db/schema";
import { SESSION_COOKIE } from "../src/middleware";
import { getHoldings } from "../src/services/holdings";
import { createHousehold } from "../src/services/household";
import { UnknownSymbolError, yahooProvider } from "../src/services/prices";
import { Client, fakePrices, owner, testApp } from "./helpers";

const SH = 1_000_000; // micro-shares per share
const $ = (dollars: number) => Math.round(dollars * 1_000_000); // price in micros

async function setUp(quotes: Parameters<typeof fakePrices>[0] = {}) {
  const prices = fakePrices(quotes, {
    VTI: { symbol: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf", currency: "USD", price: $(380.27) },
  });
  const { app, db } = testApp({ priceProvider: prices.provider });
  const c = new Client(app);
  expect((await c.post("/api/auth/setup", owner)).status).toBe(201);
  const brokerage = (
    await c.post("/api/accounts", {
      name: "Brokerage",
      type: "investment",
      startingBalance: 1_000_000,
      startingDate: "2026-01-01",
    })
  ).json as Account;
  const vti = (await c.post("/api/investments/securities", { symbol: "vti", name: "Total Market", type: "etf" }))
    .json as Security;
  const txn = async (body: Record<string, unknown>, status = 201) => {
    const res = await c.post("/api/investments/transactions", { accountId: brokerage.id, securityId: vti.id, ...body });
    expect(res.status).toBe(status);
    return res.json;
  };
  const holdings = async () => (await c.get("/api/investments/holdings")).json as HoldingsSummary;
  const position = async () => (await holdings()).accounts.find((a) => a.accountId === brokerage.id)!.holdings[0];
  const register = async () => (await c.get(`/api/accounts/${brokerage.id}/transactions`)).json as Transaction[];
  const account = async () => ((await c.get("/api/accounts")).json as Account[]).find((a) => a.id === brokerage.id)!;
  return { app, db, c, prices, brokerage, vti, txn, holdings, position, register, account };
}

describe("securities", () => {
  test("create, look up, rename and delete", async () => {
    const { c, vti, txn } = await setUp();
    expect(vti).toEqual({
      id: vti.id,
      symbol: "VTI",
      name: "Total Market",
      type: "etf",
      currency: "USD",
      autoPrice: true,
      held: false,
      latestPrice: null,
      latestPriceDate: null,
      pricesCheckedAt: null,
    });
    expect((await c.post("/api/investments/securities", { symbol: "VTI", name: "Again", type: "etf" })).status).toBe(
      409,
    );
    expect(
      (await c.post("/api/investments/securities", { symbol: "bad symbol!", name: "x", type: "etf" })).status,
    ).toBe(400);

    const lookup = await c.get("/api/investments/securities/lookup?symbol=vti");
    expect(lookup.json).toMatchObject({ symbol: "VTI", name: "Vanguard Total Stock Market ETF", type: "etf" });
    expect((await c.get("/api/investments/securities/lookup?symbol=NOPE")).status).toBe(404);

    await c.patch(`/api/investments/securities/${vti.id}`, { name: "Vanguard Total" });
    expect(((await c.get("/api/investments/securities")).json as Security[])[0]!.name).toBe("Vanguard Total");

    await txn({ date: "2026-01-02", action: "buy", shares: 1 * SH, price: $(100) });
    expect((await c.delete(`/api/investments/securities/${vti.id}`)).status).toBe(409);
  });
});

describe("investment transactions", () => {
  test("a buy moves cash out through a linked register row and adds shares at cost", async () => {
    const { c, txn, position, register, account } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(200), fees: 495 });

    expect(await position()).toMatchObject({
      symbol: "VTI",
      shares: 10 * SH,
      cost: 200_495,
      price: $(200),
      value: 200_000,
    });
    const [cash] = await register();
    expect(cash).toMatchObject({ amount: -200_495, notes: "10 @ $200.00 + $4.95 fees" });
    expect(cash!.investmentTxnId).not.toBeNull();
    const payees = (await c.get("/api/payees")).json as { id: number; name: string }[];
    expect(payees.find((p) => p.id === cash!.payeeId)!.name).toBe("Buy VTI");

    // Cash and holdings both count toward the account.
    expect(await account()).toMatchObject({ balance: 1_000_000 - 200_495, holdingsValue: 200_000 });

    // The register row can be cleared, but not edited or deleted directly.
    expect((await c.patch(`/api/transactions/${cash!.id}`, { amount: -1 })).status).toBe(400);
    expect((await c.delete(`/api/transactions/${cash!.id}`)).status).toBe(400);
    expect((await c.patch(`/api/transactions/${cash!.id}`, { cleared: true })).json.cleared).toBe(true);
  });

  test("sells use average cost, and you can't sell what you don't have", async () => {
    const { txn, position, register } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(100) });
    await txn({ date: "2026-02-05", action: "buy", shares: 10 * SH, price: $(200) });
    await txn({ date: "2026-01-04", action: "sell", shares: 1 * SH, price: $(100) }, 400); // before the first buy
    await txn({ date: "2026-03-01", action: "sell", shares: 21 * SH, price: $(250) }, 400);

    await txn({ date: "2026-03-01", action: "sell", shares: 5 * SH, price: $(250), fees: 100 });
    // Average cost was $150/share: 15 shares left cost $2,250.
    expect(await position()).toMatchObject({ shares: 15 * SH, cost: 225_000 });
    expect((await register())[0]).toMatchObject({ amount: 125_000 - 100 });
  });

  test("dividends, reinvestment, splits and share transfers", async () => {
    const { txn, position, register } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(100) });
    await txn({ date: "2026-02-01", action: "dividend", amount: 1234 });
    expect((await register())[0]).toMatchObject({ amount: 1234 });

    const before = (await register()).length;
    await txn({ date: "2026-03-01", action: "reinvest", shares: 0.5 * SH, price: $(110) });
    expect((await register()).length).toBe(before); // no cash moves
    expect(await position()).toMatchObject({ shares: 10.5 * SH, cost: 105_500 });

    await txn({ date: "2026-04-01", action: "split", splitNew: 2, splitOld: 1 });
    expect(await position()).toMatchObject({ shares: 21 * SH, cost: 105_500 });
    await txn({ date: "2026-04-02", action: "split", splitNew: 1, splitOld: 1 }, 400);

    await txn({ date: "2026-05-01", action: "transfer_in", shares: 4 * SH, amount: 20_000 });
    await txn({ date: "2026-05-02", action: "transfer_out", shares: 5 * SH });
    expect((await position())!.shares).toBe(20 * SH);
  });

  test("splits are recomputed from their ratio when earlier transactions change", async () => {
    const { c, txn, position } = await setUp();
    const buy = await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(100) });
    await txn({ date: "2026-02-01", action: "split", splitNew: 2, splitOld: 1 });
    expect((await position())!.shares).toBe(20 * SH);

    const list = (await c.get("/api/investments/transactions")).json as InvestmentTxn[];
    expect(list.find((t) => t.action === "split")).toMatchObject({ splitNew: 2, splitOld: 1, shares: 10 * SH });
    const original = list.find((t) => t.id === buy.id)!;
    await c.request("PUT", `/api/investments/transactions/${buy.id}`, {
      accountId: original.accountId,
      securityId: original.securityId,
      date: original.date,
      action: "buy",
      shares: 15 * SH,
      price: $(100),
    });
    expect((await position())!.shares).toBe(30 * SH);

    // A later buy before the split's date counts too; one after it doesn't.
    await txn({ date: "2026-01-20", action: "buy", shares: 5 * SH, price: $(100) });
    await txn({ date: "2026-03-01", action: "buy", shares: 1 * SH, price: $(100) });
    expect((await position())!.shares).toBe(41 * SH);
  });

  test("editing and deleting keep the cash row and share counts consistent", async () => {
    const { c, txn, position, register } = await setUp();
    const buy = await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(100) });
    await txn({ date: "2026-02-01", action: "sell", shares: 8 * SH, price: $(120) });

    // Shrinking the buy below what was later sold is rejected and nothing changes.
    const list = (await c.get("/api/investments/transactions")).json as InvestmentTxn[];
    const original = list.find((t) => t.id === buy.id)!;
    const tooSmall = await c.request("PUT", `/api/investments/transactions/${buy.id}`, {
      accountId: original.accountId,
      securityId: original.securityId,
      date: original.date,
      action: "buy",
      shares: 5 * SH,
      price: $(100),
    });
    expect(tooSmall.status).toBe(400);
    expect((await position())!.shares).toBe(2 * SH);

    const ok = await c.request("PUT", `/api/investments/transactions/${buy.id}`, {
      accountId: original.accountId,
      securityId: original.securityId,
      date: original.date,
      action: "buy",
      shares: 12 * SH,
      price: $(100),
    });
    expect(ok.status).toBe(200);
    const cashRow = (await register()).find((t) => t.date === "2026-01-05" && t.investmentTxnId === buy.id)!;
    expect(cashRow.amount).toBe(-120_000);

    // Deleting the sell removes its cash row; deleting the buy would go short, so it's refused.
    const sell = list.find((t) => t.action === "sell")!;
    expect((await c.delete(`/api/investments/transactions/${buy.id}`)).status).toBe(400);
    expect((await c.delete(`/api/investments/transactions/${sell.id}`)).status).toBe(200);
    expect((await register()).some((t) => t.investmentTxnId === sell.id)).toBe(false);
    expect((await c.delete(`/api/investments/transactions/${buy.id}`)).status).toBe(200);
    expect(await position()).toBeUndefined();
  });

  test("an account with holdings can't be closed", async () => {
    const { c, brokerage, txn } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(100) });
    await c.post("/api/transactions", { accountId: brokerage.id, date: "2026-01-06", amount: -(1_000_000 - 10_000) });
    const res = await c.patch(`/api/accounts/${brokerage.id}`, { closed: true });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("investments");
  });
});

describe("prices", () => {
  const quotes = {
    VTI: [
      { date: "2026-01-05", close: $(201) },
      { date: "2026-01-06", close: $(202) },
      { date: "2026-02-02", close: $(210) },
    ],
  };

  test("refresh fetches from the first transaction, then only what's missing", async () => {
    const { c, txn, position, prices } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(200) });

    const first = (await c.post("/api/investments/prices/refresh")).json;
    expect(first).toEqual({ updated: 3, errors: [] });
    expect(prices.calls[0]).toMatchObject({ symbol: "VTI", from: "2026-01-05" });
    expect(await position()).toMatchObject({ price: $(210), priceDate: "2026-02-02", value: 210_000, gain: 10_000 });

    await c.post("/api/investments/prices/refresh");
    expect(prices.calls[1]).toMatchObject({ symbol: "VTI", from: "2026-02-03" });
  });

  test("price history lists every stored price with its source, oldest first", async () => {
    const { c, vti, txn } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    await c.post("/api/investments/prices/refresh");
    await c.post(`/api/investments/securities/${vti.id}/prices`, { date: "2026-01-06", price: $(205) });

    expect((await c.get(`/api/investments/securities/${vti.id}/prices`)).json).toEqual([
      { date: "2026-01-05", close: $(201), source: "yahoo" },
      { date: "2026-01-06", close: $(205), source: "manual" },
      { date: "2026-02-02", close: $(210), source: "yahoo" },
    ]);
    expect((await c.get("/api/investments/securities/999/prices")).status).toBe(404);
  });

  test("records when each security's prices were last checked", async () => {
    const { c, txn } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    const list = async () => (await c.get("/api/investments/securities")).json as Security[];
    expect((await list())[0]!.pricesCheckedAt).toBeNull();

    const zzzz = (await c.post("/api/investments/securities", { symbol: "ZZZZ", name: "Unknown", type: "stock" }))
      .json as Security;
    await txn({ securityId: zzzz.id, date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(1) });
    const before = new Date().toISOString();
    await c.post("/api/investments/prices/refresh");
    const after = await list();
    expect(after.find((s) => s.symbol === "VTI")!.pricesCheckedAt! >= before).toBe(true);
    // A failed fetch isn't a check.
    expect(after.find((s) => s.symbol === "ZZZZ")!.pricesCheckedAt).toBeNull();
  });

  test("only securities you hold get price updates", async () => {
    const { c, txn, prices } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    await txn({ date: "2026-01-06", action: "sell", shares: 1 * SH, price: $(201) });
    await c.post("/api/investments/securities", { symbol: "WATCH", name: "Never traded", type: "stock" });
    await c.post("/api/investments/prices/refresh");
    expect(prices.calls).toEqual([]);
    const held = async () =>
      Object.fromEntries(((await c.get("/api/investments/securities")).json as Security[]).map((s) => [s.symbol, s.held]));
    expect(await held()).toEqual({ VTI: false, WATCH: false });

    // Buying back in resumes updates, filling in from the first transaction.
    await txn({ date: "2026-02-02", action: "buy", shares: 1 * SH, price: $(210) });
    expect(await held()).toEqual({ VTI: true, WATCH: false });
    await c.post("/api/investments/prices/refresh");
    expect(prices.calls).toEqual([expect.objectContaining({ symbol: "VTI", from: "2026-01-05" })]);
  });

  test("cash notes use the household's currency", async () => {
    const { c, txn, register } = await setUp();
    await c.patch("/api/household", { currency: "EUR" });
    await txn({ date: "2026-01-05", action: "buy", shares: 2 * SH, price: $(12.5), fees: 100 });
    expect((await register())[0]!.notes).toBe("2 @ €12.50 + €1.00 fees");
  });

  test("manual prices win and failures are reported per symbol", async () => {
    const { c, vti, txn, position } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    await c.post(`/api/investments/securities/${vti.id}/prices`, { date: "2026-02-02", price: $(999) });
    const zzzz = (await c.post("/api/investments/securities", { symbol: "ZZZZ", name: "Unknown", type: "stock" }))
      .json as Security;
    await txn({ securityId: zzzz.id, date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(1) });

    const res = (await c.post("/api/investments/prices/refresh")).json;
    expect(res.errors).toEqual([{ symbol: "ZZZZ", message: "Unknown symbol ZZZZ. Switched it to manual prices" }]);
    // VTI already had a price on its latest date, so nothing new was needed.
    expect((await position())!.price).toBe($(999));
  });

  test("a symbol the provider has never priced is switched to manual prices", async () => {
    const { c, txn, prices } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    const epic = (await c.post("/api/investments/securities", { symbol: "EPIC", name: "Epic Systems", type: "stock" }))
      .json as Security;
    await txn({ securityId: epic.id, date: "2026-01-02", action: "buy", shares: 1 * SH, price: $(100) });
    await c.post(`/api/investments/securities/${epic.id}/prices`, { date: "2026-01-02", price: $(100) });

    await c.post("/api/investments/prices/refresh");
    const after = (await c.get("/api/investments/securities")).json as Security[];
    expect(after.find((s) => s.symbol === "EPIC")).toMatchObject({ autoPrice: false, latestPrice: $(100) });
    expect(after.find((s) => s.symbol === "VTI")!.autoPrice).toBe(true);

    prices.calls.length = 0;
    await c.post("/api/investments/prices/refresh");
    expect(prices.calls.map((x) => x.symbol)).not.toContain("EPIC");
  });

  test("a symbol that has had prices stays automatic when the provider stops knowing it", async () => {
    const live: Record<string, { date: string; close: number }[]> = { ...quotes };
    const { c, txn } = await setUp(live);
    await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(200) });
    await c.post("/api/investments/prices/refresh");

    delete live.VTI;
    const res = (await c.post("/api/investments/prices/refresh")).json;
    expect(res.errors).toEqual([{ symbol: "VTI", message: "Unknown symbol VTI" }]);
    expect(((await c.get("/api/investments/securities")).json as Security[])[0]!.autoPrice).toBe(true);
  });

  test("other failures leave automatic prices on", async () => {
    const { app } = testApp({
      priceProvider: {
        name: "yahoo",
        history: async () => {
          throw new Error("HTTP 500");
        },
        lookup: async () => null,
      },
    });
    const c = new Client(app);
    await c.post("/api/auth/setup", owner);
    const account = (
      await c.post("/api/accounts", { name: "Brokerage", type: "investment", startingBalance: 0, startingDate: "2026-01-01" })
    ).json as Account;
    const vti = (await c.post("/api/investments/securities", { symbol: "VTI", name: "Total Market", type: "etf" }))
      .json as Security;
    await c.post("/api/investments/transactions", {
      accountId: account.id,
      securityId: vti.id,
      date: "2026-01-05",
      action: "transfer_in",
      shares: 1 * SH,
      amount: 0,
    });
    const res = (await c.post("/api/investments/prices/refresh")).json;
    expect(res.errors).toEqual([{ symbol: "VTI", message: "HTTP 500" }]);
    expect(((await c.get("/api/investments/securities")).json as Security[])[0]!.autoPrice).toBe(true);
  });

  test("Yahoo's 'No data found' reply is an unknown symbol", async () => {
    const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
    const notFound = { chart: { result: null, error: { description: "No data found, symbol may be delisted" } } };
    const unknown = yahooProvider(reply(404, notFound) as unknown as typeof fetch);
    await expect(unknown.history("EPIC", "2026-01-01", "2026-01-31")).rejects.toBeInstanceOf(UnknownSymbolError);
    const down = yahooProvider(reply(502, {}) as unknown as typeof fetch);
    const err = await down.history("VTI", "2026-01-01", "2026-01-31").catch((e) => e);
    expect(err).not.toBeInstanceOf(UnknownSymbolError);
    expect(err.message).toBe("HTTP 502");
  });

  test("value history combines cash and holdings at each date's price", async () => {
    const { c, txn } = await setUp(quotes);
    await txn({ date: "2026-01-05", action: "buy", shares: 10 * SH, price: $(200) });
    await c.post("/api/investments/prices/refresh");
    const points = (await c.get("/api/investments/history?range=all")).json as ValuePoint[];
    const at = (date: string) => points.find((p) => p.date === date);
    // Month end of January: cash 10,000 - 2,000 + 10 × $202.
    expect(at("2026-01-31")).toMatchObject({ value: 800_000 + 202_000, invested: 1_000_000 });
    expect(at("2026-02-28")).toMatchObject({ value: 800_000 + 210_000 });
    expect((await c.get("/api/investments/history?range=forever")).status).toBe(400);
  });
});

describe("vesting", () => {
  // One vest in the past and three far in the future, so "today" doesn't matter.
  const schedule = [
    { date: "2026-02-01", shares: 25 * SH },
    { date: "2090-02-01", shares: 25 * SH },
    { date: "2091-02-01", shares: 25 * SH },
    { date: "2092-02-01", shares: 25 * SH },
  ];

  test("a buy with a schedule shows unvested shares, the next vest and upcoming vests", async () => {
    const { c, txn, holdings, position } = await setUp();
    const buy = await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: schedule });
    const p = (await position())!;
    expect(p).toMatchObject({ shares: 100 * SH, value: 200_000, unvestedShares: 75 * SH });
    expect(p.nextVest).toEqual({ date: "2090-02-01", shares: 25 * SH });
    const summary = await holdings();
    expect(summary.totals.unvestedValue).toBe(150_000);
    expect(summary.totals.value).toBe(1_000_000); // unvested shares still count in the total
    expect(summary.vesting.map((v) => [v.date, v.shares, v.value])).toEqual([
      ["2090-02-01", 25 * SH, 50_000],
      ["2091-02-01", 25 * SH, 50_000],
      ["2092-02-01", 25 * SH, 50_000],
    ]);
    expect(summary.vesting[0]).toMatchObject({ investmentTxnId: buy.id, symbol: "VTI" });
    const [listed] = (await c.get("/api/investments/transactions")).json as InvestmentTxn[];
    expect(listed!.vesting).toEqual(schedule);
  });

  test("splits after the purchase scale the vests still to come", async () => {
    const { txn, position } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: schedule });
    await txn({ date: "2026-03-01", action: "split", splitNew: 2, splitOld: 1 });
    expect(await position()).toMatchObject({
      shares: 200 * SH,
      unvestedShares: 150 * SH,
      nextVest: { date: "2090-02-01", shares: 50 * SH },
    });
  });

  test("selling shares reduces the vests that would come last, everywhere they show", async () => {
    const { txn, position, holdings } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: schedule });
    await txn({ date: "2026-03-01", action: "sell", shares: 90 * SH, price: $(20) });
    expect(await position()).toMatchObject({
      shares: 10 * SH,
      unvestedShares: 10 * SH,
      nextVest: { date: "2090-02-01", shares: 10 * SH },
    });
    const summary = await holdings();
    expect(summary.totals.unvestedValue).toBe(20_000);
    expect(summary.vesting.map((v) => [v.date, v.shares, v.value])).toEqual([["2090-02-01", 10 * SH, 20_000]]);
  });

  test("selling out ends a schedule, so a later buy without one is fully vested", async () => {
    const { txn, position, holdings } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: schedule });
    await txn({ date: "2026-03-01", action: "sell", shares: 100 * SH, price: $(20) });
    await txn({ date: "2026-04-01", action: "buy", shares: 100 * SH, price: $(20) });
    expect(await position()).toMatchObject({ shares: 100 * SH, unvestedShares: 0, nextVest: null });
    expect((await holdings()).vesting).toEqual([]);
  });

  test("a trade dated after a vest doesn't remove that vest before it happens", async () => {
    const { txn, position, holdings } = await setUp();
    await txn({
      date: "2026-01-05",
      action: "buy",
      shares: 100 * SH,
      price: $(20),
      vesting: [{ date: "2090-02-01", shares: 100 * SH }],
    });
    await txn({ date: "2091-01-01", action: "sell", shares: 1 * SH, price: $(20) });
    // Holdings already count the later sale, so the vest is shown for the 99 shares held.
    expect(await position()).toMatchObject({
      shares: 99 * SH,
      unvestedShares: 99 * SH,
      nextVest: { date: "2090-02-01", shares: 99 * SH },
    });
    expect((await holdings()).vesting.map((v) => [v.date, v.shares])).toEqual([["2090-02-01", 99 * SH]]);
  });

  test("a future sellout ends the schedule, so a later buy can't bring it back", async () => {
    const { txn, position, holdings } = await setUp();
    const one = [{ date: "2090-02-01", shares: 100 * SH }];
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: one });
    await txn({ date: "2091-01-01", action: "sell", shares: 100 * SH, price: $(20) });
    expect((await holdings()).vesting).toEqual([]);
    await txn({ date: "2092-01-01", action: "buy", shares: 100 * SH, price: $(20) });
    expect(await position()).toMatchObject({ shares: 100 * SH, unvestedShares: 0, nextVest: null });
    expect((await holdings()).vesting).toEqual([]);
  });

  test("a future split is shown in the vests ahead of it, like in the share count", async () => {
    const { txn, position } = await setUp();
    const one = [{ date: "2090-02-01", shares: 100 * SH }];
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: one });
    await txn({ date: "2091-01-01", action: "split", splitNew: 2, splitOld: 1 });
    expect(await position()).toMatchObject({ shares: 200 * SH, unvestedShares: 200 * SH });
  });

  test("deleting the account records each investment and its schedule in Activity", async () => {
    const { c, brokerage, txn } = await setUp();
    const grant = await txn({ date: "2026-01-05", action: "transfer_in", shares: 100 * SH, amount: 0, vesting: schedule });
    expect((await c.delete(`/api/accounts/${brokerage.id}`)).status).toBe(200);
    const entries = ((await c.get("/api/admin/audit?entity=investment")).json as Page<AuditEntry>).items;
    const deleted = entries.find((e) => e.action === "delete" && e.entityId === grant.id);
    expect(deleted?.summary).toMatch(/with its account/);
    expect((deleted!.details?.before as { vesting?: unknown }).vesting).toEqual(schedule);
  });

  test("a future sale draws on shares vested by then, the same whichever day you look", async () => {
    const { db, txn, brokerage } = await setUp();
    await txn({
      date: "2090-11-01",
      action: "buy",
      shares: 100 * SH,
      price: $(20),
      vesting: [
        { date: "2090-12-01", shares: 50 * SH },
        { date: "2091-02-01", shares: 50 * SH },
      ],
    });
    await txn({ date: "2091-01-01", action: "sell", shares: 50 * SH, price: $(20) });
    const user = db.select().from(users).get()!;
    const on = (today: string) => {
      const summary = getHoldings(db, { householdId: user.householdId, userId: user.id }, today);
      const h = summary.accounts.find((a) => a.accountId === brokerage.id)!.holdings[0]!;
      return { unvested: h.unvestedShares, next: h.nextVest, vests: summary.vesting.map((v) => [v.date, v.shares]) };
    };
    // The Jan 1 sale uses the Dec 1 shares, so the Feb 1 vest stays on both sides of Dec 1.
    const feb = { unvested: 50 * SH, next: { date: "2091-02-01", shares: 50 * SH }, vests: [["2091-02-01", 50 * SH]] };
    expect(on("2090-11-30")).toEqual(feb);
    expect(on("2090-12-01")).toEqual(feb);
    expect(on("2091-01-15")).toEqual(feb);
    expect(on("2091-02-01")).toEqual({ unvested: 0, next: null, vests: [] });
  });

  test("selling more than has vested forfeits the shares that would vest last", async () => {
    const { txn, position } = await setUp();
    await txn({ date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20), vesting: schedule.slice(1) });
    // 25 shares vested on the purchase date; the sale of 40 takes those and 15 unvested.
    await txn({ date: "2026-03-01", action: "transfer_out", shares: 40 * SH });
    expect(await position()).toMatchObject({
      shares: 60 * SH,
      unvestedShares: 60 * SH,
      nextVest: { date: "2090-02-01", shares: 25 * SH },
    });
  });

  test("reverse-split rounding is spread so the vests add up to the shares held", async () => {
    const { txn, position, holdings } = await setUp();
    const tiny = ["2090", "2091", "2092", "2093"].map((y) => ({ date: `${y}-02-01`, shares: 1 }));
    await txn({ date: "2026-01-05", action: "buy", shares: 4, price: $(20), vesting: tiny });
    await txn({ date: "2026-03-01", action: "split", splitNew: 1, splitOld: 2 });
    expect(await position()).toMatchObject({ shares: 2, unvestedShares: 2 });
    const vests = (await holdings()).vesting;
    expect(vests.every((v) => v.shares > 0)).toBe(true);
    expect(vests.reduce((sum, v) => sum + v.shares, 0)).toBe(2);
  });

  test("shares from an imported split are vested, so a sale uses them before scheduled shares", async () => {
    const { db, txn, position, brokerage, vti } = await setUp();
    // GnuCash imports opening shares as a split with no ratio.
    db.insert(investmentTxns)
      .values({
        householdId: db.select().from(users).get()!.householdId,
        accountId: brokerage.id,
        securityId: vti.id,
        date: "2026-01-02",
        action: "split",
        shares: 100 * SH,
      })
      .run();
    await txn({
      date: "2026-01-05",
      action: "buy",
      shares: 100 * SH,
      price: $(20),
      vesting: [{ date: "2090-02-01", shares: 100 * SH }],
    });
    await txn({ date: "2026-03-01", action: "sell", shares: 100 * SH, price: $(20) });
    expect(await position()).toMatchObject({
      shares: 100 * SH,
      unvestedShares: 100 * SH,
      nextVest: { date: "2090-02-01", shares: 100 * SH },
    });
  });

  test("an imported stock split of shares already held doubles the vests too", async () => {
    const { db, txn, position, holdings, brokerage, vti } = await setUp();
    // GnuCash imports opening shares and stock splits alike: a zero-cost change with no ratio.
    const imported = (date: string, shares: number) =>
      db.insert(investmentTxns)
        .values({
          householdId: db.select().from(users).get()!.householdId,
          accountId: brokerage.id,
          securityId: vti.id,
          date,
          action: "split",
          shares,
        })
        .run();
    imported("2026-01-02", 100 * SH);
    await txn({
      date: "2026-01-05",
      action: "buy",
      shares: 100 * SH,
      price: $(20),
      vesting: [{ date: "2090-02-01", shares: 100 * SH }],
    });
    imported("2026-03-01", 200 * SH); // 2 for 1
    expect(await position()).toMatchObject({
      shares: 400 * SH,
      unvestedShares: 200 * SH,
      nextVest: { date: "2090-02-01", shares: 200 * SH },
    });
    expect((await holdings()).vesting.map((v) => v.shares)).toEqual([200 * SH]);
  });

  test("a vest that a reverse split rounds to nothing is dropped", async () => {
    const { txn, position, holdings } = await setUp();
    await txn({
      date: "2026-01-05",
      action: "buy",
      shares: SH,
      price: $(20),
      vesting: [
        { date: "2090-02-01", shares: 1 },
        { date: "2091-02-01", shares: SH - 1 },
      ],
    });
    await txn({ date: "2026-03-01", action: "split", splitNew: 1, splitOld: 3 });
    const p = (await position())!;
    expect(p.nextVest?.date).toBe("2091-02-01");
    expect(p.unvestedShares).toBe(p.shares);
    expect((await holdings()).vesting.map((v) => v.date)).toEqual(["2091-02-01"]);
  });

  test("schedules are checked, kept on edits that leave them out, and cleared with []", async () => {
    const { c, brokerage, vti, txn, position } = await setUp();
    const base = { date: "2026-01-05", action: "buy", shares: 100 * SH, price: $(20) };
    const tooMany = [...schedule, { date: "2093-02-01", shares: SH }];
    expect((await txn({ ...base, vesting: tooMany }, 400)).error).toMatch(/more shares/);
    expect((await txn({ ...base, vesting: [{ date: "2025-12-31", shares: SH }] }, 400)).error).toMatch(/before/);
    expect((await txn({ ...base, action: "sell", vesting: schedule }, 400)).error).toMatch(/Only buys/);

    const buy = await txn({ ...base, vesting: [schedule[3], schedule[1]] });
    const put = (body: Record<string, unknown>) =>
      c.request("PUT", `/api/investments/transactions/${buy.id}`, {
        accountId: brokerage.id,
        securityId: vti.id,
        ...base,
        ...body,
      });
    const listed = async () => ((await c.get("/api/investments/transactions")).json as InvestmentTxn[])[0]!.vesting;
    expect((await listed()).map((v) => v.date)).toEqual(["2090-02-01", "2092-02-01"]); // sorted
    expect((await put({ notes: "kept" })).status).toBe(200);
    expect(await listed()).toHaveLength(2);
    expect((await put({ shares: 40 * SH })).status).toBe(400); // fewer shares than scheduled
    // Changing to an action that can't vest keeps nothing implicitly: the schedule must be cleared.
    const reinvest = await put({ action: "reinvest" });
    expect(reinvest.status).toBe(400);
    expect(reinvest.json.error).toMatch(/vesting schedule/);
    expect(await listed()).toHaveLength(2);
    expect((await put({ vesting: [] })).status).toBe(200);
    expect(await listed()).toEqual([]);
    expect((await position())!.unvestedShares).toBe(0);
  });

  test("shares moved in can vest, and deleting the transaction removes its schedule", async () => {
    const { c, txn, holdings } = await setUp();
    const grant = await txn({ date: "2026-01-05", action: "transfer_in", shares: 100 * SH, amount: 0, vesting: schedule });
    expect((await holdings()).vesting).toHaveLength(3);
    expect((await c.delete(`/api/investments/transactions/${grant.id}`)).status).toBe(200);
    expect((await holdings()).vesting).toEqual([]);
  });
});

test("another household can't see or touch our investments", async () => {
  const { app, db, brokerage, vti, txn } = await setUp();
  const buy = await txn({ date: "2026-01-05", action: "buy", shares: 1 * SH, price: $(100) });
  const other = createHousehold(db, "Neighbours");
  const user = db
    .insert(users)
    .values({ householdId: other.id, username: "n", displayName: "N", passwordHash: "x", role: "owner" })
    .returning()
    .get();
  const intruder = new Client(app);
  intruder.cookie = `${SESSION_COOKIE}=${createSession(db, user.id).token}`;

  expect((await intruder.get("/api/investments/securities")).json).toEqual([]);
  expect((await intruder.get("/api/investments/transactions")).json).toEqual([]);
  expect((await intruder.get("/api/investments/holdings")).json.accounts).toEqual([]);
  const body = {
    accountId: brokerage.id,
    securityId: vti.id,
    date: "2026-01-06",
    action: "buy",
    shares: SH,
    price: $(1),
  };
  expect((await intruder.post("/api/investments/transactions", body)).status).toBe(404);
  expect((await intruder.request("PUT", `/api/investments/transactions/${buy.id}`, body)).status).toBe(404);
  expect((await intruder.delete(`/api/investments/transactions/${buy.id}`)).status).toBe(404);
  expect(
    (await intruder.post(`/api/investments/securities/${vti.id}/prices`, { date: "2026-01-01", price: 1 })).status,
  ).toBe(404);
  expect((await intruder.get(`/api/investments/securities/${vti.id}/prices`)).status).toBe(404);
  expect((await intruder.patch(`/api/investments/securities/${vti.id}`, { name: "x" })).status).toBe(404);
});
