import express from 'express';
import { isWebsiteType, rememberWebsiteType } from '../website-type.js';
import { EXTRA_FONTS, PAIRINGS } from '../design/fonts.js';
import * as atomic from '../atomic.js';
import { crmLeads, crmLead } from '../crm-leads.js';
import { background } from '../background.js';
import { get, all, run, insert, update } from '../db.js';
import { getSettings, saveSettings, getTemplates } from '../settings.js';
import { STAGES, STAGE_IDS, SERVICES, SOURCES, PIPES } from '../stages.js';
import { BASE_URL, nowISO, addDays, parseCSV, toCSV } from '../util.js';
import { channelStatus } from '../pipeline/channels.js';
import { collectFacts, saveFacts, recommendPackage } from '../pipeline/enrich.js';
import { logEvent, addActivity, addTask } from '../pipeline/log.js';
import * as engine from '../pipeline/engine.js';
import { schedulerInfo, refreshBriefing } from '../scheduler.js';
import { aiStatus } from '../ai/claude.js';
import { planNextAction } from '../ai/manager.js';
import { crmConfigured, flushOutbox } from '../crm-sync.js';
import { login, logout, requireAuth, isAuthed, currentUser, axicoreRoles } from './auth.js';
import { seedDemo } from '../seed.js';
import * as tools from '../tools.js';
import { VERTICALS, LANGUAGES } from '../ai/script.js';
import * as plans from '../plans.js';
import * as templates from '../design/templates.js';
import { ICONS } from '../design/icons.js';
import { PRICING } from '../design/render-pdf.js';
import { saveDataUrl, srcPath } from '../design/model.js';
import { readUpload } from '../storage.js';

export const api = express.Router();

api.post('/login', login);
api.post('/logout', logout);
api.get('/me', async (req, res) => {
  const user = await currentUser(req).catch(() => null);
  res.json({ authed: !!user, user, axicore: !!user && axicoreRoles().includes(user.role) });
});
api.use(requireAuth);
api.use((_req, _res, next) => { atomic.pollSoon(background); next(); }); // CRM data stays fresh while the app is used

const LIST_COLS = `id, token, company, contact_name, email, phone, website, industry, city, source, service, budget, stage, score, interested,
  wa_opt_in, email_opt_in, do_not_contact, owner, tags, recommended_package, last_contacted_at, last_channel, next_action_at, attempts, created_at, updated_at,
  pipe, external_id, next_action_type, next_action_note, touch_index, pitch_source`;

api.get('/meta', async (_req, res) => {
  const s = getSettings();
  res.json({
    stages: STAGES, services: SERVICES, sources: SOURCES, pipes: PIPES, base_url: BASE_URL, ai: await aiStatus(), crm_sync: crmConfigured(),
    call_outcomes: engine.CALL_OUTCOMES,
    channels: channelStatus(s), scheduler: await schedulerInfo(),
    intake_key_set: !!process.env.INTAKE_API_KEY, agency: s.agency.name, currency: s.billing.currency,
    claude_mode: !!s.claude?.mode, claude_missing: (await import('../claude-worker.js')).claudeMissing(),
    packages: s.packages.map((p) => ({ id: p.id, name: p.name, price: p.price })),
  });
});

// ------------------------------------------------------------------ dashboard
api.get('/dashboard', async (_req, res) => {
  const one = async (sql, p) => await get(sql, p);
  const byStage = Object.fromEntries((await all(`SELECT stage, COUNT(*) n FROM leads WHERE crm_removed_at IS NULL GROUP BY stage`)).map((r) => [r.stage, r.n]));
  const total = (await one(`SELECT COUNT(*) n FROM leads WHERE crm_removed_at IS NULL`)).n;
  const contacted = (await one(`SELECT COUNT(DISTINCT lead_id) n FROM messages WHERE direction='out' AND template_key='intro' AND status IN ('sent','mock')`)).n;
  const replied = (await one(`SELECT COUNT(DISTINCT lead_id) n FROM messages WHERE direction='in'`)).n;
  const meetings = (await one(`SELECT COUNT(DISTINCT lead_id) n FROM meetings`)).n;
  const won = (await one(`SELECT COUNT(*) n FROM leads WHERE crm_removed_at IS NULL AND stage IN ('won','onboarding','in_development','delivered','completed')`)).n;
  const money = {
    open_proposals: (await one(`SELECT COALESCE(SUM(total),0) v FROM proposals WHERE status='sent'`)).v,
    contracted: (await one(`SELECT COALESCE(SUM(total),0) v FROM proposals WHERE status='accepted'`)).v,
    collected: (await one(`SELECT COALESCE(SUM(amount),0) v FROM invoices WHERE status='paid'`)).v,
    outstanding: (await one(`SELECT COALESCE(SUM(amount),0) v FROM invoices WHERE status='pending'`)).v,
  };
  const since = addDays(nowISO(), -13).slice(0, 10);
  const daily = await all(`SELECT substr(created_at,1,10) d, COUNT(*) n FROM leads WHERE crm_removed_at IS NULL AND substr(created_at,1,10) >= :since GROUP BY d`, { since });
  const dailyMsgs = await all(`SELECT substr(created_at,1,10) d, COUNT(*) n FROM messages WHERE direction='out' AND substr(created_at,1,10) >= :since GROUP BY d`, { since });
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = addDays(nowISO(), -i).slice(0, 10);
    days.push({ d, leads: daily.find((x) => x.d === d)?.n || 0, messages: dailyMsgs.find((x) => x.d === d)?.n || 0 });
  }
  res.json({
    total, contacted, replied, meetings, won, money, by_stage: byStage, days,
    reply_rate: contacted ? Math.round((replied / contacted) * 100) : 0,
    win_rate: total ? Math.round((won / total) * 100) : 0,
    channels: await all(`SELECT channel, status, COUNT(*) n FROM messages WHERE direction='out' GROUP BY channel, status`),
    sources: await all(`SELECT COALESCE(source,'?') source, COUNT(*) n, SUM(CASE WHEN stage IN ('won','onboarding','in_development','delivered','completed') THEN 1 ELSE 0 END) won FROM leads WHERE crm_removed_at IS NULL GROUP BY source ORDER BY n DESC`),
    approvals: byStage.brochure_ready || 0,
    open_tasks: (await one(`SELECT COUNT(*) n FROM tasks WHERE done=0`)).n,
    upcoming_meetings: await all(`SELECT m.*, l.company FROM meetings m JOIN leads l ON l.id=m.lead_id WHERE l.crm_removed_at IS NULL AND m.status='scheduled' ORDER BY m.start_at LIMIT 5`),
    recent: await all(`SELECT e.*, l.company FROM events e LEFT JOIN leads l ON l.id=e.lead_id ORDER BY e.id DESC LIMIT 12`),
    last_run: await get(`SELECT * FROM runs ORDER BY id DESC LIMIT 1`),
    pipes: Object.fromEntries((await all(`SELECT COALESCE(pipe,'conversion') pipe, COUNT(*) n FROM leads WHERE crm_removed_at IS NULL AND stage NOT IN ('completed','closed_no_reply','not_interested','lost','do_not_contact') GROUP BY pipe`)).map((r) => [r.pipe, r.n])),
    calls_due: (await one(`SELECT COUNT(*) n FROM tasks WHERE kind='call' AND done=0`)).n,
    drafts: (await one(`SELECT COUNT(*) n FROM tasks WHERE kind='reply_draft' AND done=0`)).n,
    briefing: await get(`SELECT * FROM briefings ORDER BY id DESC LIMIT 1`),
    ai: await aiStatus(),
    scheduler: await schedulerInfo(),
  });
});

// ---------------------------------------------------------------------- leads
api.get('/leads', async (req, res) => {
  const where = ['crm_removed_at IS NULL']; // leads deleted in the CRM are hidden
  const p = {};
  if (req.query.stage) { where.push('stage = :stage'); p.stage = req.query.stage; }
  if (req.query.source) { where.push('source = :source'); p.source = req.query.source; }
  if (req.query.q) {
    where.push(`(company ILIKE :q OR contact_name ILIKE :q OR email ILIKE :q OR phone ILIKE :q OR city ILIKE :q OR tags ILIKE :q)`);
    p.q = `%${req.query.q}%`;
  }
  const sort = { score: 'score DESC', created: 'id DESC', updated: 'updated_at DESC', company: 'LOWER(company)' }[req.query.sort] || 'id DESC';
  res.json(await all(`SELECT ${LIST_COLS} FROM leads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${sort} LIMIT 1000`, p));
});

api.post('/leads', async (req, res) => {
  if (!req.body?.company && !req.body?.contact_name) return res.status(400).json({ error: 'Company or contact name is required' });
  res.json(await engine.createLead(req.body, { source: req.body.source || 'manual' }));
});

api.get('/leads/export.csv', async (_req, res) => {
  const rows = await all(`SELECT ${LIST_COLS} FROM leads WHERE crm_removed_at IS NULL ORDER BY id`);
  res.type('text/csv').attachment('leads.csv').send(toCSV(rows, LIST_COLS.split(',').map((c) => c.trim())));
});

api.post('/leads/import', express.text({ type: '*/*', limit: '5mb' }), async (req, res) => {
  const rows = parseCSV(String(req.body || ''));
  const result = { created: 0, duplicates: 0, skipped: 0 };
  for (const r of rows) {
    if (!r.company && !r.company_name && !r.name && !r.contact_name) { result.skipped++; continue; }
    const out = await engine.createLead(r, { source: r.source || 'csv' });
    out.duplicate ? result.duplicates++ : result.created++;
  }
  res.json(result);
});

api.get('/leads/:id', async (req, res) => {
  const id = Number(req.params.id);
  const lead = await engine.getLead(id);
  if (!lead) return res.status(404).json({ error: 'Not found' });
  delete lead.brochure_html;
  delete lead.design_html;
  const project = await get(`SELECT * FROM projects WHERE lead_id = :id ORDER BY id DESC LIMIT 1`, { id });
  res.json({
    lead,
    activities: await all(`SELECT * FROM activities WHERE lead_id = :id ORDER BY id DESC LIMIT 200`, { id }),
    messages: await all(`SELECT * FROM messages WHERE lead_id = :id ORDER BY id DESC LIMIT 200`, { id }),
    tasks: await all(`SELECT * FROM tasks WHERE lead_id = :id ORDER BY done, id DESC`, { id }),
    meetings: await all(`SELECT * FROM meetings WHERE lead_id = :id ORDER BY start_at DESC`, { id }),
    proposals: await all(`SELECT * FROM proposals WHERE lead_id = :id ORDER BY id DESC`, { id }),
    invoices: await all(`SELECT * FROM invoices WHERE lead_id = :id ORDER BY id DESC`, { id }),
    project,
    milestones: project ? await all(`SELECT * FROM milestones WHERE project_id = :pid ORDER BY position`, { pid: project.id }) : [],
    events: await all(`SELECT * FROM events WHERE lead_id = :id ORDER BY id DESC LIMIT 100`, { id }),
    // designed documents made for this lead (Brochure / Proposal / Pitch script tools)
    tool_docs: await all(`SELECT d.id, d.kind, d.status, d.source, d.updated_at, EXISTS (SELECT 1 FROM proposals p WHERE p.doc_id = d.id) AS sent FROM docs d WHERE d.lead_id = :id ORDER BY d.id DESC`, { id }),
  });
});

const EDITABLE = ['external_id', 'company', 'contact_name', 'email', 'phone', 'website', 'industry', 'city', 'country', 'source', 'service', 'budget', 'notes',
  'pitch', 'tags', 'owner', 'interested', 'wa_opt_in', 'email_opt_in', 'consent_source', 'do_not_contact', 'recommended_package'];

api.patch('/leads/:id', async (req, res) => {
  const id = Number(req.params.id);
  const lead = await engine.getLead(id);
  if (!lead) return res.status(404).json({ error: 'Not found' });
  const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => EDITABLE.includes(k)));
  const norm = engine.normalizeLeadInput({ ...lead, ...patch });
  const data = {};
  for (const k of Object.keys(patch)) data[k] = k === 'recommended_package' ? patch[k] : norm[k];
  if ('email' in patch) data.email_valid = norm.email_valid;
  if ('phone' in patch) data.phone_valid = norm.phone_valid;
  if ((patch.wa_opt_in || patch.email_opt_in) && !lead.consent_at) data.consent_at = nowISO();
  const interestChanged = 'interested' in data && data.interested !== lead.interested;
  if (interestChanged) delete data.interested;
  await update('leads', id, { ...data, updated_at: nowISO() });
  await addActivity(id, 'system', `Edited: ${Object.keys(data).join(', ')}${interestChanged ? ', interested' : ''}`);
  if (interestChanged) await engine.applyInterestChange(id, norm.interested, 'interest changed in CRM');
  await engine.rescore(id);
  if (data.do_not_contact && lead.stage !== 'do_not_contact') await engine.setStage(await engine.getLead(id), 'do_not_contact', 'flagged in CRM');
  res.json({ ok: true });
});

api.delete('/leads/:id', async (req, res) => {
  await run(`DELETE FROM leads WHERE id = :id`, { id: Number(req.params.id) });
  await logEvent(null, 'crm', 'delete', 'ok', `lead #${req.params.id}`);
  res.json({ ok: true });
});

api.post('/leads/:id/stage', async (req, res) => {
  if (!STAGE_IDS.has(req.body.stage)) return res.status(400).json({ error: 'Unknown stage' });
  await engine.moveStage(Number(req.params.id), req.body.stage);
  res.json({ ok: true });
});

api.post('/leads/:id/actions/:action', async (req, res) => {
  const id = Number(req.params.id);
  const lead = await engine.getLead(id);
  if (!lead) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  switch (req.params.action) {
    case 'approve': await engine.approveBrochure(id, 'admin'); await engine.advance(id); break;
    case 'regenerate': await engine.regenerateBrochure(id); break; // a new brochure written by the AI
    case 'disqualify': await engine.setStage(lead, 'lost', b.reason || 'disqualified', { lost_reason: b.reason || 'disqualified', next_action_at: null }); break;
    case 'send_now': await engine.advance(id, { force: true }); break;
    case 'run': await engine.advance(id); break;
    case 'reply': await engine.handleInbound(id, b.channel || 'whatsapp', b.text || 'Yes, interested'); break;
    case 'proposal': await engine.startProposal(id, 'requested from the lead page'); break;
    case 'send_proposal_doc': await engine.sendProposalDoc(id, Number(b.doc_id) || null); break;
    case 'mark_paid': await engine.markInvoicePaid(Number(b.invoice_id), 'manual (CRM)'); break;
    case 'book': await engine.bookMeeting(id, b.start_at); break;
    case 'rescore': await engine.rescore(id); break;
    case 'reaudit': {
      const collected = await collectFacts(lead); // the verified facts too (Stage 1 of the SWOT guide)
      await saveFacts(id, collected);
      const audit = collected.audit;
      await update('leads', id, { audit_json: audit, recommended_package: recommendPackage(lead, audit, getSettings().packages) });
      await engine.rescore(id);
      await addActivity(id, 'system', `Website re-audited: ${audit.issues} finding(s)`);
      break;
    }
    case 'repitch': await engine.runLeadTools(id, { brochure: false, force: true }); break; // a new SWOT written by the AI (the rule-based pitch was removed)
    case 'redesign': throw new Error('Homepage designs were removed (owner, 2026-11-05)');
    case 'proposal_decision': await engine.decideProposal(id, b.decision, { reason: b.reason, by: 'admin' }); break;
    case 'test_crm_call': await engine.logCrmCall(id, b.outcome, { notes: b.notes }); break;
    case 'pitch_note': await update('leads', id, { pitch: String(b.pitch || '').slice(0, 2000) }); break;
    case 'call_outcome': await engine.logCallOutcome(Number(b.task_id), b.outcome, { notes: b.notes, callbackAt: b.callback_at }); break;
    case 'log_call': {
      const taskId = await insert('tasks', { lead_id: id, kind: 'call', title: `📞 Call ${lead.company}`, created_at: nowISO() });
      await engine.logCallOutcome(taskId, b.outcome, { notes: b.notes, callbackAt: b.callback_at });
      break;
    }
    case 'send_draft': await engine.sendDraft(Number(b.task_id), b.text); break;
    case 'send_message': {
      const r = await engine.sendDraftText(id, String(b.text || ''), b.channel || null);
      if (!r.ok) throw new Error(`Not sent: ${r.reason}`);
      break;
    }
    case 'plan_next': await engine.scheduleNext(id, await planNextAction(lead, 'manual request')); break;
    case 'note': await addActivity(id, 'note', 'Note', b.body); break;
    case 'task': await addTask(id, b.title, b.due_at || null); break;
    case 'reopen':
      await update('leads', id, { do_not_contact: 0 });
      await engine.setStage(await engine.getLead(id), 'new', 'reopened');
      await engine.advance(id);
      break;
    default: return res.status(400).json({ error: 'Unknown action' });
  }
  res.json({ ok: true, lead: { stage: (await engine.getLead(id))?.stage } });
});

// ------------------------------------------------------- tasks / messages / log
api.get('/tasks', async (req, res) => {
  res.json(await all(`SELECT t.*, l.company FROM tasks t LEFT JOIN leads l ON l.id = t.lead_id
    ${req.query.all ? '' : 'WHERE t.done = 0'} ORDER BY t.done, COALESCE(t.due_at, t.created_at) LIMIT 500`));
});
api.post('/tasks', async (req, res) => res.json({ id: await insert('tasks', { lead_id: req.body.lead_id || null, title: req.body.title, due_at: req.body.due_at || null, created_at: nowISO() }) }));
api.patch('/tasks/:id', async (req, res) => {
  await update('tasks', Number(req.params.id), { done: req.body.done ? 1 : 0, done_at: req.body.done ? nowISO() : null });
  res.json({ ok: true });
});

api.get('/messages', async (req, res) => {
  const p = {};
  const where = [];
  if (req.query.direction) { where.push('m.direction = :direction'); p.direction = req.query.direction; }
  if (req.query.channel) { where.push('m.channel = :channel'); p.channel = req.query.channel; }
  res.json(await all(`SELECT m.*, l.company FROM messages m LEFT JOIN leads l ON l.id = m.lead_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.id DESC LIMIT 300`, p));
});

api.get('/events', async (req, res) => {
  const p = {};
  const where = [];
  if (req.query.status) { where.push('e.status = :status'); p.status = req.query.status; }
  if (req.query.workflow) { where.push('e.workflow = :workflow'); p.workflow = req.query.workflow; }
  res.json(await all(`SELECT e.*, l.company FROM events e LEFT JOIN leads l ON l.id = e.lead_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.id DESC LIMIT 500`, p));
});
api.get('/events.csv', async (_req, res) => {
  const rows = await all(`SELECT e.*, l.company FROM events e LEFT JOIN leads l ON l.id = e.lead_id ORDER BY e.id`);
  res.type('text/csv').attachment('automation-log.csv').send(toCSV(rows, ['id', 'created_at', 'lead_id', 'company', 'workflow', 'step', 'status', 'detail']));
});

api.get('/runs', async (_req, res) => res.json(await all(`SELECT * FROM runs ORDER BY id DESC LIMIT 50`)));
api.post('/run', async (_req, res) => res.json(await engine.runPipeline('manual')));

api.get('/projects', async (_req, res) => {
  const projects = await all(`SELECT p.*, l.company, l.stage, l.token FROM projects p JOIN leads l ON l.id = p.lead_id WHERE l.crm_removed_at IS NULL ORDER BY p.id DESC`);
  for (const p of projects) p.milestones = await all(`SELECT * FROM milestones WHERE project_id = :id ORDER BY position`, { id: p.id });
  res.json(projects);
});
api.patch('/milestones/:id', async (req, res) => {
  await engine.setMilestone(Number(req.params.id), !!req.body.done);
  res.json({ ok: true });
});

api.get('/invoices', async (_req, res) => res.json(await all(`SELECT i.*, l.company FROM invoices i JOIN leads l ON l.id = i.lead_id WHERE l.crm_removed_at IS NULL ORDER BY i.id DESC`)));

api.get('/slots', async (_req, res) => res.json(await engine.availableSlots()));

// -------------------------------------------------------------------- manager
api.get('/manager', async (_req, res) => {
  const now = nowISO();
  res.json({
    briefing: await get(`SELECT * FROM briefings ORDER BY id DESC LIMIT 1`),
    calls: await all(`SELECT t.*, l.company, l.phone, l.contact_name, l.stage FROM tasks t JOIN leads l ON l.id = t.lead_id WHERE l.crm_removed_at IS NULL AND t.kind = 'call' AND t.done = 0 ORDER BY COALESCE(t.due_at, t.created_at)`),
    drafts: await all(`SELECT t.*, l.company, l.last_inbound_channel FROM tasks t JOIN leads l ON l.id = t.lead_id WHERE l.crm_removed_at IS NULL AND t.kind = 'reply_draft' AND t.done = 0 ORDER BY t.id DESC`),
    approvals: await all(`SELECT id, company, contact_name, score, pitch_source FROM leads WHERE crm_removed_at IS NULL AND stage = 'brochure_ready' ORDER BY score DESC`),
    replies: await all(`SELECT m.lead_id, m.channel, m.body, m.created_at, l.company, l.stage FROM messages m JOIN leads l ON l.id = m.lead_id WHERE l.crm_removed_at IS NULL AND m.direction = 'in' ORDER BY m.id DESC LIMIT 10`),
    upcoming: await all(`SELECT id, company, stage, pipe, next_action_type, next_action_at, next_action_note FROM leads WHERE crm_removed_at IS NULL AND next_action_at IS NOT NULL AND stage NOT IN ('completed','closed_no_reply','not_interested','lost','do_not_contact') ORDER BY next_action_at LIMIT 25`),
    researching: await all(`SELECT id, company FROM leads WHERE crm_removed_at IS NULL AND stage = 'researching'`),
    hot: await all(`SELECT id, company, contact_name, stage FROM leads WHERE crm_removed_at IS NULL AND stage IN ('replied','meeting_booked','proposal_sent','won') ORDER BY CASE stage WHEN 'replied' THEN 0 WHEN 'proposal_sent' THEN 1 WHEN 'meeting_booked' THEN 2 ELSE 3 END, updated_at DESC`),
    proposals_check: (await tools.proposalsToCheck()).map((p) => ({ ...p, total: JSON.parse(p.items_json || '[]').reduce((a, i) => a + (i.price || 0), 0), items_json: undefined })),
    ai: await aiStatus(),
    now,
  });
});
api.post('/manager/briefing', async (_req, res) => res.json(await refreshBriefing()));
api.get('/ai/calls', async (_req, res) => res.json(await all(`SELECT a.*, l.company FROM ai_calls a LEFT JOIN leads l ON l.id = a.lead_id ORDER BY a.id DESC LIMIT 200`)));
api.get('/crm/outbox', async (_req, res) => res.json(await all(`SELECT id, lead_id, event, status, attempts, last_error, created_at, sent_at FROM crm_outbox ORDER BY id DESC LIMIT 200`)));
api.post('/crm/flush', async (_req, res) => { await flushOutbox(); res.json({ ok: true }); });

// --------------------------------------------------------- templates/settings
api.get('/templates', async (_req, res) => res.json(await getTemplates()));
api.put('/templates/:key', async (req, res) => {
  const b = req.body || {};
  await run(`UPDATE templates SET subject=:subject, email_body=:email_body, wa_body=:wa_body, wa_template_name=:wa_template_name WHERE key=:key`,
    { key: req.params.key, subject: b.subject, email_body: b.email_body, wa_body: b.wa_body, wa_template_name: b.wa_template_name });
  res.json({ ok: true });
});

api.get('/settings', async (_req, res) => res.json({
  settings: getSettings(),
  env: {
    base_url: BASE_URL,
    webhooks: {
      intake: `${BASE_URL}/api/intake`, whatsapp: `${BASE_URL}/webhooks/whatsapp`, email: `${BASE_URL}/webhooks/email`,
      payment: `${BASE_URL}/webhooks/payment`, public_form: `${BASE_URL}/f`, crm_update: `${BASE_URL}/api/crm/leads/:external_id`,
    },
    intake_key_set: !!process.env.INTAKE_API_KEY, webhook_secret_set: !!process.env.WEBHOOK_SECRET, atomic_keys: atomic.atomicKeys(),
    crm_webhook: crmConfigured(), ai: await aiStatus(),
    channels: channelStatus(getSettings()),
  },
}));
api.put('/settings', async (req, res) => {
  if (req.body?.claude?.mode === true) { // Claude mode needs the GitHub link and the callback secret first
    const missing = (await import('../claude-worker.js')).claudeMissing();
    if (missing.length) return res.status(400).json({ error: `Claude mode needs: ${missing.join('; ')}`, missing });
  }
  res.json(await saveSettings(req.body || {}));
});

// The AI page (owner, 2026-11-12): everything about AI in one place, in plain terms (src/ai-setup.js)
api.get('/ai-setup', async (_req, res) => res.json(await (await import('../ai-setup.js')).aiSetupStatus()));
api.put('/ai-setup', async (req, res) => res.json(await (await import('../ai-setup.js')).saveAiSetup(req.body || {})));
api.post('/ai-setup/check-github', async (_req, res) => res.json(await (await import('../ai-setup.js')).checkGithub()));
api.post('/ai-setup/return-key', async (_req, res) => res.json(await (await import('../ai-setup.js')).setupReturnKey()));

// Keys (bring your own): saved encrypted, never sent back (only the last 4 characters)
api.get('/keys', async (_req, res) => { const k = await import('../keys.js'); res.json({ keys: await k.keysStatus(), github_secrets: await k.githubSecretsSeen() }); });
api.put('/keys/:name', async (req, res) => res.json(await (await import('../keys.js')).saveKey(req.params.name, req.body?.value)));
api.delete('/keys/:name', async (req, res) => res.json(await (await import('../keys.js')).removeKey(req.params.name)));
api.post('/keys/:name/generate', async (req, res) => res.json(await (await import('../keys.js')).generateKey(req.params.name)));
api.post('/keys-test/:provider', async (req, res) => res.json(await (await import('../keys.js')).testAiKey(req.params.provider)));
api.post('/github-secret', async (req, res) => res.json(await (await import('../keys.js')).saveGithubSecret(req.body || {})));

// Integrations page: every connection's status (secrets only as set / not set) and live tests
api.get('/integrations', async (_req, res) => res.json(await (await import('../integrations.js')).integrationsStatus()));
api.get('/usage', async (req, res) => res.json(await (await import('../usage.js')).usageReport({ days: Math.min(90, Math.max(1, Number(req.query.days) || 14)) })));
api.post('/integrations/test/:name', async (req, res) => res.json(await (await import('../integrations.js')).testIntegration(req.params.name)));

// Team CRM (Atomic CRM): status and a read right now
api.get('/atomic', async (_req, res) => res.json(await atomic.atomicStatus()));
api.post('/atomic/sync', async (_req, res) => res.json({ result: await atomic.pollCrm({ force: true }), status: await atomic.atomicStatus() }));
api.get('/atomic/leads', async (_req, res) => { try { res.json(await crmLeads()); } catch (e) { res.status(502).json({ error: e.message }); } });
api.get('/atomic/leads/:key', async (req, res) => { try { res.json(await crmLead(req.params.key)); } catch (e) { res.status(/no longer|Unknown/.test(e.message) ? 404 : 502).json({ error: e.message }); } });

api.post('/demo/seed', (_req, res) => res.status(410).json({ error: 'Demo leads are off: leads come only from the team CRM' })); // owner 2026-11-05

// ------------------------------------------------- AI Brochure / Proposal tools
// Website type chosen in the CRM when a lead turns Interested (owner, 2026-11-10); any signed-in CRM user
api.post('/axicore/package', async (req, res) => {
  const { deal_id, company_id, package: type } = req.body || {};
  if (!isWebsiteType(type)) return res.status(400).json({ error: 'Unknown website type' });
  if (!Number(deal_id) && !Number(company_id)) return res.status(400).json({ error: 'deal_id or company_id is required' });
  const leads = await rememberWebsiteType({ dealId: deal_id, companyId: company_id, type, by: req.user?.email || req.user?.name || 'crm' });
  res.json({ ok: true, leads });
});
// The CRM app says "something was just saved" (a lead, deal, call, brochure row…; owner, 2026-11-12): read the CRM now
// instead of waiting for the next check. Any signed-in CRM user; the body is only a label for the Integrations page.
let crmChangeQueued = false;
api.post('/axicore/changed', (req, res) => {
  background(async () => (await import('../integrations.js')).seen('crm_app', `${req.user?.email || req.user?.name || 'crm'}: ${String(req.body?.reason || '').slice(0, 80)}`), 'crm-seen');
  if (!crmChangeQueued) {
    crmChangeQueued = true;
    background(async () => {
      await new Promise((r) => setTimeout(r, 1500)); // a burst of saves (an import, a company + its deal) becomes one read
      crmChangeQueued = false;
      await atomic.pollCrm({ force: true }); // a read already running reads once more afterwards
      await flushOutbox().catch(() => {});
    }, 'crm-changed');
  }
  res.json({ ok: true });
});
// Documents panel on a CRM company page (AxiCore 2.0 in the team CRM; open to every signed-in CRM user)
api.get('/axicore/company/:id/docs', async (req, res) => {
  const lead = await get(`SELECT id, company, crm_brochure_state, crm_proposal_state FROM leads WHERE external_id = :ext AND crm_removed_at IS NULL`, { ext: `atomic:co:${Number(req.params.id)}` });
  if (!lead) return res.json({ lead: null, docs: [] });
  const docs = await all(`SELECT id, kind, title, status, source, error, updated_at, token, approved_at, approved_by, content_json, CASE WHEN status = 'working' THEN input_json END AS input_json FROM docs WHERE lead_id = :id ORDER BY id DESC LIMIT 30`, { id: lead.id });
  const expected = docs.some((d) => d.status === 'working') ? await typicalSeconds() : null;
  const canApprove = !req.user || axicoreRoles().includes(req.user.role); // the Approve SWOT step: AxiCore roles (admin, manager)
  const newestSwot = docs.find((d) => d.kind === 'script' && d.status === 'ready')?.id;
  // the lead's research pack (SWOT guide stage 2): when it was made and how much evidence passed the gate
  const rrow = await get(`SELECT research_json, website FROM leads WHERE id = :id`, { id: lead.id });
  let pack = null; try { pack = typeof rrow?.research_json === 'string' ? JSON.parse(rrow.research_json) : rrow?.research_json; } catch { /* old row */ }
  const { researchSummary } = await import('../pipeline/research.js');
  const research = researchSummary(pack?.researched_at ? pack : null, pack?.researched_at ? tools.usableResearch(pack, { hasWebsite: !!rrow?.website }) : null);
  const { websiteTypeFor } = await import('../website-type.js');
  const pkg = await websiteTypeFor(await get(`SELECT * FROM leads WHERE id = :id`, { id: lead.id }));
  res.json({ lead: { id: lead.id, company: lead.company, brochure_state: lead.crm_brochure_state, proposal_state: lead.crm_proposal_state, research, researching: researchRunning.has(lead.id), can_propose: canApprove, can_make_brochure: canApprove, package: pkg },
    docs: docs.map((d) => ({ ...d, pdf: d.status === 'ready' ? `/pdf/doc/${d.token}.pdf` : null, token: undefined,
      error: d.status === 'error' ? plainDocError(d.error) : null, detail: d.status === 'error' ? String(d.error || '').slice(0, 300) : null, can_retry: d.status === 'error',
      content_json: undefined, input_json: undefined, progress: d.status === 'working' ? docProgress(d, expected) : null,
      ...(d.kind === 'script' ? swotState(d, { canApprove, newest: d.id === newestSwot }) : {}), ...lookState(d) })) });
});
/*
 * Where a document is while it is being made (owner, 2026-11-14: "in crm add a progress of pitch script writing and
 * brochure making and proposal making"), from what AxiFlow records on it: preparing (facts + research, before anything
 * goes to Claude) → writing (sent to Claude; or waiting for the usage limit to reset) → checking (the answer is in: the
 * source check for a SWOT, the page check for a brochure or proposal) → ready. The writing step is measured against how
 * long that kind usually takes here (the median of the last finished ones), so the bar is real time, not an animation.
 */
const PROGRESS_STEPS = { script: ['Research', 'Writing', 'Source check'], brochure: ['Research', 'Writing', 'Page check'], proposal: ['Research', 'Writing', 'Page check'] };
const DEFAULT_SECONDS = { script: 150, brochure: 360, proposal: 300 };
let typicalCache = null;
async function typicalSeconds() {
  if (typicalCache && Date.now() - typicalCache.at < 10 * 60e3) return typicalCache.v;
  const rows = await all(`SELECT kind, input_json FROM docs WHERE status = 'ready' AND source = 'claude' AND kind IN ('script', 'brochure', 'proposal') ORDER BY id DESC LIMIT 120`);
  const by = { script: [], brochure: [], proposal: [] };
  for (const r of rows) {
    let i = r.input_json; if (typeof i === 'string') { try { i = JSON.parse(i); } catch { i = null; } }
    const c = i?.claude, s = (Date.parse(c?.done) - Date.parse(c?.dispatched_at)) / 1000;
    if (s > 10 && s < 7200 && by[r.kind].length < 15) by[r.kind].push(s);
  }
  const med = (a, d) => { if (a.length < 3) return d; const x = [...a].sort((p, q) => p - q); return Math.round(x[Math.floor(x.length / 2)]); };
  const v = Object.fromEntries(Object.entries(by).map(([k, a]) => [k, med(a, DEFAULT_SECONDS[k])]));
  typicalCache = { at: Date.now(), v };
  return v;
}
function docProgress(d, expected) {
  let input = d.input_json; if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = {}; } }
  const c = input?.claude || {};
  const steps = PROGRESS_STEPS[d.kind] || PROGRESS_STEPS.brochure;
  const base = { steps, attempt: c.attempts || 1, backup: !!(c.fell_back && c.engine && c.engine !== 'github'), expected_s: expected?.[d.kind] || DEFAULT_SECONDS[d.kind] || 300 };
  if (c.received_at) return { ...base, step: 2, state: 'check', started_at: c.received_at, label: d.kind === 'script' ? 'Checking every point against its sources' : 'Laying out and checking the pages' };
  if (c.hold_until && Date.parse(c.hold_until) > Date.now()) return { ...base, step: 1, state: 'wait', started_at: c.dispatched_at || d.updated_at, hold_until: c.hold_until, label: 'Waiting for the AI usage limit to reset' };
  if (c.dispatched_at && c.waiting) return { ...base, step: 1, state: 'write', started_at: c.dispatched_at, label: `Claude is writing it${base.attempt > 1 ? ` (try ${base.attempt})` : ''}${base.backup ? ' on the backup API key' : ''}` };
  return { ...base, step: 0, state: 'prepare', started_at: d.updated_at, label: 'Researching the business and collecting facts' };
}
// "Refresh research" in the CRM (SWOT guide 5.2): the facts are collected again and the research runs again now,
// whatever the 30-day cache says; documents made after it use the new pack. Any signed-in CRM user.
const researchRunning = new Set();
api.post('/axicore/company/:id/research', async (req, res) => {
  const lead = await get(`SELECT * FROM leads WHERE external_id = :ext AND crm_removed_at IS NULL`, { ext: `atomic:co:${Number(req.params.id)}` });
  if (!lead) return res.status(404).json({ error: 'This company is not in AxiCore yet' });
  if (researchRunning.has(lead.id)) return res.status(409).json({ error: 'Research is already running for this company' });
  researchRunning.add(lead.id);
  background(async () => {
    try {
      const { crmLead } = await import('../crm-leads.js');
      const crm = await crmLead(`co-${Number(req.params.id)}`).catch(() => null);
      const collected = await collectFacts({ website: crm?.company?.website || lead.website || '' }, { crm });
      await saveFacts(lead.id, collected);
      const { runResearch } = await import('../pipeline/research.js');
      await runResearch(lead.id, { facts: collected.facts, fingerprint: collected.fingerprint, crm, force: true });
      await logEvent(lead.id, 'research', 'refresh', 'ok', `research refreshed from the CRM by ${req.user?.email || req.user?.name || 'crm'}`);
    } catch (e) { await logEvent(lead.id, 'research', 'refresh', 'error', e.message).catch(() => {}); }
    finally { researchRunning.delete(lead.id); }
  }, 'research-refresh');
  res.json({ ok: true, status: 'researching' });
});
/** A SWOT's review state for the CRM panel (guide 5.5-5.6): approved or not, and what the critic removed or reworded. */
/** A designed brochure's "needs a look" state for the CRM's Documents panel (brochure fix guide 2026-11-13, 6.5). */
function lookState(d) {
  if (d.kind !== 'brochure' || d.status !== 'ready') return {};
  let c = d.content_json;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = null; } }
  const k = c?.html?.check;
  if (!k?.needs_look) return {};
  return { needs_look: true, look_reasons: (k.reasons || []).slice(0, 6), can_release: true, note: 'Needs a look before it goes to the client: open it in AxiCore, fix or release it.' };
}
function swotState(d, { canApprove, newest }) {
  let c = d.content_json; try { if (typeof c === 'string') c = JSON.parse(c); } catch { c = null; }
  const chk = c?.swot_check;
  return { approved_at: d.approved_at || null, approved_by: d.approved_by || null, can_approve: !!(canApprove && newest && d.status === 'ready' && !d.approved_at),
    check: chk ? { status: chk.status, removed: (chk.removed || []).length, changed: (chk.changed || []).length, reason: chk.reason || null } : null,
    to_confirm: (c?.swot?.to_confirm || []).length };
}
// "Approve SWOT" (guide 5.6): a person confirms the SWOT; only approved SWOTs feed the brochure and proposal.
// The CRM panel (AxiCore roles only) and AxiFlow's script page use it.
async function approveRoute(req, res) {
  try { res.json(await tools.approveSwot(Number(req.params.id), req.user?.email || req.user?.name || 'AxiFlow admin')); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
}
api.post('/axicore/docs/:id/approve', approveRoute);
// "Make proposal" in the CRM's Documents panel (owner, 2026-11-14): the CRM's deal stages are now call results (New,
// Callback, Interested, Not Interested, Not Answered), so no deal reaches a proposal stage any more. An admin or manager
// starts it here instead; it runs in the background (facts, research, Claude) and shows in the panel with its progress.
// The PDF goes to the CRM as pending, as before. AxiCore roles only (not in OPEN_ROUTES).
const proposalStarting = new Set();
api.post('/axicore/company/:id/proposal', async (req, res) => {
  const lead = await get(`SELECT id, company FROM leads WHERE external_id = :ext AND crm_removed_at IS NULL`, { ext: `atomic:co:${Number(req.params.id)}` });
  if (!lead) return res.status(404).json({ error: 'This company is not in AxiCore yet' });
  if (proposalStarting.has(lead.id) || await get(`SELECT 1 FROM docs WHERE lead_id = :id AND kind = 'proposal' AND status = 'working'`, { id: lead.id })) {
    return res.status(409).json({ error: 'A proposal is already being made for this company' });
  }
  proposalStarting.add(lead.id);
  const by = req.user?.email || req.user?.name || 'AxiFlow admin';
  background(async () => {
    try {
      const r = await engine.startProposal(lead.id, `requested in the CRM by ${by}`);
      if (r?.error) await logEvent(lead.id, 'tools', 'proposal', 'error', `requested in the CRM by ${by}: ${r.error}`);
    } catch (e) { await logEvent(lead.id, 'tools', 'proposal', 'error', e.message).catch(() => {}); }
    finally { proposalStarting.delete(lead.id); }
  }, 'crm-proposal');
  res.status(202).json({ ok: true, status: 'started' });
});
// "Make brochure" on a CRM lead (owner, 2026-12-03: "do we have an option to generate brochure without intrested
// selecting? can we add a button inside each lead"): starts the brochure whatever the call stage is. Body
// { package?, deal_id? }: a brochure needs the website package (the offer comes from it), so the CRM asks for it when the
// lead has none and sends it here. Runs in the background; the panel shows the row and its progress. AxiCore roles only.
const brochureStarting = new Set();
api.post('/axicore/company/:id/brochure', async (req, res) => {
  const companyId = Number(req.params.id);
  const lead = await get(`SELECT * FROM leads WHERE external_id = :ext AND crm_removed_at IS NULL`, { ext: `atomic:co:${companyId}` });
  if (!lead) return res.status(404).json({ error: 'This company is not in AxiCore yet' });
  if (brochureStarting.has(lead.id) || await get(`SELECT 1 FROM docs WHERE lead_id = :id AND kind = 'brochure' AND status = 'working'`, { id: lead.id })) {
    return res.status(409).json({ error: 'A brochure is already being made for this company' });
  }
  const by = req.user?.email || req.user?.name || 'AxiFlow admin';
  const { package: pkg, deal_id } = req.body || {};
  if (pkg != null && pkg !== '') {
    if (!isWebsiteType(pkg)) return res.status(400).json({ error: 'Unknown website package' });
    await rememberWebsiteType({ dealId: deal_id, companyId, type: pkg, by });
  }
  const { websiteTypeFor } = await import('../website-type.js');
  if (!(await websiteTypeFor(await get(`SELECT * FROM leads WHERE id = :id`, { id: lead.id })))) {
    return res.status(409).json({ error: 'Pick the website package first', need_package: true });
  }
  brochureStarting.add(lead.id);
  background(async () => {
    try {
      await logEvent(lead.id, 'tools', 'brochure', 'ok', `requested in the CRM by ${by}`);
      await engine.runLeadTools(lead.id, { script: false, force: true });
    } catch (e) { await logEvent(lead.id, 'tools', 'brochure', 'error', e.message).catch(() => {}); }
    finally { brochureStarting.delete(lead.id); }
  }, 'crm-brochure');
  res.status(202).json({ ok: true, status: 'started' });
});
// Delete in the CRM's brochure list (owner, 2026-11-13): the row and its PDF, written with AxiCore's server key because
// the CRM gives signed-in users no delete on brochures. AxiCore roles only (admins, managers).
api.post('/axicore/brochures/:id/delete', async (req, res) => {
  try {
    const { deleteCrmBrochure } = await import('../atomic.js');
    res.json({ ok: true, ...(await deleteCrmBrochure(req.params.id, req.user?.email || req.user?.name || 'AxiFlow admin')) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
api.post('/tools/docs/:id/approve', approveRoute);
// the lead's brochure brief (brochure fix guide 6.1 / 6.6): built from what earlier stages stored, no AI; with the style
// note and the design guidance, ready to paste into Claude web (the comparison baseline)
api.get('/tools/brief/:leadId', async (req, res) => {
  try {
    const { buildBrief } = await import('../brochure/brief.js');
    const { STYLE_NOTE } = await import('../brochure/writer.js');
    const b = await buildBrief(Number(req.params.leadId));
    const copy = `Design and write a landscape sales brochure (8-12 pages) for this business, from this brief only. Sell exactly the offer.\n\n<brief>\n${b.text}\n</brief>\n\n<style_note>\n${STYLE_NOTE}\n</style_note>`;
    res.json({ text: b.text, chars: copy.length, copy, offer: b.offer?.blocked ? null : b.offer, blocked: b.offer?.blocked || null, images: (b.images || []).length });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// a designed brochure that "needs a look" (its final check found something): a person looked, send it to the CRM
api.post('/tools/docs/:id/release', async (req, res) => {
  try { res.json(await tools.releaseDoc(Number(req.params.id), req.user?.name || req.user?.email || 'admin')); }
  catch (e) { res.status(409).json({ error: e.message }); }
});
/** A failed document's reason in plain words for the CRM panel (the technical text goes along as detail). */
function plainDocError(e) {
  const t = String(e || '');
  if (/^No usable website/i.test(t)) return t.replace(/ Nothing was written.*$/, '').slice(0, 240);
  if (/^Research thin/i.test(t)) return 'Research thin, needs a look: too little was found with a source to write from. Check the website in the CRM, use Refresh research, then Try again.';
  if (/switched off|only on the live site|cannot write/i.test(t)) return t.slice(0, 200);
  if (/hit your .{0,20}limit|usage limit/i.test(t)) return 'The Claude subscription reached its usage limit. Try again after it resets.';
  if (/Daily AI budget/i.test(t)) return "Today's AI spending limit was reached. Try again tomorrow, or raise the limit on AxiFlow's AI page.";
  if (/did not match the format|did not pass the checks|could not be used|no JSON/i.test(t)) return 'The AI answer was incomplete, so nothing was made.';
  if (/no answer|timed? ?out|did not finish/i.test(t)) return 'The AI did not finish it.';
  return 'The AI could not make it.';
}
// Try again from the CRM's Documents panel (owner, 2026-11-13: "if any AI is failed or any error show a try again
// button in crm"): only a failed document of a live CRM lead, so it cannot be used to regenerate finished ones.
api.post('/axicore/docs/:id/retry', async (req, res) => {
  const d = await get(`SELECT d.id, d.status FROM docs d JOIN leads l ON l.id = d.lead_id WHERE d.id = :id AND l.crm_removed_at IS NULL AND l.external_id LIKE 'atomic:%'`, { id: Number(req.params.id) });
  if (!d) return res.status(404).json({ error: 'Document not found' });
  if (d.status !== 'error') return res.status(409).json({ error: d.status === 'working' ? 'It is already being made' : 'Only a failed document can be tried again' });
  await tools.generate(d.id);
  await logEvent(null, 'tools', 'retry', 'ok', `doc #${d.id} tried again from the CRM by ${req.user?.email || req.user?.name || 'crm'}`).catch(() => {});
  res.json({ ok: true, status: 'working' });
});
api.get('/tools/options', async (req, res) => {
  const s = getSettings();
  const kind = tools.KINDS.includes(req.query.kind) ? req.query.kind : 'brochure';
  res.json({
    verticals: VERTICALS, languages: LANGUAGES,
    packages: s.packages.map((p) => ({ id: p.id, name: p.name, price: p.price })),
    services: s.brochure.services.map((x) => ({ id: x.id, name: x.name })),
    leads: await all(`SELECT id, company, contact_name, city FROM leads WHERE crm_removed_at IS NULL AND external_id LIKE 'atomic:%' ORDER BY updated_at DESC LIMIT 500`), // CRM leads only
    templates: kind === 'script' ? [] : await templates.listTemplates(kind),
    ai: await aiStatus(),
    claude_mode: (await import('../claude-worker.js')).claudeOn(s) || (!!s.claude?.mode && /^https:/.test(process.env.BASE_URL || '')),
  });
});
api.get('/tools/prefill/:leadId', async (req, res) => res.json(await tools.leadPrefill(Number(req.params.leadId)) || {}));
api.get('/tools/docs', async (req, res) => res.json(await tools.listDocs(tools.KINDS.includes(req.query.kind) ? req.query.kind : 'brochure')));
api.post('/tools/docs/:id/use-for-lead', async (req, res) => res.json(await tools.useScriptForLead(Number(req.params.id))));
// Codeace HTML-template documents (src/html-docs): the pages as HTML, for the page view and for a live preview of edits
api.get('/tools/docs/:id/html', async (req, res) => {
  const h = await import('../html-docs/index.js');
  const d = await tools.getDoc(Number(req.params.id));
  if (!d || !h.isHtmlDoc(d)) return res.status(404).json({ error: 'Not an HTML document' });
  const t = h.HTML_TEMPLATES[d.content.html.template] || {};
  // an imported template: labels for its blocks in the Words form (Page 4 · Heading)
  const im = d.content.html.template === h.IMPORTED ? await import('../html-docs/imported.js') : null;
  const labels = im ? im.formLabels(await im.importedTemplate(d.content.html.tid)) : null;
  res.json({ html: await h.htmlDocHtml(d), size: h.sizeOf(d.content.html), labels, data: d.content.html.data, template: d.content.html.template, photos: t.photos || [], edits: d.content.html.edits || { els: {}, added: [] }, verification: d.content.html.verification || null,
    check: d.content.html.check || null }); // the designed brochure's checks (claims, review, layout; "needs a look")
});
// An HTML template's sample (the Nirapara reference) as a PDF: no document, no CRM write (also proves Chromium works)
api.get('/design/templates/:id/sample.pdf', async (req, res) => {
  const h = await import('../html-docs/index.js');
  const t = await templates.getTemplate(Number(req.params.id));
  if (!h.isHtmlTemplate(t)) return res.status(404).json({ error: 'Only the Codeace HTML templates have a sample PDF' });
  const pdf = await h.htmlDocPdf(t.source === h.IMPORTED ? await h.importedSampleDoc(t) : h.sampleDoc(t.source));
  res.set({ 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${t.kind}-sample.pdf"` }).send(pdf);
});
// An HTML document made before the classic editor was the rule (owner, 2026-11-12): its pages converted on the server
// into its own classic design, then it opens in the classic editor
api.post('/tools/docs/:id/to-design', async (req, res) => {
  const h = await import('../html-docs/index.js');
  const d = await tools.getDoc(Number(req.params.id));
  if (!d || !h.isHtmlDoc(d)) return res.status(404).json({ error: 'Not an HTML document' });
  if (d.design) return res.json({ ok: true });
  const design = await tools.classicDesignOf(d);
  if (!design) return res.status(500).json({ error: 'The pages could not be converted' });
  await update('docs', d.id, { design_json: design, updated_at: nowISO() });
  res.json({ ok: true });
});
// "Open in classic editor": the browser converts the HTML pages into the design model (boxes, texts, images, fonts)
// and a copy is saved as a new document of the same lead, opened in the drag-and-drop editor; the original stays
api.post('/tools/docs/:id/classic', express.json({ limit: '3mb' }), async (req, res) => {
  const h = await import('../html-docs/index.js');
  const { cleanDesign } = await import('../design/model.js');
  const { token } = await import('../util.js');
  const d = await tools.getDoc(Number(req.params.id));
  if (!d || !h.isHtmlDoc(d)) return res.status(404).json({ error: 'Not an HTML document' });
  let design;
  try { design = cleanDesign(req.body?.design); } catch (e) { return res.status(400).json({ error: e.message }); }
  const now = nowISO();
  const id = await insert('docs', { kind: d.kind, token: token(), title: `${d.title} (classic)`.slice(0, 200), lead_id: d.lead_id, template_id: null, input_json: d.input,
    items_json: d.items, content_json: { converted_from: d.id }, design_json: design, status: 'ready', source: 'converted', created_at: now, updated_at: now });
  res.json({ id });
});
api.post('/tools/docs/:id/html-preview', express.json({ limit: '2mb' }), async (req, res) => {
  const h = await import('../html-docs/index.js');
  const d = await tools.getDoc(Number(req.params.id));
  if (!d || !h.isHtmlDoc(d)) return res.status(404).json({ error: 'Not an HTML document' });
  const data = h.sanitizeDocData(d.content.html, req.body?.data ?? d.content.html.data);
  const edits = req.body?.edits !== undefined ? h.cleanEdits(req.body.edits) : d.content.html.edits;
  res.json({ html: await h.htmlDocHtml({ ...d, content: { ...d.content, html: { ...d.content.html, data, edits, split: h.hasEdits(edits) ? d.content.html.split || {} : {} } } }) });
});
api.post('/tools/:kind', async (req, res) => res.json({ id: await tools.createDoc(req.params.kind, req.body || {}) }));
api.get('/tools/docs/:id', async (req, res) => {
  const d = await tools.getDoc(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Not found' });
  res.json(await tools.docSummary(d));
});
api.put('/tools/docs/:id', async (req, res) => res.json(await tools.docSummary(await tools.saveDoc(Number(req.params.id), req.body || {}))));
api.post('/tools/docs/:id/regenerate', async (req, res) => {
  const d = await tools.getDoc(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Not found' });
  await tools.generate(d.id);
  res.json({ ok: true });
});
api.post('/tools/docs/:id/chat', async (req, res) => {
  const r = await tools.chat(Number(req.params.id), req.body?.message, { page: Number(req.body?.page) || 1, selected: req.body?.selected || null });
  res.json({ reply: r.reply, applied: r.applied, skipped: r.skipped, doc: await tools.docSummary(r.doc) });
});
api.post('/tools/docs/:id/save-template', async (req, res) => {
  const d = await tools.getDoc(Number(req.params.id));
  if (!d?.design) return res.status(404).json({ error: 'Not found' });
  res.json({ id: await templates.saveAsTemplate({ kind: d.kind, name: req.body?.name, design: d.design, company: d.input.company }) });
});
api.delete('/tools/docs/:id', async (req, res) => { await tools.deleteDoc(Number(req.params.id)); res.json({ ok: true }); });
api.get('/tools/docs/:id/pdf', async (req, res) => {
  const d = await tools.getDoc(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Not found' });
  const buf = await tools.docPdf(d);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${tools.docFilename(d)}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
});

// --------------------------------------------------------- design templates
api.get('/design/meta', (_req, res) => {
  const s = getSettings();
  res.json({ icons: ICONS, pricing: PRICING, currency: s.billing.currency, tax_label: s.billing.tax_label, fonts: EXTRA_FONTS, pairings: PAIRINGS });
});
api.get('/design/templates', async (req, res) => res.json(await templates.listTemplates(req.query.kind === 'proposal' ? 'proposal' : 'brochure')));
api.get('/design/templates/:id/preview', async (req, res) => {
  const d = await tools.templatePreview(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'Not found' });
  res.json(req.query.all || d.html ? d : { pages: d.pages.slice(0, 1) }); // HTML templates: the card shows page 1 of the whole HTML
});
api.post('/design/templates/:id/default', async (req, res) => { await templates.setDefault(Number(req.params.id)); res.json({ ok: true }); });
api.put('/design/templates/:id', async (req, res) => { await templates.renameTemplate(Number(req.params.id), req.body?.name); res.json({ ok: true }); });
api.delete('/design/templates/:id', async (req, res) => {
  try { await templates.deleteTemplate(Number(req.params.id)); } catch (e) { return res.status(400).json({ error: e.message }); }
  res.json({ ok: true });
});
// Page images are uploaded one by one first (Vercel caps request bodies at 4.5 MB), so this body is small.
api.post('/design/templates/import', express.json({ limit: '4mb' }), async (req, res) => res.json({ id: await templates.importTemplate(req.body || {}) }));
// An HTML file as a template (owner, 2026-11-13: "add option to upload html files too in template import"): kept as it
// is, printed by Chromium; its text blocks are rewritten per lead. Sent as plain text (hosting caps a request at 4.5 MB).
// A file over the 4.5 MB request limit (owner, 2026-11-13: "html file too large") is sent in parts of up to 3.5 MB,
// kept in storage under html-import/<upload id>/<n>, and joined by the import call (?upload=<id>&parts=<n>).
const UPLOAD_ID = /^[a-z0-9]{16,40}$/;
api.post('/design/templates/import-html/part', express.text({ type: '*/*', limit: '4.4mb' }), async (req, res) => {
  const id = String(req.query?.upload || ''), n = Number(req.query?.n);
  if (!UPLOAD_ID.test(id) || !Number.isInteger(n) || n < 0 || n >= 12) return res.status(400).json({ error: 'Bad upload part' });
  if (typeof req.body !== 'string' || !req.body.length) return res.status(400).json({ error: 'Empty upload part' });
  const { saveUpload } = await import('../storage.js');
  await saveUpload(`html-import/${id}/${n}.txt`, Buffer.from(req.body, 'utf8'), 'text/plain');
  res.json({ ok: true });
});
api.post('/design/templates/import-html', express.text({ type: '*/*', limit: '4.4mb' }), async (req, res) => {
  const q = req.query || {};
  try {
    let html = typeof req.body === 'string' ? req.body : '';
    if (q.upload) {
      const id = String(q.upload), parts = Number(q.parts);
      if (!UPLOAD_ID.test(id) || !Number.isInteger(parts) || parts < 1 || parts > 12) throw new Error('Bad upload');
      const { readUpload } = await import('../storage.js');
      const bufs = [];
      for (let n = 0; n < parts; n++) {
        const b = await readUpload(`html-import/${id}/${n}.txt`);
        if (!b) throw new Error(`Part ${n + 1} of ${parts} of the file did not arrive: import it again`);
        bufs.push(b);
      }
      html = Buffer.concat(bufs).toString('utf8');
    }
    const { importHtmlTemplate } = await import('../html-docs/imported.js');
    res.json(await importHtmlTemplate({ kind: String(q.kind || ''), name: String(q.name || ''), sample_company: String(q.sample || ''), html }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Images used in designs: upload (data URL) and serve (assets/ + data/uploads/).
// Fonts of imported PDFs: the importer resolves each font of the PDF to a code (Google Fonts, else the PDF's own file)
api.get('/design/fonts', async (_req, res) => res.json(await (await import('../design/user-fonts.js')).listUserFonts()));
api.post('/design/fonts/resolve', express.json({ limit: '3mb' }), async (req, res) => {
  const b = req.body || {};
  if (!b.name || typeof b.name !== 'string') return res.status(400).json({ error: 'Font name missing' });
  res.json(await (await import('../design/user-fonts.js')).resolveFont({ name: b.name.slice(0, 200), bold: !!b.bold, black: !!b.black, italic: !!b.italic, data: typeof b.data === 'string' ? b.data : null, map: Array.isArray(b.map) ? b.map : null }));
});
api.post('/design/images', express.json({ limit: '4.4mb' }), async (req, res) => res.json({ src: await saveDataUrl(req.body?.image, 'images') }));
api.get('/design/file', async (req, res) => {
  const src = String(req.query.src || '');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  if (src.startsWith('upload:')) {
    const buf = await readUpload(src.slice(7));
    if (!buf) return res.status(404).end();
    res.type(/\.png$/i.test(src) ? 'png' : 'jpeg');
    return res.send(buf);
  }
  const p = srcPath(src);
  if (!p) return res.status(404).end();
  res.sendFile(p);
});

// ------------------------------------------------------------ revenue plans
const planId = (req) => Number(req.params.id);
const withStatus = async (p) => (p ? { plan: p, status: await plans.planStatus(p) } : null);
api.get('/plans', async (_req, res) => res.json({ plans: await plans.listPlans(), today: plans.today() }));
api.get('/plans/presets', (_req, res) => res.json({ presets: plans.presets(), today: plans.today() }));
api.get('/plans/active', async (_req, res) => res.json(await plans.activePlan()));
api.post('/plans/calc', (req, res) => {
  const b = req.body || {};
  if (!b.start_date || !b.end_date || Date.parse(b.end_date) < Date.parse(b.start_date)) throw new Error('Pick a valid date range');
  const t = plans.buildTargets(b);
  res.json({ ...t, weeks_range: plans.weeksOf(b.start_date, b.end_date, b.work_days?.length ? b.work_days.map(Number) : [1, 2, 3, 4, 5, 6]) });
});
api.post('/plans', async (req, res) => res.json(await withStatus(await plans.createPlan(req.body || {}))));
api.get('/plans/:id', async (req, res) => {
  const p = await plans.getPlan(planId(req));
  if (!p) return res.status(404).json({ error: 'Plan not found' });
  res.json({ ...await withStatus(p), entries: await all(`SELECT * FROM plan_entries WHERE plan_id = :id ORDER BY date DESC, id DESC LIMIT 200`, { id: p.id }) });
});
api.put('/plans/:id', async (req, res) => res.json(await withStatus(await plans.updatePlan(planId(req), req.body || {}))));
api.post('/plans/:id/status', async (req, res) => res.json(await withStatus(await plans.setStatus(planId(req), String(req.body?.status || '')))));
api.post('/plans/:id/duplicate', async (req, res) => res.json(await withStatus(await plans.duplicatePlan(planId(req)))));
api.delete('/plans/:id', async (req, res) => { await plans.deletePlan(planId(req)); res.json({ ok: true }); });
api.post('/plans/:id/entries', async (req, res) => res.json({ id: await plans.addEntry(planId(req), req.body || {}) }));
api.delete('/plans/:id/entries/:entry', async (req, res) => { await plans.deleteEntry(planId(req), Number(req.params.entry)); res.json({ ok: true }); });

api.use((err, _req, res, _next) => {
  console.error('[api]', err);
  res.status(400).json({ error: err.message });
});
