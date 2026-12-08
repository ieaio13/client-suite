/**
 * MCP (Model Context Protocol) server: lets Claude, ChatGPT, Cursor and other AI tools
 * read and update a Flokey workspace with a personal access key (Settings → AI access).
 *
 * Transport: Streamable HTTP, stateless. Each POST /mcp carries JSON-RPC messages and
 * gets a plain JSON reply (no SSE stream), which also suits LiteSpeed/cPanel hosting.
 * Every tool goes through dispatch(), so roles, guest limits, plan limits, workspace
 * separation and live updates work exactly as they do in the app.
 */
import { dispatch } from './handlers.js';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'flokey', title: 'Flokey', version: '1.0.0' };
const INSTRUCTIONS = 'Flokey is a social-media agency workspace: clients (main clients with sub-clients/brands), ' +
  'posts on a content calendar (statuses Draft → In Review → Approved → Scheduled → Published), comments, invoices, ' +
  'projects with tasks, and time tracking. Start with get_overview or list_clients to find ids. Dates are YYYY-MM-DD, ' +
  'times HH:MM (24h). You act as the person who created the access key, with their role; some tools (invoices) need ' +
  'an Admin or Account Manager. Ask before deleting posts or emailing invoices to clients.';

const POST_STATUSES = ['Draft', 'In Review', 'Approved', 'Scheduled', 'Published'];
const PLATFORMS = ['Instagram', 'Facebook', 'LinkedIn', 'TikTok', 'YouTube', 'X'];
const TASK_STATUSES = ['To do', 'In progress', 'Review', 'Done'];
const PROJECT_STATUSES = ['Planning', 'Active', 'On hold', 'Done'];

class ToolError extends Error {}

/* ---------- JSON Schema helpers ---------- */

const str = (description, extra) => ({ type: 'string', description, ...(extra || {}) });
const num = (description, extra) => ({ type: 'number', description, ...(extra || {}) });
const int = (description, extra) => ({ type: 'integer', description, ...(extra || {}) });
const bool = (description) => ({ type: 'boolean', description });
const strList = (description, items) => ({ type: 'array', description, items: items || { type: 'string' } });
const DATE = { pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const TIME = { pattern: '^\\d{2}:\\d{2}$' };
const obj = (properties, required) => ({ type: 'object', properties, required: required || [], additionalProperties: false });

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/* ---------- Calling the app ---------- */

function makeCaller(ctx) {
  let state = null;
  const call = async (action, payload) => {
    const r = await dispatch(action, { apiKey: ctx.apiKey }, payload || {}, { ip: ctx.ip, channel: 'mcp' });
    if (!r.ok) throw new ToolError(r.error || 'The request failed.');
    if (action !== 'boot') state = null; // something changed; read fresh next time
    return r.data;
  };
  const load = async () => {
    if (state) return state;
    const s = await call('boot');
    if (s.mode !== 'agency') throw new ToolError(s.authError || 'This access key is not valid any more. Create a new one in Flokey → Settings → AI access.');
    state = s;
    return s;
  };
  return { call, load };
}

/* ---------- Formatting ---------- */

function lookups(s) {
  const clients = {};
  (s.clients || []).forEach((c) => { clients[c.id] = c; });
  const people = {};
  (s.team || []).concat(s.guests || []).forEach((t) => { people[t.email] = t; });
  const projects = {};
  (s.projects || []).forEach((p) => { projects[p.id] = p; });
  const clientName = (id) => {
    const c = clients[id];
    if (!c) return '';
    const parent = c.parentId && clients[c.parentId];
    return parent ? parent.name + ' › ' + c.name : c.name;
  };
  const person = (email) => (email && people[email] ? people[email].name : (email || ''));
  return { clients, people, projects, clientName, person };
}

const trim = (text, n) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function invoiceTotals(inv) {
  let subtotal = 0;
  (inv.items || []).forEach((it) => { subtotal += Number(it.qty || 0) * Number(it.rate || 0); });
  const discount = Number(inv.discount || 0);
  const after = Math.max(0, subtotal - discount);
  const tax = after * (Number(inv.taxPct || 0) / 100);
  return { subtotal: round2(subtotal), discount: round2(discount), tax: round2(tax), total: round2(after + tax) };
}
const round2 = (n) => Math.round(n * 100) / 100;

function invoiceStatus(inv, today) {
  if (inv.status === 'Paid') return 'Paid';
  return inv.dueDate && inv.dueDate < today ? 'Overdue' : 'Pending';
}

function postSummary(p, L, s, full) {
  const out = {
    id: p.id,
    client: L.clientName(p.clientId),
    clientId: p.clientId,
    status: p.status,
    date: p.date || null,
    time: p.time || null,
    text: full ? p.text : trim(p.text, 240),
    platforms: p.platforms || [],
    tags: p.tags || [],
    assignee: L.person(p.assignee) || null,
    addedBy: p.createdBy ? p.createdBy + (p.createdByType === 'client' ? ' (client)' : '') : null,
    finalImages: (p.assets || []).length,
    referenceImages: (p.refAssets || []).length,
    comments: (s.comments || []).filter((c) => c.postId === p.id).length
  };
  if (full) {
    out.finalImageUrls = (p.assets || []).map((a) => a.viewUrl);
    out.referenceImageUrls = (p.refAssets || []).map((a) => a.viewUrl);
    out.liveUrl = p.liveUrl || null;
    out.updatedBy = p.updatedBy || null;
    out.createdAt = p.createdAt;
    out.updatedAt = p.updatedAt;
  }
  return out;
}

function invoiceSummary(inv, L, today) {
  const t = invoiceTotals(inv);
  return {
    id: inv.id, number: inv.number, client: L.clientName(inv.clientId), clientId: inv.clientId,
    status: invoiceStatus(inv, today), issueDate: inv.issueDate, dueDate: inv.dueDate,
    currency: inv.currency, total: t.total, sentToClient: Boolean(inv.sentAt), pdfUrl: inv.pdfUrl || null
  };
}

function clientAndSubIds(s, clientId) {
  const ids = new Set([clientId]);
  (s.clients || []).forEach((c) => { if (c.parentId === clientId) ids.add(c.id); });
  return ids;
}

function needClient(s, id) {
  const c = (s.clients || []).find((x) => x.id === id);
  if (!c) throw new ToolError('No client with id "' + id + '". Use list_clients to find the right id.');
  return c;
}
function needPost(s, id) {
  const p = (s.posts || []).find((x) => x.id === id);
  if (!p) throw new ToolError('No post with id "' + id + '". Use list_posts to find the right id.');
  return p;
}
function needTask(s, id) {
  const t = (s.tasks || []).find((x) => x.id === id);
  if (!t) throw new ToolError('No task with id "' + id + '". Use list_tasks to find the right id.');
  return t;
}
function teamEmail(s, value) {
  if (value === undefined || value === null || value === '') return '';
  const v = String(value).trim().toLowerCase();
  const all = (s.team || []).concat(s.guests || []);
  const hit = all.find((t) => t.email.toLowerCase() === v) || all.find((t) => t.name.toLowerCase() === v);
  if (!hit) throw new ToolError('No team member "' + value + '". Use list_team for names and emails.');
  return hit.email;
}

/* ---------- Tools ---------- */

const TOOLS = [
  {
    name: 'get_overview',
    title: 'Workspace overview',
    description: 'Summary of the workspace: who you are, posts by status, posts waiting on client review, posts in the next 7 days, overdue invoices (if you can see billing), active projects and open tasks.',
    inputSchema: obj({}),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const L = lookups(s);
      const today = s.today;
      const in7 = addDays(today, 7);
      const live = (s.posts || []).filter((p) => { const c = L.clients[p.clientId]; return c && !c.archived; });
      const byStatus = {};
      POST_STATUSES.forEach((st) => { byStatus[st] = live.filter((p) => p.status === st).length; });
      return {
        workspace: (s.settings && s.settings.agencyName) || 'Flokey',
        you: { name: s.user.name, email: s.user.email, role: s.user.role },
        today,
        clients: (s.clients || []).filter((c) => !c.archived).length,
        postsByStatus: byStatus,
        waitingOnClientReview: live.filter((p) => p.status === 'In Review').map((p) => postSummary(p, L, s)),
        next7Days: live.filter((p) => p.date && p.date >= today && p.date <= in7)
          .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).map((p) => postSummary(p, L, s)),
        overdueInvoices: s.isBilling ? (s.invoices || []).filter((i) => invoiceStatus(i, today) === 'Overdue').map((i) => invoiceSummary(i, L, today)) : 'not visible to your role',
        activeProjects: (s.projects || []).filter((p) => p.status !== 'Done').map((p) => ({
          id: p.id, name: p.name, status: p.status, dueDate: p.dueDate || null,
          openTasks: (s.tasks || []).filter((t) => t.projectId === p.id && t.status !== 'Done').length
        }))
      };
    }
  },
  {
    name: 'list_clients',
    title: 'List clients',
    description: 'All clients with their sub-clients (brands). Posts belong to a client or sub-client; invoices usually belong to the main client.',
    inputSchema: obj({ includeArchived: bool('Also list archived clients. Default false.') }),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const show = (c) => args.includeArchived || !c.archived;
      const shape = (c) => ({
        id: c.id, name: c.name, archived: c.archived || undefined, color: c.color || null,
        notifyEmail: c.notifyEmail || null, currency: c.currency || null, timeTracking: Boolean(c.timeTracking),
        clientPortal: c.hasToken ? (c.portalAccess === 'edit' ? 'link on (can add & edit)' : 'link on (view & approve)') : 'off',
        posts: (s.posts || []).filter((p) => p.clientId === c.id).length
      });
      const sorted = (list) => list.slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || a.name.localeCompare(b.name));
      const mains = sorted((s.clients || []).filter((c) => !c.parentId && show(c)));
      return {
        clients: mains.map((m) => ({ ...shape(m), subClients: sorted((s.clients || []).filter((c) => c.parentId === m.id && show(c))).map(shape) }))
      };
    }
  },
  {
    name: 'list_posts',
    title: 'List posts',
    description: 'Find posts on the content calendar. Filter by client (a main client includes its sub-clients), status, date range, tag or text. Returns the newest-scheduled first unless a date range is given.',
    inputSchema: obj({
      clientId: str('Client or sub-client id from list_clients.'),
      status: str('Only this status.', { enum: POST_STATUSES }),
      from: str('Scheduled on or after this date (YYYY-MM-DD).', DATE),
      to: str('Scheduled on or before this date (YYYY-MM-DD).', DATE),
      tag: str('Only posts with this tag.'),
      search: str('Text to look for in the post copy or tags.'),
      limit: int('Most posts to return (default 50, max 200).', { minimum: 1, maximum: 200 })
    }),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const L = lookups(s);
      let list = (s.posts || []).slice();
      if (args.clientId) { needClient(s, args.clientId); const ids = clientAndSubIds(s, args.clientId); list = list.filter((p) => ids.has(p.clientId)); }
      if (args.status) list = list.filter((p) => p.status === args.status);
      if (args.from) list = list.filter((p) => p.date && p.date >= args.from);
      if (args.to) list = list.filter((p) => p.date && p.date <= args.to);
      if (args.tag) { const t = args.tag.toLowerCase(); list = list.filter((p) => (p.tags || []).some((x) => x.toLowerCase() === t)); }
      if (args.search) { const q = args.search.toLowerCase(); list = list.filter((p) => (p.text + ' ' + (p.tags || []).join(' ')).toLowerCase().indexOf(q) !== -1); }
      const ranged = args.from || args.to;
      list.sort((a, b) => ranged ? (a.date + a.time).localeCompare(b.date + b.time) : (b.date + b.time).localeCompare(a.date + a.time));
      const limit = Math.min(200, args.limit || 50);
      return { total: list.length, shown: Math.min(limit, list.length), posts: list.slice(0, limit).map((p) => postSummary(p, L, s)) };
    }
  },
  {
    name: 'get_post',
    title: 'Get a post',
    description: 'Everything about one post: full copy, image links (final design and reference images), comments and its change history.',
    inputSchema: obj({ postId: str('Post id from list_posts.') }, ['postId']),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const L = lookups(s);
      const p = needPost(s, args.postId);
      return {
        post: postSummary(p, L, s, true),
        comments: (s.comments || []).filter((c) => c.postId === p.id).map((c) => ({ by: c.author + (c.role ? ' (' + c.role + ')' : ''), at: c.createdAt, text: c.text })),
        history: (s.activity || []).filter((a) => a.postId === p.id).map((a) => ({ by: a.actor, at: a.createdAt, action: a.action, details: a.details || '' }))
      };
    }
  },
  {
    name: 'create_post',
    title: 'Create a post',
    description: 'Add a post to a client\'s content calendar. Images can\'t be uploaded through this tool; add them in the app.',
    inputSchema: obj({
      clientId: str('Client or sub-client id from list_clients.'),
      text: str('The post copy (caption).'),
      date: str('Scheduled date, YYYY-MM-DD.', DATE),
      time: str('Scheduled time, HH:MM (24h). Default 10:00.', TIME),
      status: str('Default Draft. "In Review" emails the client their review link.', { enum: POST_STATUSES }),
      platforms: strList('Platforms.', { type: 'string', enum: PLATFORMS }),
      tags: strList('Tags (use list_team to see the tag library).'),
      assignee: str('Team member name or email to assign.')
    }, ['clientId', 'text']),
    annotations: WRITE,
    async run(args, api) {
      const s = await api.load();
      needClient(s, args.clientId);
      const r = await api.call('savePost', {
        clientId: args.clientId, text: args.text, status: args.status || 'Draft',
        date: args.date || '', time: args.time || '10:00', platforms: args.platforms || [], tags: args.tags || [],
        assignee: teamEmail(s, args.assignee), assets: [], refAssets: []
      });
      const fresh = await api.load();
      return { created: postSummary(r.post, lookups(fresh), fresh, true) };
    }
  },
  {
    name: 'update_post',
    title: 'Update a post',
    description: 'Change a post: copy, date, time, status, platforms, tags or assignee. Only the fields you pass change. Moving to "In Review" emails the client.',
    inputSchema: obj({
      postId: str('Post id from list_posts.'),
      text: str('New post copy.'),
      date: str('New date, YYYY-MM-DD (empty string to unschedule).'),
      time: str('New time, HH:MM.', TIME),
      status: str('New status.', { enum: POST_STATUSES }),
      platforms: strList('Replaces the platforms.', { type: 'string', enum: PLATFORMS }),
      tags: strList('Replaces the tags.'),
      assignee: str('Team member name or email (empty string to unassign).')
    }, ['postId']),
    annotations: { ...WRITE, idempotentHint: true },
    async run(args, api) {
      const s = await api.load();
      const p = needPost(s, args.postId);
      const pick = (k, fallback) => (args[k] !== undefined ? args[k] : fallback);
      const r = await api.call('savePost', {
        id: p.id, clientId: p.clientId,
        text: pick('text', p.text), date: pick('date', p.date), time: pick('time', p.time),
        status: pick('status', p.status), platforms: pick('platforms', p.platforms), tags: pick('tags', p.tags),
        assignee: args.assignee !== undefined ? teamEmail(s, args.assignee) : p.assignee,
        assets: p.assets, refAssets: p.refAssets, liveUrl: p.liveUrl, metrics: p.metrics, columnId: p.columnId
      });
      const fresh = await api.load();
      return { updated: postSummary(r.post, lookups(fresh), fresh, true) };
    }
  },
  {
    name: 'delete_post',
    title: 'Delete a post',
    description: 'Permanently delete a post and its comments. Confirm with the user first.',
    inputSchema: obj({ postId: str('Post id from list_posts.') }, ['postId']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(args, api) {
      const s = await api.load();
      const p = needPost(s, args.postId);
      await api.call('deletePost', { postId: p.id });
      return { deleted: { id: p.id, text: trim(p.text, 80) } };
    }
  },
  {
    name: 'add_comment',
    title: 'Comment on a post',
    description: 'Add a comment to a post. Comments are visible to the client in their portal.',
    inputSchema: obj({ postId: str('Post id.'), text: str('The comment.') }, ['postId', 'text']),
    annotations: WRITE,
    async run(args, api) {
      const s = await api.load();
      needPost(s, args.postId);
      const r = await api.call('addComment', { postId: args.postId, text: args.text });
      return { comment: { id: r.comment.id, by: r.comment.author, at: r.comment.createdAt, text: r.comment.text } };
    }
  },
  {
    name: 'list_invoices',
    title: 'List invoices',
    description: 'Invoices with totals. Filter by client (a main client includes its sub-clients) or status. Needs an Admin or Account Manager key.',
    inputSchema: obj({
      clientId: str('Client id from list_clients.'),
      status: str('Only this status.', { enum: ['Pending', 'Overdue', 'Paid'] }),
      limit: int('Most invoices to return (default 50, max 200).', { minimum: 1, maximum: 200 })
    }),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      if (!s.isBilling) throw new ToolError('Invoices are only visible to Admins and Account Managers.');
      const L = lookups(s);
      let list = (s.invoices || []).slice();
      if (args.clientId) { needClient(s, args.clientId); const ids = clientAndSubIds(s, args.clientId); list = list.filter((i) => ids.has(i.clientId)); }
      if (args.status) list = list.filter((i) => invoiceStatus(i, s.today) === args.status);
      list.sort((a, b) => String(b.issueDate + b.number).localeCompare(String(a.issueDate + a.number)));
      const limit = Math.min(200, args.limit || 50);
      const shaped = list.slice(0, limit).map((i) => invoiceSummary(i, L, s.today));
      const outstanding = {};
      list.filter((i) => i.status !== 'Paid').forEach((i) => { outstanding[i.currency] = round2((outstanding[i.currency] || 0) + invoiceTotals(i).total); });
      return { total: list.length, outstanding, invoices: shaped };
    }
  },
  {
    name: 'create_invoice',
    title: 'Create an invoice',
    description: 'Create an invoice for a client (usually the main client). It is saved as Pending and not sent; use send_invoice to email it.',
    inputSchema: obj({
      clientId: str('Client id from list_clients.'),
      items: { type: 'array', description: 'Line items.', minItems: 1, items: obj({ description: str('What it is for.'), qty: num('Quantity.'), rate: num('Price per unit.') }, ['description', 'qty', 'rate']) },
      taxPct: num('Tax percentage, e.g. 13.'),
      discount: num('Discount amount.'),
      notes: str('Notes printed on the invoice (payment details, thanks…).'),
      issueDate: str('Issue date, YYYY-MM-DD. Default today.', DATE),
      dueDate: str('Due date, YYYY-MM-DD. Default from workspace settings.', DATE),
      currency: str('Currency code, e.g. NPR or USD. Default: the client\'s currency.')
    }, ['clientId', 'items']),
    annotations: WRITE,
    async run(args, api) {
      const s = await api.load();
      needClient(s, args.clientId);
      const r = await api.call('saveInvoice', {
        clientId: args.clientId,
        items: args.items.map((it) => ({ description: it.description, qty: String(it.qty), rate: String(it.rate) })),
        taxPct: args.taxPct, discount: args.discount, notes: args.notes || '',
        issueDate: args.issueDate, dueDate: args.dueDate, currency: args.currency
      });
      const fresh = await api.load();
      return { created: invoiceSummary(r.invoice, lookups(fresh), fresh.today) };
    }
  },
  {
    name: 'set_invoice_status',
    title: 'Mark an invoice paid or unpaid',
    description: 'Mark an invoice as Paid, or back to Pending.',
    inputSchema: obj({ invoiceId: str('Invoice id from list_invoices.'), status: str('New status.', { enum: ['Paid', 'Pending'] }) }, ['invoiceId', 'status']),
    annotations: { ...WRITE, idempotentHint: true },
    async run(args, api) {
      const r = await api.call('setInvoiceStatus', { invoiceId: args.invoiceId, status: args.status });
      return { invoiceId: r.invoiceId, status: r.status };
    }
  },
  {
    name: 'send_invoice',
    title: 'Email an invoice to the client',
    description: 'Generate the invoice PDF and email it to the client\'s notification address. This sends a real email; confirm with the user first.',
    inputSchema: obj({ invoiceId: str('Invoice id from list_invoices.') }, ['invoiceId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async run(args, api) {
      const r = await api.call('sendInvoice', { invoiceId: args.invoiceId });
      return { sent: true, invoiceId: r.invoiceId, sentAt: r.sentAt, pdfUrl: r.pdfUrl };
    }
  },
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'Projects with their status, dates, task counts and hours logged.',
    inputSchema: obj({ status: str('Only this status.', { enum: PROJECT_STATUSES }) }),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const L = lookups(s);
      const list = (s.projects || []).filter((p) => !args.status || p.status === args.status);
      return {
        projects: list.map((p) => {
          const tasks = (s.tasks || []).filter((t) => t.projectId === p.id);
          const minutes = (s.timeEntries || []).filter((e) => e.projectId === p.id).reduce((n, e) => n + (e.minutes || 0), 0);
          return {
            id: p.id, name: p.name, status: p.status, client: p.clientId ? L.clientName(p.clientId) : null,
            startDate: p.startDate || null, dueDate: p.dueDate || null, lead: L.person(p.owner) || null,
            description: trim(p.description, 300) || null,
            tasks: { total: tasks.length, done: tasks.filter((t) => t.status === 'Done').length },
            hoursLogged: round2(minutes / 60)
          };
        })
      };
    }
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: 'Project tasks. Filter by project, status or assignee.',
    inputSchema: obj({
      projectId: str('Project id from list_projects.'),
      status: str('Only this status.', { enum: TASK_STATUSES }),
      assignee: str('Team member name or email.'),
      limit: int('Most tasks to return (default 100, max 300).', { minimum: 1, maximum: 300 })
    }),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      const L = lookups(s);
      let list = (s.tasks || []).slice();
      if (args.projectId) list = list.filter((t) => t.projectId === args.projectId);
      if (args.status) list = list.filter((t) => t.status === args.status);
      if (args.assignee) { const e = teamEmail(s, args.assignee); list = list.filter((t) => t.assignee === e); }
      const limit = Math.min(300, args.limit || 100);
      return {
        total: list.length,
        tasks: list.slice(0, limit).map((t) => ({
          id: t.id, title: t.title, status: t.status, project: (L.projects[t.projectId] || {}).name || '', projectId: t.projectId,
          assignee: L.person(t.assignee) || null, dueDate: t.dueDate || null, estimateHours: t.estimateHours || null,
          notes: trim(t.notes, 300) || null
        }))
      };
    }
  },
  {
    name: 'create_task',
    title: 'Create a task',
    description: 'Add a task to a project.',
    inputSchema: obj({
      projectId: str('Project id from list_projects.'),
      title: str('Task title.'),
      notes: str('Details.'),
      status: str('Default "To do".', { enum: TASK_STATUSES }),
      assignee: str('Team member name or email.'),
      dueDate: str('Due date, YYYY-MM-DD.', DATE),
      estimateHours: num('Estimated hours.')
    }, ['projectId', 'title']),
    annotations: WRITE,
    async run(args, api) {
      const s = await api.load();
      const r = await api.call('saveTask', {
        projectId: args.projectId, title: args.title, notes: args.notes || '', status: args.status || 'To do',
        assignee: teamEmail(s, args.assignee), dueDate: args.dueDate || '', estimateHours: args.estimateHours
      });
      return { created: r.task };
    }
  },
  {
    name: 'update_task',
    title: 'Update a task',
    description: 'Change a task\'s title, notes, status, assignee, due date or estimate. Only the fields you pass change.',
    inputSchema: obj({
      taskId: str('Task id from list_tasks.'),
      title: str('New title.'),
      notes: str('New notes.'),
      status: str('New status.', { enum: TASK_STATUSES }),
      assignee: str('Team member name or email (empty string to unassign).'),
      dueDate: str('New due date, YYYY-MM-DD (empty string to clear).'),
      estimateHours: num('New estimate in hours.')
    }, ['taskId']),
    annotations: { ...WRITE, idempotentHint: true },
    async run(args, api) {
      const s = await api.load();
      const t = needTask(s, args.taskId);
      const pick = (k, fallback) => (args[k] !== undefined ? args[k] : fallback);
      const r = await api.call('saveTask', {
        id: t.id, projectId: t.projectId, title: pick('title', t.title), notes: pick('notes', t.notes),
        status: pick('status', t.status), assignee: args.assignee !== undefined ? teamEmail(s, args.assignee) : t.assignee,
        dueDate: pick('dueDate', t.dueDate), estimateHours: pick('estimateHours', t.estimateHours)
      });
      return { updated: r.task };
    }
  },
  {
    name: 'log_time',
    title: 'Log time',
    description: 'Record time worked on a project (and optionally a task) for the key\'s owner.',
    inputSchema: obj({
      projectId: str('Project id from list_projects.'),
      minutes: int('Minutes worked (1 to 1440).', { minimum: 1, maximum: 1440 }),
      taskId: str('Task id, optional.'),
      date: str('Date worked, YYYY-MM-DD. Default today.', DATE),
      note: str('What was done.'),
      billable: bool('Default true.')
    }, ['projectId', 'minutes']),
    annotations: WRITE,
    async run(args, api) {
      const r = await api.call('saveTimeEntry', {
        projectId: args.projectId, taskId: args.taskId || '', minutes: args.minutes,
        date: args.date, note: args.note || '', billable: args.billable !== false
      });
      return { logged: r.entry };
    }
  },
  {
    name: 'create_client',
    title: 'Create a client',
    description: 'Add a main client, or a sub-client (brand) under a main client. Needs an Admin or Account Manager key.',
    inputSchema: obj({
      name: str('Client name.'),
      parentId: str('Main client id, to create a sub-client under it.'),
      notifyEmail: str('Email for review requests and invoices.'),
      currency: str('Currency code, e.g. NPR.'),
      color: str('Color like #3b82f6.', { pattern: '^#[0-9a-fA-F]{6}$' })
    }, ['name']),
    annotations: WRITE,
    async run(args, api) {
      const r = await api.call('saveClient', {
        name: args.name, parentId: args.parentId || '', notifyEmail: args.notifyEmail || '',
        currency: args.currency || '', color: args.color || ''
      });
      return { created: { id: r.client.id, name: r.client.name, parentId: r.client.parentId || null } };
    }
  },
  {
    name: 'list_team',
    title: 'List team and tags',
    description: 'Team members (names, emails, roles) and the tag library, for assigning and tagging.',
    inputSchema: obj({}),
    annotations: READ,
    async run(args, api) {
      const s = await api.load();
      return {
        team: (s.team || []).map((t) => ({ name: t.name, email: t.email, role: t.role, title: t.title || null })),
        guests: (s.guests || []).map((t) => ({ name: t.name, email: t.email })),
        tags: (s.tags || []).map((t) => t.name)
      };
    }
  }
];
const TOOL_BY_NAME = {};
TOOLS.forEach((t) => { TOOL_BY_NAME[t.name] = t; });

function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ---------- Light argument checks (the app validates everything again) ---------- */

function checkArgs(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('Arguments must be an object.');
  for (const key of schema.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') throw new ToolError('Missing "' + key + '".');
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = schema.properties[key];
    if (!spec) throw new ToolError('Unknown argument "' + key + '".');
    if (value === undefined || value === null) continue;
    const type = Array.isArray(value) ? 'array' : typeof value;
    const want = spec.type === 'integer' ? 'number' : spec.type;
    if (type !== want) throw new ToolError('"' + key + '" should be a ' + spec.type + '.');
    if (spec.enum && spec.enum.indexOf(value) === -1) throw new ToolError('"' + key + '" must be one of: ' + spec.enum.join(', ') + '.');
    if (spec.pattern && value !== '' && !new RegExp(spec.pattern).test(value)) throw new ToolError('"' + key + '" has the wrong format (' + (spec.description || '') + ').');
    if (spec.type === 'array' && spec.items && spec.items.enum) {
      const bad = value.find((v) => spec.items.enum.indexOf(v) === -1);
      if (bad !== undefined) throw new ToolError('"' + key + '" can only contain: ' + spec.items.enum.join(', ') + '.');
    }
  }
}

/* ---------- JSON-RPC ---------- */

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

async function callTool(params, ctx) {
  const tool = TOOL_BY_NAME[params && params.name];
  if (!tool) return { error: { code: -32602, message: 'Unknown tool: ' + (params && params.name) } };
  const args = (params && params.arguments) || {};
  try {
    checkArgs(tool.inputSchema, args);
    const data = await tool.run(args, makeCaller(ctx));
    return { result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: false } };
  } catch (e) {
    if (!(e instanceof ToolError)) console.error('[mcp ' + tool.name + ']', e);
    const message = e instanceof ToolError ? e.message : 'Something went wrong on the server. Please try again.';
    return { result: { content: [{ type: 'text', text: message }], isError: true } };
  }
}

// One JSON-RPC message in, one response out (null for notifications and responses).
export async function handleMcpMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid request');
  const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
  if (!isRequest) return null; // notifications (e.g. notifications/initialized) and client responses
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.indexOf(asked) !== -1 ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations } }))
      });
    case 'tools/call': {
      const out = await callTool(params, ctx);
      return out.error ? rpcError(id, out.error.code, out.error.message) : rpcResult(id, out.result);
    }
    case 'resources/list':
      return rpcResult(id, { resources: [] });
    case 'resources/templates/list':
      return rpcResult(id, { resourceTemplates: [] });
    case 'prompts/list':
      return rpcResult(id, { prompts: [] });
    case 'logging/setLevel':
      return rpcResult(id, {});
    default:
      return rpcError(id, -32601, 'Method not found: ' + method);
  }
}

export const MCP_TOOL_NAMES = TOOLS.map((t) => t.name);
