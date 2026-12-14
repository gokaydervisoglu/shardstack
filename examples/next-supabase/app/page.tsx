// NEXT_PUBLIC_* values are inlined at build time; a shard's page shows its own Supabase address,
// which is how the tests prove that every shard got its own build.
export default function Home() {
  return (
    <main>
      <h1>shardstack example</h1>
      <p id="supabase-url">{process.env.NEXT_PUBLIC_SUPABASE_URL}</p>
    </main>
  );
}
