// Tests connecting accounts and sending posts against stand-in platforms.
// Usage: node dev/social-test.mjs
import http from 'node:http';
import { registerHooks } from 'node:module';
const MOCK = new URL('./mock-supabase.mjs', import.meta.url).href;
registerHooks({ resolve: (s, c, n) => (s === '@supabase/supabase-js' ? { url: MOCK, shortCircuit: true } : n(s, c)) });
const { startMockSocial } = await import('./mock-social.mjs');
const M = await startMockSocial();
const files = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'video/mp4' }); r.end('video-bytes'); });
await new Promise((r) => files.listen(0, '127.0.0.1', r));
Object.assign(process.env, {
  SUPABASE_URL: 'http://mock', SUPABASE_SERVICE_ROLE_KEY: 'k', MOCK_STORAGE_URL: 'http://127.0.0.1:' + files.address().port, SETUP_CODE: 's', APP_URL: 'https://app.example',
  PREVIEW_MODE: 'true', SOCIAL_TEST_URL: M.url, SOCIAL_SECRET: 'x'.repeat(32), META_APP_ID: 'a', META_APP_SECRET: 'b', YOUTUBE_CLIENT_ID: 'c', YOUTUBE_CLIENT_SECRET: 'd'
});
const { TABLES } = await import(MOCK);
const { dispatch, runDuePosts, checkCronKey } = await import('../lib/handlers.js');
const { cronKey } = await import('../lib/social.js');
let n = 0; let bad = 0;
const ok = (name, c, extra) => { n++; if (!c) bad++; if (!c || process.argv[2]) console.log((c ? 'PASS ' : 'FAIL ') + name + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra))); };
const call = (a, auth, p) => dispatch(a, auth || {}, p || {}, { ip: '1.1.1.1' });
const d = async (a, auth, p) => { const r = await call(a, auth, p); if (!r.ok) throw new Error(a + ': ' + r.error); return r.data; };
const pubs = (id) => TABLES.post_publications.filter((r) => r.post_id === id);
const postRow = (id) => TABLES.posts.find((r) => r.id === id);
const makeDue = (id) => pubs(id).forEach((r) => { if (r.status === 'queued') r.scheduled_at = new Date(Date.now() - 1000).toISOString(); });
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

const A = { sessionToken: (await d('setupAdmin', {}, { setupCode: 's', name: 'Arjun', email: 'a@x.np', password: 'pass12345' })).sessionToken };
const parent = (await d('saveClient', A, { name: 'Acme' })).client;
const coffee = (await d('saveClient', A, { name: 'Acme Coffee', parentId: parent.id })).client;
const other = (await d('saveClient', A, { name: 'Other', parentId: parent.id })).client;

// ---- connecting
const connect = async (auth, platform) => {
  const { url } = await d('socialConnect', auth, { platform });
  const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location'));
  return { state: back.searchParams.get('state'), code: back.searchParams.get('code') };
};
const c1 = await connect(A, 'meta');
await d('saveTeamAndSettings', A, { settings: { agencyName: 'Fishtechy' }, team: [{ name: 'Arjun', email: 'a@x.np', role: 'Admin' }, { name: 'Mia', email: 'm@x.np', role: 'Account Manager', password: 'pass12345' }, { name: 'Dev', email: 'd@x.np', role: 'Designer', password: 'pass12345' }] });
const Mia = { sessionToken: (await d('login', {}, { email: 'm@x.np', password: 'pass12345' })).sessionToken };
const Dev = { sessionToken: (await d('login', {}, { email: 'd@x.np', password: 'pass12345' })).sessionToken };
ok('someone else cannot finish my connection', !(await call('socialFinish', Mia, c1)).ok);
ok('and it is used up after that', !(await call('socialFinish', A, c1)).ok);
const fin = await d('socialFinish', A, await connect(A, 'meta'));
ok('Page and its Instagram connected, view-only Page skipped', fin.count === 2, fin);
await d('socialFinish', A, await connect(A, 'youtube'));
await d('socialFinish', A, await connect(A, 'meta'));
ok('connecting again adds no duplicates', TABLES.social_accounts.length === 3);
ok('tokens are encrypted in the database', !JSON.stringify(TABLES.social_accounts).includes('page-111') && !JSON.stringify(TABLES.social_accounts).includes('yt-refresh'));
ok('tokens never reach the browser', !/token_enc|tokenEnc|page-111/.test(JSON.stringify(await d('boot', A))));
ok('designers cannot connect accounts', !(await call('socialConnect', Dev, { platform: 'meta' })).ok);
const acc = Object.fromEntries((await d('boot', A)).socialAccounts.map((a) => [a.platform, a.id]));
for (const id of Object.values(acc)) await d('socialAssign', A, { id, clientId: coffee.id });

// ---- helpers
const img = (name) => ({ id: 'posts/' + coffee.id + '/' + name, type: 'image', name, src: 'storage' });
const vid = { id: 'posts/' + coffee.id + '/v.mp4', type: 'video', name: 'v.mp4', src: 'storage' };
const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const mk = async (over) => (await d('savePost', A, { clientId: coffee.id, text: 'Hello <world>\nMore', status: 'Approved', date: day, time: '10:00', assets: [img('a.jpg')], ...over })).post;
const sched = (post, platforms, extra, auth) => call('schedulePost', auth || A, { postId: post.id, accountIds: platforms.map((x) => acc[x]), ...(extra || {}) });

// ---- rules
ok('a draft cannot be scheduled', !(await sched(await mk({ status: 'Draft' }), ['facebook'])).ok);
ok('waiting for review cannot be scheduled', !(await sched(await mk({ status: 'In Review' }), ['facebook'])).ok);
ok('a past time is refused', !(await sched(await mk({ date: '2020-01-01' }), ['facebook'])).ok);
ok('another client\'s post cannot use this account', !(await sched(await mk({ clientId: other.id }), ['facebook'])).ok);
ok('Instagram refuses PNG', /JPG/.test((await sched(await mk({ assets: [img('a.png')] }), ['instagram'])).error));
ok('YouTube needs a video', /video/.test((await sched(await mk(), ['youtube'])).error));
ok('Drive files are refused', /Google Drive/.test((await sched(await mk({ assets: [{ id: 'abcdefghijklmnop', type: 'link', src: 'drive' }] }), ['facebook'])).error));

// ---- scheduled send
const p1 = await mk();
const s1 = await sched(p1, ['facebook', 'instagram'], null, Dev);
ok('designer schedules an approved post', s1.ok && s1.data.post.status === 'Scheduled' && s1.data.publications.length === 2, s1.error);
ok('time is stored in Nepal time', pubs(p1.id)[0].scheduled_at === day + 'T04:15:00.000Z', pubs(p1.id)[0].scheduled_at);
await runDuePosts();
ok('nothing goes out early', M.public.length === 0);
makeDue(p1.id);
await Promise.all([runDuePosts(), runDuePosts(), runDuePosts()]);
ok('goes out once to each account', M.public.length === 2 && M.public.filter((x) => x.on === 'facebook').length === 1, M.public);
ok('caption and image sent', M.public.every((x) => x.caption === p1.text) && M.public[0].url.endsWith('/a.jpg'));
ok('post becomes Published with its link', postRow(p1.id).status === 'Published' && /facebook|instagram/.test(postRow(p1.id).live_url));
await runDuePosts();
ok('running again sends nothing more', M.public.length === 2);
postRow(p1.id).status = 'Approved';
ok('cannot send the same post to the same account twice', /already gone out/.test((await sched(p1, ['facebook'], { now: true })).error));

// ---- other shapes
const send = async (post, platforms, extra) => { const r = await sched(post, platforms, extra); if (!r.ok) throw new Error(r.error); makeDue(post.id); const from = M.public.length; const c = M.calls.length; await runDuePosts(); return { out: M.public.slice(from), calls: M.calls.slice(c) }; };
const multi = await send(await mk({ assets: [img('a.jpg'), img('b.jpg')] }), ['facebook', 'instagram']);
ok('Facebook album is one post', multi.out.find((x) => x.on === 'facebook')['attached_media[1]'] && multi.out.length === 2);
ok('Instagram carousel is one post', multi.out.find((x) => x.on === 'instagram').media_type === 'CAROUSEL');
const v = await send(await mk({ assets: [vid] }), ['facebook', 'instagram', 'youtube'], { options: { title: 'My video' } });
ok('video goes to all three', v.out.length === 3 && v.out.find((x) => x.on === 'instagram').media_type === 'REELS' && v.out.find((x) => x.on === 'youtube').bytes === 11, v.out);
const yt = v.calls.find((c) => c.path === '/ytupload').body;
ok('YouTube title, description and kids flag', yt.snippet.title === 'My video' && !/[<>]/.test(yt.snippet.description) && yt.status.privacyStatus === 'public' && yt.status.selfDeclaredMadeForKids === false);

// ---- changes after scheduling
const change = async (fn) => { const p = await mk(); await sched(p, ['facebook']); await fn(p); makeDue(p.id); const from = M.public.length; await runDuePosts(); return { p, sent: M.public.length - from, row: pubs(p.id)[0] }; };
const full = (p, over) => ({ ...p, status: 'Scheduled', ...over });
let r = await change((p) => d('savePost', A, full(p, { text: 'Sneaky edit' })));
ok('edited after scheduling: held, not sent', r.sent === 0 && r.row.status === 'held', r.row);
ok('confirming again releases it', (await sched(r.p, ['facebook'])).ok && pubs(r.p.id)[0].status === 'queued');
r = await change((p) => d('movePost', A, { postId: p.id, status: 'In Review' }));
ok('moved back to review: cancelled', r.sent === 0 && !r.row);
r = await change((p) => { postRow(p.id).text = 'changed behind the app'; });
ok('last check before sending catches any change', r.sent === 0 && r.row.status === 'failed');
r = await change((p) => d('unschedulePost', A, { postId: p.id }));
ok('cancel stops it and returns to Approved', r.sent === 0 && !r.row && postRow(r.p.id).status === 'Approved');
r = await change((p) => d('archiveClient', A, { clientId: coffee.id, archive: true }));
ok('archived client: not sent', r.sent === 0 && r.row.status === 'failed');
await d('archiveClient', A, { clientId: coffee.id, archive: false });
{
  const p = await mk(); await sched(p, ['facebook']);
  const next = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  await d('movePost', A, { postId: p.id, date: next });
  ok('dragging to another day moves the send time', pubs(p.id)[0].scheduled_at.startsWith(next) && pubs(p.id)[0].status === 'queued');
  await d('movePost', A, { postId: p.id, date: '2020-01-01' });
  ok('dragging to the past holds it', pubs(p.id)[0].status === 'held');
}

// ---- failures
const failing = async (platforms, setup) => { const p = await mk(); await sched(p, platforms); makeDue(p.id); setup(); const from = M.public.length; await quiet(runDuePosts); return { p, sent: M.public.length - from, row: pubs(p.id)[0] }; };
r = await failing(['facebook'], () => { M.next.fail = { code: 100, message: 'Bad picture' }; });
ok('platform error is shown and post stays Scheduled', r.row.status === 'failed' && /Bad picture/.test(r.row.error) && postRow(r.p.id).status === 'Scheduled');
await d('retryPublication', A, { id: r.row.id }); await new Promise((x) => setTimeout(x, 200)); await runDuePosts();
ok('retry sends it', pubs(r.p.id)[0].status === 'posted' && postRow(r.p.id).status === 'Published');
r = await failing(['facebook'], () => { M.next.drop = true; });
ok('lost answer warns to check first', r.sent === 1 && r.row.status === 'failed' && /check the account/i.test(r.row.error), r.row);
r = await failing(['instagram'], () => { M.next.drop = true; });
const before = M.public.length;
await d('retryPublication', A, { id: r.row.id }); await new Promise((x) => setTimeout(x, 300)); await runDuePosts();
ok('Instagram retry after a lost answer does not post twice', M.public.length === before && pubs(r.p.id)[0].status === 'posted');
r = await failing(['facebook'], () => { M.next.fail = { code: 190, message: 'Session expired' }; });
ok('withdrawn access asks to reconnect', TABLES.social_accounts.find((a) => a.id === acc.facebook).status === 'reconnect' && !(await sched(await mk(), ['facebook'])).ok);
await d('socialFinish', A, await connect(A, 'meta'));
ok('reconnecting fixes it and keeps the client', TABLES.social_accounts.find((a) => a.id === acc.facebook).status === 'ok' && TABLES.social_accounts.find((a) => a.id === acc.facebook).client_id === coffee.id);
{
  const p = await mk(); await sched(p, ['facebook']);
  Object.assign(pubs(p.id)[0], { status: 'publishing', lease_until: new Date(Date.now() - 1000).toISOString() });
  const from = M.public.length; await runDuePosts();
  ok('app stopped mid-send: not blindly sent again', M.public.length === from && pubs(p.id)[0].status === 'failed');
}
{
  M.next.igPolls = 50;
  const p = await mk(); await sched(p, ['instagram']); makeDue(p.id); await runDuePosts();
  ok('slow Instagram video keeps waiting', pubs(p.id)[0].status === 'publishing');
  M.next.igPolls = 2; Object.values(M.containers).forEach((c) => { if (c.status === 'IN_PROGRESS') c.polls = 0; });
  pubs(p.id)[0].lease_until = new Date(Date.now() - 1000).toISOString();
  const from = M.public.length; await runDuePosts();
  ok('and is picked up on the next run', M.public.length === from + 1 && pubs(p.id)[0].status === 'posted');
}
{
  const p = await mk(); await sched(p, ['facebook']);
  await d('socialDisconnect', A, { id: acc.facebook }); makeDue(p.id);
  const from = M.public.length; await runDuePosts();
  ok('disconnecting holds what was waiting', M.public.length === from && pubs(p.id)[0].status === 'held');
}

// ---- who can do what
const link = await d('manageClientToken', A, { clientId: coffee.id, mode: 'create', access: 'edit' });
const C = { clientToken: link.token };
const pg = await mk();
for (const a of ['schedulePost', 'unschedulePost', 'retryPublication', 'socialConnect', 'socialAssign', 'socialDisconnect']) ok('client link cannot ' + a, !(await call(a, C, { postId: pg.id, id: acc.instagram, accountIds: [acc.instagram], now: true })).ok);
ok('client link sees no accounts', !('socialAccounts' in (await d('boot', C))));
const proj = (await d('saveProject', A, { name: 'P' })).project;
const inv = await d('inviteToProject', A, { projectId: proj.id, email: 'g@g.com', name: 'G' });
const G = await d('acceptInvite', {}, { token: inv.inviteLink.split('/invite/')[1], password: 'guestpass1' });
ok('project guest cannot post and sees no accounts', !(await sched(pg, ['instagram'], { now: true }, { sessionToken: G.sessionToken })).ok && !('socialAccounts' in G));
const O = await d('signup', {}, { agencyName: 'O', name: 'O', email: 'o@o.com', password: 'pass12345' });
const OA = { sessionToken: O.sessionToken };
ok('another agency sees nothing and cannot connect or post', O.socialAccounts.length === 0 && !(await call('socialConnect', OA, { platform: 'meta' })).ok && !(await sched(pg, ['instagram'], { now: true }, OA)).ok && !(await call('socialDisconnect', OA, { id: acc.instagram })).ok);
ok('scheduler key is checked', checkCronKey(cronKey()) && !checkCronKey('') && !checkCronKey('nope'));

console.log(n + ' checks, ' + bad + ' failed');
process.exit(bad ? 1 : 0);
