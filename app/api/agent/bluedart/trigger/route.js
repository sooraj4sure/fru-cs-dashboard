import { NextResponse } from 'next/server';
import { blueDartAgentAuthorized, triggerBlueDartAgent, blueDartPendingForAgent } from '@/lib/awb';

// n8n Workflow 06 hourly trigger (also accepts CRON_SECRET bearer).
// Fires the agent webhook and reports stale pending for alerting.
export async function POST(req) {
  const cronOk = process.env.CRON_SECRET
    && (req.headers.get('authorization') || '') === 'Bearer ' + process.env.CRON_SECRET;
  if (!cronOk && !blueDartAgentAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized (x-agent-secret or CRON_SECRET bearer)' }, { status: 401 });
  }
  const body = await req.json().catch(() => ({}));
  const agentTrigger = await triggerBlueDartAgent(body.reason || 'hourly');
  const work = await blueDartPendingForAgent();
  return NextResponse.json({ ok: true, agentTrigger, ...work,
    alert: work.stalePending > 0
      ? `${work.stalePending} Blue Dart AWB(s) pending details for over 1 hour - check office-PC agent is running.`
      : '' });
}
export async function GET(req) { return POST(req); }
