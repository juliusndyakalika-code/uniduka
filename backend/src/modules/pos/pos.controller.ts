import { Response } from 'express';
import { AuthRequest } from '../../types';
import { Prisma } from '@prisma/client';
import { prisma } from '../../core/prisma';
import { io } from '../../app';
import * as R from '../../utils/response';
import * as tz from '../../utils/tz';
import { logger } from '../../utils/logger';

const shop = (req: AuthRequest) => req.user!.shopId!;

/** How far back an owner may record a forgotten sale. */
const MAX_BACKDATE_DAYS = 7;

function receiptNo() { return `RCP-${Date.now()}-${Math.random().toString(36).slice(2,6).toUpperCase()}`; }

/** The shop's IANA timezone, used to resolve calendar-date filters. */
async function shopTimezone(shopId: string): Promise<string> {
  const s = await prisma.shop.findUnique({ where: { id: shopId }, select: { timezone: true } });
  return s?.timezone || tz.DEFAULT_TZ;
}

export async function createTransaction(req: AuthRequest, res: Response) {
  const { items, payments, customerId, customerName: rawCustomerName, registerId, tableNo, coverCount, rxRef, tabId, note, discountAmount = 0, customerTin, saleDate } = req.body;

  if (!items?.length || !payments?.length) return R.badRequest(res, 'items and payments are required');

  // ── Recording a past day's sale ──────────────────────────────────────────
  // An owner who forgot to enter yesterday's sales can record them against
  // that day. Owner only, at most a week back, never ahead, and always marked:
  // createdAt is the day the sale counts for, enteredAt the real moment it
  // was typed. Backdating is also how sales get moved between days, so it is
  // never silent.
  let backdatedTo: Date | null = null;
  if (saleDate) {
    const zone = await shopTimezone(shop(req));
    const today = tz.ymdInTz(new Date(), zone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(saleDate))) return R.badRequest(res, 'Sale date must be a date');
    if (saleDate !== today) {
      if (req.user!.role !== 'ACCOUNT_OWNER') return R.forbidden(res, 'Only the owner can record a sale for an earlier day.');
      if (saleDate > today) return R.badRequest(res, 'A sale cannot be dated in the future.');
      const dayStart = tz.startOfDateString(saleDate, zone);
      const todayStart = tz.startOfDateString(today, zone);
      const daysBack = Math.round((todayStart.getTime() - dayStart.getTime()) / 86_400_000);
      if (daysBack > MAX_BACKDATE_DAYS) {
        return R.badRequest(res, `Sales can be recorded up to ${MAX_BACKDATE_DAYS} days back.`);
      }
      // Same time of day as now, on that date, so the sale sits inside it.
      backdatedTo = new Date(dayStart.getTime() + (Date.now() - todayStart.getTime()));
    }
  }

  // Calculate totals
  let subtotal = 0;
  // Typed from Prisma's own input rather than by hand: the sale is built inside
  // a $transaction closure now, and an inferred any[] stops being inferable
  // across that boundary.
  const txItems: Prisma.TransactionItemUncheckedCreateWithoutTransactionInput[] = [];
  for (const item of items) {
    const product = await prisma.product.findFirst({ where: { id: item.productId, shopId: shop(req) }, include: { taxRule: true } });
    if (!product) return R.badRequest(res, `Product ${item.productId} not found`);
    const lineTotal = item.unitPrice * item.quantity * (1 - (item.discountPct || 0) / 100);
    const taxAmt = product.taxRule ? lineTotal * (product.taxRule.rate / 100) : 0;
    subtotal += lineTotal;
    txItems.push({ productId: item.productId, name: product.name, quantity: item.quantity, unitLabel: item.unitLabel || 'ea', unitPrice: item.unitPrice, discountPct: item.discountPct || 0, taxAmount: taxAmt, lineTotal, modifiers: item.modifiers, notes: item.notes });
  }
  const taxAmount = txItems.reduce((s, i) => s + (i.taxAmount ?? 0), 0);
  const total = subtotal - discountAmount + taxAmount;

  // ── Payment validation (supports split tenders + partial/deposit on credit) ──
  // A sale may carry several tenders (e.g. cash + mobile money). A remaining
  // balance is booked as credit via a DEBIT marker line (amount 0); outstanding
  // is later derived as total − sum(non-DEBIT amounts), matching the debts flow.
  const EPS = 0.5; // TZS tolerance for float math
  const paidTenders = (payments as { method: string; amount: number }[]).filter(p => p.method !== 'DEBIT');
  const paidNonDebit = paidTenders.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const nonCashPaid  = paidTenders.filter(p => p.method !== 'CASH').reduce((s, p) => s + (Number(p.amount) || 0), 0);

  if (nonCashPaid > total + EPS) {
    return R.badRequest(res, 'Card / mobile payments exceed the sale total. Only cash may be over-tendered (for change).');
  }

  const isPartial = paidNonDebit < total - EPS;
  const paymentsToSave = [...(payments as { method: string; amount: number; reference?: string; providerName?: string }[])];
  if (isPartial) {
    if (!customerId) {
      return R.badRequest(res, 'A customer is required when a balance remains on credit.');
    }
    // Ensure a DEBIT marker so the outstanding balance surfaces on the debts page
    if (!paymentsToSave.some(p => p.method === 'DEBIT')) {
      paymentsToSave.push({ method: 'DEBIT', amount: 0 });
    }
  }

  // One transaction for the whole sale.
  //
  // These are five writes that only make sense together: the sale, a stock
  // movement per line, the inventory decrements behind it, and the customer's
  // running total. Run loose, a failure part-way leaves the shop with stock
  // gone and no sale recorded, or a sale whose stock never moved — and the
  // difference only surfaces weeks later during a stock count, with nothing to
  // explain it. Either everything lands or nothing does.
  const tx = await prisma.$transaction(async (db) => {
    const sale = await db.transaction.create({
      data: {
        shopId: shop(req), cashierId: req.user!.sub, customerId, tableNo, coverCount,
        // A past day's sale is not part of today's till session.
        registerId: backdatedTo ? undefined : registerId,
        rxRef, tabId, note,
        ...(backdatedTo && { createdAt: backdatedTo, enteredAt: new Date() }),
        customerName: rawCustomerName?.trim() || undefined,
        customerTin:  customerTin || undefined,
        subtotal, discountAmount, taxAmount, total,
        receiptNo: receiptNo(), status: 'COMPLETED', type: 'SALE',
        items: { create: txItems },
        payments: { create: paymentsToSave.map((p: { method: string; amount: number; reference?: string; providerName?: string }) => ({
          method: p.method as never, amount: p.amount, reference: p.reference, providerName: p.providerName,
          // Money taken that day, not today: the Debts page lists each payment's date.
          ...(backdatedTo && { createdAt: backdatedTo }),
        })) },
      },
      include: { items: true, payments: true, customer: true },
    });

    // Deduct stock — FIFO across inventory rows so multi-row products
    // don't get decremented once per row (which caused negative stock).
    for (const item of txItems) {
      let remaining = item.quantity;
      const rows = await db.inventoryItem.findMany({
        where: { shopId: shop(req), productId: item.productId },
        orderBy: { createdAt: 'asc' },
      });
      // Which rows the stock came from, so a void or refund can put it back
      // into the same rows.
      const taken = new Map<string, number>();
      for (const row of rows) {
        if (remaining <= 0) break;
        // A row already at or below zero has nothing to give. Taking a
        // negative amount from it would add stock and grow what is left.
        if (row.quantity <= 0) continue;
        const take = Math.min(row.quantity, remaining);
        await db.inventoryItem.update({ where: { id: row.id }, data: { quantity: { decrement: take } } });
        taken.set(row.id, (taken.get(row.id) ?? 0) + take);
        remaining -= take;
      }
      // Allow oversell: deduct any leftover from the first row (goes negative)
      if (remaining > 0 && rows.length > 0) {
        await db.inventoryItem.update({ where: { id: rows[0].id }, data: { quantity: { decrement: remaining } } });
        taken.set(rows[0].id, (taken.get(rows[0].id) ?? 0) + remaining);
      }
      const allocations: StockAllocation[] = [...taken].map(([inventoryItemId, quantity]) => ({ inventoryItemId, quantity }));
      await db.stockMovement.create({ data: { shopId: shop(req), productId: item.productId, type: 'SALE', quantity: -item.quantity, reference: sale.id, userId: req.user!.sub, allocations: allocations as unknown as Prisma.InputJsonValue, ...(backdatedTo && { createdAt: backdatedTo }) } });
    }

    // Update customer spend
    if (customerId) {
      await db.customer.update({ where: { id: customerId }, data: { totalSpend: { increment: total }, visitCount: { increment: 1 }, lastVisitAt: backdatedTo ?? new Date() } });
    }

    return sale;
  }, {
    // A basket of many lines does several writes per line. The default 5s is
    // tight on a slow connection, and a till timing out mid-sale is worse than
    // one that takes a moment.
    timeout: 15_000,
  });

  // Emit to KDS if restaurant/cafe. Not for a past day's sale: nothing is to
  // be cooked.
  if (!backdatedTo) io.to(`shop:${shop(req)}`).emit('new_order', { txId: tx.id, tableNo, items: txItems });

  return R.created(res, tx);
}

export async function listTransactions(req: AuthRequest, res: Response) {
  const { from, to, status, cashierId, search, paymentMethod, page = '1', limit = '50' } = req.query as Record<string, string>;
  const skip = (Number(page) - 1) * Number(limit);
  // `from`/`to` are calendar dates as the user sees them, so resolve them in
  // the shop's timezone rather than UTC.
  const shopTz = await shopTimezone(shop(req));
  const fromDate = from ? tz.startOfDateString(from, shopTz) : undefined;
  const toDate   = to   ? tz.endOfDateString(to, shopTz)     : undefined;

  // Search matches receipt number, customer name, or the cashier who rang it up.
  const like = { contains: search, mode: 'insensitive' as never };
  const where = {
    shopId: shop(req),
    ...(status        && { status:    status as never }),
    ...(cashierId     && { cashierId }),
    ...((fromDate || toDate) && {
      createdAt: {
        ...(fromDate && { gte: fromDate }),
        ...(toDate   && { lte: toDate   }),
      },
    }),
    ...(search && {
      OR: [
        { receiptNo: like },
        { customerName: like },
        { customer: { fullName: like } },
        { cashier:  { fullName: like } },
      ],
    }),
    ...(paymentMethod && { payments: { some: { method: paymentMethod as never } } }),
  };

  const [transactions, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      include: {
        items: { include: { product: { select: { costPrice: true } } } },
        payments: true,
        customer: { select: { fullName: true } },
        cashier: { select: { fullName: true } },
        refund: { select: { id: true, receiptNo: true, createdAt: true } },
        refundOf: { select: { id: true, receiptNo: true, createdAt: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip, take: Number(limit),
    }),
    prisma.transaction.count({ where }),
  ]);

  // Totals across the whole filtered set, not just the current page, so the
  // summary cards stay correct while paging.
  const totalsAgg = await prisma.transaction.aggregate({
    where: { ...where, status: 'COMPLETED' },
    _sum: { total: true },
    _count: { id: true },
  });

  const result = transactions.map(tx => ({
    ...tx,
    cashierName: tx.cashier?.fullName ?? null,
    items: tx.items.map(i => ({
      ...i,
      costPrice: i.product?.costPrice ?? 0,
      product: undefined,
    })),
    cashier: undefined,
  }));
  return R.ok(res, result, {
    total,
    page:  Number(page),
    limit: Number(limit),
    pages: Math.ceil(total / Number(limit)),
    sumCompleted:   totalsAgg._sum.total ?? 0,
    countCompleted: totalsAgg._count.id,
  });
}

export async function getTransaction(req: AuthRequest, res: Response) {
  const tx = await prisma.transaction.findFirst({
    where: { id: req.params.id, shopId: shop(req) },
    include: {
      items: { include: { product: { select: { name: true } } } }, payments: true, customer: true,
      refund: { select: { id: true, receiptNo: true, createdAt: true } },
      refundOf: { select: { id: true, receiptNo: true, createdAt: true } },
    },
  });
  if (!tx) return R.notFound(res);
  return R.ok(res, tx);
}

type StockAllocation = { inventoryItemId: string; quantity: number };
type Db = Prisma.TransactionClient;
type SaleWithLines = Prisma.TransactionGetPayload<{ include: { items: true; payments: true } }>;

class NotAllowed extends Error {}

/**
 * Money actually taken on a sale, by method. DEBIT is the marker for an
 * unpaid balance, not money. Cash can be over-tendered for change, so the
 * cash stored on a fully paid sale may exceed the total: never count more than
 * the sale was worth, and take any excess off the cash line.
 */
function moneyTaken(tx: SaleWithLines) {
  const tenders = tx.payments.filter(p => p.method !== 'DEBIT' && p.amount > 0);
  const taken = tenders.reduce((s, p) => s + p.amount, 0);
  const total = Math.max(0, Math.min(taken, tx.total));
  let excess = taken - total;
  const byMethod = new Map<string, number>();
  for (const p of [...tenders].sort((a, b) => (a.method === 'CASH' ? -1 : 0) - (b.method === 'CASH' ? -1 : 0))) {
    let amt = p.amount;
    if (p.method === 'CASH' && excess > 0) { const cut = Math.min(excess, amt); amt -= cut; excess -= cut; }
    if (amt > 0) byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + amt);
  }
  return { total, breakdown: [...byMethod].map(([method, amount]) => ({ method, amount })) };
}

/**
 * Put a sale's stock back into the inventory rows it came from, using the
 * allocations recorded at sale time. Sales made before allocations were
 * recorded, or whose row has since been deleted, fall back to the product's
 * oldest row, which is what every void did before.
 */
async function restoreSaleStock(db: Db, shopId: string, tx: SaleWithLines, userId: string, note: string) {
  const saleMovements = await db.stockMovement.findMany({
    where: { shopId, reference: tx.id, type: 'SALE' },
    select: { productId: true, allocations: true },
  });
  // Rows to return to, per product, from every sale movement of this sale.
  const recorded = new Map<string, StockAllocation[]>();
  for (const m of saleMovements) {
    const list = Array.isArray(m.allocations) ? (m.allocations as unknown as StockAllocation[]) : [];
    if (list.length) recorded.set(m.productId, [...(recorded.get(m.productId) ?? []), ...list]);
  }

  // Total to return per product, from the sale lines themselves.
  const perProduct = new Map<string, number>();
  for (const item of tx.items) perProduct.set(item.productId, (perProduct.get(item.productId) ?? 0) + item.quantity);

  for (const [productId, quantity] of perProduct) {
    await db.stockMovement.create({
      data: { shopId, productId, type: 'RETURN', quantity, reference: tx.id, note, userId },
    });

    let remaining = quantity;
    for (const a of recorded.get(productId) ?? []) {
      if (remaining <= 0) break;
      const back = Math.min(a.quantity, remaining);
      const done = await db.inventoryItem.updateMany({ where: { id: a.inventoryItemId, shopId }, data: { quantity: { increment: back } } });
      if (done.count === 1) remaining -= back;
    }
    if (remaining > 0) {
      const firstRow = await db.inventoryItem.findFirst({ where: { shopId, productId }, orderBy: { createdAt: 'asc' } });
      if (firstRow) await db.inventoryItem.update({ where: { id: firstRow.id }, data: { quantity: { increment: remaining } } });
    }
  }
}

/** Undo what a sale added to the customer's record. */
async function reverseCustomerSpend(db: Db, tx: SaleWithLines) {
  if (!tx.customerId) return;
  const c = await db.customer.findUnique({ where: { id: tx.customerId }, select: { totalSpend: true, visitCount: true } });
  if (!c) return;
  await db.customer.update({
    where: { id: tx.customerId },
    data: { totalSpend: Math.max(0, c.totalSpend - tx.total), visitCount: Math.max(0, c.visitCount - 1) },
  });
}

/**
 * Void a completed sale: for a mistake at the till. The sale is cancelled as
 * if it never happened (voided sales drop out of every report), its stock
 * goes back and it comes off the customer's spend, all in one database
 * transaction. Owner only.
 *
 * Money already taken on the sale is reported back so the owner can hand it
 * back, or take it as payment when the corrected sale is rung up again.
 */
export async function voidTransaction(req: AuthRequest, res: Response) {
  if (req.user!.role !== 'ACCOUNT_OWNER') return R.forbidden(res, 'Only the owner can void a sale.');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) return R.badRequest(res, 'A reason is required to void a sale.');

  const tx = await prisma.transaction.findFirst({
    where: { id: req.params.id, shopId: shop(req), status: 'COMPLETED' },
    include: { items: true, payments: true, refund: { select: { receiptNo: true } } },
  });
  if (!tx) return R.notFound(res, 'Transaction not found or already voided');
  if (tx.type !== 'SALE') return R.badRequest(res, 'Only a sale can be voided. A refund cannot be undone.');
  if (tx.refund) return R.badRequest(res, `This sale was already refunded (${tx.refund.receiptNo}) and cannot be voided.`);

  const refund = moneyTaken(tx);
  const note = [
    reason,
    refund.total > 0 ? `Refund due ${refund.total}: ${refund.breakdown.map(r => `${r.method} ${r.amount}`).join(', ')}` : null,
  ].filter(Boolean).join(' | ');

  try {
    await prisma.$transaction(async (db) => {
      // Conditional on COMPLETED so two people voiding at once cannot both
      // restore the stock.
      const marked = await db.transaction.updateMany({ where: { id: tx.id, status: 'COMPLETED' }, data: { status: 'VOIDED', note } });
      if (marked.count !== 1) throw new NotAllowed('Transaction not found or already voided');
      await restoreSaleStock(db, shop(req), tx, req.user!.sub, `Void: ${reason}`);
      await reverseCustomerSpend(db, tx);
    }, { timeout: 15_000 });
  } catch (e) {
    if (e instanceof NotAllowed) return R.notFound(res, e.message);
    // Nothing was written: the database transaction rolled back as a whole.
    logger.error('Void failed', { transactionId: tx.id, error: (e as Error).message });
    return R.serverError(res, 'Could not void the sale. Nothing was changed; please try again.');
  }

  return R.ok(res, {
    message: refund.total > 0 ? 'Transaction voided and stock restored. Money taken on this sale must be handed back.' : 'Transaction voided and stock restored',
    receiptNo: tx.receiptNo,
    refundDue: refund.total,
    refundBreakdown: refund.breakdown,
  });
}

/**
 * Refund a completed sale in full: for goods brought back after the sale.
 * Unlike a void, the sale stays on the day it was made and a RETURN
 * transaction with negative amounts is recorded today, linked to it, so each
 * day's figures stay true to what happened that day. Stock goes back to the
 * rows it came from, the sale comes off the customer's spend, and on a debt
 * sale the unpaid balance is cancelled. Only money actually taken is paid
 * back, by the method it was taken. Owner only; one refund per sale.
 */
export async function refundTransaction(req: AuthRequest, res: Response) {
  if (req.user!.role !== 'ACCOUNT_OWNER') return R.forbidden(res, 'Only the owner can refund a sale.');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) return R.badRequest(res, 'A reason is required to refund a sale.');

  const tx = await prisma.transaction.findFirst({
    where: { id: req.params.id, shopId: shop(req) },
    include: { items: true, payments: true, refund: { select: { receiptNo: true } } },
  });
  if (!tx) return R.notFound(res);
  if (tx.type !== 'SALE') return R.badRequest(res, 'Only a sale can be refunded.');
  if (tx.status !== 'COMPLETED') return R.badRequest(res, `This sale is ${tx.status.toLowerCase()} and cannot be refunded.`);
  if (tx.refund) return R.badRequest(res, `This sale was already refunded (${tx.refund.receiptNo}).`);

  const paidBack = moneyTaken(tx);

  let created;
  try {
    created = await prisma.$transaction(async (db) => {
      const refund = await db.transaction.create({
        data: {
          shopId: shop(req), cashierId: req.user!.sub, customerId: tx.customerId, customerName: tx.customerName,
          type: 'RETURN', status: 'COMPLETED', refundOfId: tx.id,
          subtotal: -tx.subtotal, taxAmount: -tx.taxAmount, total: -tx.total, discountAmount: -tx.discountAmount,
          receiptNo: receiptNo(), note: `Refund of ${tx.receiptNo}: ${reason}`,
          items: { create: tx.items.map(i => ({
            productId: i.productId, name: i.name, quantity: -i.quantity,
            unitLabel: i.unitLabel, unitPrice: i.unitPrice, discountPct: i.discountPct,
            taxAmount: -i.taxAmount, lineTotal: -i.lineTotal,
            modifiers: i.modifiers ?? undefined, notes: i.notes,
          })) },
          // Money going back out. An unpaid debt balance is simply cancelled:
          // nothing was received for it, so nothing is paid back.
          payments: { create: paidBack.breakdown.map(p => ({ method: p.method as never, amount: -p.amount, reference: `REFUND-${tx.receiptNo}` })) },
        },
        include: { items: true, payments: true },
      });
      await restoreSaleStock(db, shop(req), tx, req.user!.sub, `Refund of ${tx.receiptNo}: ${reason}`);
      await reverseCustomerSpend(db, tx);
      return refund;
    }, { timeout: 15_000 });
  } catch (e) {
    // refundOfId is unique: two refunds of the same sale at once — one wins.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return R.badRequest(res, 'This sale was already refunded.');
    logger.error('Refund failed', { transactionId: tx.id, error: (e as Error).message });
    return R.serverError(res, 'Could not refund the sale. Nothing was changed; please try again.');
  }

  return R.created(res, { ...created, refundDue: paidBack.total, refundBreakdown: paidBack.breakdown, originalReceiptNo: tx.receiptNo });
}

export async function listRegisters(req: AuthRequest, res: Response) {
  return R.ok(res, await prisma.register.findMany({ where: { shopId: shop(req) } }));
}
export async function openRegister(req: AuthRequest, res: Response) {
  const { openingFloat } = req.body;
  await prisma.register.update({ where: { id: req.params.id }, data: { openedAt: new Date(), openingFloat: openingFloat || 0 } });
  return R.ok(res, { message: 'Register opened' });
}
export async function closeRegister(req: AuthRequest, res: Response) {
  const { closingFloat } = req.body;
  await prisma.register.update({ where: { id: req.params.id }, data: { closedAt: new Date(), closingFloat: closingFloat || 0 } });
  return R.ok(res, { message: 'Register closed' });
}

// ── Bar Tabs ──────────────────────────────────────────────────────────────────
export async function getBarTabs(req: AuthRequest, res: Response) {
  return R.ok(res, await prisma.barTab.findMany({ where: { shopId: shop(req), isOpen: true } }));
}
export async function openTab(req: AuthRequest, res: Response) {
  return R.created(res, await prisma.barTab.create({ data: { shopId: shop(req), name: req.body.name || 'Tab' } }));
}
export async function addToTab(req: AuthRequest, res: Response) {
  const { amount } = req.body;
  await prisma.barTab.update({ where: { id: req.params.id }, data: { totalAmount: { increment: amount } } });
  return R.ok(res, { message: 'Added to tab' });
}
export async function closeTab(req: AuthRequest, res: Response) {
  await prisma.barTab.update({ where: { id: req.params.id }, data: { isOpen: false, closedAt: new Date() } });
  return R.ok(res, { message: 'Tab closed' });
}

// ── Debit management ──────────────────────────────────────────────────────────
export async function listDebts(req: AuthRequest, res: Response) {
  const debts = await prisma.transaction.findMany({
    where: {
      shopId: shop(req),
      status: 'COMPLETED',
      payments: { some: { method: 'DEBIT' } },
      // A refunded sale's unpaid balance was cancelled by the refund.
      refund: { is: null },
    },
    include: {
      payments: true,
      customer: { select: { id: true, fullName: true, phone: true } },
      items: { select: { name: true, quantity: true, unitPrice: true, lineTotal: true, unitLabel: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  // Return ALL debit records with settlement status — outstanding and settled
  const result = debts.map(tx => {
    const paidAmount  = tx.payments.filter(p => p.method !== 'DEBIT').reduce((s, p) => s + p.amount, 0);
    const outstanding = tx.total - paidAmount;
    const isSettled   = outstanding <= 0;
    const settlements = tx.payments.filter(p => p.method !== 'DEBIT');
    return { ...tx, paidAmount, outstanding: Math.max(0, outstanding), isSettled, settlements };
  });
  return R.ok(res, result);
}

export async function settleDebt(req: AuthRequest, res: Response) {
  const { amount, method = 'CASH', reference, providerName } = req.body;
  const tx = await prisma.transaction.findFirst({
    where: { id: req.params.id, shopId: shop(req), status: 'COMPLETED' },
    include: { payments: true, refund: { select: { id: true } } },
  });
  if (!tx) return R.notFound(res, 'Transaction not found');
  if (tx.refund) return R.badRequest(res, 'This sale was refunded; its balance is cancelled.');
  const alreadyPaid = tx.payments.filter(p => p.method !== 'DEBIT').reduce((s, p) => s + p.amount, 0);
  const remaining   = tx.total - alreadyPaid;
  if (remaining <= 0) return R.badRequest(res, 'Debt already fully paid');
  const payAmount = Math.min(Number(amount) || remaining, remaining);
  await prisma.transactionPayment.create({
    data: { transactionId: tx.id, method: method as never, amount: payAmount, reference, providerName },
  });
  return R.ok(res, { settled: payAmount, remaining: remaining - payAmount });
}
