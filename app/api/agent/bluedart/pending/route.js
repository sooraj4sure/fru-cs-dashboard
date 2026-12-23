import { NextResponse } from 'next/server';
import { blueDartAgentAuthorized, blueDartPendingForAgent } from '@/lib/awb';

// Office-PC agent polls this every ~90s. x-agent-secret required.
export async function GET(req) {
  if (!blueDartAgentAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized agent (check BLUEDART_AGENT_SECRET)' }, { status: 401 });
  }
  const work = await blueDartPendingForAgent();
  return NextResponse.json({ ok: true, ...work });
}
