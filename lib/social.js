// Talking to Facebook, Instagram (Meta Graph API) and YouTube: connecting accounts and
// sending posts. No database access here; lib/handlers.js decides what is sent and when.
import crypto from 'node:crypto';
import { AppError, fail, sha256Hex } from './util.js';

const env = (k) => String(process.env[k] || '').trim();
const GRAPH_VERSION = 'v27.0';

// The preview/tests can point these at a stand-in server; production always uses the real ones.
function base(kind) {
  const test = env('PREVIEW_MODE') === 'true' ? env('SOCIAL_TEST_URL') : '';
  if (test) return test + '/' + kind;
  return {
    dialog: 'https://www.facebook.com/' + GRAPH_VERSION,
    graph: 'https://graph.facebook.com/' + GRAPH_VERSION,
    video: 'https://graph-video.facebook.com/' + GRAPH_VERSION,
    gauth: 'https://accounts.google.com/o/oauth2/v2/auth',
    gtoken: 'https://oauth2.googleapis.com/token',
    yt: 'https://www.googleapis.com/youtube/v3',
    ytupload: 'https://www.googleapis.com/upload/youtube/v3/videos'
  }[kind];
}

const googleClient = () => env('YOUTUBE_CLIENT_ID') || env('GOOGLE_CLIENT_ID');
const googleSecret = () => env('YOUTUBE_CLIENT_SECRET') || env('GOOGLE_CLIENT_SECRET');

export function socialConfig() {
  const secret = env('SOCIAL_SECRET').length >= 24;
  return {
    secret,
    meta: secret && Boolean(env('META_APP_ID') && env('META_APP_SECRET')),
    youtube: secret && Boolean(googleClient() && googleSecret())
  };
}

// The scheduler URL is called by a cPanel cron job; this key keeps strangers from calling it.
export function cronKey() {
  return socialConfig().secret ? sha256Hex('cron:' + env('SOCIAL_SECRET')).slice(0, 40) : '';
}

/* ---------- Token encryption (AES-256-GCM) ---------- */

function boxKey() {
  if (!socialConfig().secret) fail('SOCIAL_SECRET is not set on the server (at least 24 characters).', 'SOCIAL_OFF');
  return crypto.createHash('sha256').update('token:' + env('SOCIAL_SECRET')).digest();
}
export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', boxKey(), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
export function unseal(sealed) {
  const [iv, tag, body] = String(sealed).split('.').map((p) => Buffer.from(p, 'base64url'));
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', boxKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  } catch (e) {
    throw new SocialError('This account needs to be connected again.', { reconnect: true });
  }
}

/* ---------- Requests ---------- */

// reconnect: the account's access was withdrawn. unsure: it may have gone out anyway.
export class SocialError extends AppError {
  constructor(message, opts) {
    super(message, 'SOCIAL');
    this.reconnect = Boolean(opts && opts.reconnect);
    this.unsure = Boolean(opts && opts.unsure);
  }
}

async function request(url, { method = 'GET', params, headers, body, timeout = 60000, sends } = {}) {
  const opts = { method, headers: headers || {}, signal: AbortSignal.timeout(timeout) };
  if (body !== undefined) opts.body = body;
  else if (params && method === 'POST') opts.body = new URLSearchParams(params);
  else if (params) url += (url.includes('?') ? '&' : '?') + new URLSearchParams(params);
  let res;
  let text;
  try {
    res = await fetch(url, opts);
    text = await res.text();
  } catch (e) {
    // Never include the URL: it can carry an access token.
    throw new SocialError('Could not reach the platform. ' + (sends ? 'The post may have gone out, so check the account before retrying.' : 'Please try again.'), { unsure: sends });
  }
  let json = {};
  try { json = JSON.parse(text || '{}'); } catch (e) {}
  if (res.ok && !json.error) return { json, res };
  const err = json.error && typeof json.error === 'object' ? json.error : {};
  const reason = err.error_user_msg || err.message || json.error_description || (typeof json.error === 'string' ? json.error : '') || 'HTTP ' + res.status;
  throw new SocialError(String(reason).slice(0, 400), {
    reconnect: err.code === 190 || res.status === 401 || json.error === 'invalid_grant',
    unsure: sends && res.status >= 500
  });
}

/* ---------- Connecting ---------- */

export const redirectUri = (appUrl) => appUrl + '/api/social/callback';

export function connectUrl(platform, state, appUrl) {
  if (platform === 'meta') {
    const p = { client_id: env('META_APP_ID'), redirect_uri: redirectUri(appUrl), state, response_type: 'code' };
    if (env('META_LOGIN_CONFIG_ID')) p.config_id = env('META_LOGIN_CONFIG_ID'); // "Facebook Login for Business" apps
    else p.scope = 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,business_management';
    return base('dialog') + '/dialog/oauth?' + new URLSearchParams(p);
  }
  return base('gauth') + '?' + new URLSearchParams({
    client_id: googleClient(), redirect_uri: redirectUri(appUrl), response_type: 'code', state,
    access_type: 'offline', prompt: 'consent',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly'
  });
}

// Returns [{ platform, externalId, name, token }] for everything the person gave access to.
export async function finishConnect(platform, code, appUrl) {
  if (platform === 'meta') {
    const app = { client_id: env('META_APP_ID'), client_secret: env('META_APP_SECRET') };
    const short = (await request(base('graph') + '/oauth/access_token', { params: { ...app, redirect_uri: redirectUri(appUrl), code } })).json;
    const long = (await request(base('graph') + '/oauth/access_token', { params: { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token } })).json;
    const out = [];
    let after = '';
    do {
      const { json } = await request(base('graph') + '/me/accounts', { params: {
        fields: 'id,name,access_token,tasks,instagram_business_account{id,username}', limit: '100', access_token: long.access_token, ...(after ? { after } : {})
      } });
      for (const page of json.data || []) {
        if (!page.access_token || (page.tasks && !page.tasks.includes('CREATE_CONTENT') && !page.tasks.includes('MANAGE'))) continue;
        out.push({ platform: 'facebook', externalId: page.id, name: page.name || 'Facebook Page', token: page.access_token });
        const ig = page.instagram_business_account;
        if (ig && ig.id) out.push({ platform: 'instagram', externalId: ig.id, name: ig.username ? '@' + ig.username : page.name, token: page.access_token });
      }
      after = json.paging && json.paging.next && json.paging.cursors ? json.paging.cursors.after : '';
    } while (after && out.length < 1000);
    return out;
  }
  const t = (await request(base('gtoken'), { method: 'POST', params: {
    client_id: googleClient(), client_secret: googleSecret(), redirect_uri: redirectUri(appUrl), grant_type: 'authorization_code', code
  } })).json;
  if (!t.refresh_token) fail('Google did not give lasting access. Please connect again and allow every permission.', 'SOCIAL');
  const { json } = await request(base('yt') + '/channels', { params: { part: 'snippet', mine: 'true' }, headers: { Authorization: 'Bearer ' + t.access_token } });
  return (json.items || []).map((c) => ({ platform: 'youtube', externalId: c.id, name: (c.snippet && c.snippet.title) || 'YouTube channel', token: t.refresh_token }));
}

/* ---------- What each platform accepts ---------- */

export const PLATFORM_LABEL = { facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube' };

// media: [{ type, src, name, url }]. Returns a plain sentence, or '' when it can be sent.
export function checkContent(platform, text, media, options) {
  const label = PLATFORM_LABEL[platform];
  const videos = media.filter((m) => m.type === 'video').length;
  if (media.some((m) => m.src !== 'storage')) return label + ': files added from a Google Drive link can\'t be posted. Upload them to Final design instead.';
  if (platform === 'facebook') {
    if (!text.trim() && !media.length) return 'Facebook: add some copy or media first.';
    if (videos && media.length > 1) return 'Facebook: use one video, or images only, not a mix.';
  }
  if (platform === 'instagram') {
    if (!media.length) return 'Instagram: add an image or video to Final design first.';
    if (media.length > 20) return 'Instagram: a carousel can have up to 20 items.';
    if (text.length > 2200) return 'Instagram: the caption is over 2,200 characters.';
    if (media.some((m) => m.type === 'image' && !/\.jpe?g$/i.test(m.url.split('?')[0]))) return 'Instagram: images must be JPG.';
  }
  if (platform === 'youtube') {
    if (media.length !== 1 || !videos) return 'YouTube: Final design must have exactly one video.';
    if (!youtubeTitle(text, options)) return 'YouTube: add a title.';
    if (text.length > 5000) return 'YouTube: the description is over 5,000 characters.';
  }
  return '';
}

function youtubeTitle(text, options) {
  const raw = String((options && options.title) || '').trim() || text.trim().split('\n')[0];
  return raw.replace(/[<>]/g, '').slice(0, 100).trim();
}

/* ---------- Sending ---------- */

// Runs one step. job: { platform, externalId, token, text, media, options, state, saveState }.
// Returns { done: true, url, note? } or { done: false } when the platform is still processing.
export async function sendStep(job) {
  if (job.platform === 'facebook') return sendFacebook(job);
  if (job.platform === 'instagram') return sendInstagram(job);
  return sendYoutube(job);
}

async function sendFacebook({ externalId, token, text, media }) {
  const page = base('graph') + '/' + externalId;
  const post = (url, params, sends = true) => request(url, { method: 'POST', params: { ...params, access_token: token }, sends, timeout: 180000 }).then((r) => r.json);
  let r;
  if (!media.length) r = await post(page + '/feed', { message: text });
  else if (media[0].type === 'video') r = await post(base('video') + '/' + externalId + '/videos', { file_url: media[0].url, description: text });
  else if (media.length === 1) r = await post(page + '/photos', { url: media[0].url, caption: text });
  else {
    // Upload each photo unpublished, then one post that shows them all.
    const params = { message: text };
    for (let i = 0; i < media.length; i++) {
      const photo = await post(page + '/photos', { url: media[i].url, published: 'false' }, false);
      params['attached_media[' + i + ']'] = JSON.stringify({ media_fbid: photo.id });
    }
    r = await post(page + '/feed', params);
  }
  return { done: true, url: 'https://www.facebook.com/' + (r.post_id || r.id) };
}

// Instagram prepares ("containers") first and publishes once ready, so this is resumable:
// progress is saved before each step and nothing is published twice.
async function sendInstagram({ externalId, token, text, media, state, saveState }) {
  const url = base('graph');
  const get = async (id, fields) => (await request(url + '/' + id, { params: { fields, access_token: token } })).json;
  const make = async (params) => (await request(url + '/' + externalId + '/media', { method: 'POST', params: { ...params, access_token: token } })).json.id;
  const ready = async (id) => {
    const s = (await get(id, 'status_code')).status_code;
    if (s === 'ERROR') throw new SocialError('Instagram could not process the media. Check its size, length and shape (between 4:5 and 1.91:1 for images).');
    if (s === 'EXPIRED') throw new SocialError('Instagram took too long and the upload expired. Please retry.');
    return s;
  };
  if (!state.container) {
    if (media.length === 1) {
      const m = media[0];
      state.container = await make(m.type === 'video' ? { media_type: 'REELS', video_url: m.url, caption: text } : { image_url: m.url, caption: text });
      await saveState(state);
    } else {
      if (!state.children) {
        const children = [];
        for (const m of media) {
          children.push(await make(m.type === 'video' ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true' } : { image_url: m.url, is_carousel_item: 'true' }));
        }
        state.children = children;
        await saveState(state);
      }
      for (const id of state.children) if ((await ready(id)) !== 'FINISHED') return { done: false };
      state.container = await make({ media_type: 'CAROUSEL', children: state.children.join(','), caption: text });
      await saveState(state);
    }
  }
  const s = await ready(state.container);
  if (s === 'PUBLISHED') return { done: true, url: 'https://www.instagram.com/' }; // an earlier attempt got through
  if (s !== 'FINISHED') return { done: false };
  const r = (await request(url + '/' + externalId + '/media_publish', { method: 'POST', params: { creation_id: state.container, access_token: token }, sends: true })).json;
  let link = '';
  try { link = (await get(r.id, 'permalink')).permalink || ''; } catch (e) {}
  return { done: true, url: link || 'https://www.instagram.com/' };
}

async function sendYoutube({ token, text, media, options }) {
  const { access_token: access } = (await request(base('gtoken'), { method: 'POST', params: {
    client_id: googleClient(), client_secret: googleSecret(), refresh_token: token, grant_type: 'refresh_token'
  } })).json;
  let file;
  try {
    const f = await fetch(media[0].url, { signal: AbortSignal.timeout(180000) });
    if (!f.ok) throw new Error('HTTP ' + f.status);
    file = { type: f.headers.get('content-type') || 'video/mp4', bytes: Buffer.from(await f.arrayBuffer()) };
  } catch (e) {
    throw new SocialError('The video file could not be read from storage.');
  }
  const { res } = await request(base('ytupload') + '?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + access, 'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(file.bytes.length), 'X-Upload-Content-Type': file.type
    },
    body: JSON.stringify({
      snippet: { title: youtubeTitle(text, options), description: text.replace(/[<>]/g, '') },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: Boolean(options && options.madeForKids) }
    })
  });
  const session = res.headers.get('location');
  if (!session) throw new SocialError('YouTube did not accept the upload. Please retry.');
  const v = (await request(session, { method: 'PUT', headers: { Authorization: 'Bearer ' + access, 'Content-Type': file.type }, body: file.bytes, timeout: 600000, sends: true })).json;
  const privacy = v.status && v.status.privacyStatus;
  return {
    done: true, url: 'https://www.youtube.com/watch?v=' + v.id,
    note: privacy && privacy !== 'public' ? 'YouTube set this video to ' + privacy + '. Change it in YouTube Studio.' : ''
  };
}
