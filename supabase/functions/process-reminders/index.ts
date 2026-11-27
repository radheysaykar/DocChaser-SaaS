import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

interface StageRule {
  receiver: 'client' | 'practitioner' | 'both';
  template: string;
  cc_practitioner?: boolean;
  subject?: string;
}

interface DueSessionRow {
  id: string;
  token: string;
  client_name: string;
  client_contact: string;
  client_timezone: string;
  reminder_stage: number;
  pending: number;
  next_event_time: string;
  events_queue: string[];
  practitioners: {
    id: string;
    email: string;
    firm_name?: string | null;
    custom_stage_rules?: Record<string, StageRule> | null;
  } | null;
  requested_items?: Array<{
    document_title: string;
    is_uploaded: boolean;
  }>;
}

async function dispatchEmail(params: {
  resendApiKey: string;
  fromEmail: string;
  session: DueSessionRow;
  rule: StageRule;
  portalUrl: string;
  pendingTitles: string[];
}) {
  const { resendApiKey, fromEmail, session, rule, portalUrl, pendingTitles } = params;
  const firmName = session.practitioners?.firm_name || 'Your Practitioner';
  const practitionerEmail = session.practitioners?.email;

  const to: string[] = [];
  const cc: string[] = [];

  if (rule.receiver === 'client' || rule.receiver === 'both') {
    to.push(session.client_contact);
  }
  if (rule.receiver === 'practitioner' || rule.receiver === 'both') {
    if (practitionerEmail) to.push(practitionerEmail);
  }
  if (rule.cc_practitioner && practitionerEmail && !to.includes(practitionerEmail)) {
    cc.push(practitionerEmail);
  }

  if (to.length === 0) return;

  const subject =
    rule.subject?.replace('{{firm_name}}', firmName) ||
    `[${rule.template}] Action Required: Pending Documents for ${firmName}`;

  const docListHtml = pendingTitles.map((t) => `<li>${t}</li>`).join('');
  const html = `
    <p>Hello ${session.client_name},</p>
    <p>The following documents are still pending for <strong>${firmName}</strong>:</p>
    <ul>${docListHtml}</ul>
    <p><a href="${portalUrl}">Upload your documents securely here</a></p>
  `;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${resendApiKey}`,
    },
    body: JSON.stringify({
      from: fromEmail,
      to,
      ...(cc.length > 0 ? { cc } : {}),
      subject,
      html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Email provider error (${res.status}): ${errText}`);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const resendApiKey = Deno.env.get('RESEND_API_KEY') || '';
  const fromEmail = Deno.env.get('MAIL_FROM') || 'notifications@yourdomain.com';
  const appBaseUrl = Deno.env.get('APP_BASE_URL') || 'http://localhost:3000';

  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: 'Missing Supabase server credentials' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  const nowIso = new Date().toISOString();

  const [{ data: configRow }, { data: dueSessions, error: queryError }] = await Promise.all([
    supabase
      .from('system_config')
      .select('default_stage_rules')
      .eq('id', 1)
      .maybeSingle(),
    supabase
      .from('request_sessions')
      .select(`
        id,
        token,
        client_name,
        client_contact,
        client_timezone,
        reminder_stage,
        pending,
        next_event_time,
        events_queue,
        practitioners (
          id,
          email,
          firm_name,
          custom_stage_rules
        ),
        requested_items (
          document_title,
          is_uploaded
        )
      `)
      .gt('pending', 0)
      .not('next_event_time', 'is', null)
      .lte('next_event_time', nowIso),
  ]);

  if (queryError) {
    return new Response(JSON.stringify({ error: queryError.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const globalStageRules = (configRow?.default_stage_rules || {}) as Record<string, StageRule>;
  const sessions = (dueSessions || []) as DueSessionRow[];
  const results: Array<{ sessionId: string; status: string; stage: number; error?: string }> = [];

  for (const session of sessions) {
    const stageKey = String(session.reminder_stage ?? 0);
    const rule: StageRule =
      session.practitioners?.custom_stage_rules?.[stageKey] ||
      globalStageRules[stageKey] || {
        receiver: session.reminder_stage >= 4 ? 'practitioner' : 'client',
        template: 'standard_followup',
      };

    try {
      const portalUrl = `${appBaseUrl.replace(/\/$/, '')}/${session.token}`;
      const pendingTitles = (session.requested_items || [])
        .filter((item) => !item.is_uploaded)
        .map((item) => item.document_title);

      if (resendApiKey) {
        await dispatchEmail({
          resendApiKey,
          fromEmail,
          session,
          rule,
          portalUrl,
          pendingTitles,
        });
      }

      const { error: rpcError } = await supabase.rpc('advance_session_event', {
        p_session_id: session.id,
      });

      if (rpcError) {
        throw new Error(`advance_session_event failed: ${rpcError.message}`);
      }

      results.push({
        sessionId: session.id,
        status: 'processed',
        stage: session.reminder_stage,
      });
    } catch (err) {
      results.push({
        sessionId: session.id,
        status: 'failed',
        stage: session.reminder_stage,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  }

  return new Response(
    JSON.stringify({
      processedAt: nowIso,
      totalDue: sessions.length,
      results,
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
});

