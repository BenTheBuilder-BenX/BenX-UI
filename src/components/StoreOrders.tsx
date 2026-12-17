import { useEffect, useState } from 'react';
import { RefreshCw, ShoppingBag } from 'lucide-react';
import { storeAmount, type StoreOrder } from '../../shared/store';
import { usePanel } from '../context';
import { api, workspaceHeaders } from '../lib/api';
import { t, useLocale } from '../lib/i18n';
import { Badge, Button, Empty, Modal, Notice, Select } from './ui';

const statuses: Record<string, string> = {
  pending: 'Awaiting Stars', paid: 'Paid', processing: 'Preparing access', delivery_failed: 'Delivery failed',
  delivered: 'Delivered', awaiting_receipt: 'Awaiting receipt', awaiting_approval: 'Needs review',
  refund_pending: 'Refund pending', refunded: 'Refunded', expired: 'Expired',
};
type OrderAction = 'retry' | 'refund' | 'approve' | 'reject';

// A regular <img> request cannot select the owner/admin workspace cookie.
// Use the authenticated API path and keep the result in memory until the modal closes.
function ReceiptImage({ order }: { order: StoreOrder }) {
  const [src, setSrc] = useState(''), [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const reader = new FileReader();
    reader.onload = () => { if (!controller.signal.aborted) setSrc(String(reader.result)); };
    reader.onerror = () => setFailed(true);
    void fetch(`/api/store/orders/${order.id}/receipt?v=${order.receipt_version}`, {
      headers: workspaceHeaders(), credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
    }).then(async response => {
      if (!response.ok || !['image/png', 'image/jpeg'].includes(response.headers.get('Content-Type') || '')) throw new Error();
      const image = await response.blob();
      if (!controller.signal.aborted) reader.readAsDataURL(image);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); reader.abort(); };
  }, [order.id, order.receipt_version]);
  if (failed) return <Notice tone="warning">If the image cannot load, review the photo sent to your Telegram admin account.</Notice>;
  return src ? <img className="store-receipt" src={src} onError={() => setFailed(true)} alt={t('View receipt')}/> : <p>{t('Loading {0}…', t('View receipt'))}</p>;
}

export function StoreOrders() {
  const { demo, toast, confirm } = usePanel();
  const locale = useLocale();
  const [orders, setOrders] = useState<StoreOrder[]>([]), [selected, setSelected] = useState<StoreOrder>();
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(!demo), [error, setError] = useState('');
  const [page, setPage] = useState(0), [filter, setFilter] = useState('all'), [reload, setReload] = useState(0);
  const [verified, setVerified] = useState(false);
  const amount = (order: StoreOrder) => storeAmount(order.amount, order.currency, locale === 'fa' ? 'fa' : 'en');
  const refresh = () => setReload(value => value + 1);
  useEffect(() => {
    if (demo) return;
    let alive = true;
    setLoading(true); setError('');
    void api<StoreOrder[]>(`/store/orders?page=${page}&review=${Number(filter === 'review')}`)
      .then(rows => { if (alive) setOrders(rows); })
      .catch(e => { if (alive) { setOrders([]); setError(e.message); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [demo, page, filter, reload]);
  const act = async (order: StoreOrder, action: OrderAction) => {
    if (busy || demo || action === 'approve' && !verified) return;
    if (action === 'refund' && !await confirm(t('Refund this order?'), t('Return {0} Stars and disable access on every server in this order?', order.amount), true)) return;
    if (action === 'reject' && !await confirm(t('Reject this receipt?'), t('The buyer will be asked to submit a corrected receipt.'))) return;
    setBusy(true); setError('');
    try {
      await api(`/store/orders/${order.id}/${action}`, 'POST', { receiptVersion: order.receipt_version });
      setSelected(undefined); refresh();
      toast(t({ refund: 'Telegram confirmed the refund.', approve: 'Payment approved. Check the delivery status.', reject: 'Receipt rejected. Buyer can resubmit.', retry: 'Delivery retried. Check the order status.' }[action]));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <>
    <div className="store-section-head"><h3>{t('Orders')}</h3>
      <div className="bundle-line">
        <Select aria-label={t('Orders')} value={filter} disabled={busy || demo} onChange={event => { setFilter(event.target.value); setPage(0); }}>
          <option value="all">{t('All orders')}</option><option value="review">{t('Needs review')}</option>
        </Select>
        <Button icon={RefreshCw} disabled={demo || busy} busy={loading} onClick={refresh}>Refresh</Button>
      </div>
    </div>
    {error && !selected && <Notice tone="error">{error}</Notice>}
    {!loading && !orders.length && <Empty icon={ShoppingBag} title={t('No orders yet')} description={demo ? t('Demo mode does not send invoices or process payments.') : filter === 'review' ? t('No receipts are waiting for approval.') : t('Real purchases will appear here after you start the store.')} />}
    {!loading && orders.map(o => <article className="store-order" key={o.id}>
      <div className="bundle-line"><strong>{o.product_name} · <bdi>{o.id.slice(0, 8)}</bdi></strong>
        <Badge dot color={o.status === 'delivered' ? 'green' : ['delivery_failed','awaiting_approval'].includes(o.status) ? 'orange' : 'gray'}>{t(statuses[o.status] || o.status)}</Badge>
      </div>
      <div className="bundle-line"><span>{amount(o)} · {t(o.payment_method === 'transfer' ? 'Card transfer' : 'Stars')}</span>
        <small>{new Date(o.created_at).toLocaleString(locale)}</small></div>
      <small><bdi>Telegram {o.user_id}</bdi> · {t(o.server_count === 1 ? '1 server' : '{0} servers', o.server_count)}{o.reviewed_by && <> · {t('Reviewed by {0}', o.reviewed_by)}</>}</small>
      {o.paid_at && <small><bdi>{o.email}</bdi></small>}
      {o.error && <small className="red-text">{t(o.error)}</small>}
      <div className="row-actions">
        {Boolean(o.has_receipt) && <Button variant={o.status === 'awaiting_approval' ? 'primary' : 'default'} disabled={busy} onClick={() => { setVerified(false); setError(''); setSelected(o); }}>View receipt</Button>}
        {['paid','delivery_failed'].includes(o.status) && <Button disabled={busy} onClick={() => void act(o, 'retry')}>Retry</Button>}
        {o.payment_method !== 'transfer' && ['paid','delivery_failed','refund_pending'].includes(o.status) && <Button variant="ghost" disabled={busy} onClick={() => void act(o, 'refund')}>Refund</Button>}
      </div>
    </article>)}
    {(page > 0 || orders.length === 100) && <div className="bundle-line">
      <Button disabled={!page || busy || loading} onClick={() => setPage(page - 1)}>Previous</Button>
      <span>{page + 1}</span><Button disabled={orders.length < 100 || busy || loading} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
    {selected && <Modal title={t('Review card transfer')} onClose={() => { if (!busy) { setSelected(undefined); refresh(); } }} footer={<>
      <Button disabled={busy} onClick={() => { setSelected(undefined); refresh(); }}>Close</Button>
      {selected.status === 'awaiting_approval' && <>
        <Button variant="danger" busy={busy} onClick={() => void act(selected, 'reject')}>Reject receipt</Button>
        <Button variant="primary" busy={busy} disabled={!verified} onClick={() => void act(selected, 'approve')}>Confirm payment & deliver</Button>
      </>}
    </>}>
      <div className="form-stack">
        <div className="bundle-line"><strong>{selected.product_name} · <bdi>{selected.id.slice(0, 8)}</bdi></strong><bdi>Telegram {selected.user_id}</bdi></div>
        <strong>{amount(selected)}</strong>
        <ReceiptImage order={selected} />
        {selected.status === 'awaiting_approval' && <label className="bundle-check"><input type="checkbox" checked={verified} onChange={event => setVerified(event.target.checked)}/>{t('I verified the deposit of {0} in my bank account.', amount(selected))}</label>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Modal>}
  </>;
}
