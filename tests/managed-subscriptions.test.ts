import { afterAll, beforeEach, it, expect, vi } from "vitest";
import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process";
vi.mock("@/lib/db", async () => { const { createRequire } = await import("node:module"); const dir = fs.mkdtempSync(path.join(process.cwd(), "data/services-test-")); const url = `file:${path.join(dir, "test.db")}`; const schema = fs.readFileSync("prisma/schema.sqlite.prisma", "utf8").replace(/provider\s*=\s*"prisma-client-js"/, `provider = "prisma-client-js"\n output = "${path.join(dir, "client")}"`); fs.writeFileSync(path.join(dir, "schema.prisma"), schema); fs.cpSync("prisma/migrations-sqlite", path.join(dir, "migrations"), { recursive: true }); for (const action of ["generate", "migrate"]) execFileSync(process.execPath, ["node_modules/prisma/build/index.js", action, ...(action === "migrate" ? ["deploy"] : []), "--schema", path.join(dir, "schema.prisma")], { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" }); const { PrismaClient } = createRequire(path.join(process.cwd(), "package.json"))(path.join(dir, "client")); process.env.MANAGED_TEST_DIR = dir; return { prisma: new PrismaClient({ datasourceUrl: url }) }; });
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail: vi.fn(async () => ({ accepted: ["customer@example.test"] })) })) } }));
vi.mock("@/lib/services/bridge", () => ({ serviceCatalog: vi.fn(), serviceHub: vi.fn() }));
vi.mock("@/lib/billing/tbank", async original => ({ ...await original<typeof import("@/lib/billing/tbank")>(), bankConfig: vi.fn(() => ({ terminal: "test-terminal", password: "synthetic", origin: "https://business.trioz.ru", receiptMode: "bank" })), bankRequest: vi.fn(), receiptFor: vi.fn(() => ({ Email: "customer@example.test" })) }));
import { prisma } from "@/lib/db"; import { serviceCatalog, serviceHub } from "@/lib/services/bridge"; import { bankRequest } from "@/lib/billing/tbank";
import { ensureTrustAccess, expireTrustAccess, queueServiceReminders } from "@/lib/services/trust";
import { periodEnd, recurringEnabled } from "@/lib/services/calendar"; import { createSubscription, startServicePayment, applyServicePayment, reconcileServiceCycle, stopSubscription, syncServiceAccess, purchasesEnabled } from "@/lib/services/subscriptions"; import { pollManualCompletion, runServiceJobs, sendServiceNotices } from "@/lib/services/worker"; import { sealTzData, openTzData } from "@/lib/tz-id/crypto";
let userId: string;
beforeEach(async () => { vi.clearAllMocks(); vi.stubEnv("SUBSCRIPTIONS_ENABLED", "1"); vi.stubEnv("SUBSCRIPTION_TERMS_APPROVED", "1"); vi.stubEnv("TBANK_RECURRENT_ENABLED", "1"); vi.stubEnv("TBANK_RECURRENT_BANK_APPROVED", "1"); vi.stubEnv("TZ_ID_TOKEN_KEY", Buffer.alloc(32, 7).toString("base64")); await prisma.serviceTrustGrant.deleteMany(); await prisma.serviceTrustPolicy.deleteMany(); await prisma.serviceNotice.deleteMany(); await prisma.serviceCycle.deleteMany(); await prisma.serviceSubscription.deleteMany(); const user = await prisma.user.upsert({ where: { email: "customer@example.test" }, create: { email: "customer@example.test", name: "Customer", passwordHash: "unused" }, update: {} }); userId = user.id; vi.mocked(serviceHub).mockResolvedValue({ ok: true, allowed: true }); vi.mocked(serviceCatalog).mockResolvedValue([]); });
afterAll(async () => { await prisma.$disconnect(); fs.rmSync(process.env.MANAGED_TEST_DIR!, { recursive: true, force: true }); vi.unstubAllEnvs(); });
async function sub(extra = {}) { return prisma.serviceSubscription.create({ data: { userId, tzSubject: "central-sub", serviceId: "service-1", title: "Premium", snapshot: JSON.stringify({ accessKind: "PREMIUM" }), amountMinor: 10000, months: 1, method: "RECURRING", autoRenew: true, allowCancel: true, consent: "explicit consent", requestKey: crypto.randomUUID(), requestHash: "hash", activeKey: `${userId}:service-1`, anchor: new Date(), ...extra } }); }
async function cycle(subscriptionId: string, extra = {}) { return prisma.serviceCycle.create({ data: { subscriptionId, cycleIndex: 0, periodEnd: new Date(Date.now() + 86400000), amountMinor: 10000, terminalKey: "test-terminal", paymentId: "123", paymentUrl: "https://securepay.tbank.ru/test", status: "NEW", ...extra } }); }
function notice(id: string, extra = {}) { return { OrderId: id, PaymentId: "123", TerminalKey: "test-terminal", Amount: 10000, Status: "CONFIRMED", Success: true, ...extra }; }
it.each([["2027-01-31T12:00:00Z", 1, 0, "2027-02-28T12:00:00.000Z"], ["2027-01-31T12:00:00Z", 1, 1, "2027-03-31T12:00:00.000Z"], ["2024-02-29T12:00:00Z", 12, 0, "2025-02-28T12:00:00.000Z"], ["2027-08-31T12:00:00Z", 6, 0, "2028-02-29T12:00:00.000Z"]])("keeps original calendar anchor %s", (anchor, months, index, result) => { expect(periodEnd(new Date(anchor), Number(months), Number(index)).toISOString()).toBe(result); });
it("defaults all purchase gates off", () => { vi.stubEnv("SUBSCRIPTIONS_ENABLED", "0"); vi.stubEnv("TBANK_RECURRENT_BANK_APPROVED", "0"); expect(purchasesEnabled()).toBe(false); expect(recurringEnabled()).toBe(false); });
it("activates once and encrypts the rebill credential", async () => { const s = await sub(), c = await cycle(s.id); await applyServicePayment(notice(c.id, { RebillId: "999" })); await applyServicePayment(notice(c.id, { RebillId: "999" })); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.paidIndex).toBe(0); expect(saved.syncVersion).toBe(1); expect(saved.status).toBe("ACTIVE"); expect(saved.rebillEncrypted).not.toContain("999"); expect(openTzData(saved.rebillEncrypted!)).toBe("999"); expect(await prisma.serviceNotice.count()).toBe(1); });
it.each([{ Amount: 9999 }, { TerminalKey: "other" }, { PaymentId: "555" }, { Success: false }])("rejects mismatched bank evidence %j", async extra => { const s = await sub(), c = await cycle(s.id); await expect(applyServicePayment(notice(c.id, extra))).rejects.toThrow(); expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("PENDING"); });
it("captures a late AUTHORIZED credential without extending confirmed access", async () => { const s = await sub(), c = await cycle(s.id); await applyServicePayment(notice(c.id)); await applyServicePayment(notice(c.id, { Status: "AUTHORIZED", RebillId: "888" })); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.syncVersion).toBe(1); expect(openTzData(saved.rebillEncrypted!)).toBe("888"); });
it("cancellation preserves paid access, ownership is enforced", async () => { const s = await sub(), c = await cycle(s.id); await applyServicePayment(notice(c.id)); await expect(stopSubscription(s.id, "other-user")).rejects.toThrow(); const before = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); const stopped = await stopSubscription(s.id, userId); expect(stopped.paidUntil).toEqual(before.paidUntil); expect(stopped.status).toBe("ACTIVE"); expect(stopped.autoRenew).toBe(false); });
it("a late confirmation cannot resurrect an immediately disabled service", async () => { const s = await sub({ status: "ACTIVE", paidIndex: 0, paidUntil: new Date(Date.now() + 86400000) }); const c = await cycle(s.id, { cycleIndex: 1 }); await stopSubscription(s.id, userId, true); await applyServicePayment(notice(c.id)); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.status).toBe("EXPIRED"); expect(saved.stopNow).toBe(true); expect(saved.paidUntil!.getTime()).toBeLessThanOrEqual(Date.now()); });
it("full refund revokes access and stale confirmation cannot undo it", async () => { const s = await sub(), c = await cycle(s.id); await applyServicePayment(notice(c.id)); await applyServicePayment(notice(c.id, { Status: "REFUNDED" })); await applyServicePayment(notice(c.id)); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.status).toBe("EXPIRED"); expect(saved.autoRenew).toBe(false); expect(saved.activeKey).toBeNull(); });
it("initial Init is recurrent and its durable key prevents duplicate creation", async () => { const s = await sub(); vi.mocked(bankRequest).mockImplementation(async (method, payload) => ({ Success: true, ErrorCode: "0", OrderId: payload.OrderId, Amount: 10000, TerminalKey: "test-terminal", PaymentId: "456", PaymentURL: "https://securepay.tbank.ru/test" })); const c = await startServicePayment(s); await startServicePayment(s); expect(c.status).toBe("NEW"); expect(bankRequest).toHaveBeenCalledTimes(1); expect(bankRequest).toHaveBeenCalledWith("Init", expect.objectContaining({ Recurrent: "Y", CustomerKey: userId, DATA: { OperationInitiatorType: "1" } })); });
it("unknown Init is locked and never blindly retried", async () => { const s = await sub(); vi.mocked(bankRequest).mockRejectedValue(Error("timeout")); expect((await startServicePayment(s)).status).toBe("CREATING"); await startServicePayment(s); expect(bankRequest).toHaveBeenCalledTimes(1); });
it("a lost Charge response never leads to a second Charge", async () => { const s = await sub({ paidIndex: 0, status: "EXPIRED", paidUntil: new Date(), rebillEncrypted: sealTzData("999") }); vi.mocked(bankRequest).mockImplementation(async (method, payload) => { if (method === "Charge") throw Error("response lost"); return { Success: true, ErrorCode: "0", OrderId: payload.OrderId, Amount: 10000, TerminalKey: "test-terminal", PaymentId: "456" }; }); expect((await startServicePayment(s, 1)).status).toBe("CHARGING"); await startServicePayment(s, 1); expect(vi.mocked(bankRequest).mock.calls.filter(c => c[0] === "Charge")).toHaveLength(1); expect(bankRequest).toHaveBeenCalledWith("Init", expect.objectContaining({ DATA: { OperationInitiatorType: "R" } })); });
it("cancellation before Charge prevents money movement", async () => { const s = await sub({ paidIndex: 0, status: "EXPIRED", paidUntil: new Date(), rebillEncrypted: sealTzData("999") }); vi.mocked(bankRequest).mockImplementation(async (method, payload) => { await stopSubscription(s.id, userId); return { Success: true, ErrorCode: "0", OrderId: payload.OrderId, Amount: 10000, TerminalKey: "test-terminal", PaymentId: "456" }; }); await startServicePayment(s, 1); expect(vi.mocked(bankRequest).mock.calls.some(c => c[0] === "Charge")).toBe(false); });
it("delivers versioned access through the outbox and retains pending work on outage", async () => { const s = await sub({ status: "ACTIVE", syncPending: true, syncVersion: 3, paidUntil: new Date(Date.now() + 86400000) }); vi.mocked(serviceHub).mockRejectedValueOnce(Error("outage")); await expect(syncServiceAccess(s)).rejects.toThrow(); expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).syncPending).toBe(true); await syncServiceAccess(s); expect(serviceHub).toHaveBeenLastCalledWith(expect.objectContaining({ version: 3, expectedAccessKind: "PREMIUM", subject: "central-sub" })); expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).syncPending).toBe(false); });
it("keeps a newer access change pending when an older delivery completes", async () => { const s = await sub({ status: "ACTIVE", syncPending: true, syncVersion: 3, paidUntil: new Date(Date.now() + 86400000) }); vi.mocked(serviceHub).mockImplementationOnce(async () => { await prisma.serviceSubscription.update({ where: { id: s.id }, data: { syncVersion: 4 } }); return { ok: true }; }); await syncServiceAccess(s); expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).syncPending).toBe(true); });

const published = { id: "service-1", clientId: "business", title: "Premium", description: "Premium access", prices: '{"1":10000,"3":27000}', methods: '["ONE_TIME","RECURRING","INVOICE"]', accessKind: "PREMIUM", allowCancel: true, published: true, revision: 2 };
async function setupPurchase() { await prisma.tzIdentityLink.upsert({ where: { userId }, create: { userId, issuer: "https://id.trioz.ru", subject: "central-sub" }, update: {} }); await prisma.commerceSettings.upsert({ where: { id: "commerce" }, create: { id: "commerce", approved: true }, update: { approved: true } }); vi.mocked(serviceCatalog).mockResolvedValue([published]); return { serviceId: published.id, revision: 2, months: 1, method: "RECURRING", requestKey: crypto.randomUUID(), recurringConsent: true, agreementAccepted: true, legalVersions: { agreement: "version-1", offer: "version-2", privacy: "version-1" } }; }
it("freezes server prices and legal versions, reuses exactly the same request", async () => { const input = await setupPurchase(); const a = await createSubscription({ id: userId, email: "customer@example.test" }, input); const b = await createSubscription({ id: userId, email: "customer@example.test" }, input); expect(a.id).toBe(b.id); expect(a.amountMinor).toBe(10000); expect(JSON.parse(a.consent).legalVersions).toEqual(input.legalVersions); await expect(createSubscription({ id: userId, email: "customer@example.test" }, { ...input, months: 3 })).rejects.toThrow("Ключ"); });
it("rejects stale prices and missing separate recurring consent", async () => { const input = await setupPurchase(); await expect(createSubscription({ id: userId, email: "customer@example.test" }, { ...input, revision: 1 })).rejects.toThrow("изменились"); await expect(createSubscription({ id: userId, email: "customer@example.test" }, { ...input, recurringConsent: false })).rejects.toThrow("согласия"); expect(await prisma.serviceSubscription.count()).toBe(0); });
it("never sends a payment for a blocked central account", async () => { const s = await sub(); vi.mocked(serviceHub).mockResolvedValue({ allowed: false }); await expect(startServicePayment(s)).rejects.toThrow("недоступен"); expect(bankRequest).not.toHaveBeenCalled(); });
it("a definite Init refusal frees an unpaid application, an ambiguous attempt does not", async () => { const s = await sub(); vi.mocked(bankRequest).mockResolvedValue({ Success: false, ErrorCode: "7" }); await startServicePayment(s); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.status).toBe("CANCELED"); expect(saved.activeKey).toBeNull(); });
it("an unpaid application can be cancelled but not while its bank result is unknown", async () => { const s = await sub({ autoRenew: false }); expect((await stopSubscription(s.id, userId)).activeKey).toBeNull(); await prisma.serviceSubscription.delete({ where: { id: s.id } }); const pending = await sub({ autoRenew: false }); await cycle(pending.id, { paymentId: null, status: "CREATING" }); const stopped = await stopSubscription(pending.id, userId); expect(stopped.activeKey).not.toBeNull(); expect(stopped.status).toBe("PENDING"); });
it("expires access even with all charging switches off", async () => { vi.stubEnv("SUBSCRIPTIONS_ENABLED", "0"); vi.stubEnv("TBANK_RECURRENT_ENABLED", "0"); const s = await sub({ status: "ACTIVE", autoRenew: false, paidUntil: new Date(Date.now() - 1000), paidIndex: 0 }); await runServiceJobs(); const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(saved.status).toBe("EXPIRED"); expect(saved.activeKey).toBeNull(); expect(saved.syncPending).toBe(false); expect(serviceHub).toHaveBeenCalledWith(expect.objectContaining({ action: "fulfill", status: "EXPIRED" })); expect(bankRequest).not.toHaveBeenCalled(); });

it("mails manual completion only after the executor actually confirms it",async()=>{const s=await sub({snapshot:JSON.stringify({accessKind:"MANUAL"}),status:"ACTIVE",paidIndex:0,syncVersion:1,paidUntil:new Date(Date.now()+86400000)});vi.mocked(serviceHub).mockResolvedValue({connections:[{externalId:s.id,version:1,status:"PENDING",manualState:"ACTIVATION_PENDING"}]});await pollManualCompletion();expect(await prisma.serviceNotice.count()).toBe(0);vi.mocked(serviceHub).mockResolvedValue({connections:[{externalId:s.id,version:1,status:"ACTIVE",manualState:"DONE"}]});await pollManualCompletion();await pollManualCompletion();expect(await prisma.serviceNotice.count()).toBe(1);expect((await prisma.serviceNotice.findFirstOrThrow()).text).toContain("фактическое подключение");});

it.each(["VPN", "PREMIUM"])("a 200 RUB %s purchase activates only after confirmation and syncs the same TZ ID subject", async kind => {
  const input = await setupPurchase();
  vi.mocked(serviceCatalog).mockResolvedValue([{ ...published, title: kind === "VPN" ? "Надёжное соединение" : "Premium", accessKind: kind, prices: '{"1":20000}', methods: '["ONE_TIME"]' }]);
  const purchase = await createSubscription({ id: userId, email: "customer@example.test" }, { ...input, method: "ONE_TIME", recurringConsent: false });
  expect(purchase.amountMinor).toBe(20000);
  expect(JSON.parse(purchase.snapshot).accessKind).toBe(kind);
  const c = await cycle(purchase.id, { amountMinor: 20000 });
  await applyServicePayment(notice(c.id, { Amount: 20000, Status: "AUTHORIZED" }));
  expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: purchase.id } })).status).toBe("PENDING");
  await applyServicePayment(notice(c.id, { Amount: 20000 }));
  await applyServicePayment(notice(c.id, { Amount: 20000 }));
  const paid = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: purchase.id } });
  expect(paid).toMatchObject({ status: "ACTIVE", paidIndex: 0, syncVersion: 1, syncPending: true });
  expect(paid.paidUntil!.getTime()).toBeGreaterThan(Date.now());
  await syncServiceAccess(paid);
  expect(serviceHub).toHaveBeenLastCalledWith(expect.objectContaining({ action: "fulfill", subject: "central-sub", serviceId: published.id, externalId: purchase.id, expectedAccessKind: kind, status: "ACTIVE", paidUntil: paid.paidUntil!.toISOString() }));
  expect(await prisma.serviceNotice.count({ where: { subscriptionId: purchase.id, id: { endsWith: ":paid" } } })).toBe(1);
  expect(await prisma.serviceNotice.count({ where: { subscriptionId: purchase.id } })).toBe(3);
});
it.each(["REJECTED", "AUTH_FAIL", "CANCELED", "DEADLINE_EXPIRED"])("a failed 200 RUB VPN payment (%s) grants nothing and enqueues one customer notice", async status => {
  const s = await sub({ title: "Надёжное соединение", amountMinor: 20000, snapshot: JSON.stringify({ accessKind: "VPN" }), method: "ONE_TIME", autoRenew: false });
  const c = await cycle(s.id, { amountMinor: 20000 });
  const failure = notice(c.id, { Amount: 20000, Status: status, Success: false });
  await applyServicePayment(failure); await applyServicePayment(failure);
  const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(saved).toMatchObject({ status: "EXPIRED", paidUntil: null, paidIndex: -1, syncPending: false, autoRenew: false });
  await syncServiceAccess(saved);
  expect(serviceHub).not.toHaveBeenCalled();
  const notices = await prisma.serviceNotice.findMany({ where: { subscriptionId: s.id } });
  expect(notices).toHaveLength(1); expect(notices[0].text).toContain("не подтверждён");
});
it("a failed renewal preserves an existing paid period and sends a failure notice", async () => {
  const until = new Date(Date.now() + 86400000);
  const s = await sub({ status: "ACTIVE", paidUntil: until, paidIndex: 0 });
  const c = await cycle(s.id, { cycleIndex: 1 });
  await applyServicePayment(notice(c.id, { Status: "REJECTED", Success: false }));
  const saved = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(saved.status).toBe("ACTIVE"); expect(saved.paidUntil).toEqual(until);
  expect(saved.autoRenew).toBe(false); expect(await prisma.serviceNotice.count()).toBe(1);
});
it("a definite Init refusal also enqueues the missing customer failure notice", async () => {
  const s = await sub(); vi.mocked(bankRequest).mockResolvedValue({ Success: false, ErrorCode: "7" });
  const c = await startServicePayment(s); expect(c.status).toBe("REJECTED");
  expect(await prisma.serviceNotice.findUnique({ where: { id: `${c.id}:failed` } })).toMatchObject({ status: "PENDING", subscriptionId: s.id, text: expect.stringContaining("Банк отказал") });
});

it("grants 24h trust only after durable bank Init, without marking any period paid", async () => {
  const s = await sub({ method: "ONE_TIME", autoRenew: false, snapshot: '{"accessKind":"VPN"}' });
  vi.mocked(bankRequest).mockImplementation(async (_method, payload) => ({ Success: true, ErrorCode: "0", OrderId: payload.OrderId, Amount: 10000, TerminalKey: "test-terminal", PaymentId: "456", PaymentURL: "https://pay.tbank.ru/test" }));
  await startServicePayment(s);
  const live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(live.status).toBe("TRUSTED"); expect(live.paidUntil).toBeNull(); expect(live.paidIndex).toBe(-1);
  expect(live.trustUntil!.getTime() - Date.now()).toBeGreaterThan(23.9 * 3600000);
  expect(serviceHub).toHaveBeenCalledWith(expect.objectContaining({ action: "fulfill", accessSource: "TRUST", status: "ACTIVE" }));
  expect((await prisma.serviceCycle.findFirstOrThrow()).status).toBe("NEW");
  await startServicePayment(s); expect(await prisma.serviceTrustGrant.count()).toBe(1); expect(bankRequest).toHaveBeenCalledTimes(1);
});
it.each(["CREATING", "REJECTED", "CONFIRMED"])("does not grant initial trust for payment state %s", async status => {
  const s = await sub(); await cycle(s.id, { status, paymentId: status === "CREATING" ? null : "123" });
  expect(await ensureTrustAccess(s.id)).toBe(false); expect(await prisma.serviceTrustGrant.count()).toBe(0);
});
it("does not grant trust for a manual service or invoice or abandoned order", async () => {
  let s = await sub({ snapshot: '{"accessKind":"MANUAL"}' }); await cycle(s.id); expect(await ensureTrustAccess(s.id)).toBe(false);
  await prisma.serviceCycle.deleteMany(); await prisma.serviceSubscription.deleteMany(); s = await sub({ method: "INVOICE" }); await cycle(s.id); expect(await ensureTrustAccess(s.id)).toBe(false);
  await prisma.serviceCycle.deleteMany(); await prisma.serviceSubscription.deleteMany(); s = await sub(); await cycle(s.id, { createdAt: new Date(Date.now() - 3600000) }); expect(await ensureTrustAccess(s.id)).toBe(false);
});
it("honors a configured duration and disabling trust affects new grants only", async () => {
  await prisma.serviceTrustPolicy.create({ data: { id: "services", hours: 3 } }); const s = await sub(); await cycle(s.id);
  expect(await ensureTrustAccess(s.id)).toBe(true); let live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); const until = live.trustUntil;
  expect(until!.getTime() - Date.now()).toBeLessThanOrEqual(3 * 3600000);
  await prisma.serviceTrustPolicy.update({ where: { id: "services" }, data: { hours: 0 } }); expect(await ensureTrustAccess(s.id)).toBe(false);
  live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } }); expect(live.trustUntil).toEqual(until);
});
it("an expired credit is revoked without fake cancellation or a second payment and late confirmation still works", async () => {
  const s = await sub(); const c = await cycle(s.id); await ensureTrustAccess(s.id);
  await prisma.serviceSubscription.update({ where: { id: s.id }, data: { trustUntil: new Date(Date.now() - 1000) } }); await expireTrustAccess();
  let live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(live.status).toBe("PENDING"); expect(live.syncPending).toBe(true); expect((await prisma.serviceCycle.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("NEW");
  await syncServiceAccess(live); expect(serviceHub).toHaveBeenLastCalledWith(expect.objectContaining({ status: "EXPIRED", accessSource: "TRUST" })); expect(bankRequest).not.toHaveBeenCalled();
  expect(await ensureTrustAccess(s.id)).toBe(false);
  await applyServicePayment(notice(c.id)); live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(live.status).toBe("ACTIVE"); expect(live.trustUntil).toBeNull(); expect(live.paidUntil!.getTime()).toBeGreaterThan(Date.now() + 27 * 86400000);
  await syncServiceAccess(live); expect(serviceHub).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ACTIVE", accessSource: "PAID" }));
});
it.each(["REJECTED", "CANCELED", "AUTH_FAIL", "DEADLINE_EXPIRED", "REVERSED"])("bank %s withdraws only the credit through a versioned outbox", async status => {
  const s = await sub(); const c = await cycle(s.id); await ensureTrustAccess(s.id); const before = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  await applyServicePayment(notice(c.id, { Status: status, Success: false })); const live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  expect(live.status).toBe("EXPIRED"); expect(live.paidIndex).toBe(-1); expect(live.syncVersion).toBe(before.syncVersion + 1); expect(live.syncPending).toBe(true);
  await syncServiceAccess(live); expect(serviceHub).toHaveBeenLastCalledWith(expect.objectContaining({ status: "EXPIRED" }));
  expect(await prisma.serviceNotice.count({ where: { id: `${c.id}:failed` } })).toBe(1); expect(bankRequest).not.toHaveBeenCalled();
});
it("prevents repeated free windows on a new checkout for the same central customer and service", async () => {
  const s = await sub(); const c = await cycle(s.id); expect(await ensureTrustAccess(s.id)).toBe(true);
  await applyServicePayment(notice(c.id, { Status: "CANCELED", Success: false })); const next = await sub(); await cycle(next.id, { paymentId: "456" });
  expect(await ensureTrustAccess(next.id)).toBe(false); expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: next.id } })).status).toBe("PENDING");
});
it("mail reminders and provisional activation are queued once and never claim payment success", async () => {
  const s = await sub(); await cycle(s.id); await ensureTrustAccess(s.id);
  const old = new Date(Date.now() - 23 * 3600000), until = new Date(Date.now() + 3600000);
  await prisma.serviceTrustGrant.update({ where: { subscriptionId: s.id }, data: { createdAt: old, until } });
  await prisma.serviceSubscription.update({ where: { id: s.id }, data: { trustUntil: until } });
  await queueServiceReminders(); await queueServiceReminders();
  expect(await prisma.serviceNotice.count({ where: { id: `${s.id}:trust-reminder` } })).toBe(1);
  expect((await prisma.serviceNotice.findUniqueOrThrow({ where: { id: `${s.id}:trust-started` } })).text).toContain("оплата ещё не подтверждена");
});
it("keeps failed access delivery pending for retry without another Init or Charge", async () => {
  const s = await sub(); await cycle(s.id); await ensureTrustAccess(s.id); const live = await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } });
  vi.mocked(serviceHub).mockRejectedValueOnce(Error("offline")); await expect(syncServiceAccess(live)).rejects.toThrow();
  expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).syncPending).toBe(true); expect(bankRequest).not.toHaveBeenCalled();
});
it("queues a purchase email even if the new checkout is not eligible for credit", async () => {
  const input = await setupPurchase(); const first = await createSubscription({ id: userId, email: "customer@example.test" }, input);
  const again = await createSubscription({ id: userId, email: "customer@example.test" }, input);
  expect(first.id).toBe(again.id); expect(await prisma.serviceNotice.count({ where: { id: `${first.id}:order-created` } })).toBe(1);
  expect((await prisma.serviceNotice.findFirstOrThrow()).text).toContain("не подтверждение оплаты");
});
it("queues one reminder for an ordinary unpaid checkout without granting credit", async () => {
  const s = await sub({ createdAt: new Date(Date.now() - 2 * 86400000) }); await queueServiceReminders(); await queueServiceReminders();
  expect(await prisma.serviceNotice.count({ where: { id: `${s.id}:pending-reminder` } })).toBe(1);
  expect((await prisma.serviceSubscription.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("PENDING");
});
it("delivers service notices to the registered Business account email, not to a checkout field", async () => {
  vi.stubEnv("SMTP_HOST", "smtp.example.invalid"); vi.stubEnv("SMTP_USER", "union@business.trioz.ru"); vi.stubEnv("SMTP_PASS", "synthetic-password");
  vi.stubEnv("EMAIL_FROM", "union@business.trioz.ru"); vi.stubEnv("EMAIL_REPLY_TO", "union@business.trioz.ru");
  const s = await sub(); await prisma.serviceNotice.create({ data: { id: "mail-proof", subscriptionId: s.id, text: "Подписка подключена вручную: пример очереди" } });
  await sendServiceNotices(); expect((await prisma.serviceNotice.findUniqueOrThrow({ where: { id: "mail-proof" } })).status).toBe("SENT");
  const nodemailer = (await import("nodemailer")).default;
  const transport = vi.mocked(nodemailer.createTransport).mock.results[0].value;
  expect(vi.mocked(transport.sendMail).mock.calls[0][0]).toMatchObject({ to: "customer@example.test", from: "union@business.trioz.ru" });
});

it("suppresses queued unpaid reminders and credit emails after a later payment confirmation", async () => {
  const s = await sub({ status: "ACTIVE", paidIndex: 0, paidUntil: new Date(Date.now()+86400000), syncVersion: 2 });
  const suffixes = ["trust-started", "trust-reminder", "trust-ended", "pending-reminder", "access:1"];
  for (const suffix of suffixes) await prisma.serviceNotice.create({ data: { id: `${s.id}:${suffix}`, subscriptionId: s.id, text: "obsolete" } });
  await sendServiceNotices();
  expect(await prisma.serviceNotice.count({ where: { status: "SKIPPED" } })).toBe(5);
  expect((await import("nodemailer")).default.createTransport).not.toHaveBeenCalled();
});
it("does not send an obsolete paid-period reminder after a renewal or cancellation", async () => {
  const s = await sub({ status: "ACTIVE", paidIndex: 1, paidUntil: new Date(Date.now()+86400000), stopRequested: true });
  for (const i of [0,1]) await prisma.serviceNotice.create({ data: { id: `${s.id}:period-reminder:${i}`, subscriptionId: s.id, text: "obsolete" } });
  await sendServiceNotices(); expect(await prisma.serviceNotice.count({ where: { status: "SKIPPED" } })).toBe(2);
  expect((await import("nodemailer")).default.createTransport).not.toHaveBeenCalled();
});
it("still sends a current provisional reminder to the registered account", async () => {
  vi.stubEnv("SMTP_HOST", "smtp.example.invalid"); vi.stubEnv("SMTP_USER", "union@business.trioz.ru"); vi.stubEnv("SMTP_PASS", "synthetic-password");
  const s = await sub({ status: "TRUSTED", trustUntil: new Date(Date.now()+3600000) });
  await prisma.serviceNotice.create({ data: { id: `${s.id}:trust-reminder`, subscriptionId: s.id, text: "Оплата ещё не подтверждена" } });
  await sendServiceNotices(); expect((await prisma.serviceNotice.findUniqueOrThrow({ where: { id: `${s.id}:trust-reminder` } })).status).toBe("SENT");
});

it('retains the bank ID but never stores or opens an unapproved URL', async () => {
  const s = await sub();
  const logger = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(bankRequest).mockImplementation(async (_method, payload) => ({ Success: true, ErrorCode: '0', OrderId: payload.OrderId, Amount: 10000, TerminalKey: 'test-terminal', PaymentId: '456', PaymentURL: 'https://unapproved.example/private-test-token' }));
  const first = await startServicePayment(s);
  expect(first).toMatchObject({ status: 'CREATING', paymentId: '456', paymentUrl: '' });
  await startServicePayment(s);
  expect(bankRequest).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(logger.mock.calls)).not.toContain('private-test-token');
  expect(JSON.stringify(logger.mock.calls)).toContain('unapproved.example');
  logger.mockRestore();
});
it('keeps the valid Init URL when a signed NEW notification wins the race', async () => {
  const s = await sub();
  vi.mocked(bankRequest).mockImplementation(async (_method, payload) => {
    await applyServicePayment({ OrderId: payload.OrderId, PaymentId: '456', TerminalKey: 'test-terminal', Amount: 10000, Status: 'NEW', Success: true });
    return { Success: true, ErrorCode: '0', OrderId: payload.OrderId, Amount: 10000, TerminalKey: 'test-terminal', PaymentId: '456', PaymentURL: 'https://pay.linksecurepayment.com/test' };
  });
  expect(await startServicePayment(s)).toMatchObject({ status: 'NEW', paymentId: '456', paymentUrl: 'https://pay.linksecurepayment.com/test' });
  expect(bankRequest).toHaveBeenCalledTimes(1);
});
it('recovers the bank ID of a lost Init via read-only requests, without a second Init', async () => {
  const s = await sub(); const c = await cycle(s.id, { status: 'CREATING', paymentId: null, paymentUrl: '' });
  vi.mocked(bankRequest).mockImplementation(async method => method === 'CheckOrder'
    ? { Success: true, ErrorCode: '0', OrderId: c.id, TerminalKey: 'test-terminal', Payments: [{ PaymentId: '456', Status: 'NEW' }] }
    : { Success: true, ErrorCode: '0', OrderId: c.id, TerminalKey: 'test-terminal', Amount: 10000, PaymentId: '456', Status: 'NEW' });
  await reconcileServiceCycle(c.id);
  expect(await prisma.serviceCycle.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ status: 'CREATING', paymentId: '456', paymentUrl: '' });
  expect(vi.mocked(bankRequest).mock.calls.map(c => c[0])).toEqual(['CheckOrder', 'GetState']);
  expect(await ensureTrustAccess(s.id)).toBe(false);
});
it('does not recover an ambiguous order with multiple bank payments', async () => {
  const s = await sub(); const c = await cycle(s.id, { status: 'CREATING', paymentId: null, paymentUrl: '' });
  vi.mocked(bankRequest).mockResolvedValue({ Success: true, ErrorCode: '0', OrderId: c.id, TerminalKey: 'test-terminal', Payments: [{ PaymentId: '456' }, { PaymentId: '789' }] });
  await expect(reconcileServiceCycle(c.id)).rejects.toThrow();
  expect((await prisma.serviceCycle.findUniqueOrThrow({ where: { id: c.id } })).paymentId).toBeNull();
  expect(bankRequest).toHaveBeenCalledTimes(1);
});
it('rejects a missing or unapproved stored URL before granting trust access', async () => {
  const s = await sub(); const c = await cycle(s.id, { paymentUrl: '' });
  expect(await ensureTrustAccess(s.id)).toBe(false);
  await prisma.serviceCycle.update({ where: { id: c.id }, data: { paymentUrl: 'https://unapproved.example/test' } });
  expect(await ensureTrustAccess(s.id)).toBe(false);
});
it('does not lose the safe URL when FORM_SHOWED arrives first', async () => {
  const s = await sub();
  vi.mocked(bankRequest).mockImplementation(async (_method, payload) => {
    await applyServicePayment({ OrderId: payload.OrderId, PaymentId: '456', TerminalKey: 'test-terminal', Amount: 10000, Status: 'FORM_SHOWED', Success: true });
    return { Success: true, ErrorCode: '0', OrderId: payload.OrderId, Amount: 10000, TerminalKey: 'test-terminal', PaymentId: '456', PaymentURL: 'https://pay.linksecurepayment.com/test' };
  });
  expect(await startServicePayment(s)).toMatchObject({ status: 'FORM_SHOWED', paymentId: '456', paymentUrl: 'https://pay.linksecurepayment.com/test' });
});
it('rejects mismatched GetState while recovering a lost bank ID', async () => {
  const s = await sub(); const c = await cycle(s.id, { status: 'CREATING', paymentId: null, paymentUrl: '' });
  vi.mocked(bankRequest).mockImplementation(async method => method === 'CheckOrder'
    ? { Success: true, ErrorCode: '0', OrderId: c.id, TerminalKey: 'test-terminal', Payments: [{ PaymentId: '456' }] }
    : { Success: true, ErrorCode: '0', OrderId: c.id, TerminalKey: 'test-terminal', Amount: 999, PaymentId: '456', Status: 'NEW' });
  await expect(reconcileServiceCycle(c.id)).rejects.toThrow();
  expect((await prisma.serviceCycle.findUniqueOrThrow({ where: { id: c.id } })).paymentId).toBeNull();
});
