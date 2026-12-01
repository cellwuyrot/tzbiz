import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { verifyCsrf, jsonError } from "@/lib/security";
import { consumeRate } from "@/lib/rate-limit";
import { bankConfig, bankRequest, checkoutAvailable, receiptFor, safePaymentUrl, paymentUrlHost } from "@/lib/billing/tbank";
export const runtime = "nodejs";
export async function POST(r: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return jsonError("Войдите через TZ ID.", 401);
  if (!verifyCsrf(r)) return jsonError("Неверный CSRF-токен.", 403);
  const { id } = await params;
  const order = await prisma.businessOrder.findFirst({ where: { id, userId: user.id } });
  if (!order) return jsonError("Заказ не найден.", 404);
  if (!["AWAITING_INVOICE", "AWAITING_PAYMENT", "INTEGRATION_PENDING", "REQUESTED", "IN_REVIEW"].includes(order.status) || !checkoutAvailable(order.settlementMode, order.amountMinor, order.currency)) return jsonError("Для этого заказа онлайн-оплата недоступна.", 409);
  const rate = await consumeRate("checkout-user", user.id, 20, 900_000);
  if (!rate.allowed) return jsonError("Слишком много запросов. Попробуйте позже.", 429);
  // Never offer card checkout on top of a separately issued/manual invoice.
  if (await prisma.invoice.count({ where: { orderId: id, status: { notIn: ["CANCELLED", "EXPIRED"] } } })) return jsonError("Для заказа уже выставлен счёт. Оплатите его в разделе «Счета».", 409);
  const existing = await prisma.bankPayment.findUnique({ where: { activeKey: id } });
  if (existing) {
    const current = existing;
    if (current?.paymentUrl && ["NEW", "FORM_SHOWED"].includes(current.status)) {
      try { return NextResponse.json({ paymentUrl: safePaymentUrl(current.paymentUrl) }, { headers: { "Cache-Control": "private, no-store" } }); }
      catch { return jsonError("Ссылка на оплату требует проверки. Не платите повторно; обратитесь в поддержку.", 409); }
    }
    if (current?.paymentId && !current.paymentUrl && ["CREATING", "NEW", "FORM_SHOWED"].includes(current.status)) return jsonError("Банк создал платёж, но ссылка недоступна. Не платите повторно; обратитесь в поддержку.", 409);
    return jsonError(current?.status === "CONFIRMED" ? "Заказ уже оплачен." : "Платёж уже создан. Проверьте статус в кабинете; повторного списания не будет.", 409);
  }
  let config, receipt;
  let stage = "init";
  try {
    config = bankConfig();
    const settings = await prisma.commerceSettings.findUnique({ where: { id: "commerce" } });
    if (!settings?.approved) return jsonError("Продавец ещё не утвердил условия оплаты.", 503);
    const snapshot = JSON.parse(order.snapshot);
    receipt = config.receiptMode === "bank" ? receiptFor(order.title, order.amountMinor!, user.email, snapshot.plan?.productType || "SERVICE") : undefined;
  } catch (e) { return jsonError(e instanceof Error ? e.message : "Оплата не настроена.", 503); }
  let payment;
  try {
    payment = await prisma.$transaction(async tx => {
      const lock = await tx.businessOrder.updateMany({ where: { id, updatedAt: order.updatedAt }, data: { updatedAt: new Date() } });
      if (!lock.count) throw Error("Order changed");
      if (await tx.invoice.count({ where: { orderId: id, status: { not: "CANCELLED" } } })) throw Error("Invoice exists");
      return tx.bankPayment.create({ data: { orderId: id, activeKey: id, terminalKey: config.terminal, amountMinor: order.amountMinor! } });
    });
  } catch { return jsonError("Платёж уже создаётся. Обновите статус заказа.", 409); }
  try {
    const result = await bankRequest("Init", {
      Amount: payment.amountMinor, OrderId: payment.id, Description: order.title.slice(0, 140), PayType: "O",
      NotificationURL: `${config.origin}/api/payments/tbank/notify`,
      SuccessURL: `${config.origin}/account?section=orders&payment=return`,
      FailURL: `${config.origin}/account?section=orders&payment=failed`,
      DATA: { OperationInitiatorType: "0" }, ...(receipt ? { Receipt: receipt } : {}),
    });
    stage = "init_response";
    if (result.Success === false && result.ErrorCode !== undefined && String(result.ErrorCode) !== "0") {
      await prisma.bankPayment.updateMany({ where: { id: payment.id, status: "CREATING" }, data: { status: "REJECTED", activeKey: null, revision: { increment: 1 } } });
      return jsonError("Банк не создал платёж. Обратитесь в поддержку или повторите позже.", 502);
    }
    if (result.Success !== true || String(result.ErrorCode) !== "0" || (typeof result.PaymentId === "number" && !Number.isSafeInteger(result.PaymentId)) || !/^\d{1,30}$/.test(String(result.PaymentId)) || result.OrderId !== payment.id || Number(result.Amount) !== payment.amountMinor || result.TerminalKey !== config.terminal) throw Error("Invalid bank response");
    stage = "payment_url";
    let paymentUrl;
    try { paymentUrl = safePaymentUrl(result.PaymentURL); }
    catch {
      await prisma.bankPayment.updateMany({ where: { id: payment.id, status: "CREATING", revision: 1 }, data: { paymentId: String(result.PaymentId), revision: { increment: 1 } } });
      console.warn("[tbank] checkout URL requires review", { attemptId: payment.id, host: paymentUrlHost(result.PaymentURL) });
      return jsonError("Банк создал платёж, но ссылка требует проверки. Не платите повторно; обратитесь в поддержку.", 502);
    }
    stage = "save_init";
    const saved = await prisma.bankPayment.updateMany({ where: { id: payment.id, status: "CREATING", revision: 1 }, data: { paymentId: String(result.PaymentId), paymentUrl, status: "NEW", revision: { increment: 1 } } });
    if (!saved.count) {
      const early = await prisma.bankPayment.updateMany({ where: { id: payment.id, status: "CREATING", paymentId: String(result.PaymentId), paymentUrl: "" }, data: { status: "NEW", paymentUrl, revision: { increment: 1 } } });
      if (!early.count) await prisma.bankPayment.updateMany({ where: { id: payment.id, status: { in: ["NEW", "FORM_SHOWED"] }, paymentId: String(result.PaymentId), paymentUrl: "" }, data: { paymentUrl, revision: { increment: 1 } } });
      const current = await prisma.bankPayment.findUnique({ where: { id: payment.id } });
      if (!current || current.paymentId !== String(result.PaymentId) || current.paymentUrl !== paymentUrl || !["NEW", "FORM_SHOWED"].includes(current.status)) return jsonError("Состояние платежа изменилось. Проверьте статус в кабинете.", 409);
    }
    return NextResponse.json({ paymentUrl }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    console.warn("[tbank] checkout operation requires review", { attemptId: payment.id, stage });
    // Unknown result may already be a real bank payment. Never clear activeKey here.
    return jsonError("Ответ банка не получен. Новый платёж не создаётся во избежание двойной оплаты. Проверьте статус позже или обратитесь в поддержку.", 502);
  }
}
