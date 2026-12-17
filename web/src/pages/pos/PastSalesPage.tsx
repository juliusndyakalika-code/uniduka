import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Search, Plus, Minus, Trash2, Banknote, Smartphone, CreditCard, Lock, UserPlus, X } from 'lucide-react';
import api from '../../api/client';
import { useAuthStore } from '../../store/authStore';
import { toast, errorMessage } from '../../lib/toast';

/**
 * Recording sales that were made on an earlier day and not entered then.
 *
 * Its own page, away from the till, so nobody at the counter wonders which
 * day a sale is going to. The day is chosen first and stays visible on every
 * part of the page. Owner only, up to seven days back; the server enforces
 * the same rules and marks each sale as entered later.
 *
 * A sale can be paid in full, part paid, or wholly on credit. Any balance
 * needs a customer and goes to the Debts page dated to the day of the sale.
 */

interface Product { id: string; name: string; sellingPrice: number; unit?: string | null; stock: number }
interface Line { productId: string; name: string; unit: string; qty: number; price: number }
interface Tx {
  id: string; receiptNo: string; total: number; createdAt: string; enteredAt?: string | null;
  status: string; cashierName?: string | null;
  items: { name: string; quantity: number; unitLabel: string }[];
  payments?: { method: string; amount: number }[];
  customer?: { fullName: string } | null;
}
interface Customer { id: string; fullName: string; phone?: string | null }
interface Tender { method: Method; amount: string }
type Method = 'CASH' | 'MOBILE_MONEY' | 'CARD';
type PayMode = 'full' | 'part' | 'credit';

const METHODS = [
  { key: 'CASH', icon: Banknote },
  { key: 'MOBILE_MONEY', icon: Smartphone },
  { key: 'CARD', icon: CreditCard },
] as const;

const money = (n: number) => `TZS ${Math.round(n).toLocaleString('en-US')}`;
/** What is still unpaid on a recorded sale (0 unless part of it was on credit). */
const owed = (x: Tx) => (x.status === 'COMPLETED' && x.payments?.some(p => p.method === 'DEBIT')
  ? Math.max(0, x.total - x.payments.filter(p => p.method !== 'DEBIT').reduce((s, p) => s + p.amount, 0)) : 0);
const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export default function PastSalesPage() {
  const { t } = useTranslation();
  const { user } = useAuthStore();
  const qc = useQueryClient();

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.now() - (i + 1) * 86_400_000);
    return {
      value: ymd(d),
      label: i === 0 ? t('pastSales.yesterday') : d.toLocaleDateString('en-GB', { weekday: 'short' }),
      date: d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
      long: d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }),
    };
  }), [t]);

  const [day, setDay] = useState(days[0].value);
  const chosen = days.find(d => d.value === day)!;
  const [q, setQ] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [mode, setMode] = useState<PayMode>('full');
  const [method, setMethod] = useState<Method>('CASH');
  const [tenders, setTenders] = useState<Tender[]>([{ method: 'CASH', amount: '' }]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [cq, setCq] = useState('');
  const [newCust, setNewCust] = useState<{ name: string; phone: string } | null>(null);
  const [note, setNote] = useState('');

  const { data: found = [] } = useQuery<Product[]>({
    queryKey: ['past-sales-products', q],
    queryFn: () => api.get('/inventory/products', { params: { search: q, limit: 12 } }).then(r => r.data.data),
    enabled: q.trim().length >= 2,
    staleTime: 30_000,
  });

  const { data: recorded = [] } = useQuery<Tx[]>({
    queryKey: ['past-sales-recorded', day],
    queryFn: () => api.get('/pos/transactions', { params: { from: day, to: day, limit: 500 } })
      .then(r => (r.data.data as Tx[]).filter(x => x.enteredAt)),
  });

  const { data: customers = [] } = useQuery<Customer[]>({
    queryKey: ['past-sales-customers', cq],
    queryFn: () => api.get('/crm', { params: { search: cq, limit: 8 } }).then(r => r.data.data),
    enabled: !customer && cq.trim().length >= 1,
    staleTime: 30_000,
  });

  const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
  const paid = mode === 'full' ? total
    : mode === 'credit' ? 0
    : tenders.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const balance = Math.max(0, total - paid);
  const overpaid = paid > total;
  const needsCustomer = lines.length > 0 && balance > 0 && !customer;

  const setTender = (i: number, patch: Partial<Tender>) =>
    setTenders(ts => ts.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const addCustomer = useMutation({
    mutationFn: () => api.post('/crm', { fullName: newCust!.name.trim(), phone: newCust!.phone.trim() || undefined }),
    meta: { silent: true, silentError: true },
    onSuccess: (r) => {
      setCustomer(r.data.data as Customer); setNewCust(null); setCq('');
      qc.invalidateQueries({ queryKey: ['customers'] });
    },
    onError: (e) => toast.error(errorMessage(e) ?? t('toast.failed')),
  });

  const add = (p: Product) => {
    setLines(ls => {
      const i = ls.findIndex(l => l.productId === p.id);
      if (i >= 0) return ls.map((l, j) => (j === i ? { ...l, qty: l.qty + 1 } : l));
      return [...ls, { productId: p.id, name: p.name, unit: p.unit || 'ea', qty: 1, price: p.sellingPrice }];
    });
    setQ('');
  };
  const update = (i: number, patch: Partial<Line>) =>
    setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const save = useMutation({
    mutationFn: () => api.post('/pos/transactions', {
      saleDate: day,
      items: lines.map(l => ({ productId: l.productId, quantity: l.qty, unitPrice: l.price, unitLabel: l.unit })),
      // A balance is booked as credit with a DEBIT line of 0, as the till does.
      payments: [
        ...(mode === 'full' ? [{ method, amount: total }]
          : mode === 'part' ? tenders.filter(x => Number(x.amount) > 0).map(x => ({ method: x.method, amount: Number(x.amount) }))
          : []),
        ...(balance > 0 ? [{ method: 'DEBIT', amount: 0 }] : []),
      ],
      customerId: customer?.id,
      note: note.trim() || undefined,
    }),
    meta: { success: t('pastSales.saved', { day: chosen.long }) },
    onSuccess: () => {
      // Back to a plain paid sale with no customer, so one person's debt is
      // never carried onto the next sale.
      setLines([]); setNote(''); setMode('full'); setCustomer(null); setCq(''); setNewCust(null);
      setTenders([{ method: 'CASH', amount: '' }]);
      qc.invalidateQueries({ queryKey: ['debts'] });
      qc.invalidateQueries({ queryKey: ['attention'] });
      qc.invalidateQueries({ queryKey: ['past-sales-recorded', day] });
      qc.invalidateQueries({ queryKey: ['products'] });
    },
  });

  if (user?.role !== 'ACCOUNT_OWNER') {
    return (
      <div className="card p-8 max-w-lg text-center space-y-2">
        <Lock size={22} className="mx-auto text-stone-400" />
        <p className="font-semibold text-stone-900">{t('pastSales.ownerOnly')}</p>
        <Link to="/pos" className="text-sm text-primary-700 font-semibold">{t('nav.pos')}</Link>
      </div>
    );
  }

  const valid = lines.length > 0 && lines.every(l => l.qty > 0 && l.price > 0)
    && !overpaid && !needsCustomer && (mode !== 'part' || paid > 0);

  return (
    <div className="space-y-5 max-w-4xl">
      <div className="page-header">
        <div className="flex items-center gap-2">
          <CalendarClock size={20} className="text-primary-700" />
          <div>
            <h1 className="page-title">{t('pastSales.title')}</h1>
            <p className="page-subtitle">{t('pastSales.subtitle')}</p>
          </div>
        </div>
      </div>

      {/* 1. The day, chosen before anything else */}
      <section className="card p-4 sm:p-5 space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-stone-500">{t('pastSales.whichDay')}</p>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('pastSales.whichDay')}>
          {days.map(d => (
            <button key={d.value} role="radio" aria-checked={day === d.value} onClick={() => setDay(d.value)}
              className={`px-3.5 py-2 rounded-xl text-left transition-colors border ${
                day === d.value ? 'border-primary-600 bg-primary-50 text-primary-800' : 'border-stone-200 text-stone-600 hover:border-stone-400'}`}>
              <span className="block text-xs font-bold">{d.label}</span>
              <span className="block text-[11px] opacity-80">{d.date}</span>
            </button>
          ))}
        </div>
        <p className="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          {t('pastSales.notice', { day: chosen.long })}
        </p>
      </section>

      {/* 2. What was sold */}
      <section className="card p-4 sm:p-5 space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-stone-500">{t('pastSales.whatSold')}</p>
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
          <input className="input pl-9" value={q} onChange={e => setQ(e.target.value)}
            placeholder={t('pastSales.searchProduct')} aria-label={t('pastSales.searchProduct')} />
          {q.trim().length >= 2 && found.length > 0 && (
            <ul className="absolute z-10 mt-1 w-full card p-1 max-h-72 overflow-y-auto">
              {found.map(p => (
                <li key={p.id}>
                  <button onClick={() => add(p)} className="w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg text-left hover:bg-stone-100">
                    <span className="text-sm text-stone-800 truncate">{p.name}</span>
                    <span className="text-xs text-stone-500 shrink-0 tabular-nums">{money(p.sellingPrice)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {lines.length === 0 ? (
          <p className="text-sm text-stone-400 py-3">{t('pastSales.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wider text-stone-400 text-left">
                  <th className="py-1.5 pr-3 font-semibold">{t('pastSales.product')}</th>
                  <th className="py-1.5 pr-3 font-semibold">{t('pastSales.qty')}</th>
                  <th className="py-1.5 pr-3 font-semibold">{t('pastSales.price')}</th>
                  <th className="py-1.5 pr-3 font-semibold text-right">{t('pastSales.lineTotal')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.productId} className="border-t border-stone-100">
                    <td className="py-2 pr-3 text-stone-800">{l.name}</td>
                    <td className="py-2 pr-3">
                      <div className="inline-flex items-center gap-1">
                        <button onClick={() => update(i, { qty: Math.max(1, l.qty - 1) })} className="p-1 rounded-md hover:bg-stone-100" aria-label="One less"><Minus size={13} /></button>
                        <input className="input w-16 py-1 text-center tabular-nums" inputMode="decimal" value={l.qty}
                          onChange={e => update(i, { qty: Number(e.target.value) || 0 })} aria-label={`${t('pastSales.qty')} ${l.name}`} />
                        <button onClick={() => update(i, { qty: l.qty + 1 })} className="p-1 rounded-md hover:bg-stone-100" aria-label="One more"><Plus size={13} /></button>
                        <span className="text-xs text-stone-400">{l.unit}</span>
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <input className="input w-28 py-1 tabular-nums" inputMode="decimal" value={l.price}
                        onChange={e => update(i, { price: Number(e.target.value) || 0 })} aria-label={`${t('pastSales.price')} ${l.name}`} />
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums font-semibold text-stone-900">{money(l.qty * l.price)}</td>
                    <td className="py-2 text-right">
                      <button onClick={() => setLines(ls => ls.filter((_, j) => j !== i))} className="p-1.5 rounded-md text-stone-400 hover:text-red-600 hover:bg-red-50" aria-label={`Remove ${l.name}`}>
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. Payment and save */}
      <section className="card p-4 sm:p-5 space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-stone-500">{t('pastSales.howPaid')}</p>
        <div className="inline-flex flex-wrap rounded-xl bg-stone-200/60 p-1 text-sm font-semibold" role="radiogroup" aria-label={t('pastSales.howPaid')}>
          {(['full', 'part', 'credit'] as const).map(m => (
            <button key={m} role="radio" aria-checked={mode === m} onClick={() => setMode(m)}
              className={`px-3.5 py-1.5 rounded-lg transition-colors ${mode === m ? 'bg-white text-stone-900 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}>
              {t(`pastSales.mode.${m}`)}
            </button>
          ))}
        </div>

        {mode === 'full' && (
          <div className="flex flex-wrap gap-2">
            {METHODS.map(({ key, icon: Icon }) => (
              <button key={key} onClick={() => setMethod(key)} aria-pressed={method === key}
                className={`flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-sm border ${
                  method === key ? 'border-primary-600 bg-primary-50 text-primary-800 font-semibold' : 'border-stone-200 text-stone-600'}`}>
                <Icon size={15} /> {t(`pastSales.method.${key}`)}
              </button>
            ))}
          </div>
        )}

        {mode === 'part' && (
          <div className="space-y-2">
            {tenders.map((x, i) => (
              <div key={i} className="flex items-center gap-2">
                <select className="input w-40 shrink-0" value={x.method} aria-label={t('pastSales.howPaid')}
                  onChange={e => setTender(i, { method: e.target.value as Method })}>
                  {METHODS.map(({ key }) => <option key={key} value={key}>{t(`pastSales.method.${key}`)}</option>)}
                </select>
                <input className="input tabular-nums min-w-0" inputMode="decimal" value={x.amount} aria-label={t('pastSales.amountPaid')}
                  placeholder={t('pastSales.amountPaid')} onChange={e => setTender(i, { amount: e.target.value.replace(/[^0-9.]/g, '') })} />
                {tenders.length > 1 && (
                  <button onClick={() => setTenders(ts => ts.filter((_, j) => j !== i))} aria-label={t('common.delete')}
                    className="p-1.5 rounded-md text-stone-400 hover:text-red-600"><X size={14} /></button>
                )}
              </div>
            ))}
            <button onClick={() => setTenders(ts => [...ts, { method: 'MOBILE_MONEY', amount: '' }])}
              className="flex items-center gap-1 text-xs font-semibold text-primary-700">
              <Plus size={13} /> {t('pastSales.addPayment')}
            </button>
          </div>
        )}

        {/* Optional on a paid sale, required as soon as something is owed */}
        <div>
          <p className="text-xs font-semibold text-stone-600 mb-1.5">
            {t(balance > 0 ? 'pastSales.customerRequired' : 'pastSales.customerOptional')}
          </p>
          {customer ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2">
              <span className="text-sm text-stone-900 truncate">{customer.fullName}{customer.phone ? <span className="text-stone-400"> · {customer.phone}</span> : null}</span>
              <button onClick={() => setCustomer(null)} aria-label={t('pastSales.changeCustomer')} className="p-1 text-stone-400 hover:text-stone-700"><X size={14} /></button>
            </div>
          ) : newCust ? (
            <div className="flex flex-wrap gap-2">
              <input className="input flex-1 min-w-[9rem]" autoFocus value={newCust.name} placeholder={t('pastSales.customerName')} aria-label={t('pastSales.customerName')}
                onChange={e => setNewCust({ ...newCust, name: e.target.value })} />
              <input className="input flex-1 min-w-[9rem]" inputMode="tel" value={newCust.phone} placeholder={t('pastSales.customerPhone')} aria-label={t('pastSales.customerPhone')}
                onChange={e => setNewCust({ ...newCust, phone: e.target.value })} />
              <button className="btn-secondary" disabled={!newCust.name.trim() || addCustomer.isPending} onClick={() => addCustomer.mutate()}>{t('pastSales.addCustomer')}</button>
              <button onClick={() => setNewCust(null)} aria-label={t('common.cancel')} className="p-2 text-stone-400"><X size={14} /></button>
            </div>
          ) : (
            <>
              <input className="input" value={cq} onChange={e => setCq(e.target.value)}
                placeholder={t('pastSales.searchCustomer')} aria-label={t('pastSales.searchCustomer')} />
              {cq.trim() && (
                <ul className="mt-1 rounded-xl border border-stone-200 p-1 max-h-56 overflow-y-auto" data-customers>
                  {customers.map(c => (
                    <li key={c.id}>
                      <button onClick={() => { setCustomer(c); setCq(''); }} className="w-full flex justify-between gap-3 px-3 py-2 rounded-lg text-left text-sm hover:bg-stone-100">
                        <span className="truncate text-stone-800">{c.fullName}</span><span className="text-xs text-stone-400 shrink-0">{c.phone}</span>
                      </button>
                    </li>
                  ))}
                  <li>
                    <button onClick={() => setNewCust({ name: cq.trim(), phone: '' })} className="w-full flex items-center gap-1.5 px-3 py-2 rounded-lg text-left text-sm font-semibold text-primary-700 hover:bg-stone-100">
                      <UserPlus size={14} /> {t('pastSales.newCustomer', { name: cq.trim() })}
                    </button>
                  </li>
                </ul>
              )}
            </>
          )}
        </div>

        {overpaid && <p className="text-[12px] text-red-600" role="alert">{t('pastSales.overpaid')}</p>}
        {lines.length > 0 && balance > 0 && (
          <p className="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2" role="status">
            {customer
              ? t('pastSales.onCredit', { amount: money(balance), name: customer.fullName })
              : t('pastSales.needCustomer', { amount: money(balance) })}
          </p>
        )}
        <input className="input" value={note} onChange={e => setNote(e.target.value)} maxLength={200}
          placeholder={t('pastSales.note')} aria-label={t('pastSales.note')} />
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-lg font-bold text-stone-900 tabular-nums">{money(total)}</p>
          <button className="btn-primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? t('pastSales.saving') : t('pastSales.save', { day: `${chosen.label} ${chosen.date}` })}
          </button>
        </div>
      </section>

      {/* What has been recorded for that day so far */}
      <section className="card p-4 sm:p-5">
        <p className="text-xs font-bold uppercase tracking-widest text-stone-500 mb-2">
          {t('pastSales.recordedFor', { day: chosen.long })}
        </p>
        {recorded.length === 0 ? (
          <p className="text-sm text-stone-400">{t('pastSales.noneYet')}</p>
        ) : (
          <ul className="divide-y divide-stone-100">
            {recorded.map(x => (
              <li key={x.id} className="py-2 flex items-start justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <p className="font-mono text-xs text-stone-700">{x.receiptNo}
                    {x.status === 'VOIDED' && <span className="ml-1 text-[10px] bg-red-100 text-red-600 rounded px-1 font-sans">VOID</span>}
                  </p>
                  <p className="text-stone-600 truncate">{x.items.map(i => `${i.name} ×${i.quantity}`).join(', ')}</p>
                  <p className="text-[11px] text-stone-400">
                    {t('pastSales.enteredOn', { when: new Date(x.enteredAt!).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })}
                    {x.cashierName ? ` · ${x.cashierName}` : ''}
                  </p>
                </div>
                <span className="shrink-0 text-right">
                  <span className="block font-semibold tabular-nums text-stone-900">{money(x.total)}</span>
                  {owed(x) > 0 && <span className="block text-[11px] text-amber-700 tabular-nums">{t('pastSales.owes', { amount: money(owed(x)) })}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
