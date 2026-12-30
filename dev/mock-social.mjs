// Stand-in for Facebook, Instagram and YouTube (development only, never deployed).
import http from 'node:http';

export async function startMockSocial(port = 0) {
  const calls = [];   // everything the app sent, except polling
  const public_ = []; // what the world would see
  const containers = {};
  const next = { fail: null, drop: false, igPolls: 2, ytPrivacy: 'public' };
  let n = 0;
  let url = '';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://x');
    const path = u.pathname;
    const form = /urlencoded/.test(req.headers['content-type'] || '') ? Object.fromEntries(new URLSearchParams(raw.toString())) : {};
    const p = { ...Object.fromEntries(u.searchParams), ...form };
    const json = (status, body, headers) => { res.writeHead(status, { 'Content-Type': 'application/json', ...(headers || {}) }); res.end(JSON.stringify(body)); };
    const id = (k) => k + (++n);
    if (path === '/dialog/dialog/oauth' || path === '/gauth') {
      res.writeHead(302, { Location: p.redirect_uri + '?code=' + encodeURIComponent('4/mock-code') + '&state=' + p.state });
      return res.end();
    }
    if (path === '/graph/oauth/access_token') return json(200, { access_token: p.fb_exchange_token ? 'long' : 'short' });
    if (path === '/graph/me/accounts') {
      return json(200, { data: [
        { id: '111', name: 'Acme Coffee', access_token: 'page-111', tasks: ['CREATE_CONTENT'], instagram_business_account: { id: '911', username: 'acmecoffee' } },
        { id: '222', name: 'View only', access_token: 'page-222', tasks: ['ANALYZE'] }
      ] });
    }
    if (path === '/gtoken') return json(200, { access_token: 'yt-access', refresh_token: p.refresh_token ? undefined : 'yt-refresh' });
    if (path === '/yt/channels') return json(200, { items: [{ id: 'UC1', snippet: { title: 'Acme TV' } }] });
    if (req.method === 'GET' && path.startsWith('/graph/')) {
      const c = containers[path.slice(7)];
      if (p.fields === 'permalink') return json(200, { permalink: 'https://www.instagram.com/p/mock/' });
      if (c.status === 'IN_PROGRESS' && c.polls-- <= 0) c.status = 'FINISHED';
      return json(200, { status_code: c.status });
    }
    calls.push({ path, p, headers: req.headers, size: raw.length, body: /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw.toString()) : null });
    if (next.fail) { const f = next.fail; next.fail = null; return json(f.status || 400, { error: f }); }
    const out = (what, body) => {
      public_.push(what);
      if (next.drop) { next.drop = false; return req.socket.destroy(); } // it went out, but the answer was lost
      return json(200, body);
    };
    if (/\/media$/.test(path)) { const c = id('c'); containers[c] = { status: 'IN_PROGRESS', polls: next.igPolls, p }; return json(200, { id: c }); }
    if (/\/media_publish$/.test(path)) { containers[p.creation_id].status = 'PUBLISHED'; return out({ on: 'instagram', ...containers[p.creation_id].p }, { id: id('ig') }); }
    if (/\/photos$/.test(path) && p.published === 'false') return json(200, { id: id('ph') });
    if (/^\/(graph|video)\//.test(path)) return out({ on: 'facebook', ...p }, { id: id('fb'), post_id: '111_' + n });
    if (path === '/ytupload' && req.method === 'POST') return json(200, {}, { Location: url + '/ytsession/' + id('s') });
    if (path.startsWith('/ytsession/')) return out({ on: 'youtube', bytes: raw.length }, { id: 'vid1', status: { privacyStatus: next.ytPrivacy } });
    json(404, { error: { message: 'mock: ' + path } });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  url = 'http://127.0.0.1:' + server.address().port;
  return { url, calls, public: public_, next, containers, close: () => server.close() };
}
