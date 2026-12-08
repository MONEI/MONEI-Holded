export function loadConfig(env = process.env) {
  const required = ['PUBLIC_URL', 'HOLDED_API_KEY', 'HOLDED_WEBHOOK_SECRET', 'MONEI_API_KEY', 'LINK_SECRET'];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  return {
    publicUrl: env.PUBLIC_URL.replace(/\/+$/, ''),
    port: Number(env.PORT || 3000),
    holdedApiKey: env.HOLDED_API_KEY,
    holdedWebhookSecret: env.HOLDED_WEBHOOK_SECRET,
    holdedTreasuryId: env.HOLDED_TREASURY_ID || undefined,
    triggerEvents: (env.HOLDED_TRIGGER_EVENTS || 'invoice.approve').split(',').map((s) => s.trim()).filter(Boolean),
    moneiApiKey: env.MONEI_API_KEY,
    moneiSigningSecret: env.MONEI_SIGNING_SECRET || undefined,
    linkSecret: env.LINK_SECRET,
    completeUrl: env.COMPLETE_URL || undefined,
    storeFile: env.STORE_FILE || './data/store.json',
  };
}
