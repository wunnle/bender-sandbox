// Mints a short-lived xAI realtime client secret so the browser never holds
// a long-lived API key. Key source, in order:
//   1. XAI_API_KEY env (Vercel), gated by VOICE_PASSCODE when that is set —
//      the sandbox is public, so an ungated env key would be free minutes for anyone.
//   2. A key the caller sends in the body (pasted into the page, kept in
//      that browser's localStorage). Used once for the mint, never stored or logged.

export async function POST(request: Request) {
  let body: { key?: string; passcode?: string } = {};
  try {
    body = await request.json();
  } catch {}

  const envKey = process.env.XAI_API_KEY;
  const passcode = process.env.VOICE_PASSCODE;
  let key: string | undefined;

  if (body.key?.trim()) {
    key = body.key.trim();
  } else if (envKey && (!passcode || body.passcode === passcode)) {
    key = envKey;
  } else {
    return Response.json(
      { error: envKey ? "Wrong passcode" : "No xAI key configured — paste one" },
      { status: 401 },
    );
  }

  const res = await fetch("https://api.x.ai/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expires_after: { seconds: 300 } }),
  });
  if (!res.ok) {
    const text = await res.text();
    return Response.json({ error: `xAI ${res.status}: ${text.slice(0, 300)}` }, { status: 502 });
  }
  const data = await res.json();
  return Response.json({ value: data.value, expires_at: data.expires_at });
}

export async function GET() {
  return Response.json({ envKey: Boolean(process.env.XAI_API_KEY), passcode: Boolean(process.env.VOICE_PASSCODE) });
}
