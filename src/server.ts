/** Application entrypoint. Real wiring (config, app, listen) arrives in later tasks. */
export const SERVICE_NAME = 'guest-order-tracking';

if (require.main === module) {
  // eslint-disable-next-line no-console
  console.log(`${SERVICE_NAME}: scaffold ready`);
}
