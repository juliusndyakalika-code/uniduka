import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts';
import { Download, TrendingUp, Users, Package, BarChart2, ChevronDown, ChevronRight, Printer, Trash2, Search, X, RotateCcw } from 'lucide-react';
import { downloadCsv } from '../../utils/exportCsv';
import { printReceipt } from '../../utils/printReceipt';
import api from '../../api/client';
import { useAuthStore } from '../../store/authStore';
import { useTranslation } from 'react-i18next';
import VoidRefundNotice, { PaidOnSaleWarning, RefundWarning, type VoidResult } from '../../components/pos/VoidRefundNotice';
import { useDataTable, TableSearch, SortableTh, TablePagination } from '../../components/ui/DataTable';

const REPORT_TABS = [
  { to: '/reports/sales',     label: 'Sales',      icon: TrendingUp },
  { to: '/reports/staff',     label: 'By Seller',  icon: Users },
  { to: '/reports/products',  label: 'By Product', icon: BarChart2 },
  { to: '/reports/inventory', label: 'Stock',      icon: Package },
];

interface SalesReport {
  summary: {
    revenue: number; transactions: number; avgTicket: number; grossProfit: number;
    debtAmount?: number; debtGrossProfit?: number; expenses?: number; netProfit?: number;
    consignmentProfit?: number; totalGrossProfit?: number; totalNetProfit?: number;
    stockPurchased?: number; ordersCommitted?: number; inventoryValue?: number;
  };
  byDay: { date: string; revenue: number; txCount: number; grossProfit: number }[];
  byPaymentMethod: { method: string; label: string; total: number; count: number }[];
  topProducts: { name: string; revenue: number; qty: number }[];
}
interface HotelFolio {
  id: string; guestName: string; guestPhone?: string;
  checkIn: string; checkOut?: string; nights: number;
  grandTotal: number; isPaid: boolean; paymentMethod?: string;
  checkedInByName?: string;
  room?: { roomNo: string; roomType: string };
}
interface ConsignmentSellerStat {
  sellerId: string; sellerName: string;
  salesCount: number; totalQty: number; totalRevenue: number; totalProfit: number;
}
interface ConsignmentPaymentStat {
  method: string; label: string;
  salesCount: number; totalQty: number; totalRevenue: number; totalProfit: number;
}
interface ConsignmentProfitReport {
  bySeller: ConsignmentSellerStat[];
  byPaymentMethod: ConsignmentPaymentStat[];
}
interface TxItem { name: string; quantity: number; unitPrice: number; unitLabel: string; discountPct: number; lineTotal: number; costPrice: number; }
interface Tx {
  id: string; receiptNo: string; total: number; subtotal: number; discountAmount: number;
  createdAt: string; status: string; type?: 'SALE' | 'RETURN' | 'EXCHANGE';
  payments: { method: string; amount: number }[];
  refund?: { id: string; receiptNo: string; createdAt: string } | null;
  refundOf?: { id: string; receiptNo: string; createdAt: string } | null;
  items: TxItem[];
  customer?: { fullName: string } | null;
  customerName?: string;
  cashierName?: string;
}

const PIE_COLORS = ['#a66624', '#14b8a6', '#3b82f6', '#f59e0b', '#6b7280'];
function fmt(n: number) {
  return new Intl.NumberFormat('sw-TZ', { style: 'currency', currency: 'TZS', currencyDisplay: 'code', maximumFractionDigits: 0 }).format(n);
}
/** Money actually taken on a sale, capped at its total (cash may include change). */
function paidOn(tx?: Tx): number {
  if (!tx) return 0;
  const paid = (tx.payments ?? []).filter(p => p.method !== 'DEBIT').reduce((s, p) => s + p.amount, 0);
  return Math.min(paid, tx.total);
}
function txProfit(tx: Tx): number {
  return tx.items.reduce((s, i) => {
    const revenue = i.unitPrice * (1 - i.discountPct / 100) * i.quantity;
    const cost    = (i.costPrice ?? 0) * i.quantity;
    return s + (revenue - cost);
  }, 0);
}

// ── Expandable day row ─────────────────────────────────────────────────────
interface DayRowProps {
  day: { date: string; revenue: number; txCount: number; grossProfit: number };
  shopId: string | null;
  pmFilter?: string;
  period: 'day' | 'week' | 'month';
  isHotel?: boolean;
}

// Local YYYY-MM-DD (avoids UTC off-by-one that toISOString can introduce for date pickers)
function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The from/to range a period button should fill the date pickers with
function presetRange(period: 'day' | 'week' | 'month'): { from: string; to: string } {
  const now = new Date();
  const to = ymd(now);
  if (period === 'day') return { from: to, to };
  if (period === 'week') {
    const start = new Date(now);
    start.setDate(now.getDate() - now.getDay()); // back to Sunday (matches backend week grouping)
    return { from: ymd(start), to };
  }
  // month: from the 1st of the current month
  return { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to };
}

function dateRangeForPeriod(date: string, period: 'day' | 'week' | 'month'): { from: string; to: string } {
  if (period === 'day') return { from: date, to: date };
  if (period === 'week') {
    // date is the Sunday of the week; add 6 days for Saturday
    const end = new Date(date + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate() + 6);
    return { from: date, to: end.toISOString().split('T')[0] };
  }
  // month: date is 'YYYY-MM' — get first and last day
  const [y, m] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate(); // day 0 of next month = last of this month
  return {
    from: `${date}-01`,
    to:   `${date}-${String(lastDay).padStart(2, '0')}`,
  };
}

function DayRow({ day, shopId, pmFilter, period, isHotel }: DayRowProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded]         = useState(false);
  const [loadingPrint, setLoadingPrint] = useState<string | null>(null);
  const [txSearch, setTxSearch]         = useState('');
  const [voidingId, setVoidingId]       = useState<string | null>(null);
  const [voidReason, setVoidReason]     = useState('');
  const [voidErr, setVoidErr]           = useState('');
  const [voidResult, setVoidResult]     = useState<VoidResult | null>(null);
  const [refundingId, setRefundingId]   = useState<string | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refundErr, setRefundErr]       = useState('');
  const isOwner = useAuthStore(s => s.user?.role === 'ACCOUNT_OWNER');
  const qc = useQueryClient();

  const { mutate: doRefund, isPending: refunding } = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api.post(`/pos/transactions/${id}/refund`, { reason }),
    onSuccess: (res) => {
      setRefundingId(null); setRefundReason(''); setRefundErr('');
      const data = res.data.data as { refundDue: number; refundBreakdown: VoidResult['refundBreakdown']; originalReceiptNo: string };
      setVoidResult({ kind: 'refund', receiptNo: data.originalReceiptNo, refundDue: data.refundDue, refundBreakdown: data.refundBreakdown });
      qc.invalidateQueries({ queryKey: ['day-txns'] });
      qc.invalidateQueries({ queryKey: ['sales-report'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['debts'] });
    },
    onError: (e: unknown) =>
      setRefundErr((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to refund'),
  });

  const { mutate: doVoid, isPending: voiding } = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api.post(`/pos/transactions/${id}/void`, { reason }),
    onSuccess: (res) => {
      setVoidingId(null); setVoidReason(''); setVoidErr('');
      const data = res.data.data as VoidResult;
      if (data?.refundDue > 0) setVoidResult({ ...data, kind: 'void' });
      qc.invalidateQueries({ queryKey: ['day-txns'] });
      qc.invalidateQueries({ queryKey: ['sales-report'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e: unknown) =>
      setVoidErr((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to void'),
  });

  const { from: rangeFrom, to: rangeTo } = dateRangeForPeriod(day.date, period);

  const { data: txns = [], isLoading: loadingTxns } = useQuery<Tx[]>({
    queryKey: ['day-txns', shopId, day.date, period, pmFilter],
    queryFn: () =>
      api.get('/pos/transactions', {
        params: { from: rangeFrom, to: rangeTo, limit: 200, ...(pmFilter && { paymentMethod: pmFilter }) },
      }).then(r => (r.data.data ?? []) as Tx[]),
    enabled: expanded && !!shopId && !isHotel,
    staleTime: 60_000,
  });

  const { data: folios = [], isLoading: loadingFolios } = useQuery<HotelFolio[]>({
    queryKey: ['hotel-day-folios', shopId, day.date, period],
    queryFn: () =>
      api.get('/hotel/folios', { params: { from: rangeFrom, to: rangeTo } })
         .then(r => (r.data.data ?? []) as HotelFolio[]),
    enabled: expanded && !!shopId && !!isHotel,
    staleTime: 60_000,
  });

  const isLoading = isHotel ? loadingFolios : loadingTxns;

  const handlePrint = async (txId: string) => {
    setLoadingPrint(txId);
    try {
      const [txRes, shopRes] = await Promise.all([
        api.get(`/pos/transactions/${txId}`),
        shopId ? api.get(`/shops/${shopId}`) : Promise.resolve(null),
      ]);
      const tx = txRes.data.data;
      const shop = shopRes?.data?.data;
      printReceipt({
        receiptNo:    tx.receiptNo,
        total:        tx.total,
        subtotal:     tx.subtotal,
        discount:     tx.discountAmount,
        paymentMethod: tx.payments?.[0]?.method ?? 'CASH',
        cashReceived: tx.payments?.find((p: {method:string}) => p.method === 'CASH')?.amount ?? 0,
        change: 0,
        items: tx.items.map((i: TxItem) => ({
          name: i.name, qty: i.quantity, unitPrice: i.unitPrice,
          discountPct: i.discountPct, lineTotal: i.lineTotal, unit: i.unitLabel,
        })),
        shop: {
          tradingName:  shop?.tradingName ?? 'MauzoHalisi',
          addressLine1: shop?.addressLine1, city: shop?.city, phone: shop?.phone,
          tin: shop?.tin, vrn: shop?.vrn, taxMode: shop?.taxMode,
        },
        customerName: tx.customer?.fullName ?? tx.customerName,
        customerTin:  tx.customerTin,
        printedAt:    tx.createdAt,
        isReprint:    true,
      });
    } catch { /* ignore */ }
    setLoadingPrint(null);
  };

  const label = period === 'month'
    ? new Date(rangeFrom + 'T00:00:00Z').toLocaleDateString('en-TZ', { month: 'long', year: 'numeric' })
    : period === 'week'
    ? `${new Date(rangeFrom+'T00:00:00Z').toLocaleDateString('en-TZ',{day:'2-digit',month:'short'})} – ${new Date(rangeTo+'T00:00:00Z').toLocaleDateString('en-TZ',{day:'2-digit',month:'short',year:'numeric'})}`
    : new Date(day.date + 'T00:00:00Z').toLocaleDateString('en-TZ', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });

  return (
    <>
      <tr
        className="cursor-pointer hover:bg-stone-50 transition-colors"
        onClick={() => setExpanded(v => !v)}
      >
        <td>
          <div className="flex items-center gap-2">
            {expanded
              ? <ChevronDown size={14} className="text-primary-500 shrink-0" />
              : <ChevronRight size={14} className="text-stone-400 shrink-0" />}
            <span className="font-medium text-stone-800">{label}</span>
          </div>
        </td>
        <td className="font-medium">{day.txCount}</td>
        <td className="font-bold text-primary-700">{fmt(day.revenue)}</td>
        <td className="font-semibold text-emerald-600">{fmt(day.grossProfit)}</td>
        <td className="text-stone-400 text-xs">{day.txCount > 0 ? fmt(day.revenue / day.txCount) : '—'}</td>
      </tr>

      {expanded && (
        <tr>
          <td colSpan={5} className="p-0">
            <div className="bg-stone-50 border-t border-b border-stone-200 px-6 py-3">
              {isLoading ? (
                <p className="text-xs text-stone-400 py-2">{t('common.loading')}</p>
              ) : isHotel ? (
                folios.length === 0 ? (
                  <p className="text-xs text-stone-400 py-2">No check-ins for this period</p>
                ) : (
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-stone-200">
                        <th className="text-left py-1.5 pr-3 font-semibold text-stone-600">Guest</th>
                        <th className="text-left py-1.5 pr-3 font-semibold text-stone-600">Room</th>
                        <th className="text-left py-1.5 pr-3 font-semibold text-stone-600">Nights</th>
                        <th className="text-left py-1.5 pr-3 font-semibold text-stone-600">Receptionist</th>
                        <th className="text-right py-1.5 pr-3 font-semibold text-stone-600">Total</th>
                        <th className="text-left py-1.5 font-semibold text-stone-600">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {folios.map(f => (
                        <tr key={f.id} className="border-b border-stone-100">
                          <td className="py-1.5 pr-3 font-medium text-stone-800">{f.guestName}</td>
                          <td className="py-1.5 pr-3 text-stone-600">#{f.room?.roomNo} {f.room?.roomType}</td>
                          <td className="py-1.5 pr-3 text-stone-600">{f.nights}</td>
                          <td className="py-1.5 pr-3 text-stone-500">{f.checkedInByName ?? '—'}</td>
                          <td className="py-1.5 pr-3 text-right font-semibold text-stone-900">
                            {new Intl.NumberFormat('sw-TZ', { style: 'currency', currency: 'TZS', currencyDisplay: 'code', maximumFractionDigits: 0 }).format(f.grandTotal)}
                          </td>
                          <td className="py-1.5">
                            {f.checkOut
                              ? <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${f.isPaid ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>{f.isPaid ? 'Paid' : 'Debt'}</span>
                              : <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">Active</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-stone-300">
                        <td colSpan={4} className="py-1.5 font-semibold text-stone-600">{folios.length} check-in{folios.length !== 1 ? 's' : ''}</td>
                        <td className="py-1.5 text-right font-bold text-stone-900">
                          {new Intl.NumberFormat('sw-TZ', { style: 'currency', currency: 'TZS', currencyDisplay: 'code', maximumFractionDigits: 0 }).format(folios.reduce((s, f) => s + f.grandTotal, 0))}
                        </td>
                        <td></td>
                      </tr>
                    </tfoot>
                  </table>
                )
              ) : txns.length === 0 ? (
                <p className="text-xs text-stone-400 py-2">{t('reports.noSales')}</p>
              ) : (
                <>
                {/* Search bar */}
                <div className="relative mb-3 max-w-xs">
                  <Search size={12} className="absolute left-2.5 top-2 text-stone-400" />
                  <input
                    className="input pl-7 text-xs py-1.5 pr-7"
                    placeholder="Search receipt, customer, product…"
                    value={txSearch}
                    onChange={e => setTxSearch(e.target.value)}
                    onClick={e => e.stopPropagation()}
                  />
                  {txSearch && (
                    <button onClick={e => { e.stopPropagation(); setTxSearch(''); }}
                      className="absolute right-2 top-1.5 text-stone-400 hover:text-stone-600">
                      <X size={12} />
                    </button>
                  )}
                </div>
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="text-stone-500 border-b border-stone-200">
                      <th className="text-left py-1.5 pr-3 font-semibold">{t('reports.receipt')}</th>
                      <th className="text-left py-1.5 pr-3 font-semibold">{t('common.time')}</th>
                      <th className="text-left py-1.5 pr-3 font-semibold">{t('reports.customer')}</th>
                      <th className="text-left py-1.5 pr-3 font-semibold">{t('reports.cashier')}</th>
                      <th className="text-left py-1.5 pr-3 font-semibold">Items</th>
                      <th className="text-right py-1.5 pr-3 font-semibold">{t('common.total')}</th>
                      <th className="text-right py-1.5 pr-3 font-semibold text-emerald-700">{t('reports.grossProfit')}</th>
                      <th className="text-right py-1.5 font-semibold">{t('reports.payment')}</th>
                      <th className="w-16 text-right py-1.5 font-semibold">{t('common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {txns
                      .filter(tx => {
                        if (!txSearch.trim()) return true;
                        const q = txSearch.toLowerCase();
                        return (
                          tx.receiptNo.toLowerCase().includes(q) ||
                          (tx.customer?.fullName ?? tx.customerName ?? '').toLowerCase().includes(q) ||
                          tx.items.some(i => i.name.toLowerCase().includes(q))
                        );
                      })
                      .map(tx => (
                        <tr key={tx.id} className={`border-b border-stone-100 last:border-0 ${tx.status === 'VOIDED' ? 'opacity-50' : ''}`}>
                          <td className="py-2 pr-3 font-mono text-stone-700">
                            {tx.receiptNo}
                            {tx.status === 'VOIDED' && (
                              <span className="ml-1 text-[10px] bg-red-100 text-red-600 rounded px-1">VOID</span>
                            )}
                            {tx.refund && (
                              <span className="ml-1 text-[10px] bg-amber-100 text-amber-700 rounded px-1" title={`Refunded as ${tx.refund.receiptNo}`}>REFUNDED</span>
                            )}
                            {tx.type === 'RETURN' && (
                              <span className="ml-1 text-[10px] bg-amber-100 text-amber-700 rounded px-1" title={tx.refundOf ? `Refund of ${tx.refundOf.receiptNo}` : 'Refund'}>REFUND</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-stone-500 whitespace-nowrap">
                            {new Date(tx.createdAt).toLocaleTimeString('en-TZ', { hour: '2-digit', minute: '2-digit' })}
                          </td>
                          <td className="py-2 pr-3 text-stone-600">
                            {tx.customer?.fullName ?? tx.customerName ?? <span className="text-stone-300">Walk-in</span>}
                          </td>
                          <td className="py-2 pr-3 text-stone-500">{tx.cashierName ?? '—'}</td>
                          <td className="py-2 pr-3">
                            <div className="space-y-0.5">
                              {tx.items.slice(0, 3).map((it, i) => (
                                <div key={i} className="text-stone-600">
                                  {it.name}
                                  <span className="text-stone-400 ml-1">×{it.quantity} {it.unitLabel}</span>
                                </div>
                              ))}
                              {tx.items.length > 3 && <span className="text-stone-400">+{tx.items.length - 3} more</span>}
                            </div>
                          </td>
                          <td className="py-2 pr-3 text-right font-semibold text-stone-900">{fmt(tx.total)}</td>
                          <td className="py-2 pr-3 text-right font-semibold text-emerald-600">
                            {tx.status === 'VOIDED' ? <span className="text-stone-300">—</span> : fmt(txProfit(tx))}
                          </td>
                          <td className="py-2 pr-3 text-right">
                            <span className="badge badge-stone">
                              {(tx.payments?.[0]?.method ?? 'CASH').replace('_', ' ')}
                            </span>
                          </td>
                          <td className="py-2 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <button
                                onClick={e => { e.stopPropagation(); handlePrint(tx.id); }}
                                disabled={loadingPrint === tx.id}
                                className="p-1 rounded text-stone-400 hover:text-primary-600 hover:bg-primary-50"
                                title="Reprint"
                              >
                                {loadingPrint === tx.id ? '…' : <Printer size={12} />}
                              </button>
                              {isOwner && tx.status === 'COMPLETED' && (tx.type ?? 'SALE') === 'SALE' && !tx.refund && (
                                <>
                                  <button
                                    onClick={e => { e.stopPropagation(); setRefundingId(tx.id); setRefundReason(''); setRefundErr(''); }}
                                    className="p-1 rounded text-stone-400 hover:text-amber-600 hover:bg-amber-50"
                                    title="Refund: goods brought back"
                                  >
                                    <RotateCcw size={12} />
                                  </button>
                                  <button
                                    onClick={e => { e.stopPropagation(); setVoidingId(tx.id); setVoidReason(''); setVoidErr(''); }}
                                    className="p-1 rounded text-stone-400 hover:text-red-600 hover:bg-red-50"
                                    title="Void: cancel a mistake & restore stock"
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-stone-200 bg-white">
                      <td colSpan={5} className="py-1.5 text-stone-500 font-semibold">
                        {txns.length} transaction{txns.length !== 1 ? 's' : ''}
                        {txSearch && ` (${txns.filter(tx => {
                          const q = txSearch.toLowerCase();
                          return tx.receiptNo.toLowerCase().includes(q) ||
                            (tx.customer?.fullName ?? tx.customerName ?? '').toLowerCase().includes(q) ||
                            tx.items.some(i => i.name.toLowerCase().includes(q));
                        }).length} shown)`}
                      </td>
                      <td className="py-1.5 text-right font-bold text-stone-900">
                        {fmt(txns.filter(t => t.status !== 'VOIDED').reduce((s, t) => s + t.total, 0))}
                      </td>
                      <td className="py-1.5 text-right font-bold text-emerald-600">
                        {fmt(txns.filter(t => t.status !== 'VOIDED').reduce((s, t) => s + txProfit(t), 0))}
                      </td>
                      <td colSpan={2}></td>
                    </tr>
                  </tfoot>
                </table>

                {voidResult && <VoidRefundNotice result={voidResult} onClose={() => setVoidResult(null)} />}

                {/* Refund confirmation modal */}
                {refundingId && (() => {
                  const rtx = txns.find(t => t.id === refundingId);
                  return (
                    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4"
                      onClick={e => e.stopPropagation()}>
                      <div className="card p-5 w-full max-w-xs">
                        <div className="flex items-center justify-between mb-3">
                          <h3 className="text-sm font-bold text-stone-900">Refund this sale?</h3>
                          <button onClick={() => setRefundingId(null)} className="text-stone-400 hover:text-stone-700"><X size={16} /></button>
                        </div>
                        <p className="text-xs text-stone-500 mb-3">
                          For goods the customer brought back. All items go back to stock. The sale stays on {rtx ? new Date(rtx.createdAt).toLocaleDateString('en-TZ') : 'its day'}; the refund is recorded today. Cannot be undone.
                        </p>
                        {rtx && <RefundWarning paid={paidOn(rtx)} total={rtx.total} />}
                        <div className="mb-3">
                          <label className="label">Reason for refund</label>
                          <input className="input text-xs" placeholder="e.g. Damaged, wrong size"
                            value={refundReason} onChange={e => setRefundReason(e.target.value)} autoFocus />
                        </div>
                        {refundErr && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5 mb-3">{refundErr}</p>}
                        <div className="flex gap-2">
                          <button className="btn-secondary flex-1 text-xs" onClick={() => setRefundingId(null)}>{t('common.cancel')}</button>
                          <button
                            className="flex-1 text-xs py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold disabled:opacity-50"
                            disabled={refunding || !refundReason.trim()}
                            onClick={() => doRefund({ id: refundingId, reason: refundReason.trim() })}>
                            {refunding ? 'Refunding…' : 'Refund sale'}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Void confirmation modal */}
                {voidingId && (
                  <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4"
                    onClick={e => e.stopPropagation()}>
                    <div className="card p-5 w-full max-w-xs">
                      <div className="flex items-center justify-between mb-4">
                        <h3 className="text-sm font-bold text-stone-900">{t('reports.voidConfirm')}</h3>
                        <button onClick={() => setVoidingId(null)} className="text-stone-400 hover:text-stone-700"><X size={16} /></button>
                      </div>
                      <p className="text-xs text-stone-500 mb-4">
                        Stock will be restored and the sale excluded from revenue. Cannot be undone.
                      </p>
                      <PaidOnSaleWarning amount={paidOn(txns.find(t => t.id === voidingId))} />
                      <div className="mb-3">
                        <label className="label">{t('reports.voidReason')}</label>
                        <input className="input text-xs" placeholder="e.g. Wrong item, entry error"
                          value={voidReason} onChange={e => setVoidReason(e.target.value)} autoFocus />
                      </div>
                      {voidErr && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5 mb-3">{voidErr}</p>}
                      <div className="flex gap-2">
                        <button className="btn-secondary flex-1 text-xs" onClick={() => setVoidingId(null)}>{t('common.cancel')}</button>
                        <button
                          className="flex-1 text-xs py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg font-semibold disabled:opacity-50"
                          disabled={voiding || !voidReason.trim()}
                          onClick={() => doVoid({ id: voidingId, reason: voidReason.trim() })}>
                          {voiding ? 'Voiding…' : 'Void & Restore Stock'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                </>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

// ── Main page ──────────────────────────────────────────────────────────────
export default function SalesReportPage() {
  const { t } = useTranslation();
  const { shopId, shops } = useAuthStore();
  const isHotel = shops.find(s => s.id === shopId)?.businessType === 'HOTEL_GUESTHOUSE';
  const visibleTabs = REPORT_TABS.filter(tab => !(isHotel && (tab.to === '/reports/inventory' || tab.to === '/reports/products')));
  const location = useLocation();
  const [period, setPeriod] = useState<'day' | 'week' | 'month'>('day');
  const [from, setFrom] = useState(() => presetRange('day').from);
  const [to, setTo] = useState(() => presetRange('day').to);

  // Clicking a period button both changes grouping AND fills the date pickers
  // with the matching interval. The user can still fine-tune the dates after.
  const selectPeriod = (p: 'day' | 'week' | 'month') => {
    setPeriod(p);
    const r = presetRange(p);
    setFrom(r.from);
    setTo(r.to);
  };

  const [pmFilter, setPmFilter] = useState('');  // '' = all, 'CASH', 'MOBILE_MONEY', 'CARD', 'DEBIT'

  const { data, isLoading, isError, error } = useQuery<SalesReport>({
    queryKey: ['sales-report', shopId, period, from, to, pmFilter],
    queryFn: () =>
      api.get('/reporting/sales', {
        params: { period, from, to, ...(pmFilter && { paymentMethod: pmFilter }) },
      }).then(r => r.data.data),
    enabled: !!shopId,
    retry: false,
  });

  const { data: activeFolios = [] } = useQuery<{ grandTotal: number }[]>({
    queryKey: ['hotel-active-folios-report', shopId],
    queryFn: () => api.get('/hotel/folios', { params: { active: 'true' } }).then(r => r.data.data ?? []),
    enabled: !!shopId && isHotel,
    refetchInterval: 60_000,
  });
  const outstandingTotal = activeFolios.reduce((s, f) => s + f.grandTotal, 0);

  // Consignment sales for the same date range — shown as a separate card
  const { data: consignmentReport } = useQuery<ConsignmentProfitReport>({
    queryKey: ['consignment-profit-report', shopId, from, to],
    queryFn: () =>
      api.get('/consignment/profit-report', { params: { from, to } })
        .then(r => r.data.data ?? { bySeller: [], byPaymentMethod: [] }),
    enabled: !!shopId,
    retry: false,
  });
  const consignmentStats    = consignmentReport?.bySeller ?? [];
  const consignmentPayments = consignmentReport?.byPaymentMethod ?? [];
  const consignment = consignmentStats.reduce(
    (acc, s) => ({
      salesCount: acc.salesCount + s.salesCount,
      totalQty: acc.totalQty + s.totalQty,
      revenue: acc.revenue + s.totalRevenue,
      profit: acc.profit + s.totalProfit,
    }),
    { salesCount: 0, totalQty: 0, revenue: 0, profit: 0 },
  );
  const hasConsignment = consignment.salesCount > 0;

  // Table state (search + sort + pagination) for the two report tables
  const byDayTable = useDataTable(data?.byDay ?? [], {
    searchable: d => [d.date],
    sortValues: {
      date: d => d.date, txCount: d => d.txCount, revenue: d => d.revenue,
      grossProfit: d => d.grossProfit, avgTicket: d => (d.txCount > 0 ? d.revenue / d.txCount : 0),
    },
    initialSort: { field: 'date', dir: 'desc' },
    pageSize: 15,
  });
  const topProductsTable = useDataTable(data?.topProducts ?? [], {
    searchable: p => [p.name],
    sortValues: { name: p => p.name, revenue: p => p.revenue, qty: p => p.qty },
    initialSort: { field: 'revenue', dir: 'desc' },
    pageSize: 15,
  });

  return (
    <div className="space-y-6">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('reports.salesTitle')}</h1>
          <p className="page-subtitle">Revenue & transaction analytics</p>
        </div>
        <div className="flex gap-2">
          <button
            className="btn-secondary text-xs"
            disabled={!data}
            onClick={() => {
              if (!data) return;
              downloadCsv(`sales-summary-${from}-to-${to}.csv`,
                (data.byDay ?? []).map(d => [d.date, d.txCount, d.revenue, d.txCount > 0 ? (d.revenue / d.txCount).toFixed(0) : 0]),
                ['Date', 'Transactions', 'Revenue (TZS)', 'Avg Ticket (TZS)']
              );
            }}
          >
            <Download size={13} className="mr-1" /> {t('reports.exportCsv')}
          </button>
          <button
            className="btn-secondary text-xs"
            disabled={!data}
            onClick={async () => {
              if (!shopId) return;
              const res = await api.get('/pos/transactions', { params: { from, to, limit: 1000 } });
              const txns: Tx[] = res.data.data ?? [];
              const rows: (string | number | null)[][] = [];
              for (const tx of txns) {
                for (const it of tx.items) {
                  const itemCost  = (it.costPrice ?? 0) * it.quantity;
                  const itemRevenue = it.unitPrice * (1 - it.discountPct / 100) * it.quantity;
                  rows.push([
                    tx.receiptNo,
                    new Date(tx.createdAt).toLocaleString('en-TZ'),
                    tx.customer?.fullName ?? tx.customerName ?? 'Walk-in',
                    tx.cashierName ?? '',
                    it.name,
                    it.quantity,
                    it.unitLabel,
                    it.unitPrice,
                    it.discountPct,
                    it.lineTotal,
                    it.costPrice ?? 0,
                    itemCost,
                    (itemRevenue - itemCost).toFixed(0),
                    tx.total,
                    txProfit(tx).toFixed(0),
                    tx.payments?.[0]?.method ?? '',
                    tx.status,
                  ]);
                }
              }
              downloadCsv(`sales-transactions-${from}-to-${to}.csv`, rows,
                ['Receipt No', 'Date & Time', 'Customer', 'Cashier', 'Product', 'Qty', 'Unit', 'Unit Price', 'Discount %', 'Line Total', 'Cost Price', 'Total Cost', 'Line Profit', 'Tx Total', 'Tx Profit', 'Payment', 'Status']
              );
            }}
          >
            <Download size={13} className="mr-1" /> {t('reports.exportCsv')}
          </button>
        </div>
      </div>

      {/* Report tabs */}
      <div className="flex items-center gap-1 bg-stone-100 rounded-lg p-1 w-fit">
        {visibleTabs.map(({ to: tabTo, label, icon: Icon }) => (
          <Link key={tabTo} to={tabTo}
            className={`flex items-center gap-1.5 px-4 py-1.5 text-xs rounded-md transition-colors font-medium ${
              location.pathname === tabTo ? 'bg-white shadow-sm text-stone-900' : 'text-stone-500 hover:text-stone-700'
            }`}
          >
            <Icon size={13} />{isHotel && label === 'By Seller' ? 'By Receptionist' : label}
          </Link>
        ))}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1 bg-stone-100 rounded-lg p-1">
          {(['day', 'week', 'month'] as const).map(p => (
            <button key={p} onClick={() => selectPeriod(p)}
              className={`px-3 py-1.5 text-xs rounded-md transition-colors capitalize ${
                period === p ? 'bg-white shadow-sm text-stone-900 font-medium' : 'text-stone-500 hover:text-stone-700'
              }`}
            >
              {p === 'day' ? t('reports.day') : p === 'week' ? t('reports.week') : t('reports.month')}
            </button>
          ))}
        </div>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="input w-auto text-xs" />
        <span className="text-stone-400 text-xs">to</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="input w-auto text-xs" />
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-stone-400 shrink-0">{t('reports.paymentMethod')}:</span>
          {[
            { value: '',            label: t('reports.allMethods') },
            { value: 'CASH',        label: 'Cash' },
            { value: 'MOBILE_MONEY',label: 'Mobile' },
            { value: 'CARD',        label: 'Card' },
            { value: 'DEBIT',       label: 'Debit' },
          ].map(({ value, label }) => (
            <button
              key={value}
              onClick={() => setPmFilter(value)}
              className={`px-3 py-1 text-xs rounded-full border font-medium transition-colors ${
                pmFilter === value
                  ? 'border-primary-500 bg-primary-500 text-white shadow-sm'
                  : 'border-stone-200 text-stone-600 hover:border-primary-300 hover:text-primary-600 bg-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {isError && (
        <div className="card p-4 border-red-200 bg-red-50 text-red-700 text-sm">
          {(error as {response?:{data?:{message?:string}}})?.response?.data?.message || 'Failed to load report data.'}
        </div>
      )}

      {isLoading ? (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[...Array(4)].map((_, i) => <div key={i} className="card p-5 animate-pulse h-24 bg-stone-100" />)}
        </div>
      ) : !isError && (
        <>
          {/* Summary stats */}
          {(() => {
            const sm         = data?.summary;
            const revenue    = sm?.revenue ?? 0;
            const grossProfit = sm?.grossProfit ?? 0;
            const debtAmount = sm?.debtAmount ?? 0;
            const debtGP     = sm?.debtGrossProfit ?? 0;
            const expenses   = sm?.expenses ?? 0;
            const netProfit  = sm?.netProfit ?? (grossProfit - expenses);
            // Combined profit: products + consignment, with expenses deducted once
            const consignmentProfit = sm?.consignmentProfit ?? consignment.profit;
            const totalNetProfit    = sm?.totalNetProfit ?? (grossProfit + consignmentProfit - expenses);

            type Card = { label: string; value: string; note?: string; noteClass?: string; valueClass?: string; highlight?: boolean };
            const cards: Card[] = isHotel
              ? [
                  { label: t('reports.totalRevenue'), value: fmt(revenue),
                    note: debtAmount > 0 ? `${fmt(debtAmount)} unpaid` : undefined, noteClass: 'text-amber-600' },
                  { label: 'Check-ins', value: String(sm?.transactions ?? 0) },
                  { label: 'Avg Stay Revenue', value: fmt(sm?.avgTicket ?? 0) },
                  { label: 'Outstanding (Active)', value: fmt(outstandingTotal),
                    note: activeFolios.length > 0 ? `${activeFolios.length} active guest${activeFolios.length !== 1 ? 's' : ''} not yet settled` : undefined,
                    noteClass: 'text-amber-600' },
                  { label: 'Expenses', value: fmt(expenses), valueClass: 'text-red-600' },
                  { label: 'Net Profit', value: fmt(netProfit), valueClass: netProfit >= 0 ? 'text-emerald-600' : 'text-red-600',
                    note: 'Revenue − expenses', noteClass: 'text-stone-400' },
                  { label: t('reports.totalNetProfit'), value: fmt(totalNetProfit), valueClass: totalNetProfit >= 0 ? 'text-emerald-600' : 'text-red-600',
                    note: t('reports.totalNetProfitNoteHotel'), noteClass: 'text-stone-400', highlight: true },
                ]
              : [
                  { label: t('reports.totalRevenue'), value: fmt(revenue),
                    note: debtAmount > 0 ? `incl. ${fmt(debtAmount)} unpaid credit` : undefined, noteClass: 'text-amber-600' },
                  { label: t('reports.transactions'), value: String(sm?.transactions ?? 0) },
                  { label: t('reports.avgTicket'), value: fmt(sm?.avgTicket ?? 0) },
                  { label: t('reports.grossProfit'), value: fmt(grossProfit), valueClass: 'text-emerald-600',
                    note: debtGP > 0 ? `${fmt(debtGP)} not yet collected` : undefined, noteClass: 'text-amber-600' },
                  { label: 'Expenses', value: fmt(expenses), valueClass: 'text-red-600' },
                  { label: 'Net Profit', value: fmt(netProfit), valueClass: netProfit >= 0 ? 'text-emerald-600' : 'text-red-600',
                    note: 'Gross profit − expenses', noteClass: 'text-stone-400' },
                  { label: t('reports.totalNetProfit'), value: fmt(totalNetProfit), valueClass: totalNetProfit >= 0 ? 'text-emerald-600' : 'text-red-600',
                    note: t('reports.totalNetProfitNote'), noteClass: 'text-stone-400', highlight: true },
                ];

            return (
              <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
                {cards.map(s => (
                  <div key={s.label} className={`card p-5 ${s.highlight ? 'border-l-4 border-l-primary-500 bg-primary-50/30' : ''}`}>
                    <p className={`stat-value ${s.valueClass ?? ''}`}>{s.value}</p>
                    <p className="stat-label">{s.label}</p>
                    {s.note && <p className={`text-[10px] mt-1 ${s.noteClass ?? 'text-stone-400'}`}>{s.note}</p>}
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Consignment sales — goods sold on behalf of partners (separate stream) */}
          {hasConsignment && (
            <div className="card p-5 border-l-4 border-l-primary-400">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-sm font-semibold text-stone-700">{t('reports.consignmentSales')}</h3>
                  <p className="text-[11px] text-stone-400 mt-0.5">{t('reports.consignmentNote')}</p>
                </div>
                <Link to="/consignment" className="text-xs text-primary-600 hover:text-primary-700 font-medium">
                  {t('common.view')} →
                </Link>
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div>
                  <p className="stat-value">{fmt(consignment.revenue)}</p>
                  <p className="stat-label">{t('reports.consignmentRevenue')}</p>
                </div>
                <div>
                  <p className="stat-value text-emerald-600">{fmt(consignment.profit)}</p>
                  <p className="stat-label">{t('reports.consignmentProfit')}</p>
                </div>
                <div>
                  <p className="stat-value">{consignment.salesCount}</p>
                  <p className="stat-label">{t('reports.salesCount')}</p>
                </div>
                <div>
                  <p className="stat-value">{consignment.totalQty}</p>
                  <p className="stat-label">{t('reports.totalQty')}</p>
                </div>
              </div>

              {/* Breakdown by payment method */}
              {consignmentPayments.length > 0 && (
                <div className="mt-4 pt-4 border-t border-stone-100">
                  <p className="text-[11px] font-semibold text-stone-500 uppercase tracking-wide mb-2">
                    {t('reports.byPaymentMethod')}
                  </p>
                  <div className="space-y-1.5">
                    {consignmentPayments.map(p => (
                      <div key={p.method} className="flex items-center justify-between text-xs">
                        <span className="badge badge-stone">{p.label}</span>
                        <div className="flex items-center gap-3 text-right">
                          <span className="text-stone-400">{p.salesCount} {p.salesCount === 1 ? 'sale' : 'sales'}</span>
                          <span className="text-emerald-600 w-24">{fmt(p.totalProfit)}</span>
                          <span className="font-medium text-stone-900 w-28">{fmt(p.totalRevenue)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Stock investment — cash flow context for goods purchased */}
          {!isHotel && (
            <div className="card p-5 border-l-4 border-l-amber-400 bg-amber-50/30">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-sm font-semibold text-stone-700">Stock Investment</h3>
                  <p className="text-[11px] text-stone-400 mt-0.5">
                    Showing {from === to ? from : `${from} → ${to}`}
                    {period === 'day' && (
                      <span className="ml-1 text-amber-600">— switch to Week or Month to see PO totals</span>
                    )}
                  </p>
                </div>
                <Link to="/inventory/purchase-orders" className="text-xs text-primary-600 hover:text-primary-700 font-medium">
                  View POs →
                </Link>
              </div>
              <div className="grid grid-cols-3 gap-4">
                <div>
                  <p className="stat-value text-amber-700">{fmt(data?.summary.stockPurchased ?? 0)}</p>
                  <p className="stat-label">Received this period</p>
                  <p className="text-[10px] text-stone-400 mt-0.5">Goods that arrived in stock</p>
                </div>
                <div>
                  <p className="stat-value text-orange-700">{fmt(data?.summary.ordersCommitted ?? 0)}</p>
                  <p className="stat-label">Orders placed this period</p>
                  <p className="text-[10px] text-stone-400 mt-0.5">Cash committed (order date)</p>
                </div>
                <div>
                  <p className="stat-value text-stone-700">{fmt(data?.summary.inventoryValue ?? 0)}</p>
                  <p className="stat-label">Stock on hand (at cost)</p>
                  <p className="text-[10px] text-stone-400 mt-0.5">Current inventory value</p>
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Revenue chart */}
            <div className="card p-5 lg:col-span-2">
              <h3 className="text-sm font-semibold text-stone-700 mb-4">
                {`${t('reports.revenue')} — ${period}`}
              </h3>
              {(data?.byDay ?? []).length === 0 ? (
                <div className="flex items-center justify-center h-[200px] text-stone-400 text-sm">No transactions in this period</div>
              ) : (
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={data?.byDay ?? []} barSize={16}>
                    <XAxis dataKey="date" tick={{ fontSize: 10 }} tickLine={false} axisLine={false}
                      tickFormatter={v => new Date(v + 'T00:00:00Z').toLocaleDateString('en-TZ', { month: 'short', day: 'numeric' })} />
                    <YAxis tick={{ fontSize: 10 }} tickLine={false} axisLine={false}
                      tickFormatter={v => `${(v / 1000).toFixed(0)}k`} />
                    <Tooltip formatter={(v: number) => fmt(v)} />
                    <Bar dataKey="revenue" fill="#a66624" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>

            {/* Payment methods */}
            <div className="card p-5">
              <h3 className="text-sm font-semibold text-stone-700 mb-4">{t('reports.byPaymentMethod')}</h3>
              {(() => {
                // Filter out zero-amount entries (e.g. unsettled DEBIT)
                const pmData = (data?.byPaymentMethod ?? []).filter(p => p.total > 0);
                if (pmData.length === 0) return (
                  <div className="flex items-center justify-center h-[200px] text-stone-400 text-sm">No payment data</div>
                );
                return (
                  <>
                    <ResponsiveContainer width="100%" height={180}>
                      <PieChart>
                        <Pie
                          data={pmData}
                          dataKey="total"
                          nameKey="label"
                          cx="50%" cy="50%"
                          outerRadius={70}
                          label={false}
                          labelLine={false}
                        >
                          {pmData.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                        </Pie>
                        <Tooltip formatter={(v: number) => fmt(v)} />
                      </PieChart>
                    </ResponsiveContainer>
                    {/* Legend below chart */}
                    <div className="mt-2 space-y-1">
                      {pmData.map((p, i) => {
                        const total = pmData.reduce((s, x) => s + x.total, 0);
                        const pct   = total > 0 ? Math.round((p.total / total) * 100) : 0;
                        return (
                          <div key={p.label} className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-2">
                              <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: PIE_COLORS[i % PIE_COLORS.length] }} />
                              <span className="text-stone-600">{p.label}</span>
                            </div>
                            <div className="flex items-center gap-2 text-right">
                              <span className="text-stone-400">{pct}%</span>
                              <span className="font-medium text-stone-900 w-24">{fmt(p.total)}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>
          </div>

          {/* Expandable transactions by day */}
          {(data?.byDay ?? []).length > 0 && (
            <div className="card">
              <div className="px-5 py-3 border-b border-stone-100 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-stone-700">Transactions by day</h3>
                <div className="flex items-center gap-3">
                  <p className="text-xs text-stone-400 hidden sm:block">Click a row to expand individual transactions</p>
                  <TableSearch value={byDayTable.search} onChange={byDayTable.setSearch} placeholder="Search date…" className="max-w-[11rem]" />
                </div>
              </div>
              <div className="table-wrapper overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <SortableTh field="date" sort={byDayTable.sort} onSort={byDayTable.toggleSort}>{t('reports.date')}</SortableTh>
                      <SortableTh field="txCount" sort={byDayTable.sort} onSort={byDayTable.toggleSort}>{t('reports.transactions')}</SortableTh>
                      <SortableTh field="revenue" sort={byDayTable.sort} onSort={byDayTable.toggleSort}>{t('reports.revenue')}</SortableTh>
                      <SortableTh field="grossProfit" sort={byDayTable.sort} onSort={byDayTable.toggleSort} className="text-emerald-700">{t('reports.grossProfit')}</SortableTh>
                      <SortableTh field="avgTicket" sort={byDayTable.sort} onSort={byDayTable.toggleSort}>{t('reports.avgTicket')}</SortableTh>
                    </tr>
                  </thead>
                  <tbody>
                    {byDayTable.view.map(day => (
                      <DayRow key={day.date} day={day} shopId={shopId} pmFilter={pmFilter} period={period} isHotel={isHotel} />
                    ))}
                    {byDayTable.total === 0 && (
                      <tr><td colSpan={5} className="text-center text-stone-400 py-6">{t('common.noData')}</td></tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-stone-200 bg-stone-50">
                      <td className="font-semibold text-stone-700 py-2 px-3">{t('common.total')}</td>
                      <td className="font-bold">{data?.summary.transactions ?? 0}</td>
                      <td className="font-bold">{fmt(data?.summary.revenue ?? 0)}</td>
                      <td className="font-bold text-emerald-600">{fmt(data?.summary.grossProfit ?? 0)}</td>
                      <td className="font-bold">{fmt(data?.summary.avgTicket ?? 0)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <TablePagination page={byDayTable.page} pageCount={byDayTable.pageCount} total={byDayTable.total} pageSize={byDayTable.pageSize} onPage={byDayTable.setPage} onPageSize={byDayTable.setPageSize} />
            </div>
          )}

          {/* Top products */}
          <div className="card">
            <div className="px-5 py-4 border-b border-stone-100 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-stone-700">{isHotel ? 'Revenue by Room Type' : t('reports.topProducts')}</h3>
              <TableSearch value={topProductsTable.search} onChange={topProductsTable.setSearch} placeholder={isHotel ? 'Search room type…' : 'Search product…'} className="max-w-[13rem]" />
            </div>
            <div className="table-wrapper">
              <table className="table">
                <thead><tr>
                  <th>#</th>
                  <SortableTh field="name" sort={topProductsTable.sort} onSort={topProductsTable.toggleSort}>{isHotel ? 'Room Type' : t('reports.product')}</SortableTh>
                  <SortableTh field="revenue" sort={topProductsTable.sort} onSort={topProductsTable.toggleSort}>{t('reports.revenue')}</SortableTh>
                  <SortableTh field="qty" sort={topProductsTable.sort} onSort={topProductsTable.toggleSort}>{isHotel ? 'Total Nights' : t('reports.totalQty')}</SortableTh>
                </tr></thead>
                <tbody>
                  {topProductsTable.view.map((p, i) => (
                    <tr key={(topProductsTable.page - 1) * topProductsTable.pageSize + i}>
                      <td className="text-stone-400">{(topProductsTable.page - 1) * topProductsTable.pageSize + i + 1}</td>
                      <td className="font-medium">{p.name}</td>
                      <td>{fmt(p.revenue)}</td>
                      <td>{p.qty}</td>
                    </tr>
                  ))}
                  {topProductsTable.total === 0 && <tr><td colSpan={4} className="text-center text-stone-400 py-6">{t('common.noData')}</td></tr>}
                </tbody>
              </table>
            </div>
            <TablePagination page={topProductsTable.page} pageCount={topProductsTable.pageCount} total={topProductsTable.total} pageSize={topProductsTable.pageSize} onPage={topProductsTable.setPage} onPageSize={topProductsTable.setPageSize} />
          </div>
        </>
      )}
    </div>
  );
}
