import { useEffect, useRef, useState } from 'react';
import { CircleAlert, Copy, LoaderCircle, Plus, Send, Trash2 } from 'lucide-react';
import { rpc } from '../lib/api.js';
import { useData, upsert, remove } from '../data.jsx';
import { go } from '../lib/route.js';
import { sortClients } from '../lib/util.js';
import { Empty, useUi } from '../components/ui.jsx';

export const PLATFORM_LABEL = { facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube' };

// Settings → Social accounts: connect, choose which client each account belongs to, remove.
export default function SocialSettings() {
  const { data, patch } = useData();
  const { toast, confirm } = useUi();
  const [busy, setBusy] = useState('');
  const { social } = data;
  const accounts = data.socialAccounts || [];
  const active = data.clients.filter((c) => !c.archived);
  const options = sortClients(active.filter((c) => !c.parentId)).flatMap((p) => [p].concat(sortClients(active.filter((c) => c.parentId === p.id))));

  const connect = async (platform) => {
    setBusy(platform);
    try {
      window.location.assign((await rpc('socialConnect', { platform })).url);
    } catch (e) { toast(e.message, 'error'); setBusy(''); }
  };
  const assign = async (a, clientId) => {
    try {
      const r = await rpc('socialAssign', { id: a.id, clientId });
      patch((d) => ({ ...d, socialAccounts: upsert(d.socialAccounts, r.account) }));
      toast('Saved', 'success');
    } catch (e) { toast(e.message, 'error'); }
  };
  const disconnect = async (a) => {
    if (!(await confirm({ title: 'Disconnect ' + a.name + '?', message: 'Posts waiting to go out to this account are put on hold. Nothing already posted is removed.', confirmLabel: 'Disconnect', danger: true }))) return;
    try {
      await rpc('socialDisconnect', { id: a.id });
      patch((d) => ({ ...d, socialAccounts: remove(d.socialAccounts, a.id) }));
    } catch (e) { toast(e.message, 'error'); }
  };

  return (<>
    <section className="card">
      <div className="card-head"><h3 className="row"><Send size={16} className="muted" />Connected accounts</h3>
        <div className="row wrap">
          <button type="button" className="btn btn-sm" disabled={!social.meta || !social.ready || Boolean(busy)} onClick={() => connect('meta')}><Plus />Facebook &amp; Instagram</button>
          <button type="button" className="btn btn-sm" disabled={!social.youtube || !social.ready || Boolean(busy)} onClick={() => connect('youtube')}><Plus />YouTube</button>
        </div>
      </div>
      <div className="card-pad stack">
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>Connect the Pages, Instagram accounts and channels you manage, then choose which client each one belongs to. Only that client's approved posts can go out there.</p>
        {!social.ready && <div className="notice warn"><CircleAlert /><span>The database needs an update first: run <b>009_social_posting.sql</b> in Supabase → SQL Editor.</span></div>}
        {social.ready && (!social.meta || !social.youtube) && (
          <div className="notice"><CircleAlert /><span>{!social.meta && !social.youtube ? 'No platform is' : (social.meta ? 'YouTube is' : 'Facebook and Instagram are')} set up on the server yet. Follow “Social posting” in the README.</span></div>
        )}
      </div>
      {accounts.length === 0 ? <Empty icon={Send} title="No accounts connected">Connected accounts show up here.</Empty> : (
        <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
          <table className="table">
            <thead><tr><th>Account</th><th>Platform</th><th>Posts for</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.id}>
                  <td style={{ fontWeight: 500 }}>{a.name}{a.status !== 'ok' && <div className="danger-text" style={{ fontSize: 12.5 }}>Needs connecting again</div>}</td>
                  <td>{PLATFORM_LABEL[a.platform]}</td>
                  <td>
                    <select className="select" style={{ minWidth: 170 }} value={options.some((c) => c.id === a.clientId) ? a.clientId : ''} onChange={(e) => assign(a, e.target.value)} aria-label={'Client for ' + a.name}>
                      <option value="">Choose a client…</option>
                      {options.map((c) => <option key={c.id} value={c.id}>{c.parentId ? '\u00a0\u00a0\u00a0' : ''}{c.name}</option>)}
                    </select>
                  </td>
                  <td style={{ textAlign: 'right' }}><button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => disconnect(a)} aria-label={'Disconnect ' + a.name} title="Disconnect"><Trash2 /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
    {social.cronCommand && (
      <section className="card">
        <div className="card-head"><h3>Scheduler</h3><button type="button" className="btn btn-sm" onClick={() => { navigator.clipboard && navigator.clipboard.writeText(social.cronCommand); toast('Command copied', 'success'); }}><Copy />Copy</button></div>
        <div className="card-pad stack">
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>Your hosting puts Flokey to sleep when nobody is using it. This cPanel cron job wakes it so posts go out on time. Add it once in cPanel → Cron Jobs, every 5 minutes.</p>
          <code className="invite-link">{social.cronCommand}</code>
        </div>
      </section>
    )}
  </>);
}

// #/social/<state>/<code>: back from Facebook or Google. Finishes the connection once.
export function SocialFinish({ state, code }) {
  const { patch } = useData();
  const { toast } = useUi();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    try { window.history.replaceState(null, '', '#/social'); } catch (e) {} // the code works once; don't leave it in the address bar
    rpc('socialFinish', { state, code }, { long: true })
      .then((r) => {
        patch((d) => ({ ...d, socialAccounts: r.socialAccounts }));
        toast(r.count + (r.count === 1 ? ' account' : ' accounts') + ' connected. Now choose the client for each.', 'success');
      })
      .catch((e) => toast(e.message, 'error'))
      .finally(() => go('settings', 'social'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <main className="main"><div className="main-inner"><div className="card"><Empty icon={LoaderCircle} title="Connecting your accounts…">This takes a few seconds.</Empty></div></div></main>;
}
