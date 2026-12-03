import { useSearchParams } from 'react-router-dom';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, Plus, Minus, Trash2, CreditCard, Banknote, Smartphone,
  Printer, X, Tag, User, UserPlus, DollarSign, RotateCcw, ChevronDown,
  AlertTriangle, Check, Clock, ShoppingCart, Package, ScanLine,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import api from '../../api/client';
import { useAuthStore } from '../../store/authStore';
import { printReceipt as doPrint, printReceiptInline, type ReceiptData } from '../../utils/printReceipt';
import { saleFeedback } from '../../utils/saleFeedback';
import { useBarcodeScanner } from '../../hooks/useBarcodeScanner';
import CameraScanner from '../../components/CameraScanner';

// ── Types ──────────────────────────────────────────────────────────────────
interface Product {
  id: string; name: string; sku: string; sellingPrice: number;
  unit: string; stock: number; category?: string;
}
interface Customer { id: string; fullName: string; phone?: string; email?: string; loyaltyPoints?: number; }
interface CartItem { product: Product; qty: number; discountPct: number; overridePrice: number | null; priceInput: string | null; }
interface ReceiptItem { name: string; qty: number; unitPrice: number; discountPct: number; lineTotal: number; unit: string; }
interface Receipt {
  receiptNo: string; total: number; change: number;
  subtotal: number; discount: number; paymentMethod: string; cashReceived: number;
  mmProvider?: string; paymentRef?: string;
  shopName: string; shopAddress?: string; shopCity?: string; shopPhone?: string;
  tin?: string; vrn?: string; taxMode?: string;
  customerName?: string; customerTin?: string;
  currency: 'TZS' | 'USD'; exchangeRate: number;
  items: ReceiptItem[];
  printedAt: string;
  payments?: { method: string; amount: number }[];
  amountPaid?: number; balanceDue?: number;
}
interface Tender { method: string; amount: string; reference: string; providerName: string; }
interface ShopDetail {
  id: string; tradingName: string; addressLine1?: string; city?: string;
  phone?: string; tin?: string; vrn?: string; taxMode?: string;
  mobileMoneyProviders?: string[];
  autoPrintReceipts?: boolean;
}
interface TxForVoid {
  id: string; receiptNo: string; total: number; createdAt: string;
  items: { name: string; quantity: number; unitPrice: number; unitLabel: string; discountPct: number; lineTotal: number }[];
  payments: { method: string; amount: number }[];
  customer?: { fullName: string } | null;
  status: string;
}

const USD_RATE_DEFAULT = 2650;

const fmtTZS = (n: number) =>
  new Intl.NumberFormat('sw-TZ', { style: 'currency', currency: 'TZS', currencyDisplay: 'code', maximumFractionDigits: 0 }).format(n);
const fmtUSD = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(n);

// ── Component ──────────────────────────────────────────────────────────────
export default function PosPage() {
  const { t } = useTranslation();
  const { shopId, shops, user } = useAuthStore();

  // ── Recording a past day's sale (owner only) ───────────────────────────────
  // '' means today. The server enforces the same rules: owner only, at most a
  // week back, never ahead, and the sale is marked as entered later.
  const isOwner = user?.role === 'ACCOUNT_OWNER';
  const [saleDate, setSaleDate] = useState('');
  const pastDays = useMemo(() => {
    const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const label = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(Date.now() - (i + 1) * 86_400_000);
      return { value: ymd(d), label: (i === 0 ? 'Yesterday, ' : '') + label(d) };
    });
  }, []);
  const saleDateLabel = pastDays.find(d => d.value === saleDate)?.label;
  const qc = useQueryClient();
  const searchRef = useRef<HTMLInputElement>(null);
  const customerDropdownRef = useRef<HTMLDivElement>(null);

  const PAYMENT_METHODS = [
    { key: 'CASH',         label: t('pos.cash'),   icon: Banknote },
    { key: 'MOBILE_MONEY', label: t('pos.mobile'),  icon: Smartphone },
    { key: 'CARD',         label: t('pos.card'),   icon: CreditCard },
    { key: 'DEBIT',        label: t('pos.debit'),  icon: Clock },
  ];

  // Cart state
  const [search, setSearch]             = useState('');
  const [cart, setCart]                 = useState<CartItem[]>([]);
  const [paymentMethod, setPaymentMethod]   = useState('CASH');
  const [mmProvider, setMmProvider]         = useState('');
  const [paymentRef, setPaymentRef]         = useState('');
  const [cashReceived, setCashReceived]     = useState('');
  const [discount, setDiscount]             = useState('');
  // Split / partial payments: when on, the cashier enters one or more tenders;
  // any shortfall vs the total is booked as credit for the selected customer.
  const [splitMode, setSplitMode]           = useState(false);
  const [tenders, setTenders]               = useState<Tender[]>([{ method: 'CASH', amount: '', reference: '', providerName: '' }]);
  const [receipt, setReceipt]           = useState<Receipt | null>(null);
  const [customerTin, setCustomerTin]   = useState('');
  const [error, setError]               = useState('');

  // Customer picker
  const [customerQuery, setCustomerQuery]           = useState('');
  const [selectedCustomer, setSelectedCustomer]     = useState<Customer | null>(null);
  const [showCustomerDrop, setShowCustomerDrop]     = useState(false);
  const [showNewCustomer, setShowNewCustomer]       = useState(false);
  const [newCustName, setNewCustName]               = useState('');
  const [newCustPhone, setNewCustPhone]             = useState('');
  const [savingCust, setSavingCust]                 = useState(false);

  // Currency
  const [currency, setCurrency]         = useState<'TZS' | 'USD'>('TZS');
  const [exchangeRate, setExchangeRate] = useState(USD_RATE_DEFAULT);
  const [showRateEdit, setShowRateEdit] = useState(false);

  // Mobile layout
  const [mobileView, setMobileView] = useState<'products' | 'cart'>('products');

  // Return/void modal
  const [showReturn, setShowReturn]     = useState(false);
  const [returnSearch, setReturnSearch] = useState('');
  const [returnTx, setReturnTx]         = useState<TxForVoid | null>(null);
  const [voidReason, setVoidReason]     = useState('');
  const [voidError, setVoidError]       = useState('');

  // Barcode scanner
  const [showCamera, setShowCamera]     = useState(false);
  const [scanFeedback, setScanFeedback] = useState<{ msg: string; ok: boolean } | null>(null);

  // Qty picker (product grid click)
  const [qtyPick, setQtyPick] = useState<{ product: Product; qty: string } | null>(null);
  const qtyPickInputRef = useRef<HTMLInputElement>(null);

  const fmt = (n: number) => currency === 'USD' ? fmtUSD(n / exchangeRate) : fmtTZS(n);

  // ── Shop details ──────────────────────────────────────────────────────────
  const { data: shopDetail } = useQuery<ShopDetail>({
    queryKey: ['shop-detail', shopId],
    queryFn: () => api.get(`/shops/${shopId}`).then(r => r.data.data),
    enabled: !!shopId,
    staleTime: 5 * 60_000,
  });

  // ── Products ──────────────────────────────────────────────────────────────
  const { data: products = [] } = useQuery<Product[]>({
    queryKey: ['pos-products', shopId, search],
    queryFn: () =>
      api.get('/inventory/products', { params: { search, limit: 60, active: 'true' } })
         .then(r => r.data.data as Product[]),
    enabled: !!shopId,
    staleTime: 30_000,
  });

  // ── Customer search ───────────────────────────────────────────────────────
  const { data: customerResults = [] } = useQuery<Customer[]>({
    queryKey: ['customer-search', shopId, customerQuery],
    queryFn: () =>
      api.get('/crm', { params: { search: customerQuery, limit: 8 } })
         .then(r => (r.data.data?.items ?? r.data.data ?? []) as Customer[]),
    enabled: !!shopId && customerQuery.length >= 1,
    staleTime: 10_000,
  });

  // Close customer dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (customerDropdownRef.current && !customerDropdownRef.current.contains(e.target as Node))
        setShowCustomerDrop(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // ── Transactions for return ───────────────────────────────────────────────
  const { data: returnResults = [], refetch: searchReturn, isFetching: searchingReturn } = useQuery<TxForVoid[]>({
    queryKey: ['tx-search', shopId, returnSearch],
    queryFn: () =>
      api.get('/pos/transactions', { params: { search: returnSearch, limit: 20 } })
         .then(r => r.data.data as TxForVoid[]),
    enabled: false,
  });

  // ── Cart helpers ──────────────────────────────────────────────────────────
  const addToCart = useCallback((product: Product) => {
    if (product.stock <= 0) return;
    setCart(prev => {
      const ex = prev.find(i => i.product.id === product.id);
      if (ex) {
        if (ex.qty >= product.stock) return prev;
        return prev.map(i => i.product.id === product.id ? { ...i, qty: i.qty + 1 } : i);
      }
      return [...prev, { product, qty: 1, discountPct: 0, overridePrice: null, priceInput: null }];
    });
  }, []);

  // ── Arriving from search with a product in hand ───────────────────────────
  // The palette's "Add to sale" sends the till a product id. Fetching it here
  // rather than passing the whole object keeps the link shareable and means a
  // stale price cannot ride in from another screen.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const id = params.get('add');
    if (!id) return;
    let cancelled = false;
    api.get(`/inventory/products/${id}`)
      .then(r => { if (!cancelled) addToCart(r.data.data as Product); })
      .catch(() => { /* deleted between searching and arriving */ })
      .finally(() => {
        if (cancelled) return;
        const next = new URLSearchParams(params);
        next.delete('add');
        setParams(next, { replace: true });
      });
    return () => { cancelled = true; };
  }, [params, addToCart, setParams]);

  // ── Barcode scanner handler ───────────────────────────────────────────────
  const handleScan = useCallback(async (barcode: string) => {
    // Clear search field so the barcode text doesn't linger
    setSearch('');
    setShowCamera(false);
    try {
      const res = await api.get('/inventory/products/lookup', { params: { barcode } });
      const product = res.data.data as Product;
      addToCart(product);
      setScanFeedback({ msg: `✓ ${product.name}`, ok: true });
    } catch {
      setScanFeedback({ msg: `Not found: ${barcode}`, ok: false });
    }
    setTimeout(() => setScanFeedback(null), 2500);
  }, [addToCart]);

  useBarcodeScanner(handleScan, { enabled: !showReturn && !showCamera && !qtyPick });

  const confirmQtyPick = () => {
    if (!qtyPick) return;
    const n = Math.round(parseFloat(qtyPick.qty));
    if (isNaN(n) || n < 1) { setQtyPick(null); return; }
    const qty = Math.min(n, qtyPick.product.stock);
    setCart(prev => {
      const ex = prev.find(i => i.product.id === qtyPick.product.id);
      if (ex) return prev.map(i => i.product.id === qtyPick.product.id ? { ...i, qty } : i);
      return [...prev, { product: qtyPick.product, qty, discountPct: 0, overridePrice: null, priceInput: null }];
    });
    setQtyPick(null);
  };

  const updateQty = (productId: string, delta: number) => {
    setCart(prev =>
      prev
        .map(i => i.product.id === productId
          ? { ...i, qty: Math.min(i.qty + delta, i.product.stock) }
          : i)
        .filter(i => i.qty > 0)
    );
  };

  const setItemDiscount = (productId: string, pct: number) => {
    setCart(prev => prev.map(i => i.product.id === productId ? { ...i, discountPct: Math.min(100, Math.max(0, pct)) } : i));
  };

  const setItemPrice = (productId: string, rawInput: string) => {
    const num = parseFloat(rawInput);
    setCart(prev => prev.map(i => i.product.id === productId
      ? {
          ...i,
          priceInput:   rawInput,
          overridePrice: rawInput === '' ? i.overridePrice  // keep last committed value while typing
                        : isNaN(num)    ? i.overridePrice
                        : Math.max(0, num),
        }
      : i
    ));
  };

  const commitItemPrice = (productId: string) => {
    // On blur, if input is empty or invalid, reset to product price (null = use catalogue)
    setCart(prev => prev.map(i => i.product.id === productId
      ? {
          ...i,
          priceInput: null,
          overridePrice: (i.priceInput === '' || i.priceInput === null || isNaN(parseFloat(i.priceInput ?? '')))
            ? null
            : Math.max(0, parseFloat(i.priceInput)),
        }
      : i
    ));
  };

  const effectivePrice = (item: CartItem) =>
    item.overridePrice !== null ? item.overridePrice : item.product.sellingPrice;

  const clearCart = () => {
    setCart([]); setCashReceived(''); setDiscount(''); setCustomerTin('');
    setSelectedCustomer(null); setCustomerQuery(''); setError('');
    setMmProvider(''); setPaymentRef('');
    setSplitMode(false); setTenders([{ method: 'CASH', amount: '', reference: '', providerName: '' }]);
  };

  // ── Print receipt — delegates to shared utility ───────────────────────────
  const receiptToData = (r: Receipt, isReprint = false): ReceiptData => ({
    receiptNo:    r.receiptNo,
    total:        r.total,
    subtotal:     r.subtotal,
    discount:     r.discount,
    paymentMethod: r.paymentMethod,
    cashReceived: r.cashReceived,
    change:       r.change,
    items:        r.items,
    shop: {
      tradingName:  r.shopName,
      addressLine1: r.shopAddress,
      city:         r.shopCity,
      phone:        r.shopPhone,
      tin:          r.tin,
      vrn:          r.vrn,
      taxMode:      r.taxMode,
    },
    customerName: r.customerName,
    customerTin:  r.customerTin,
    mmProvider:   r.mmProvider,
    paymentRef:   r.paymentRef,
    currency:     r.currency,
    exchangeRate: r.exchangeRate,
    printedAt:    r.printedAt,
    payments:     r.payments,
    amountPaid:   r.amountPaid,
    balanceDue:   r.balanceDue,
    isReprint,
  });
  // Manual reprint (navigates to the print page); auto-print stays in place via iframe.
  const printReceipt     = (r: Receipt) => doPrint(receiptToData(r));
  const autoPrintReceipt = (r: Receipt) => printReceiptInline(receiptToData(r));

  // ── Totals ─────────────────────────────────────────────────────────────────
  const totalItems    = cart.reduce((s, i) => s + i.qty, 0);
  const subtotal      = cart.reduce((s, i) => s + effectivePrice(i) * i.qty * (1 - i.discountPct / 100), 0);
  const orderDiscount = Math.min(Number(discount) || 0, subtotal);
  const total         = subtotal - orderDiscount;
  const change        = paymentMethod === 'CASH' ? Math.max(0, Number(cashReceived) - total) : 0;
  const cashShortfall = paymentMethod === 'CASH' && cashReceived ? Math.max(0, total - Number(cashReceived)) : 0;

  // ── Split / partial payment derived values ─────────────────────────────────
  const appliedTenders = tenders.filter(t => Number(t.amount) > 0);
  const splitPaid      = appliedTenders.reduce((s, t) => s + Number(t.amount), 0);
  const splitNonCash   = appliedTenders.filter(t => t.method !== 'CASH').reduce((s, t) => s + Number(t.amount), 0);
  const splitBalance   = Math.max(0, total - splitPaid);   // owed → credit
  const splitOverpay   = Math.max(0, splitPaid - total);   // cash change

  const addTender    = () => setTenders(ts => [...ts, { method: 'CASH', amount: '', reference: '', providerName: '' }]);
  const removeTender = (i: number) => setTenders(ts => ts.length > 1 ? ts.filter((_, idx) => idx !== i) : ts);
  const updateTender = (i: number, patch: Partial<Tender>) =>
    setTenders(ts => ts.map((t, idx) => idx === i ? { ...t, ...patch } : t));

  // Amounts actually applied to the bill: cash change is trimmed off cash lines so
  // the recorded tenders sum to at most the total (keeps payment-method reporting honest).
  const splitPaymentRows = (() => {
    let trim = splitOverpay;
    const rows = appliedTenders.map(t => {
      let amt = Number(t.amount);
      if (trim > 0 && t.method === 'CASH') { const d = Math.min(trim, amt); amt -= d; trim -= d; }
      return {
        method:       t.method,
        amount:       amt,
        providerName: t.method === 'MOBILE_MONEY' ? (t.providerName || undefined) : undefined,
        reference:    t.reference.trim() || undefined,
      };
    }).filter(r => r.amount > 0);
    return rows;
  })();

  // ── Checkout ───────────────────────────────────────────────────────────────
  const { mutate: checkout, isPending } = useMutation({
    meta: { silent: true },   // the receipt screen is the acknowledgement
    mutationFn: () => api.post('/pos/transactions', {
      items: cart.map(i => ({
        productId:   i.product.id,
        quantity:    i.qty,
        unitPrice:   effectivePrice(i),
        discountPct: i.discountPct,
        unitLabel:   i.product.unit,
      })),
      payments: splitMode
        ? [
            ...splitPaymentRows,
            ...(splitBalance > 0 ? [{ method: 'DEBIT', amount: 0 }] : []),
          ]
        : [{
            method:       paymentMethod,
            amount:       paymentMethod === 'DEBIT' ? 0 : total,
            providerName: paymentMethod === 'MOBILE_MONEY' ? (mmProvider || undefined) : undefined,
            reference:    paymentRef.trim() || undefined,
          }],
      discountAmount: orderDiscount,
      cashReceived:   !splitMode && paymentMethod === 'CASH' ? Number(cashReceived) : undefined,
      customerId:    selectedCustomer?.id,
      customerName:  selectedCustomer ? undefined : ((splitMode ? splitBalance > 0 : paymentMethod === 'DEBIT') ? undefined : customerQuery.trim() || undefined),
      customerTin:   customerTin.trim() || undefined,
      saleDate:      saleDate || undefined,
    }),
    onSuccess: (res) => {
      saleFeedback();
      const tx = res.data.data;
      const shopName = shopDetail?.tradingName ?? shops.find(s => s.id === shopId)?.tradingName ?? 'MauzoHalisi';
      const cartSnapshot = cart.map(i => ({
        name:       i.product.name,
        qty:        i.qty,
        unitPrice:  effectivePrice(i),
        discountPct: i.discountPct,
        lineTotal:  effectivePrice(i) * i.qty * (1 - i.discountPct / 100),
        unit:       i.product.unit,
      }));
      const now = new Date();
      const rcpt: Receipt = {
        receiptNo:    tx.receiptNo,
        total:        tx.total,
        subtotal,
        discount:     orderDiscount,
        paymentMethod: splitMode ? (appliedTenders[0]?.method ?? 'CASH') : paymentMethod,
        mmProvider:   !splitMode && paymentMethod === 'MOBILE_MONEY' ? (mmProvider || undefined) : undefined,
        paymentRef:   !splitMode ? (paymentRef.trim() || undefined) : undefined,
        cashReceived: splitMode ? 0 : (paymentMethod === 'CASH' ? Number(cashReceived) : 0),
        change:       splitMode ? splitOverpay : (paymentMethod === 'CASH' ? Math.max(0, Number(cashReceived) - tx.total) : 0),
        shopName,
        shopAddress:  shopDetail?.addressLine1,
        shopCity:     shopDetail?.city,
        shopPhone:    shopDetail?.phone,
        tin:          shopDetail?.tin,
        vrn:          shopDetail?.vrn,
        taxMode:      shopDetail?.taxMode,
        customerName: selectedCustomer?.fullName ?? (customerQuery.trim() || undefined),
        customerTin:  customerTin.trim() || undefined,
        currency,
        exchangeRate,
        items:        cartSnapshot,
        printedAt:    now.toISOString(),
        ...(splitMode && {
          payments:   splitPaymentRows.map(r => ({ method: r.method, amount: r.amount })),
          amountPaid: Math.min(splitPaid, tx.total),
          balanceDue: splitBalance,
        }),
      };
      setReceipt(rcpt);
      if (shopDetail?.autoPrintReceipts !== false) autoPrintReceipt(rcpt);   // auto-print unless disabled in shop settings
      clearCart();
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
    },
    onError: (e: unknown) =>
      setError((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Checkout failed'),
  });

  // ── Add customer inline ───────────────────────────────────────────────────
  const [newCustError, setNewCustError] = useState('');
  const saveNewCustomer = async () => {
    if (!newCustName.trim()) return;
    setSavingCust(true);
    setNewCustError('');
    try {
      const res = await api.post('/crm', { fullName: newCustName.trim(), phone: newCustPhone.trim() || undefined });
      const cust = res.data.data as Customer;
      setSelectedCustomer(cust);
      setCustomerQuery(cust.fullName);
      setShowNewCustomer(false);
      setNewCustName(''); setNewCustPhone('');
      qc.invalidateQueries({ queryKey: ['customers'] });
    } catch (e: unknown) {
      setNewCustError((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to add customer');
    }
    setSavingCust(false);
  };

  // ── Void transaction ──────────────────────────────────────────────────────
  const { mutate: voidTx, isPending: voiding } = useMutation({
    mutationFn: (id: string) => api.post(`/pos/transactions/${id}/void`, { reason: voidReason || 'Amended by cashier' }),
    onSuccess: () => {
      setReturnTx(null); setShowReturn(false); setVoidReason(''); setVoidError('');
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['pos-products'] });
    },
    onError: (e: unknown) =>
      setVoidError((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Void failed'),
  });

  const hasCustomer = !!(selectedCustomer || customerQuery.trim());
  // DEBIT / any remaining balance requires a proper CRM-linked customer, not free-typed text
  const canCheckout = cart.length > 0 && !isPending && (
    splitMode
      ? (appliedTenders.length > 0 &&
         splitNonCash <= total + 0.5 &&           // card/mobile cannot exceed total
         (splitBalance <= 0 || !!selectedCustomer)) // a credit balance needs a customer
      : ((paymentMethod !== 'DEBIT' || !!selectedCustomer) &&
         (paymentMethod !== 'CASH'  || (!!cashReceived && Number(cashReceived) >= total)))
  );

  return (
    <div className="flex flex-col h-full overflow-hidden">

      {/* ── Mobile tab switcher ──────────────────────────────────────────── */}
      <div className="md:hidden flex rounded-xl overflow-hidden border border-stone-200 mb-3 shrink-0">
        <button
          onClick={() => setMobileView('products')}
          className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 text-sm font-semibold transition-colors ${
            mobileView === 'products' ? 'bg-primary-600 text-white' : 'bg-white text-stone-500'
          }`}
        >
          <Package size={15} /> {t('pos.browseProd')}
        </button>
        <button
          onClick={() => setMobileView('cart')}
          className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 text-sm font-semibold transition-colors ${
            mobileView === 'cart' ? 'bg-primary-600 text-white' : 'bg-white text-stone-500'
          }`}
        >
          <ShoppingCart size={15} />
          {`${t('pos.cart')}${totalItems > 0 ? ` (${totalItems})` : ''}`}
          {cart.length > 0 && mobileView === 'products' && (
            <span className="ml-1 text-xs font-bold text-emerald-400">{fmt(total)}</span>
          )}
        </button>
      </div>

      {/* ── Main panels ──────────────────────────────────────────────────── */}
      <div className="flex flex-1 min-h-0 overflow-hidden md:gap-4">

      {/* ── Product grid ─────────────────────────────────────────────────── */}
      <div className={`flex flex-col min-w-0 overflow-hidden ${mobileView === 'products' ? 'flex-1' : 'hidden md:flex md:flex-1'}`}>

        {/* Toolbar */}
        <div className="mb-3 flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-3 text-stone-400" />
            <input
              ref={searchRef}
              className="input pl-8 pr-10"
              placeholder={t('pos.searchProducts')}
              value={search}
              onChange={e => setSearch(e.target.value)}
              autoFocus
            />
            <button
              type="button"
              onClick={() => setShowCamera(true)}
              title="Scan with camera"
              className="absolute right-2 top-2 p-1 rounded text-stone-400 hover:text-primary-600 transition-colors"
            >
              <ScanLine size={16} />
            </button>
          </div>

          {/* Currency toggle */}
          <div className="relative">
            <button
              onClick={() => setShowRateEdit(v => !v)}
              className={`flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors ${
                currency === 'USD'
                  ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                  : 'border-stone-200 text-stone-600 hover:border-stone-300'
              }`}
            >
              <DollarSign size={13} />
              {currency === 'USD' ? `USD (${exchangeRate}/=)` : 'TZS'}
              <ChevronDown size={11} />
            </button>
            {showRateEdit && (
              <div className="absolute right-0 top-full mt-1 bg-white border border-stone-200 rounded-xl shadow-lg p-3 z-20 w-52">
                <p className="text-xs font-semibold text-stone-700 mb-2">{t('pos.currency')}</p>
                <div className="flex gap-2 mb-2">
                  {(['TZS', 'USD'] as const).map(c => (
                    <button key={c} onClick={() => setCurrency(c)}
                      className={`flex-1 py-1.5 text-xs rounded-lg border font-semibold ${currency === c ? 'border-primary-500 bg-primary-50 text-primary-700' : 'border-stone-200 text-stone-500'}`}>
                      {c}
                    </button>
                  ))}
                </div>
                {currency === 'USD' && (
                  <div>
                    <p className="text-[10px] text-stone-400 mb-1">Exchange rate (TZS per 1 USD)</p>
                    <input type="number" value={exchangeRate} onChange={e => setExchangeRate(Number(e.target.value) || USD_RATE_DEFAULT)}
                      className="input text-xs py-1.5" min="1" />
                  </div>
                )}
                <button onClick={() => setShowRateEdit(false)} className="mt-2 w-full btn-primary text-xs py-1.5">Done</button>
              </div>
            )}
          </div>

          {/* Return/void button */}
          <button
            onClick={() => { setShowReturn(true); setReturnSearch(''); setReturnTx(null); setVoidError(''); }}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-stone-200 text-stone-500 hover:border-amber-400 hover:text-amber-600 text-xs font-medium transition-colors"
          >
            <RotateCcw size={13} /> {t('pos.returnVoid')}
          </button>
        </div>

        {/* Scan feedback banner */}
        {scanFeedback && (
          <div className={`mb-2 flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium ${
            scanFeedback.ok
              ? 'bg-emerald-50 border border-emerald-200 text-emerald-700'
              : 'bg-red-50 border border-red-200 text-red-700'
          }`}>
            <ScanLine size={13} /> {scanFeedback.msg}
          </div>
        )}

        {/* Product grid */}
        {/* auto-rows-max: every row is as tall as its tile, and the grid
            scrolls. Without it the rows were auto, and because .card is
            overflow-hidden a tile's minimum height is zero, so the grid
            squeezed all of them to fit its own height instead of
            overflowing. On a phone that was 71px a tile, enough for one
            line of a name and nothing else: two-line names lost their price
            and every tile lost its stock. With the keyboard up, 29px. */}
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 auto-rows-max gap-2.5 overflow-y-auto flex-1 min-h-0 pb-2 content-start">
          {products.map(p => {
            const inCart = cart.find(i => i.product.id === p.id);
            const outOfStock = p.stock <= 0;
            return (
              <button key={p.id}
                onClick={() => !outOfStock && setQtyPick({ product: p, qty: String(inCart?.qty ?? 1) })}
                disabled={outOfStock}
                className={`card p-3 text-left transition-all ${
                  outOfStock ? 'opacity-40 cursor-not-allowed'
                  : inCart ? 'border-primary-400 bg-primary-50 shadow-sm'
                  : 'hover:border-primary-300 hover:shadow-sm active:scale-95'
                }`}
              >
                <p className="text-xs font-semibold text-stone-800 mb-1 line-clamp-2 leading-tight">{p.name}</p>
                {p.category && <p className="text-[10px] text-stone-400 mb-1">{p.category}</p>}
                <p className="text-sm font-bold text-primary-700">{fmt(p.sellingPrice)}</p>
                <div className="flex items-center justify-between mt-1">
                  <p className={`text-[10px] ${p.stock <= 5 ? 'text-amber-600 font-medium' : 'text-stone-400'}`}>
                    {outOfStock ? t('pos.outOfStock') : `${p.stock} ${p.unit}`}
                  </p>
                  {inCart && <span className="text-[10px] font-bold bg-primary-600 text-white rounded-full px-1.5">×{inCart.qty}</span>}
                </div>
              </button>
            );
          })}
          {products.length === 0 && (
            <div className="col-span-full text-center text-stone-400 text-sm py-16">
              {t('pos.noProducts')}
            </div>
          )}
        </div>
      </div>

      {/* ── Cart + payment ───────────────────────────────────────────────── */}
      <div className={`flex flex-col overflow-hidden md:w-72 xl:w-80 md:shrink-0 ${mobileView === 'cart' ? 'flex-1' : 'hidden md:flex'}`}>
        <div className="card flex flex-col flex-1 overflow-y-auto">

          {/* Cart header */}
          <div className="px-4 py-3 border-b border-stone-100 flex items-center justify-between shrink-0">
            <h3 className="text-sm font-semibold text-stone-800 flex items-center gap-2">
              {t('pos.cart')}
              {totalItems > 0 && (
                <span className="text-[11px] font-medium text-primary-700 bg-primary-50 rounded-full px-2 py-0.5">
                  {totalItems} {totalItems === 1 ? t('pos.item') : t('pos.items')}
                </span>
              )}
            </h3>
            {cart.length > 0 && (
              <button onClick={clearCart} className="text-xs text-stone-400 hover:text-red-500 transition-colors">{t('common.clear')}</button>
            )}
          </div>

          {/* Customer picker */}
          <div className="px-3 pt-2 pb-1" ref={customerDropdownRef}>
            {selectedCustomer ? (
              <div className="flex items-center gap-2 bg-primary-50 border border-primary-200 rounded-lg px-2.5 py-1.5">
                <User size={12} className="text-primary-600 shrink-0" />
                <span className="text-xs font-medium text-primary-800 flex-1 truncate">{selectedCustomer.fullName}</span>
                <button onClick={() => { setSelectedCustomer(null); setCustomerQuery(''); }}
                  className="text-primary-400 hover:text-red-500"><X size={12} /></button>
              </div>
            ) : (
              <div className="relative">
                <User size={12} className="absolute left-2.5 top-2.5 text-stone-400" />
                <input
                  className="input pl-7 text-xs py-1.5 pr-20"
                  placeholder={t('pos.searchCustomer')}
                  value={customerQuery}
                  onChange={e => { setCustomerQuery(e.target.value); setShowCustomerDrop(true); }}
                  onFocus={() => setShowCustomerDrop(true)}
                />
                <button
                  onClick={() => { setShowNewCustomer(true); setNewCustName(customerQuery); }}
                  className="absolute right-1.5 top-1 text-[10px] font-semibold text-primary-600 hover:text-primary-800 flex items-center gap-0.5 px-1.5 py-1 rounded"
                >
                  <UserPlus size={11} /> New
                </button>
                {showCustomerDrop && customerResults.length > 0 && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-stone-200 rounded-xl shadow-lg z-20 max-h-40 overflow-y-auto">
                    {customerResults.map(c => (
                      <button key={c.id}
                        className="w-full text-left px-3 py-2 hover:bg-stone-50 flex items-center gap-2"
                        onClick={() => { setSelectedCustomer(c); setCustomerQuery(c.fullName); setShowCustomerDrop(false); }}
                      >
                        <div className="w-6 h-6 rounded-full bg-primary-100 text-primary-700 text-[10px] font-bold flex items-center justify-center shrink-0">
                          {c.fullName.charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-stone-900 truncate">{c.fullName}</p>
                          {c.phone && <p className="text-[10px] text-stone-400">{c.phone}</p>}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Cart items — no inner scroll; the whole cart column scrolls instead */}
          <div className="px-3 py-1 space-y-1 shrink-0">
            {cart.length === 0 && (
              <p className="text-center text-xs text-stone-400 py-8">{t('pos.addProductsHint')}</p>
            )}
            {cart.map(item => (
              <div key={item.product.id} className="bg-stone-50 rounded-lg p-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-stone-900 truncate leading-tight">{item.product.name}</p>
                    {/* Editable price */}
                    <div className="flex items-center gap-1 mt-0.5">
                      <span className="text-[10px] text-stone-400">Price:</span>
                      <input
                        type="number"
                        min="0"
                        value={item.priceInput !== null ? item.priceInput : (item.overridePrice !== null ? item.overridePrice : item.product.sellingPrice)}
                        onChange={e => setItemPrice(item.product.id, e.target.value)}
                        onBlur={() => commitItemPrice(item.product.id)}
                        className={`w-20 text-[10px] border rounded px-1.5 py-0.5 text-right bg-white font-medium ${
                          item.overridePrice !== null ? 'border-primary-400 text-primary-700' : 'border-stone-200 text-stone-600'
                        }`}
                      />
                      {item.overridePrice !== null && (
                        <button
                          onClick={() => setCart(prev => prev.map(i => i.product.id === item.product.id ? { ...i, overridePrice: null, priceInput: null } : i))}
                          className="text-[10px] text-stone-400 hover:text-red-400" title="Reset to catalogue price"
                        >↩</button>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() => setCart(prev => prev.filter(i => i.product.id !== item.product.id))}
                    className="p-0.5 rounded text-stone-300 hover:text-red-500 hover:bg-red-50"
                  >
                    <X size={12} />
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  {/* Qty control */}
                  <div className="flex items-center gap-1 bg-white border border-stone-200 rounded-md">
                    <button onClick={() => updateQty(item.product.id, -1)} className="px-2 py-1 text-stone-500 hover:text-stone-900">
                      <Minus size={11} />
                    </button>
                    <input
                      type="number"
                      min="1"
                      max={item.product.stock}
                      value={item.qty}
                      onChange={e => {
                        const v = parseInt(e.target.value, 10);
                        if (!isNaN(v) && v >= 1)
                          setCart(prev => prev.map(i => i.product.id === item.product.id ? { ...i, qty: Math.min(v, i.product.stock) } : i));
                      }}
                      onBlur={e => {
                        if (!e.target.value || parseInt(e.target.value, 10) < 1)
                          setCart(prev => prev.map(i => i.product.id === item.product.id ? { ...i, qty: 1 } : i));
                      }}
                      onClick={e => (e.target as HTMLInputElement).select()}
                      className="w-10 text-center text-xs font-bold bg-transparent border-0 outline-none focus:bg-stone-50 rounded"
                    />
                    <button onClick={() => updateQty(item.product.id, 1)} disabled={item.qty >= item.product.stock}
                      className="px-2 py-1 text-stone-500 hover:text-stone-900 disabled:opacity-30">
                      <Plus size={11} />
                    </button>
                  </div>

                  {/* Item discount */}
                  <div className="flex items-center gap-1 flex-1">
                    <Tag size={10} className="text-stone-400 shrink-0" />
                    <input type="number" min="0" max="100"
                      value={item.discountPct || ''}
                      onChange={e => setItemDiscount(item.product.id, Number(e.target.value))}
                      placeholder="0"
                      className="w-full text-xs border border-stone-200 rounded px-1.5 py-1 text-right bg-white"
                    />
                    <span className="text-[10px] text-stone-400">%</span>
                  </div>

                  {/* Line total */}
                  <p className="text-xs font-semibold text-stone-900 shrink-0 w-16 text-right">
                    {fmt(effectivePrice(item) * item.qty * (1 - item.discountPct / 100))}
                  </p>
                </div>
              </div>
            ))}
          </div>

          {/* Totals + payment — mt-auto keeps it at the bottom when the cart is short */}
          <div className="border-t border-stone-100 px-4 py-3 space-y-2.5 mt-auto shrink-0">

            {/* Totals */}
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-stone-500">
                <span>{t('pos.subtotal')}</span><span>{fmt(subtotal)}</span>
              </div>
              {orderDiscount > 0 && (
                <div className="flex justify-between text-xs text-emerald-600">
                  <span>{t('pos.totalDiscount')}</span><span>−{fmt(orderDiscount)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm font-bold text-stone-900 pt-1 border-t border-stone-100">
                <span>{t('pos.total')}</span>
                <span>
                  {fmt(total)}
                  {currency === 'USD' && <span className="text-[10px] font-normal text-stone-400 ml-1">({fmtTZS(total)})</span>}
                </span>
              </div>
            </div>

            {/* Order discount */}
            <div className="flex items-center gap-2">
              <Tag size={12} className="text-stone-400 shrink-0" />
              <input type="number" min="0" value={discount} onChange={e => setDiscount(e.target.value)}
                placeholder="Order discount (TZS)" className="input text-xs py-1.5" />
            </div>

            {/* Customer TIN */}
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold text-stone-400 shrink-0 w-8">TIN</span>
              <input type="text" value={customerTin} onChange={e => setCustomerTin(e.target.value)}
                placeholder="Customer TIN (optional)" className="input text-xs py-1.5 font-mono" />
            </div>

            {/* Owner only: record a sale for an earlier day. */}
            {isOwner && (
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-bold text-stone-400 shrink-0 w-8">DATE</span>
                <select value={saleDate} onChange={e => setSaleDate(e.target.value)}
                  aria-label="Sale date"
                  className={`input text-xs py-1.5 ${saleDate ? 'border-amber-400 text-amber-800' : ''}`}>
                  <option value="">Today</option>
                  {pastDays.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                </select>
              </div>
            )}
            {saleDate && (
              <p role="status" className="text-[11px] leading-snug rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5">
                Recording this sale for <b>{saleDateLabel}</b>. It will count in that day's sales and be marked as entered later.
              </p>
            )}

            {/* Split / partial payment toggle */}
            <button type="button" onClick={() => setSplitMode(m => !m)}
              className={`w-full text-xs py-1.5 rounded-lg border font-medium transition-colors ${splitMode ? 'border-primary-500 bg-primary-50 text-primary-700' : 'border-stone-200 text-stone-500 hover:border-stone-300'}`}>
              {splitMode ? '← Back to single payment' : 'Split / partial payment'}
            </button>

            {!splitMode && (<>
            {/* Payment methods */}
            <div className="grid grid-cols-4 gap-1">
              {PAYMENT_METHODS.map(({ key, label, icon: Icon }) => (
                <button key={key} onClick={() => setPaymentMethod(key)}
                  className={`py-2 text-[11px] flex flex-col items-center gap-1 rounded-lg border-2 transition-colors ${
                    paymentMethod === key
                      ? key === 'DEBIT'
                        ? 'border-amber-500 bg-amber-50 text-amber-700 font-semibold'
                        : 'border-primary-500 bg-primary-50 text-primary-700 font-semibold'
                      : 'border-stone-200 text-stone-500 hover:border-stone-300'
                  }`}
                >
                  <Icon size={13} />{label}
                </button>
              ))}
            </div>

            {/* Mobile money provider selector */}
            {paymentMethod === 'MOBILE_MONEY' && (
              <div className="space-y-2">
                {(shopDetail?.mobileMoneyProviders ?? []).length > 0 && (
                  <div>
                    <p className="text-[10px] text-stone-400 mb-1.5 font-semibold uppercase tracking-widest">{t('pos.mobileProvider')}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {(shopDetail?.mobileMoneyProviders ?? []).map(p => (
                        <button key={p} onClick={() => setMmProvider(p)}
                          className={`px-2.5 py-1 text-xs rounded-full border font-medium transition-colors ${
                            mmProvider === p
                              ? 'border-primary-500 bg-primary-50 text-primary-700'
                              : 'border-stone-200 text-stone-600 hover:border-stone-300'
                          }`}>
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <input className="input text-xs py-1.5" placeholder="Reference / Transaction ID (optional)"
                  value={paymentRef} onChange={e => setPaymentRef(e.target.value)} />
              </div>
            )}

            {paymentMethod === 'CARD' && (
              <input className="input text-xs py-1.5" placeholder="Card auth / reference (optional)"
                value={paymentRef} onChange={e => setPaymentRef(e.target.value)} />
            )}

            {paymentMethod === 'DEBIT' && (
              <div className={`rounded-lg px-3 py-2 text-xs flex items-start gap-2 ${
                hasCustomer
                  ? 'bg-amber-50 border border-amber-200 text-amber-700'
                  : 'bg-red-50 border border-red-300 text-red-700'
              }`}>
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                {selectedCustomer
                  ? <span>Sale recorded as debt for <strong>{selectedCustomer.fullName}</strong>. Customer pays later.</span>
                  : <span><strong>Customer required</strong> — search and select a customer from the list, or click <strong>New</strong> to add one. Free-typed names are not accepted for credit sales.</span>}
              </div>
            )}

            {/* Cash received */}
            {paymentMethod === 'CASH' && (
              <div>
                <input type="number" className="input"
                  placeholder={`Cash received (min ${fmt(total)})`}
                  value={cashReceived} onChange={e => setCashReceived(e.target.value)} />
                {cashReceived && (
                  change > 0
                    ? <p className="text-xs text-emerald-600 font-medium mt-1">Change: {fmt(change)}</p>
                    : cashShortfall > 0
                    ? <p className="text-xs text-red-500 font-medium mt-1">Short by {fmt(cashShortfall)}</p>
                    : <p className="text-xs text-emerald-600 mt-1">Exact amount ✓</p>
                )}
              </div>
            )}
            </>)}

            {/* Split / partial tender editor */}
            {splitMode && (
              <div className="space-y-2">
                {tenders.map((tn, i) => (
                  <div key={i} className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <select className="select text-xs py-1.5 w-24 shrink-0" value={tn.method}
                        onChange={e => updateTender(i, { method: e.target.value })}>
                        <option value="CASH">Cash</option>
                        <option value="MOBILE_MONEY">Mobile</option>
                        <option value="CARD">Card</option>
                      </select>
                      <input type="number" min="0" className="input text-xs py-1.5" placeholder="Amount"
                        value={tn.amount} onChange={e => updateTender(i, { amount: e.target.value })} />
                      {tenders.length > 1 && (
                        <button type="button" onClick={() => removeTender(i)}
                          className="p-1 text-stone-400 hover:text-red-500 shrink-0" title="Remove"><X size={14} /></button>
                      )}
                    </div>
                    {(tn.method === 'MOBILE_MONEY' || tn.method === 'CARD') && (
                      <input className="input text-xs py-1.5 ml-[6.5rem]" placeholder="Reference (optional)"
                        value={tn.reference} onChange={e => updateTender(i, { reference: e.target.value })} />
                    )}
                  </div>
                ))}
                <button type="button" onClick={addTender}
                  className="text-xs text-primary-600 hover:text-primary-700 font-medium">+ Add payment</button>

                <div className="rounded-lg bg-stone-50 border border-stone-200 px-3 py-2 text-xs space-y-1">
                  <div className="flex justify-between"><span className="text-stone-500">Paid</span><span className="font-semibold text-stone-900">{fmt(Math.min(splitPaid, total))}</span></div>
                  {splitOverpay > 0 && <div className="flex justify-between text-emerald-600"><span>Change</span><span className="font-semibold">{fmt(splitOverpay)}</span></div>}
                  {splitBalance > 0 && <div className="flex justify-between text-amber-700"><span>Balance (credit)</span><span className="font-bold">{fmt(splitBalance)}</span></div>}
                </div>

                {splitNonCash > total + 0.5 && (
                  <div className="rounded-lg bg-red-50 border border-red-300 text-red-700 text-xs px-3 py-2 flex items-start gap-2">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                    Card / mobile payments exceed the total. Only cash can be over-tendered.
                  </div>
                )}
                {splitBalance > 0 && (
                  <div className={`rounded-lg px-3 py-2 text-xs flex items-start gap-2 ${selectedCustomer ? 'bg-amber-50 border border-amber-200 text-amber-700' : 'bg-red-50 border border-red-300 text-red-700'}`}>
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                    {selectedCustomer
                      ? <span><strong>{fmt(splitBalance)}</strong> will be recorded as credit for <strong>{selectedCustomer.fullName}</strong>, collected later.</span>
                      : <span><strong>Customer required</strong> for the {fmt(splitBalance)} balance. Select or add a customer above.</span>}
                  </div>
                )}
              </div>
            )}

            {error && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">{error}</p>}

            <button className="btn-primary w-full text-sm py-2.5" disabled={!canCheckout}
              onClick={() => { setError(''); checkout(); }}>
              {isPending ? t('common.loading')
                : splitMode
                  ? (splitBalance > 0 ? `Pay Deposit · ${fmt(splitBalance)} on credit` : `${t('pos.charge')}  ${fmt(Math.min(splitPaid, total))}`)
                  : paymentMethod === 'DEBIT' ? `Record Debt  ${fmt(total)}`
                  : `${t('pos.charge')}  ${fmt(total)}`}
            </button>
          </div>
        </div>
      </div>

      </div>{/* end main panels */}

      {/* ── Receipt modal ────────────────────────────────────────────────── */}
      {receipt && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="card p-6 w-full max-w-xs">
            {(() => {
              const balance = receipt.balanceDue ?? 0;
              const pending = receipt.paymentMethod === 'DEBIT' || balance > 0;
              const isPartial = balance > 0 && receipt.paymentMethod !== 'DEBIT';
              return (
              <>
              <div className="text-center mb-5">
                <div className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-3 ${pending ? 'bg-amber-100' : 'bg-emerald-100'}`}>
                  {pending ? <Clock className="w-6 h-6 text-amber-600" /> : <Check className="w-6 h-6 text-emerald-600" />}
                </div>
                <h3 className="text-lg font-bold text-stone-900">
                  {receipt.paymentMethod === 'DEBIT' ? 'Debt Recorded' : isPartial ? 'Partial Payment' : 'Sale Complete'}
                </h3>
                <p className="font-mono text-xs text-stone-400 mt-1">{receipt.receiptNo}</p>
                {receipt.customerName && <p className="text-xs text-stone-500 mt-1">{receipt.customerName}</p>}
              </div>
              <div className="bg-stone-50 rounded-lg p-4 space-y-2 mb-5">
                <div className="flex justify-between text-sm">
                  <span className="text-stone-500">{receipt.paymentMethod === 'DEBIT' ? 'Amount owed' : 'Total'}</span>
                  <span className="font-bold text-stone-900">{fmt(receipt.total)}</span>
                </div>
                {isPartial && (
                  <>
                    <div className="flex justify-between text-sm">
                      <span className="text-stone-500">Paid now</span>
                      <span className="font-bold text-emerald-600">{fmt(receipt.amountPaid ?? 0)}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-stone-500">Balance (credit)</span>
                      <span className="font-bold text-amber-700">{fmt(balance)}</span>
                    </div>
                  </>
                )}
                {receipt.change > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-stone-500">Change</span>
                    <span className="font-bold text-emerald-600">{fmt(receipt.change)}</span>
                  </div>
                )}
              </div>
              </>
              );
            })()}
            <div className="flex gap-2">
              <button className="btn-secondary flex-1 text-xs" onClick={() => printReceipt(receipt)}>
                <Printer size={12} className="mr-1.5" />{t('pos.printReceipt')}
              </button>
              <button className="btn-primary flex-1 text-xs"
                onClick={() => { setReceipt(null); searchRef.current?.focus(); }}>
                {t('pos.newSale')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── New customer modal ───────────────────────────────────────────── */}
      {showNewCustomer && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="card p-5 w-full max-w-xs">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-stone-900">{t('pos.newCustomer')}</h3>
              <button onClick={() => setShowNewCustomer(false)} className="text-stone-400 hover:text-stone-700"><X size={16} /></button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="label">{t('pos.customerName')}</label>
                <input className="input" value={newCustName} onChange={e => setNewCustName(e.target.value)} placeholder="Amina Hassan" autoFocus />
              </div>
              <div>
                <label className="label">{t('pos.customerPhone')}</label>
                <input className="input" value={newCustPhone} onChange={e => setNewCustPhone(e.target.value)} placeholder="+255 7XX XXX XXX" type="tel" />
              </div>
              {newCustError && (
                <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">{newCustError}</p>
              )}
              <div className="flex gap-2 pt-1">
                <button className="btn-secondary flex-1 text-xs" onClick={() => { setShowNewCustomer(false); setNewCustError(''); }}>{t('common.cancel')}</button>
                <button className="btn-primary flex-1 text-xs" disabled={savingCust || !newCustName.trim()} onClick={saveNewCustomer}>
                  {savingCust ? t('common.saving') : t('common.add')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Qty picker modal ─────────────────────────────────────────────── */}
      {qtyPick && (
        <div className="fixed inset-0 bg-black/20 flex items-center justify-center z-40" onClick={() => setQtyPick(null)}>
          <div className="bg-white rounded-2xl shadow-xl p-5 w-64" onClick={e => e.stopPropagation()}>
            <p className="text-sm font-bold text-stone-900 truncate mb-0.5">{qtyPick.product.name}</p>
            <p className="text-xs text-stone-400 mb-4">
              {fmt(qtyPick.product.sellingPrice)} &middot; {t('pos.inStock', { qty: qtyPick.product.stock })}
            </p>
            <div className="flex items-center gap-2 mb-4">
              <button
                type="button"
                onClick={() => setQtyPick(prev => {
                  if (!prev) return null;
                  const n = Math.max(1, parseInt(prev.qty, 10) - 1);
                  return { ...prev, qty: String(n) };
                })}
                className="w-10 h-10 flex items-center justify-center rounded-xl border-2 border-stone-200 text-stone-600 hover:border-primary-400 hover:text-primary-600 text-lg font-bold transition-colors"
              ><Minus size={16} /></button>
              <input
                ref={qtyPickInputRef}
                type="number"
                min="1"
                max={qtyPick.product.stock}
                value={qtyPick.qty}
                autoFocus
                onFocus={e => e.target.select()}
                onChange={e => setQtyPick(prev => prev ? { ...prev, qty: e.target.value } : null)}
                onKeyDown={e => {
                  if (e.key === 'Enter') confirmQtyPick();
                  if (e.key === 'Escape') setQtyPick(null);
                }}
                className="input text-center text-xl font-bold flex-1"
              />
              <button
                type="button"
                onClick={() => setQtyPick(prev => {
                  if (!prev) return null;
                  const n = Math.min(prev.product.stock, parseInt(prev.qty, 10) + 1);
                  return { ...prev, qty: String(n) };
                })}
                disabled={parseInt(qtyPick.qty, 10) >= qtyPick.product.stock}
                className="w-10 h-10 flex items-center justify-center rounded-xl border-2 border-stone-200 text-stone-600 hover:border-primary-400 hover:text-primary-600 text-lg font-bold transition-colors disabled:opacity-30"
              ><Plus size={16} /></button>
            </div>
            <div className="flex gap-2">
              <button className="btn-secondary flex-1 text-xs" onClick={() => setQtyPick(null)}>{t('common.cancel')}</button>
              <button className="btn-primary flex-1 text-xs" onClick={confirmQtyPick}>
                {t('pos.addToCart')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Camera scanner modal ─────────────────────────────────────────── */}
      {showCamera && (
        <CameraScanner onScan={handleScan} onClose={() => setShowCamera(false)} />
      )}

      {/* ── Return / Void modal ──────────────────────────────────────────── */}
      {showReturn && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="card p-5 w-full max-w-md">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-bold text-stone-900">{t('pos.returnVoid')}</h3>
                <p className="text-xs text-stone-400">Find a transaction to amend or reverse</p>
              </div>
              <button onClick={() => setShowReturn(false)} className="text-stone-400 hover:text-stone-700"><X size={18} /></button>
            </div>

            {!returnTx ? (
              <>
                <div className="flex gap-2 mb-3">
                  <input
                    className="input flex-1 text-xs"
                    placeholder={t('pos.searchReceipt')}
                    value={returnSearch}
                    onChange={e => setReturnSearch(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && searchReturn()}
                  />
                  <button className="btn-secondary text-xs px-3" onClick={() => searchReturn()} disabled={searchingReturn}>
                    {searchingReturn ? '…' : t('common.search')}
                  </button>
                </div>
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {returnResults.map(tx => (
                    <button key={tx.id} onClick={() => setReturnTx(tx)}
                      className="w-full text-left p-3 bg-stone-50 rounded-lg hover:bg-stone-100 border border-stone-200 transition-colors">
                      <div className="flex justify-between items-start">
                        <div>
                          <p className="text-xs font-mono font-semibold text-stone-800">{tx.receiptNo}</p>
                          <p className="text-[10px] text-stone-400">{new Date(tx.createdAt).toLocaleString('en-TZ')}</p>
                          {tx.customer && <p className="text-[10px] text-stone-500">{tx.customer.fullName}</p>}
                        </div>
                        <div className="text-right">
                          <p className="text-xs font-bold text-stone-900">{fmtTZS(tx.total)}</p>
                          <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${tx.status === 'VOIDED' ? 'bg-red-100 text-red-600' : 'bg-emerald-100 text-emerald-700'}`}>
                            {tx.status}
                          </span>
                        </div>
                      </div>
                    </button>
                  ))}
                  {returnResults.length === 0 && returnSearch && !searchingReturn && (
                    <p className="text-center text-xs text-stone-400 py-4">{t('pos.noProducts')}</p>
                  )}
                </div>
              </>
            ) : (
              <div>
                <div className="bg-stone-50 rounded-lg p-3 mb-4 border border-stone-200">
                  <div className="flex justify-between mb-2">
                    <span className="text-xs font-mono font-bold text-stone-800">{returnTx.receiptNo}</span>
                    <span className="text-xs font-bold text-stone-900">{fmtTZS(returnTx.total)}</span>
                  </div>
                  <p className="text-[10px] text-stone-400 mb-2">{new Date(returnTx.createdAt).toLocaleString('en-TZ')}</p>
                  <div className="space-y-1">
                    {returnTx.items.map((it, i) => (
                      <div key={i} className="flex justify-between text-[11px] text-stone-600">
                        <span>{it.name} × {it.quantity}</span>
                        <span>{fmtTZS(it.lineTotal)}</span>
                      </div>
                    ))}
                  </div>
                </div>
                {returnTx.status === 'VOIDED' ? (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 text-center">
                    This transaction has already been voided.
                  </div>
                ) : (
                  <>
                    <div className="mb-3">
                      <label className="label">{t('pos.voidReason')}</label>
                      <input className="input text-xs" placeholder={t('pos.voidReasonPlaceholder')}
                        value={voidReason} onChange={e => setVoidReason(e.target.value)} />
                    </div>
                    {voidError && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5 mb-3">{voidError}</p>}
                    <div className="flex gap-2">
                      <button className="btn-secondary flex-1 text-xs" onClick={() => setReturnTx(null)}>{t('common.back')}</button>
                      <button
                        className="flex-1 text-xs py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg font-semibold transition-colors disabled:opacity-50"
                        disabled={voiding} onClick={() => voidTx(returnTx.id)}>
                        {voiding ? t('pos.voiding') : t('pos.confirmVoid')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
