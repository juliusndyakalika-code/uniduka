import { Banknote } from 'lucide-react';

/** What the void and refund endpoints return about money taken on the sale. */
export type VoidResult = {
  kind?: 'void' | 'refund';
  receiptNo: string;
  refundDue: number;
  refundBreakdown: { method: string; amount: number }[];
};

function fmt(n: number) {
  return new Intl.NumberFormat('sw-TZ', { style: 'currency', currency: 'TZS', currencyDisplay: 'code', maximumFractionDigits: 0 }).format(n);
}

const METHOD_LABEL: Record<string, string> = {
  CASH: 'Cash', MOBILE_MONEY: 'Mobile money', CARD: 'Card', BANK_TRANSFER: 'Bank transfer',
};

/** Money paid on a sale that is about to be voided, shown in the confirm step. */
export function PaidOnSaleWarning({ amount }: { amount: number }) {
  if (amount <= 0) return null;
  return (
    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4 text-xs text-amber-800 space-y-1">
      <p className="font-semibold">{fmt(amount)} has already been paid on this sale.</p>
      <p>After voiding, hand it back to the customer, or take it as payment when you ring up the corrected sale.</p>
    </div>
  );
}

/** Shown in the refund confirm step: what will be paid back, and how. */
export function RefundWarning({ paid, total }: { paid: number; total: number }) {
  const unpaid = Math.max(0, total - paid);
  return (
    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4 text-xs text-amber-800 space-y-1">
      <p className="font-semibold">{paid > 0 ? `Pay back ${fmt(paid)} to the customer.` : 'Nothing was paid on this sale, so nothing is paid back.'}</p>
      {unpaid > 0 && <p>The unpaid balance of {fmt(unpaid)} is cancelled.</p>}
    </div>
  );
}

/** Shown once a void or refund succeeds and money has to go back to the customer. */
export default function VoidRefundNotice({ result, onClose }: { result: VoidResult; onClose: () => void }) {
  const isRefund = result.kind === 'refund';
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={e => e.stopPropagation()}>
      <div className="card p-6 w-full max-w-sm">
        <div className="flex items-start gap-3 mb-4">
          <div className="w-10 h-10 bg-amber-100 rounded-full flex items-center justify-center shrink-0 mt-0.5">
            <Banknote size={18} className="text-amber-700" />
          </div>
          <div>
            <h3 className="text-base font-bold text-stone-900">{isRefund ? 'Sale refunded' : 'Sale voided'}</h3>
            <p className="text-xs text-stone-500 mt-0.5 font-mono">{result.receiptNo}</p>
          </div>
        </div>
        <p className="text-sm text-stone-700 mb-2">
          Stock has been restored. {isRefund ? 'Pay this back to the customer:' : 'Money taken on this sale:'}
        </p>
        <div className="border border-stone-200 rounded-lg divide-y divide-stone-100 mb-3 text-sm">
          {result.refundBreakdown.map(r => (
            <div key={r.method} className="flex justify-between px-3 py-2">
              <span className="text-stone-600">{METHOD_LABEL[r.method] ?? r.method.replace('_', ' ')}</span>
              <span className="font-semibold">{fmt(r.amount)}</span>
            </div>
          ))}
          <div className="flex justify-between px-3 py-2 bg-stone-50">
            <span className="font-semibold">Total</span>
            <span className="font-bold">{fmt(result.refundDue)}</span>
          </div>
        </div>
        <p className="text-xs text-stone-500 mb-4">
          {isRefund
            ? 'The refund is recorded today and reduces today\'s takings.'
            : 'Hand it back to the customer, or take it as payment when you ring up the corrected sale.'}
        </p>
        <button className="btn-primary w-full" onClick={onClose}>Done</button>
      </div>
    </div>
  );
}
