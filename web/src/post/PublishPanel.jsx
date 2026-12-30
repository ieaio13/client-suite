import { useState } from 'react';
import { CalendarClock, Copy, Download, ExternalLink, RotateCcw, Send } from 'lucide-react';
import { jpegCopy, rpc } from '../lib/api.js';
import { useData, upsert } from '../data.jsx';
import { go } from '../lib/route.js';
import { Field, useUi } from '../components/ui.jsx';
import { prettyDate, stamp } from '../lib/util.js';
import { PLATFORM_LABEL } from '../agency/Social.jsx';

const PUB = {
  queued: ['Waiting', 'var(--st-scheduled)'], publishing: ['Sending…', 'var(--st-approved)'], posted: ['Posted', 'var(--st-published)'],
  failed: ['Failed', 'var(--danger)'], held: ['On hold', 'var(--warn)']
};
const UPLOAD_PAGE = {
  Instagram: 'https://www.instagram.com/', Facebook: 'https://www.facebook.com/', LinkedIn: 'https://www.linkedin.com/feed/',
  TikTok: 'https://www.tiktok.com/upload', YouTube: 'https://studio.youtube.com/', X: 'https://x.com/compose/post'
};

// Sends an approved post to the client's connected accounts, and helps with posting by hand elsewhere.
export default function PublishPanel({ post, dirty, onSaved }) {
  const { data, patch } = useData();
  const { toast, confirm } = useUi();
  const accounts = (data.socialAccounts || []).filter((a) => a.clientId === post.clientId);
  const pubs = (data.publications || []).filter((p) => p.postId === post.id);
  const [picked, setPicked] = useState(() => (pubs.length ? pubs.map((p) => p.accountId) : accounts.filter((a) => !post.platforms.length || post.platforms.includes(PLATFORM_LABEL[a.platform])).map((a) => a.id)));
  const [title, setTitle] = useState(() => (pubs.find((p) => p.title) || {}).title || '');
  const [kids, setKids] = useState(() => pubs.some((p) => p.madeForKids));
  const [busy, setBusy] = useState(false);

  const chosen = accounts.filter((a) => picked.includes(a.id));
  const ready = post.status === 'Approved' || post.status === 'Scheduled';
  const manual = post.platforms.filter((pl) => !accounts.some((a) => PLATFORM_LABEL[a.platform] === pl));
  const waiting = pubs.some((p) => ['queued', 'held', 'failed'].includes(p.status));

  const apply = (r) => {
    patch((d) => ({
      ...d,
      posts: r.post ? upsert(d.posts, r.post) : d.posts,
      activity: r.activity ? d.activity.concat([r.activity]) : d.activity,
      publications: (d.publications || []).filter((p) => p.postId !== post.id).concat(r.publications)
    }));
    if (r.post) onSaved(r.post);
  };
  const run = async (fn) => {
    setBusy(true);
    try { await fn(); } catch (e) { toast(e.message, 'error'); }
    setBusy(false);
  };

  const schedule = (now) => run(async () => {
    const names = chosen.map((a) => PLATFORM_LABEL[a.platform] + ' (' + a.name + ')').join(', ');
    if (now && !(await confirm({ title: 'Post this now?', message: 'It goes out publicly to ' + names + ' straight away.', confirmLabel: 'Post now' }))) return;
    // Instagram only takes JPG, so other image types are swapped for a JPG copy first.
    const isJpg = (a) => a.type !== 'image' || a.src !== 'storage' || /\.jpe?g$/i.test(a.id);
    if (chosen.some((a) => a.platform === 'instagram') && post.assets.some((a) => !isJpg(a))) {
      const assets = [];
      for (const a of post.assets) assets.push(isJpg(a) ? a : await jpegCopy(a, post.clientId));
      const saved = await rpc('savePost', { ...post, assets }, { long: true });
      patch((d) => ({ ...d, posts: upsert(d.posts, saved.post) }));
      onSaved(saved.post);
    }
    apply(await rpc('schedulePost', { postId: post.id, accountIds: chosen.map((a) => a.id), now, options: { title, madeForKids: kids } }));
    toast(now ? 'Sending. You can close this window.' : 'Scheduled for ' + prettyDate(post.date) + ' at ' + (post.time || '10:00'), 'success');
  });
  const cancel = () => run(async () => { apply(await rpc('unschedulePost', { postId: post.id })); toast('Automatic posting cancelled', 'success'); });
  const retry = (p) => run(async () => {
    if (!(await confirm({ title: 'Try again now?', message: 'It goes out publicly to ' + p.accountName + ' straight away.' + (/check the account/i.test(p.error) ? ' First check it isn\'t already there.' : ''), confirmLabel: 'Post now' }))) return;
    apply(await rpc('retryPublication', { id: p.id }));
  });

  if (!accounts.length && !pubs.length && !manual.length) return null;
  return (
    <div className="side-sec">
      <div className="label row"><Send size={14} />Publishing</div>
      {pubs.map((p) => (
        <div key={p.id} className="pub-row">
          <div className="row-between">
            <span className="grow ellipsis" style={{ fontWeight: 500 }}>{PLATFORM_LABEL[p.platform]} <span className="muted">{p.accountName}</span></span>
            <span className="pill" style={{ '--c': PUB[p.status][1] }}>{PUB[p.status][0]}</span>
          </div>
          {p.error && <div className={p.status === 'failed' ? 'danger-text' : 'muted'} style={{ fontSize: 12.5 }}>{p.error}</div>}
          {p.status === 'posted' && <div className="row" style={{ fontSize: 12.5 }}><span className="muted">{stamp(p.postedAt)}</span>{p.url && <a href={p.url} target="_blank" rel="noopener noreferrer">View post</a>}</div>}
          {p.status === 'failed' && ready && <div><button type="button" className="btn btn-sm" disabled={busy || dirty} onClick={() => retry(p)}><RotateCcw />Try again</button></div>}
        </div>
      ))}
      {accounts.length > 0 && ready && (<>
        <div className="stack" style={{ gap: 6 }}>
          {accounts.map((a) => {
            const done = pubs.some((p) => p.accountId === a.id && ['posted', 'publishing'].includes(p.status));
            return (
              <label key={a.id} className="checkbox"><input type="checkbox" disabled={done} checked={done || picked.includes(a.id)}
                onChange={(e) => setPicked(e.target.checked ? picked.concat([a.id]) : picked.filter((x) => x !== a.id))} />
                {PLATFORM_LABEL[a.platform]} · {a.name}{a.status !== 'ok' && <span className="danger-text">needs connecting again</span>}</label>
            );
          })}
        </div>
        {chosen.some((a) => a.platform === 'youtube') && (<>
          <Field label="YouTube title" htmlFor="pub-title"><input id="pub-title" className="input" maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={post.text.split('\n')[0].slice(0, 100) || 'Video title'} /></Field>
          <label className="checkbox"><input type="checkbox" checked={kids} onChange={(e) => setKids(e.target.checked)} />This video is made for kids</label>
        </>)}
        {dirty && <div className="hint">Save your changes first, then schedule.</div>}
        <div className="row wrap">
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || dirty || !chosen.length || !post.date} onClick={() => schedule(false)}><CalendarClock />{pubs.length ? 'Update schedule' : 'Schedule'}</button>
          <button type="button" className="btn btn-sm" disabled={busy || dirty || !chosen.length} onClick={() => schedule(true)}><Send />Post now</button>
          {waiting && <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={cancel}>Cancel</button>}
        </div>
        <div className="hint">{post.date ? 'Goes out ' + prettyDate(post.date) + ' at ' + (post.time || '10:00') + '.' : 'Set a date above to schedule.'}</div>
      </>)}
      {accounts.length > 0 && !ready && post.status !== 'Published' && <div className="hint">Once this post is <b>Approved</b>, you can schedule it here.</div>}
      {!accounts.length && data.isBilling && data.social.allowed && <button type="button" className="btn btn-sm" onClick={() => go('settings', 'social')}>Connect accounts</button>}
      {manual.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="hint">Post by hand on {manual.join(', ')}: copy the caption, download the files, then upload them.</div>
          <div className="row wrap" style={{ gap: 6 }}>
            <button type="button" className="btn btn-sm" onClick={() => navigator.clipboard.writeText(post.text).then(() => toast('Caption copied', 'success'), () => toast('Could not copy the caption', 'error'))}><Copy />Caption</button>
            {post.assets.map((a, i) => <a key={a.id} className="btn btn-sm" href={a.viewUrl + (a.src === 'storage' ? '?download=' + encodeURIComponent(a.name) : '')} target="_blank" rel="noopener noreferrer"><Download />{post.assets.length > 1 ? 'File ' + (i + 1) : 'File'}</a>)}
            {manual.map((pl) => <a key={pl} className="btn btn-sm" href={UPLOAD_PAGE[pl]} target="_blank" rel="noopener noreferrer"><ExternalLink />{pl}</a>)}
          </div>
        </div>
      )}
    </div>
  );
}
