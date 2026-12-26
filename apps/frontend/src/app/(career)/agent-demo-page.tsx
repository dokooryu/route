import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AgentDemo, type AgentPageSection } from "@/components/agent-demo";
import { getSupabaseConfig } from "@/lib/supabase/config";

export async function AgentDemoPage({ section }: { section: AgentPageSection }) {
  await connection();
  if ((process.env.ROUTE_AGENT_DEMO_TOKEN ?? "").length < 32) notFound();
  return <AgentDemo section={section} localImportEnabled={!getSupabaseConfig()}/>;
}
