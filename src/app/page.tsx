import { connection } from "next/server";
import { Dashboard } from "@/components/dashboard";
import { getSupabaseConfig } from "@/lib/supabase/config";

export default async function Home() {
  await connection();
  return <Dashboard supabaseConfig={getSupabaseConfig()}/>;
}