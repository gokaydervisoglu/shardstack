export const dynamic = 'force-dynamic';

export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  let database = 'unknown';
  try {
    const res = await fetch(`${url}/rest/v1/`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '' } });
    database = res.ok || res.status === 401 ? 'up' : `HTTP ${res.status}`;
  } catch {
    database = 'down';
  }
  return Response.json({ supabaseUrl: url, database });
}
