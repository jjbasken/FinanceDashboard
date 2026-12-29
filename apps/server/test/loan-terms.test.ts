import { describe, expect, test } from "bun:test";
import { Client, owner, testApp } from "./helpers";

async function setUp() {
  const { app } = testApp();
  const c = new Client(app);
  await c.post("/api/auth/setup", owner);
  const account = async (body: unknown) => (await c.post("/api/accounts", body)).json;
  const loan = await account({ name: "Mortgage", type: "loan", startingBalance: -30_000_000 });
  return { app, c, account, loan };
}

const terms = { loanRate: 61_250, loanPayment: 182_283, loanCurrentPayment: 200_000 };

describe("loan terms", () => {
  test("start empty, save, and clear, without touching the balance", async () => {
    const { c, loan } = await setUp();
    expect(loan).toMatchObject({ loanRate: null, loanPayment: null, loanCurrentPayment: null });
    const saved = await c.patch(`/api/accounts/${loan.id}`, terms);
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ ...terms, balance: -30_000_000 });
    expect((await c.get("/api/accounts")).json[0]).toMatchObject(terms);

    // Other changes leave them alone.
    expect((await c.patch(`/api/accounts/${loan.id}`, { name: "House" })).json).toMatchObject(terms);
    expect((await c.patch(`/api/accounts/${loan.id}`, { loanCurrentPayment: null })).json).toMatchObject({
      ...terms,
      loanCurrentPayment: null,
    });
  });

  test("bad values are refused", async () => {
    const { c, loan } = await setUp();
    for (const bad of [
      { loanRate: -1 },
      { loanRate: 1_000_001 },
      { loanRate: 6.125 },
      { loanPayment: 0 },
      { loanPayment: -100 },
      { loanCurrentPayment: 0 },
    ]) {
      expect((await c.patch(`/api/accounts/${loan.id}`, bad)).status).toBe(400);
    }
    expect((await c.get("/api/accounts")).json[0]).toMatchObject({ loanRate: null, loanPayment: null });
  });

  test("only loans have them", async () => {
    const { c, account } = await setUp();
    const checking = await account({ name: "Checking", type: "checking" });
    expect((await c.patch(`/api/accounts/${checking.id}`, { loanRate: 50_000 })).status).toBe(400);
  });

  test("changing a loan to another type clears its terms, and changing back doesn't restore them", async () => {
    const { c, loan } = await setUp();
    const none = { loanRate: null, loanPayment: null, loanCurrentPayment: null };
    await c.patch(`/api/accounts/${loan.id}`, terms);
    expect((await c.patch(`/api/accounts/${loan.id}`, { type: "loan" })).json).toMatchObject(terms);
    expect((await c.patch(`/api/accounts/${loan.id}`, { type: "checking", loanRate: 1 })).status).toBe(400);
    expect((await c.patch(`/api/accounts/${loan.id}`, { type: "checking" })).json).toMatchObject(none);
    expect((await c.patch(`/api/accounts/${loan.id}`, { type: "loan" })).json).toMatchObject(none);
  });

  test("another member can't read or change a private loan's terms", async () => {
    const { app, c, account } = await setUp();
    const mine = await account({ name: "Student loan", type: "loan", private: true });
    await c.patch(`/api/accounts/${mine.id}`, terms);
    const invite = await c.post("/api/household/invites");
    const sam = new Client(app);
    await sam.post("/api/auth/accept-invite", {
      token: invite.json.token,
      displayName: "Sam",
      username: "sam",
      password: "another good password",
    });
    expect((await sam.get("/api/accounts")).json.map((a: { id: number }) => a.id)).not.toContain(mine.id);
    expect((await sam.patch(`/api/accounts/${mine.id}`, { loanRate: 1 })).status).toBe(404);
  });
});
