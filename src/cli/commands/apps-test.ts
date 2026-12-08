import { contextOf } from '../context';
import type { CommandInput } from '../context';
import { clean, printReport, styleFor } from '../style';
import { CliRefusal } from '../targets';
import { appKeyArgument, appKeyInFolder, shownUrl } from './apply';
import { CliUsageError } from '../targets';
import { orgLabel } from './trigger-client';

/*
 * `siren apps test <app>`: one signed `webhook.test` delivery to the app's
 * address, through `POST /apps/{key}/test`. Contract:
 * contract/devtools-trigger.md in the run folder, section 4.
 */

/**
 * Sends the app's address one test delivery and prints what it answered.
 * A delivery that did not arrive exits 1 with the status and the error.
 * A live organization needs `--live`.
 */
export async function appsTest(input: CommandInput): Promise<number> {
  const { io, values } = input;
  const run = contextOf(input);
  // Review round 2, C2-20: in the app's folder the key may be left out, as apps requests, show and diff take it.
  const typed = input.args[0];
  const key = typed === undefined ? await appKeyInFolder(run.appFilePath) : appKeyArgument(typed);
  if (key === undefined) throw new CliUsageError('Name the app by its key, such as siren apps test acme-payouts, or run it in the folder that holds siren.app.json.');
  await run.signedIn();
  const result = await run.siren().apps.test(key);

  if (values.json === true) {
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return result.delivered ? 0 : 1;
  }
  if (!result.delivered) {
    // Review round 2, C2-15: the failure names the whole address Siren sent to, path and all, so a wrong path shows.
    const address = await run
      .siren()
      .apps.retrieve(key)
      .then((app) => (typeof app.url === 'string' ? shownUrl(app.url) : undefined))
      .catch(() => undefined);
    throw new CliRefusal(`Siren could not reach ${key}${address === undefined ? '' : ` at ${address}`} in ${orgLabel(run)}.`, {
      why: `${result.httpStatus === null ? 'No answer' : `HTTP ${result.httpStatus}`}${result.error === null ? '' : `: ${clean(result.error).replace(/\.+$/, '')}`}.`,
      // Review round 3, C3-12: with the address printed above, the fix says what to check, not a command that prints it again.
      ...(address === undefined
        ? { fix: input.command(`apps show ${key}`), fixWords: 'to check its address' }
        : { fixText: 'Check that address, and that your handler is running there.' }),
    });
  }
  const style = styleFor(io, 'stdout', {});
  // Review round 2, C2-17: through a pipe the Next step goes to standard error.
  printReport(io, style, {
    headline: `Siren reached ${style.bold(key)} in ${orgLabel(run)}`,
    rows: [
      ['Reply', `HTTP ${result.httpStatus ?? ''}`.trim()],
      ['Event', clean(result.eventType)],
    ],
    // Review round 2: a Next line holds no placeholder and runs on every Siren, so it names the app's requests.
    next: [{ text: style.command(input.command(`apps requests --app ${key}`)), aside: 'the requests Siren sends it' }],
  }, values.quiet === true);
  return 0;
}
