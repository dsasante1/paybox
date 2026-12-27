import type { PayboxContext } from './context.js';

/**
 * Startup output (spec §38).
 *
 * Deliberately states what is and is not implemented per provider. A developer
 * who reads "✓ Paystack" and assumes full coverage will waste an afternoon;
 * "partial" plus a docs link costs one line and prevents that.
 */
export function printBanner(options: {
  context: PayboxContext;
  warnings: string[];
  sourcePath: string | null;
}): void {
  const { context, warnings, sourcePath } = options;
  const {
    config,
    baseUrl,
    keys,
    stripeKeys,
    flutterwaveKeys,
    flutterwaveV4,
    koraKeys,
    wewireKeys,
    quiddpayKeys,
    tinggKeys,
    wiseKeys,
    bachsKeys,
  } = context;
  const out = (line = '') => process.stdout.write(`${line}\n`);

  out();
  out('  paybox — local payment emulator');
  out('  ───────────────────────────────────────────────');
  out(`  API         ${baseUrl}`);
  out(`  Dashboard   ${baseUrl}/dashboard`);
  out(`  API docs    ${baseUrl}/docs`);
  out(`  Database    ${config.database.path}`);
  if (sourcePath) out(`  Config      ${sourcePath}`);
  out();
  out('  Providers');
  out(`    Paystack   ${baseUrl}/paystack   partial — see docs/paystack.md`);
  out(`    Stripe     ${baseUrl}/stripe     partial — see docs/stripe.md`);
  out(`    Flutterwave ${baseUrl}/flutterwave partial — see docs/flutterwave.md`);
  out(`    Kora       ${baseUrl}/kora        partial — see docs/kora.md`);
  out(`    Quid Payments ${baseUrl}/quiddpay partial — see docs/quiddpay.md`);
  out(`    Tingg      ${baseUrl}/tingg       partial — see docs/tingg.md`);
  out(`    WeWire     ${baseUrl}/wewire      partial — see docs/wewire.md`);
  out(`    Wise       ${baseUrl}/wise        partial — see docs/wise.md`);
  out(`    Bachs      ${baseUrl}/bachs       partial — see docs/bachs.md`);
  for (const id of [] as string[]) {
    out(`    ${id.padEnd(10)} not implemented yet`);
  }
  out();
  out('  Test credentials (local only — these are not real keys)');
  out(`    Paystack   ${keys.secretKey}`);
  out(`    Stripe     ${stripeKeys.secretKey}`);
  out(`    Flutterwave ${flutterwaveKeys.secretKey}`);
  out(`    Flutterwave encryption key ${flutterwaveKeys.encryptionKey}`);
  // v4 authenticates with OAuth client credentials, not a key; without these
  // two lines the token endpoint could not be used at all.
  out(`    Flutterwave v4 client_id ${flutterwaveV4.clientId}`);
  out(`    Flutterwave v4 client_secret ${flutterwaveV4.clientSecret}`);
  out(`    Kora       ${koraKeys.secretKey}`);
  out(`    Quid Payments ${quiddpayKeys.apiKey}`);
  // Quid signs webhooks with a dashboard-issued secret distinct from the API
  // key, so a verifier cannot be written without seeing it.
  out(`    Quid Payments webhook signing secret ${quiddpayKeys.signingSecret}`);
  // Tingg needs four: Checkout 3.0 takes the apiKey header *and* an OAuth
  // token minted from the client credentials, and Payouts takes a separate
  // username/password pair in the request body.
  out(`    Tingg apiKey ${tinggKeys.apiKey}`);
  out(`    Tingg client_id ${tinggKeys.clientId}`);
  out(`    Tingg client_secret ${tinggKeys.clientSecret}`);
  out(`    Tingg payouts ${tinggKeys.payoutsUsername} / ${tinggKeys.payoutsPassword}`);
  out(`    WeWire     ${wewireKeys.secretKey}`);
  out(`    Wise       ${wiseKeys.apiToken}`);
  out(`    Wise HMAC  ${wiseKeys.hmacSecret}`);
  // Bachs signs webhooks with a per-endpoint `whsec_` secret, returned once
  // when the endpoint is registered through POST /v1/webhooks/endpoints.
  out(`    Bachs      ${bachsKeys.secretKey}`);
  out();
  out('  Point your app at the emulator:');
  out(`    PAYSTACK_BASE_URL=${baseUrl}/paystack`);
  out(`    STRIPE_API_BASE=${baseUrl}/stripe`);
  out(`    FLW_BASE_URL=${baseUrl}/flutterwave`);
  out(`    KORA_BASE_URL=${baseUrl}/kora`);
  out(`    QUIDDPAY_BASE_URL=${baseUrl}/quiddpay`);
  out(`    TINGG_BASE_URL=${baseUrl}/tingg`);
  out(`    WEWIRE_BASE_URL=${baseUrl}/wewire`);
  out(`    WISE_API_BASE=${baseUrl}/wise`);
  out(`    BACHS_BASE_URL=${baseUrl}/bachs`);
  out();

  if (config.freezeClock) {
    out('  ⏸  Clock is FROZEN. Use `paybox time advance 30s` to move it.');
    out();
  }
  for (const warning of warnings) {
    out(`  ⚠  ${warning}`);
    out();
  }
  out('  No real money can move through this process.');
  out();
}
